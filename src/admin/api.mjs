import { accessPolicy, activeCompanyAdmin, activeVerificationOrchestration, adminCompanies, first, scope } from './access.mjs'
import {
  approveCompany, companyDetails, createCompany, membership, notFound, orchestrationDetails, orchestrationVersion, platformOnly,
  platformSettings, revealCompanyCredentials, saveMapping, saveMembership, saveOrchestration, setAccountStatus, updateCompany, uuid,
} from './actions.mjs'
import { agentSchema, choice, decoded, fail, isAuthenticationOrchestration, object, permitted, preview, readOrchestrationConfig, string, toolPattern, validateInWorker } from './config.mjs'
import { companies, filters, logQuery, orchestrations, page, statistics, users } from './queries.mjs'

function version(value) {
  const number = Number(value)
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(number) || number < 1 || number > 2147483646) fail('Enter a valid version.')
  return number
}

async function serviceConfiguration(db, company, user, cache) {
  return db.transaction(async query => {
    // Use the tenant row as a shared configuration boundary with administrative writes.
    const tenant = await first(query, 'SELECT id, slug, name, instructions, settings, active FROM companies WHERE id = ? FOR UPDATE', [company])
    if (!tenant?.active) fail('Company is unavailable.', 403)
    const registration = await first(query, 'SELECT tenant_id FROM company_tenants WHERE company_id = ?', [company])
    if (!registration || !(await activeCompanyAdmin(query, company, registration.tenant_id))) fail('Company is unavailable.', 403)
    const member = await first(query, `SELECT m.user_id, m.role, u.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.company_id = ? AND m.user_id = ? AND m.active = 1 AND u.active = 1 FOR UPDATE`, [company, user])
    if (!member || member.tenant_id !== registration.tenant_id) fail('User has no active membership in this company.', 403)
    const mapping = await first(query, "SELECT tool, jde_connection FROM connector_mappings WHERE company_id = ? AND status = 'configured'", [company])
    const connection = decoded(mapping?.jde_connection)
    const verification = connection && await activeVerificationOrchestration(query, company, connection.verificationOrchestration)
    const rows = await query(`SELECT o.id, o.version, v.config FROM orchestrations o JOIN orchestration_versions v
      ON v.company_id = o.company_id AND v.orchestration_id = o.id AND v.version = o.version
      WHERE o.company_id = ? AND o.active = 1 AND o.archived = 0 ORDER BY o.tool_name`, [company])
    return {
      company: { id: tenant.id, slug: tenant.slug, name: tenant.name, instructions: tenant.instructions, settings: decoded(tenant.settings) },
      executionTool: !connection || verification ? mapping?.tool ?? null : null,
      jdeConnection: verification ? {
        baseUrl: connection.baseUrl || null,
        verificationBaseUrl: connection.verificationBaseUrl || connection.baseUrl || null,
        verificationOrchestration: verification.endpoint,
      } : null,
      orchestrations: rows.flatMap(row => {
        const config = readOrchestrationConfig(row.config)
        if (isAuthenticationOrchestration(config.operation, config.endpoint) || !permitted(config.permissions, member)) return []
        const cacheKey = row.id + ':' + row.version
        if (cache.has(cacheKey)) return [cache.get(cacheKey)]
        const { sample, permissions, ...definition } = config
        const tool = { id: row.id, version: row.version, ...definition, agentInputSchema: agentSchema(config.inputSchema, config.sources) }
        if (cache.size >= 64) cache.delete(cache.keys().next().value)
        cache.set(cacheKey, tool)
        return [tool]
      }),
    }
  })
}

export function administration(db, { readBody, send, env = process.env, credentialKey }) {
  const policy = accessPolicy(env)
  const cache = new Map()
  return async function handle(req, res, url, session) {
    const { pathname: path, searchParams: params } = url
    const service = /^\/api\/configuration\/([^/]+)$/.exec(path)
    if (service) {
      if (req.method !== 'GET') fail('Method not allowed.', 405)
      const company = uuid(service[1], 'company ID')
      policy.authenticateService(company, req.headers.authorization)
      if (!db) fail('Administration database is unavailable.', 503)
      return send(res, 200, await serviceConfiguration(db, company, uuid(params.get('user'), 'user ID'), cache))
    }
    if (!['GET', 'POST'].includes(req.method)) fail('Method not allowed.', 405)
    const actor = await policy.actor(db, session)
    const read = req.method === 'GET'
    const route = path.slice('/api/admin/'.length).split('/')
    const [section, rawId, action, rawVersion] = route
    if (route.length > 4 || route.some(part => !part)) notFound('Page not found.')
    const companyInput = params.has('company') ? uuid(params.get('company'), 'company ID') : undefined
    let company
    let result
    const body = async () => object(await readBody(req, 600_000), 'Request')
    const query = db.query

    if (section === 'context' && read && !rawId) {
      const allowed = await adminCompanies(query, actor)
      if (!actor.superAdmin && !allowed.length) fail('Your account has no administrative access.', 403)
      result = { actor: { id: actor.id, name: actor.name, role: actor.superAdmin ? 'super_admin' : 'company_admin' }, companies: allowed }
    } else if (section === 'companies' && !rawId) {
      platformOnly(actor)
      result = read ? await companies(query, params) : await createCompany(db, actor, await body(), policy)
    } else if (section === 'platform' && !rawId) {
      platformOnly(actor)
      result = read ? decoded((await first(query, 'SELECT settings FROM platform_settings WHERE id = 1'))?.settings) ?? {} :
        await platformSettings(db, actor, await body())
    } else if (section === 'accounts' && rawId && !action && !read) {
      platformOnly(actor)
      result = await setAccountStatus(db, actor, uuid(rawId), await body(), policy)
    } else if (section === 'companies' && rawId && !rawVersion) {
      company = await scope(query, actor, uuid(rawId), true)
      if (!action) result = read ? await companyDetails(query, actor, company) : await updateCompany(db, actor, company, await body())
      else if (action === 'mapping' && !read) {
        platformOnly(actor)
        result = await saveMapping(db, actor, company, await body())
      } else if (action === 'approve' && !read) result = await approveCompany(db, actor, company, await body())
      else if (action === 'credentials' && !read) result = await revealCompanyCredentials(db, actor, company, session, credentialKey)
    } else {
      company = await scope(query, actor, companyInput, !read || !!rawId)
      if (section === 'overview' && !rawId && read) result = await statistics(query, company, actor.superAdmin)
      if (section === 'users' && !rawId) {
        result = read ? await users(query, params, company, actor, policy) : await saveMembership(db, actor, company, await body(), policy)
      }
      if (section === 'users' && rawId && !action) {
        const id = uuid(rawId)
        result = read ? await membership(query, company, id, policy) : await saveMembership(db, actor, company, await body(), policy, id)
      }
      if (section === 'users' && rawId && action === 'permissions' && !rawVersion && read) {
        const member = await membership(query, company, uuid(rawId), policy)
        const tenant = await first(query, 'SELECT active FROM companies WHERE id = ?', [company])
        const rows = await orchestrations(query, params, company)
        const ids = rows.items.map(row => row.id)
        const configs = ids.length ? await query(`SELECT v.orchestration_id, v.config FROM orchestration_versions v
          JOIN orchestrations o ON o.company_id = v.company_id AND o.id = v.orchestration_id AND o.version = v.version
          WHERE v.company_id = ? AND v.orchestration_id IN (${ids.map(() => '?').join(',')})`, [company, ...ids]) : []
        const permissions = new Map(configs.map(row => [row.orchestration_id, readOrchestrationConfig(row.config).permissions]))
        result = { ...rows, items: rows.items.map(row => {
          const policy = permissions.get(row.id)
          return {
            id: row.id, display_name: row.display_name, tool_name: row.tool_name, mode: policy?.mode,
            explicitlyAssigned: policy?.users.includes(member.id) ?? false,
            available: !!(!isAuthenticationOrchestration(row.operation, row.endpoint) && policy && tenant.active && row.active && !row.archived && member.active && member.account_active &&
              permitted(policy, { role: member.role, user_id: member.id })),
          }
        }) }
      }
      if (section === 'orchestrations' && !rawId) {
        result = read ? await orchestrations(query, params, company) :
          await saveOrchestration(db, actor, company, { config: await validateInWorker('configuration', await body()) })
      }
      if (section === 'orchestrations' && rawId && !action) {
        const id = uuid(rawId)
        if (read) result = await orchestrationDetails(query, company, id)
        else {
          const data = await body()
          result = await saveOrchestration(db, actor, company, { id, expected: version(data.expected), config: await validateInWorker('configuration', data) })
        }
      }
      if (section === 'orchestrations' && rawId && action === 'versions' && read) {
        const id = uuid(rawId)
        if (rawVersion) result = await orchestrationVersion(query, company, id, version(rawVersion))
        else {
          const pagination = page(params)
          const source = ' FROM orchestration_versions WHERE company_id = ? AND orchestration_id = ?'
          const args = [company, id]
          const { total } = await first(query, 'SELECT COUNT(*) AS total' + source, args)
          if (!Number(total)) notFound('Orchestration not found.')
          const items = await query('SELECT version, actor_id, created_at' + source + ' ORDER BY version DESC LIMIT ' + pagination.limit + ' OFFSET ' + pagination.offset, args)
          result = { items, total: Number(total), page: pagination.number, size: pagination.limit }
        }
      }
      if (section === 'orchestrations' && rawId && action && !rawVersion && !read) {
        const id = uuid(rawId)
        const data = await body()
        if (action === 'duplicate') {
          const { config } = await orchestrationDetails(query, company, id)
          config.toolName = string(data.toolName, 'new tool name', 64, true, toolPattern)
          config.displayName = string(data.displayName, 'new display name', 160)
          config.active = false
          result = await saveOrchestration(db, actor, company, { config: await validateInWorker('configuration', config), action: 'duplicated' })
        } else {
          const event = choice(action, ['activated', 'deactivated', 'archived', 'restored'], 'orchestration action')
          result = await saveOrchestration(db, actor, company, {
            id, expected: version(data.expected), action: event, restoreVersion: event === 'restored' ? version(data.version) : undefined,
          })
        }
      }
      if (section === 'categories' && !rawId && read) {
        const where = filters(company)
        where.add("category <> ''")
        result = (await query('SELECT DISTINCT category FROM orchestrations' + where.sql + ' ORDER BY category', where.args)).map(row => row.category)
      }
      if (section === 'schema' && rawId && !action && !read) {
        const data = await body()
        const task = choice(rawId, ['preview', 'validate', 'sample', 'import'], 'schema operation')
        if (task === 'preview') result = preview(await validateInWorker('configuration', data))
        if (task === 'validate') result = await validateInWorker('schema', data)
        if (task === 'sample') result = await validateInWorker('sample', data)
        if (task === 'import') result = await validateInWorker('import', data.source)
      }
      if (['executions', 'audit'].includes(section) && read && !action) {
        if (!rawId) result = await logQuery(query, params, company, section === 'executions' ? 'execution' : 'audit')
        if (rawId && section === 'executions') {
          const row = await first(query, 'SELECT * FROM execution_logs WHERE company_id = ? AND id = ?', [company, uuid(rawId)])
          if (!row) notFound('Execution record not found.')
          result = { ...row, request_details: decoded(row.request_details), response_details: decoded(row.response_details), error_details: decoded(row.error_details) }
        }
      }
    }
    if (result === undefined) notFound('Page not found.')
    return send(res, 200, result)
  }
}
