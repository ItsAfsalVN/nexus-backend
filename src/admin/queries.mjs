import { first, partnerCompanyEligible } from './access.mjs'
import { choice, decoded, fail, string, uuidPattern } from './config.mjs'

export function page(params) {
  const read = (key, fallback, max) => {
    const value = params.get(key) ?? String(fallback)
    if (!/^\d+$/.test(value) || +value < 1 || +value > max) fail('Invalid page or page size.')
    return Number(value)
  }
  const number = read('page', 1, 100_000)
  const limit = read('size', 20, 100)
  return { number, limit, offset: (number - 1) * limit }
}

export function filters(company, column = 'company_id') {
  const terms = company ? [column + ' = ?'] : []
  const args = company ? [company] : []
  return {
    add(term, ...values) { terms.push(term); args.push(...values) },
    get sql() { return terms.length ? ' WHERE ' + terms.join(' AND ') : '' },
    args,
  }
}

async function listing(query, params, source, columns, where, order, map = row => row) {
  const { number, limit, offset } = page(params)
  const { total } = await first(query, 'SELECT COUNT(*) AS total FROM ' + source + where.sql, where.args)
  const rows = await query('SELECT ' + columns + ' FROM ' + source + where.sql + ' ORDER BY ' + order + ' LIMIT ' + limit + ' OFFSET ' + offset, where.args)
  return { items: rows.map(map), total: Number(total), page: number, size: limit }
}

function search(params, where, columns) {
  const value = string(params.get('q'), 'search', 160, false)
  if (!value) return
  const needle = '%' + value.toLowerCase().replace(/[!%_]/g, char => '!' + char) + '%'
  where.add('(' + columns.map(column => "LOWER(" + column + ") LIKE ? ESCAPE '!'").join(' OR ') + ')', ...columns.map(() => needle))
}

export function companies(query, params) {
  const where = filters()
  search(params, where, ['c.name', 'c.slug'])
  return listing(query, params, `companies c LEFT JOIN connector_mappings m ON m.company_id = c.id
    LEFT JOIN company_onboarding_requests r ON r.company_id = c.id`,
    `c.id, c.name, c.slug, c.active, c.updated_at, m.status AS connector_status,
    CASE WHEN r.approved_at IS NOT NULL OR r.company_id IS NULL THEN NULL
      WHEN r.submitted_at IS NOT NULL THEN 'pending' ELSE 'connection' END AS onboarding_status`,
    where, "CASE WHEN r.submitted_at IS NOT NULL AND r.approved_at IS NULL THEN 0 ELSE 1 END, c.name, c.id")
}

export async function customerChatCompanies(query, params) {
  if ((params.get('q') ?? '').trim().length < 2) return []
  const where = filters()
  search(params, where, ['c.name', 'c.slug'])
  const rows = await query(`SELECT c.name, c.slug FROM companies c JOIN company_tenants t ON t.company_id = c.id
    ${where.sql} AND ${partnerCompanyEligible} ORDER BY c.name, c.slug LIMIT 20`, where.args)
  return rows.map(({ name, slug }) => ({ name, slug }))
}

export function orchestrations(query, params, company) {
  const where = filters(company, 'o.company_id')
  search(params, where, ['o.display_name', 'o.tool_name', 'o.endpoint'])
  const category = string(params.get('category'), 'category', 100, false)
  if (category) where.add('o.category = ?', category)
  const status = choice(params.get('status') ?? 'current', ['current', 'active', 'disabled', 'archived', 'all'], 'orchestration status')
  if (['current', 'active', 'disabled'].includes(status)) where.add('o.archived = 0')
  if (status === 'archived') where.add('o.archived = 1')
  if (status === 'active' || status === 'disabled') where.add('o.active = ?', status === 'active' ? 1 : 0)
  const sort = choice(params.get('sort') ?? 'updated', ['updated', 'name', 'tool', 'category'], 'sort field')
  const direction = choice(params.get('direction') ?? (sort === 'updated' ? 'desc' : 'asc'), ['asc', 'desc'], 'sort direction')
  const column = { updated: 'o.updated_at', name: 'o.display_name', tool: 'o.tool_name', category: 'o.category' }[sort]
  return listing(query, params, 'orchestrations o JOIN companies c ON o.company_id = c.id', 'o.*, c.name AS company_name',
    where, column + ' ' + direction.toUpperCase() + ', o.id')
}

export function users(query, params, company, actor, policy) {
  const where = filters(company, 'm.company_id')
  search(params, where, ['COALESCE(m.display_name, u.display_name)', 'COALESCE(m.email, u.email)', 'u.object_id'])
  const role = params.get('role')
  if (role === 'super_admin') {
    if (!actor.superAdmin) fail('Platform administrator access is required.', 403)
    const pairs = policy.identities
    where.add(pairs.length ? '(' + pairs.map(() => '(u.tenant_id = ? AND u.object_id = ?)').join(' OR ') + ')' : '1 = 0', ...pairs.flat())
  } else if (role) where.add('m.role = ?', choice(role, ['user', 'company_admin'], 'role'))
  const status = params.get('status')
  if (status === 'active') where.add('u.active = 1 AND (m.active = 1 OR m.active IS NULL)')
  else if (status === 'disabled') where.add('(u.active = 0 OR m.active = 0)')
  else if (status) fail('Select a valid user status.')
  const columns = 'u.id, COALESCE(m.email, u.email) AS email, COALESCE(m.display_name, u.display_name) AS display_name, u.active AS account_active, u.tenant_id, u.object_id, ' +
    'm.company_id, m.role, m.active, c.name AS company_name'
  const source = 'users u ' + (company ? 'JOIN' : 'LEFT JOIN') + ' memberships m ON m.user_id = u.id LEFT JOIN companies c ON c.id = m.company_id'
  return listing(query, params, source, columns, where, 'display_name, u.id, m.company_id', row => ({
    ...row, platform_admin: policy.platformRole(row),
  }))
}

export function logQuery(query, params, company, kind) {
  const execution = kind === 'execution'
  const when = execution ? 'l.started_at' : 'l.created_at'
  const where = filters(company, 'l.company_id')
  for (const [key, operator] of [['from', '>='], ['to', '<=']]) {
    const raw = params.get(key)
    if (!raw) continue
    const date = new Date(raw + 'T00:00:00.000Z')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== raw) fail('Enter a valid date.')
    if (key === 'to') date.setUTCHours(23, 59, 59, 999)
    where.add(when + ' ' + operator + ' ?', date)
  }
  if (execution) {
    for (const [key, column] of [['user', 'user_id'], ['orchestration', 'orchestration_id']]) {
      if (params.has(key)) where.add('l.' + column + ' = ?', string(params.get(key), key + ' ID', 36, true, uuidPattern))
    }
    if (params.has('status')) where.add('l.status = ?', choice(params.get('status'), ['pending', 'running', 'succeeded', 'failed', 'cancelled'], 'status'))
  } else search(params, where, ['l.action', 'l.summary'])
  const columns = execution
    ? 'l.id, l.company_id, l.user_id, l.orchestration_id, l.version, l.endpoint, l.status, l.started_at, l.completed_at, l.duration_ms, l.correlation_id'
    : 'l.id, l.company_id, l.actor_id, l.action, l.entity_type, l.entity_id, l.summary, l.changes, l.created_at'
  const table = execution ? 'execution_logs' : 'audit_logs'
  return listing(query, params, table + ' l LEFT JOIN companies c ON c.id = l.company_id', columns + ', c.name AS company_name',
    where, when + ' DESC, l.id DESC', row => execution ? row : { ...row, changes: decoded(row.changes) })
}

export async function statistics(query, company, platform) {
  const where = filters(company)
  const current = filters(company)
  current.add('archived = 0')
  const [registry, userCount, execution, recentExecutions, recentAudit, companyCount] = await Promise.all([
    first(query, 'SELECT COUNT(*) AS total, COALESCE(SUM(active = 1), 0) AS active FROM orchestrations' + current.sql, current.args),
    first(query, company ? 'SELECT COUNT(*) AS total FROM memberships WHERE company_id = ?' : 'SELECT COUNT(*) AS total FROM users', where.args),
    first(query, `SELECT COUNT(*) AS total, COALESCE(SUM(status = 'succeeded'), 0) AS succeeded,
      COALESCE(SUM(status = 'failed'), 0) AS failed FROM execution_logs` + where.sql, where.args),
    query('SELECT id, endpoint, status, started_at, company_id FROM execution_logs' + where.sql + ' ORDER BY started_at DESC, id LIMIT 6', where.args),
    query('SELECT id, action, summary, created_at, company_id FROM audit_logs' + where.sql + ' ORDER BY created_at DESC, id LIMIT 6', where.args),
    platform ? first(query, 'SELECT COUNT(*) AS total, COALESCE(SUM(active = 1), 0) AS active FROM companies') : undefined,
  ])
  const succeeded = Number(execution.succeeded)
  const failed = Number(execution.failed)
  return {
    companies: companyCount && { total: Number(companyCount.total), active: Number(companyCount.active) },
    orchestrations: { total: Number(registry.total), active: Number(registry.active), disabled: Number(registry.total) - Number(registry.active) },
    registeredUsers: Number(userCount.total),
    executions: { total: Number(execution.total), succeeded, failed, rate: succeeded + failed ? succeeded / (succeeded + failed) : null },
    recentExecutions, recentAudit,
  }
}
