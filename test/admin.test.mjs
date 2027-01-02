import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { requireChatAuthentication, requireWorkspaceAccess, selectPartnerCompany } from '../src/admin/access.mjs'
import { administration } from '../src/admin/api.mjs'
import { companyOnboarding, onboardCompany, submitCompanyOnboarding } from '../src/admin/actions.mjs'
import { configuration, importOperations, preview, schema, validateInWorker } from '../src/admin/config.mjs'
import { recordExecution } from '../src/admin/execution-log.mjs'
import { customerChatCompanies } from '../src/admin/queries.mjs'
import { microsoft } from '../src/microsoft.mjs'

const tenantId = randomUUID()
function session(name) {
  return { microsoftIdentity: { tenantId, objectId: randomUUID() }, profile: { name, email: name + '@example.test' } }
}
function enrol(identity, role = 'user') {
  return { ...identity.microsoftIdentity, displayName: identity.profile.name, email: identity.profile.email, role }
}
const draft = {
  displayName: 'Sales orders', toolName: 'get_sales_orders', endpoint: 'IT_ORCH_GetSalesOrders',
  operation: 'read_only', active: true,
  inputSchema: {
    type: 'object', properties: {
      OrderType: { type: 'string', default: 'S1' },
      Filter: {
        type: 'object', properties: { AddressNumber: { type: 'integer' }, Limit: { type: 'integer', minimum: 1, maximum: 10 } },
        required: ['AddressNumber'],
      },
    },
  },
  outputSchema: { type: 'object', properties: { 'Order Number': { type: ['integer', 'null'] } }, required: ['Order Number'] },
  sources: { '/Filter/AddressNumber': { kind: 'identity', path: '/AddressNumber' }, '/Filter/Limit': { kind: 'fixed', value: 4 } },
}

async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:')
  t.after(() => sqlite.close())
  // Run the same tables and constraints with the engine-specific syntax translated for this test.
  for (const migration of ['001_admin.sql', '002_company_tenants.sql', '003_company_jde_connection.sql', '004_company_customer_chat.sql',
    '006_company_onboarding_requests.sql', '007_company_onboarding_credentials.sql']) {
    const sql = await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8')
    sqlite.exec(sql.replace(/^\s*KEY \w+ \([^\n]+\),\r?\n/gm, '').replaceAll('CURRENT_TIMESTAMP(3)', 'CURRENT_TIMESTAMP'))
  }
  const query = async (statement, args = []) => {
    const prepared = sqlite.prepare(statement.replaceAll(' FOR UPDATE', '').replaceAll('CURRENT_TIMESTAMP(3)', 'CURRENT_TIMESTAMP'))
    const bound = args.map(value => typeof value === 'boolean' ? Number(value) : value instanceof Date ? value.toISOString() : value)
    return /^SELECT/i.test(statement) ? prepared.all(...bound) : prepared.run(...bound)
  }
  return {
    query,
    async transaction(work) {
      sqlite.exec('BEGIN')
      try { const result = await work(query); sqlite.exec('COMMIT'); return result }
      catch (error) { sqlite.exec('ROLLBACK'); throw error }
    },
  }
}

test('JSON Schema and preview preserve nested structure and exclude trusted mappings', async () => {
  const config = configuration(draft)
  assert.deepEqual(preview(config).tool.inputSchema.properties.Filter, { type: 'object', properties: {}, required: [], additionalProperties: false })
  assert.deepEqual(preview(config).example.body, { OrderType: 'S1', Filter: { Limit: 4 } })
  assert.ok(config.inputSchema.properties.Filter.properties.AddressNumber)
  assert.throws(() => configuration({ ...draft, endpoint: 'https://example.test/ORCH' }), /JDE orchestration name/)
  assert.throws(() => configuration({ ...draft, operation: 'data_modification' }), /confirmation/)
  assert.throws(() => configuration({ ...draft, sources: { '/Filter/Limit': { kind: 'fixed', value: 15 } } }), /does not match/)
  assert.throws(() => schema({ type: 'object', $ref: 'https://example.test/schema' }, 'External reference'), /invalid/)
  assert.equal((await validateInWorker('sample', { schema: config.outputSchema, sample: { 'Order Number': null } })).valid, true)
  assert.equal((await validateInWorker('sample', { schema: config.outputSchema, sample: { 'Order Number': 'abc' } })).valid, false)
})

test('admin-only Microsoft sign-in does not require a Copilot Studio scope', () => {
  const identity = microsoft({ tenantId, clientId: randomUUID(), clientSecret: 'test-secret', origin: 'http://localhost:3000' })
  const request = identity.signInUrl({ getAuthCodeUrl: options => options }, { state: 'state', challenge: 'challenge', nonce: 'nonce' })
  assert.deepEqual(request.scopes, ['https://graph.microsoft.com/User.Read'])
  assert.equal(request.extraScopesToConsent, undefined)
})

test('self-service onboarding gates tenant access on credential handoff and super admin approval', async t => {
  const db = await fixture(t)
  const platform = session('Platform')
  const requester = session('TenantAdmin')
  const colleague = session('Colleague')
  const customerTenant = randomUUID()
  requester.microsoftIdentity.tenantId = colleague.microsoftIdentity.tenantId = customerTenant
  colleague.microsoftIdentity.userType = 'Member'
  requester.companyClaimExpires = Date.now() + 60_000
  const credentialKey = randomBytes(32)
  const handle = administration(db, {
    env: { NEXUS_SUPER_ADMINS: tenantId + ':' + platform.microsoftIdentity.objectId },
    readBody: req => req.body, send: (_res, _status, data) => data, credentialKey,
  })
  const call = (identity, path, body) => handle({ headers: {}, method: body ? 'POST' : 'GET', body }, {},
    new URL('/api/admin/' + path, 'http://localhost'), identity)

  assert.equal(await companyOnboarding(db, colleague), 'requiresAdmin')
  await assert.rejects(onboardCompany(db, colleague, { name: 'Other', slug: 'other', companyClaimExpires: Date.now() + 60000 }), { status: 403 })
  assert.equal(await companyOnboarding(db, requester), 'register')
  const company = await onboardCompany(db, requester, { name: 'New Tenant', slug: 'new-tenant', tenantId })
  assert.equal(await companyOnboarding(db, requester), 'connection')
  assert.equal(await companyOnboarding(db, colleague), 'awaitingConnection')
  await assert.rejects(onboardCompany(db, requester, { name: 'Duplicate', slug: 'duplicate' }), { status: 409 })
  await assert.rejects(requireWorkspaceAccess(db, colleague), { status: 403 })
  const path = 'companies/' + company.id
  await assert.rejects(call(platform, path, { name: company.name, active: true }), /Approve the company/)
  await assert.rejects(call(platform, path + '/approve', { connectorReady: true }), /submit the connection/)
  const orchestratorUrl = 'https://jde.example.test/orchestrator'
  await assert.rejects(submitCompanyOnboarding(db, colleague, { orchestratorUrl }), { status: 403 })
  await assert.rejects(submitCompanyOnboarding(db, requester, { orchestratorUrl: 'https://user:secret@jde.example.test' }), { status: 400 })
  await submitCompanyOnboarding(db, requester, { orchestratorUrl })
  assert.equal(await companyOnboarding(db, requester), 'pending')
  assert.equal(await companyOnboarding(db, colleague), 'awaitingApproval')
  await assert.rejects(call(requester, path), { status: 403 })
  assert.equal((await call(platform, path)).onboarding.orchestrator_url, orchestratorUrl)
  await assert.rejects(call(requester, path + '/approve', { connectorReady: true }), { status: 403 })
  await assert.rejects(call(platform, path + '/approve', { connectorReady: true }), /configured connector/)
  const credentials = { username: 'fixture-jde-integration', password: ' fixture-only-password ' }
  await assert.rejects(submitCompanyOnboarding(db, requester, { credentials }), { status: 503 })
  await submitCompanyOnboarding(db, requester, { credentials }, credentialKey)
  const details = await call(platform, path)
  assert.ok(details.onboarding.credential_revision)
  assert.ok(!JSON.stringify(details).includes(credentials.username))
  const [shared] = await db.query('SELECT encrypted_credentials FROM company_onboarding_credentials WHERE company_id = ?', [company.id])
  assert.ok(!Buffer.from(shared.encrypted_credentials).includes(Buffer.from(credentials.password)))
  await assert.rejects(call(requester, path + '/credentials', {}), { status: 403 })
  await assert.rejects(call(platform, path + '/credentials', {}), { status: 428 })
  platform.signedInAt = Date.now()
  assert.deepEqual(await call(platform, path + '/credentials', {}), credentials)
  await db.query("UPDATE company_onboarding_credentials SET expires_at = '2000-01-01' WHERE company_id = ?", [company.id])
  await assert.rejects(call(platform, path + '/credentials', {}), { status: 404 })
  await submitCompanyOnboarding(db, requester, { credentials }, credentialKey)
  await call(platform, 'orchestrations?company=' + company.id, {
    ...draft, endpoint: 'IT_ORCH_AuthenticateUser', toolName: 'verify_user', operation: 'authentication', permissions: { mode: 'members' },
  })
  await call(platform, path + '/mapping', { status: 'configured', tool: 'tenant_connector', jdeConnection: { baseUrl: orchestratorUrl } })
  await assert.rejects(call(platform, path + '/approve', { connectorReady: true, credentialRevision: details.onboarding.credential_revision }), /credentials changed/)
  const { credential_revision: credentialRevision } = (await call(platform, path)).onboarding
  const approved = await call(platform, path + '/approve', { connectorReady: true, credentialRevision })
  assert.ok(approved.chatbot_ready)
  assert.equal(approved.onboarding.credential_vault_url, null)
  assert.equal(approved.onboarding.credential_revision, null)
  assert.deepEqual(await db.query('SELECT revision FROM company_onboarding_credentials WHERE company_id = ?', [company.id]), [])
  await assert.rejects(submitCompanyOnboarding(db, requester, { credentials }, credentialKey), { status: 409 })
  const events = await db.query('SELECT action, summary, changes FROM audit_logs WHERE company_id = ?', [company.id])
  assert.ok(events.some(event => event.action === 'company.onboarding_credentials_viewed'))
  assert.ok(!JSON.stringify(events).includes(credentials.password.trim()))
  assert.equal(await companyOnboarding(db, colleague), undefined)
  assert.equal((await call(requester, 'context')).actor.role, 'company_admin')
  assert.equal(await requireWorkspaceAccess(db, colleague), company.id)
  assert.equal((await call(platform, 'users?company=' + company.id)).items.find(user => user.object_id === colleague.microsoftIdentity.objectId).role, 'user')
})

test('imports Swagger JSON and OpenAPI YAML with local references and multiple operations', () => {
  const swagger = {
    swagger: '2.0', host: 'private.example.test', securityDefinitions: { secret: { type: 'apiKey', name: 'x-secret' } },
    definitions: { Input: { type: 'object', properties: { OrderType: { type: 'string', enum: ['S1'], default: 'S1' } }, required: ['OrderType'] } },
    paths: { '/jderest/orchestrator/IT_GetOrders': {
      get: { operationId: 'get_order_list', parameters: [{ in: 'query', name: 'OrderType', type: 'string' }] },
      post: {
        operationId: 'order_list', parameters: [{ in: 'body', schema: { $ref: '#/definitions/Input' } }],
        responses: { 200: { schema: { type: 'array', items: { type: 'integer' } } } },
      },
    } },
  }
  const importedSwagger = importOperations(JSON.stringify(swagger))
  assert.equal(importedSwagger.length, 1)
  const [row] = importedSwagger
  assert.equal(row.config.endpoint, 'IT_GetOrders')
  assert.equal(row.config.httpMethod, 'POST')
  assert.equal(row.config.inputSchema.properties.OrderType.default, 'S1')
  assert.equal(row.config.outputSchema.items.type, 'integer')
  assert.doesNotMatch(JSON.stringify(row), /private\.example|x-secret/)
  const yaml = `
openapi: 3.0.3
paths:
  /jderest/orchestrator/IT_Read:
    get:
      summary: Read orders
      responses:
        '200':
          content:
            application/json:
              schema:
                type: object
                properties:
                  Order Number: {type: string, nullable: true}
  /jderest/orchestrator/IT_Report:
    post:
      requestBody:
        content:
          application/json:
            schema: {$ref: 'https://example.test/schema'}
      responses: {}
`
  const results = importOperations(yaml)
  assert.equal(results.length, 2)
  assert.deepEqual(results[0].config.outputSchema.properties['Order Number'].type, ['string', 'null'])
  assert.match(results[1].error, /local/)
  assert.deepEqual(importOperations('```yaml\n' + yaml + '\n```'), results)
  assert.throws(() => importOperations('Loading older messages…\n' + yaml + '\nDocument\n' + yaml), /contains multiple API definitions/)
})

test('tenant APIs enforce membership, version configuration, and record sanitized audit and execution metadata', async t => {
  const db = await fixture(t)
  const superAdmin = session('Platform')
  const northAdmin = session('North')
  const member = session('Member')
  const env = { NEXUS_SUPER_ADMINS: tenantId + ':' + superAdmin.microsoftIdentity.objectId }
  let handle
  const reset = () => { handle = administration(db, { env, readBody: req => req.body, send: (_res, _status, data) => data }) }
  const call = (identity, endpoint, body, headers = {}) => handle({ headers, method: body ? 'POST' : 'GET', body }, {},
    new URL(endpoint.startsWith('/') ? endpoint : '/api/admin/' + endpoint, 'http://localhost'), identity)
  reset()
  await assert.rejects(call(undefined, 'context'), { status: 401 })
  assert.equal((await call(superAdmin, 'context')).actor.role, 'super_admin')
  assert.equal((await call(superAdmin, 'users?role=super_admin')).total, 1)
  const north = await call(superAdmin, 'companies', {
    name: 'North Company', slug: 'north', instructions: 'Confidential test instructions',
    tenantId, administrator: enrol(northAdmin),
  })
  const south = await call(superAdmin, 'companies', { name: 'South Company', slug: 'south' })
  const northScope = '?company=' + north.id
  const southScope = '?company=' + south.id
  await assert.rejects(call(northAdmin, 'companies/' + north.id + '/classifications', { code: 'buyer', label: 'Buyer' }), { status: 404 })
  const record = await call(northAdmin, 'users' + northScope, enrol(member))
  const other = await call(superAdmin, 'users' + southScope, { ...enrol(member), displayName: 'South contact', email: 'south@example.test' })
  assert.equal(other.id, record.id)
  assert.equal((await call(northAdmin, 'users' + northScope)).items.find(item => item.id === record.id).display_name, 'Member')
  await assert.rejects(call(member, 'overview' + northScope), { status: 403 })
  await assert.rejects(call(northAdmin, 'orchestrations' + southScope), { status: 403 })
  await assert.rejects(call(northAdmin, 'companies/' + north.id, { name: 'Escalation', active: false }), { status: 403 })
  await assert.rejects(call(northAdmin, 'companies/' + north.id + '/mapping', { status: 'configured', tool: 'north_execute' }), { status: 403 })
  await assert.rejects(call(northAdmin, 'users' + northScope, enrol(session('Escalation'), 'company_admin')), { status: 403 })
  await call(superAdmin, 'companies/' + north.id + '/mapping', { status: 'configured', tool: 'north_execute' })
  assert.equal((await call(northAdmin, 'companies/' + north.id)).mapping, undefined)
  const mappingPath = 'companies/' + north.id + '/mapping'
  const jdeConnection = { baseUrl: 'https://jde.example.test:8443/jderest/v3/orchestrator',
    verificationBaseUrl: 'https://verify.example.test:9443/jderest/v3/orchestrator', verificationOrchestration: '' }
  await assert.rejects(call(superAdmin, mappingPath, { status: 'configured', tool: 'north_execute', jdeConnection }), /Register and enable/)
  await assert.rejects(call(superAdmin, mappingPath, { status: 'pending', tool: 'north_execute',
    jdeConnection: { ...jdeConnection, baseUrl: 'https://user:password@jde.example.test' } }), /without credentials/)
  const verification = await call(northAdmin, 'orchestrations' + northScope, {
    ...draft, endpoint: 'IT_ORCH_AuthenticateUser', toolName: 'verify_account', active: true,
  })
  await call(superAdmin, mappingPath, { status: 'configured', tool: 'north_execute', jdeConnection })
  await call(superAdmin, mappingPath, { status: 'configured', tool: 'north_execute' })
  assert.deepEqual((await call(superAdmin, 'companies/' + north.id)).mapping.jdeConnection, jdeConnection)
  const forbidden = await call(superAdmin, 'users' + southScope, enrol(session('SouthOnly')))
  const allowed = { ...draft, permissions: { mode: 'restricted', roles: ['user'], users: [record.id] } }
  await assert.rejects(call(northAdmin, 'orchestrations' + northScope, { ...allowed, permissions: { ...allowed.permissions, users: [forbidden.id] } }), { status: 400 })
  const first = await call(northAdmin, 'orchestrations' + northScope, allowed)
  const base = 'orchestrations/' + first.id
  await assert.rejects(call(superAdmin, base + southScope), { status: 404 })
  const second = await call(northAdmin, base + northScope, { ...first.config, description: 'Updated sample', expected: first.version })
  assert.equal(second.version, 2)
  await assert.rejects(call(northAdmin, base + '/archived' + northScope, { expected: 1 }), { status: 409 })
  const restored = await call(northAdmin, base + '/restored' + northScope, { expected: 2, version: 1 })
  assert.equal(restored.version, 3)
  assert.equal((await call(northAdmin, base + '/versions/2' + northScope)).config.description, 'Updated sample')
  assert.equal((await call(northAdmin, base + '/versions' + northScope)).total, 3)
  const rejected = await call(northAdmin, 'orchestrations' + northScope, { ...draft, toolName: 'restricted_default' })
  const rejectedBase = 'orchestrations/' + rejected.id
  const legacy = { ...rejected.config, permissions: { ...allowed.permissions, classifications: ['buyer'] } }
  await db.query('UPDATE orchestration_versions SET config = ? WHERE company_id = ? AND orchestration_id = ? AND version = ?',
    [JSON.stringify(legacy), north.id, rejected.id, rejected.version])
  assert.deepEqual((await call(northAdmin, rejectedBase + northScope)).config.permissions, { mode: 'restricted', roles: [], users: [] })
  const duplicate = await call(northAdmin, base + '/duplicate' + northScope, { displayName: 'Copy', toolName: 'order_copy' })
  assert.equal(duplicate.active, 0)
  assert.equal((await call(northAdmin, 'users/' + record.id + '/permissions' + northScope)).items.find(item => item.id === first.id).available, true)
  const token = randomBytes(32).toString('base64url')
  env.NEXUS_CONFIGURATION_TOKENS = JSON.stringify({ [north.id]: token })
  reset()
  const service = '/api/configuration/' + north.id + '?user=' + record.id
  const headers = { authorization: 'Bearer ' + token }
  await assert.rejects(call(superAdmin, service), { status: 401 })
  await assert.rejects(call(undefined, '/api/configuration/' + south.id + '?user=' + record.id, undefined, headers), { status: 403 })
  const definitions = await call(undefined, service, undefined, headers)
  assert.equal(definitions.executionTool, 'north_execute')
  assert.deepEqual(definitions.jdeConnection, { ...jdeConnection, verificationOrchestration: 'IT_ORCH_AuthenticateUser' })
  assert.deepEqual(definitions.orchestrations.map(item => item.id), [first.id])
  assert.equal(definitions.orchestrations[0].version, 3)
  assert.equal(definitions.orchestrations[0].agentInputSchema.properties.Filter.properties.AddressNumber, undefined)
  await call(northAdmin, 'orchestrations/' + verification.id + '/archived' + northScope, { expected: verification.version })
  const withoutVerification = await call(undefined, service, undefined, headers)
  assert.equal(withoutVerification.jdeConnection, null)
  assert.equal(withoutVerification.executionTool, null)
  const restoredLegacy = await call(northAdmin, rejectedBase + '/restored' + northScope, { expected: rejected.version, version: rejected.version })
  assert.deepEqual(restoredLegacy.config.permissions, { mode: 'restricted', roles: [], users: [] })
  await call(northAdmin, base + '/archived' + northScope, { expected: 3 })
  assert.deepEqual((await call(undefined, service, undefined, headers)).orchestrations, [])
  assert.ok((await call(northAdmin, 'orchestrations' + northScope + '&status=archived')).items.some(item => item.id === first.id))
  assert.equal((await call(northAdmin, 'overview' + northScope)).executions.rate, null)
  const saved = await recordExecution(db, { companyId: north.id, orchestrationId: rejected.id, userId: record.id, version: 1, status: 'failed',
    startedAt: '2026-08-01T12:00:00Z', completedAt: '2026-08-01T12:00:01Z', request: { parameterCount: 2, authorization: 'sensitive' },
    response: { responseBytes: 30, payload: 'sensitive' }, errorCode: 'potentially sensitive text',
  })
  const execution = await call(northAdmin, 'executions/' + saved.id + northScope)
  assert.deepEqual(execution.request_details, { parameterCount: 2 })
  assert.deepEqual(execution.response_details, { responseBytes: 30 })
  assert.deepEqual(execution.error_details, { code: 'other' })
  assert.equal((await call(northAdmin, 'executions' + northScope + '&from=2026-08-01&to=2026-08-01&status=failed')).total, 1)
  const audit = (await call(northAdmin, 'audit' + northScope + '&size=100')).items
  assert.ok(audit.some(item => item.action === 'orchestration.restored'))
  assert.ok(audit.every(item => item.company_id === north.id))
  assert.doesNotMatch(JSON.stringify(audit), /north_execute|Confidential test instructions|Updated sample|jde\.example\.test|verify\.example\.test/)
  await call(superAdmin, 'companies/' + north.id, { name: 'North Company', active: false })
  await assert.rejects(call(undefined, service, undefined, headers), { status: 403 })
  await assert.rejects(call(northAdmin, 'context'), { status: 403 })
  await assert.rejects(requireWorkspaceAccess(db, northAdmin), { status: 403 })
  await assert.rejects(requireWorkspaceAccess(db, member), { status: 403 })
  await assert.rejects(requireWorkspaceAccess(db, session('Legacy')), { status: 403 })
  await call(superAdmin, 'accounts/' + record.id, { active: false })
  await assert.rejects(requireWorkspaceAccess(db, member), { status: 403 })
})

test('company registration gates chatbot enrollment and scopes restricted orchestrations to selected users', async t => {
  const db = await fixture(t)
  const platform = session('Platform')
  const administrator = session('CompanyAdmin')
  const allowed = session('Allowed')
  const colleague = session('Colleague')
  const guest = session('Guest')
  const outsider = session('Outsider')
  outsider.microsoftIdentity.tenantId = randomUUID()
  for (const identity of [allowed, colleague, outsider]) identity.microsoftIdentity.userType = 'Member'
  guest.microsoftIdentity.userType = 'Guest'
  const env = { NEXUS_SUPER_ADMINS: tenantId + ':' + platform.microsoftIdentity.objectId }
  const router = () => administration(db, { env, readBody: req => req.body, send: (_res, _status, data) => data })
  let handle = router()
  const call = (identity, endpoint, body, headers = {}) => handle({ headers, method: body ? 'POST' : 'GET', body }, {},
    new URL(endpoint.startsWith('/') ? endpoint : '/api/admin/' + endpoint, 'http://localhost'), identity)

  await assert.rejects(requireWorkspaceAccess(db, allowed), { status: 403 })
  const registration = { name: 'Company', slug: 'company', tenantId }
  await assert.rejects(call(platform, 'companies', registration), { status: 400 })
  await assert.rejects(call(platform, 'companies', { ...registration, administrator: { ...enrol(administrator), objectId: 'invalid' } }), { status: 400 })
  const company = await call(platform, 'companies', { ...registration, administrator: enrol(administrator) })
  assert.equal(company.chatbot_ready, true)
  const search = q => customerChatCompanies(db.query, new URLSearchParams({ q }))
  assert.deepEqual(await search('company'), [])
  await call(administrator, 'companies/' + company.id, { name: 'Company', customerChatEnabled: true })
  assert.deepEqual(await search('COMP'), [{ name: 'Company', slug: 'company' }])
  assert.deepEqual(await search('co%'), [])
  assert.deepEqual(await search(''), [])
  await call(administrator, 'companies/' + company.id, { name: 'Company', customerChatEnabled: false })
  assert.deepEqual(await search('company'), [])
  await call(administrator, 'companies/' + company.id, { name: 'Company', customerChatEnabled: true })
  await assert.rejects(call(platform, 'companies', { ...registration, slug: 'duplicate', administrator: enrol(administrator) }), { status: 409 })
  await assert.rejects(call(platform, 'companies/' + company.id, { name: 'Company', tenantId: outsider.microsoftIdentity.tenantId }), { status: 409 })
  await assert.rejects(requireWorkspaceAccess(db, outsider), { status: 403 })
  await assert.rejects(requireWorkspaceAccess(db, guest), { status: 403 })
  await requireWorkspaceAccess(db, allowed)
  await requireWorkspaceAccess(db, allowed)
  await requireWorkspaceAccess(db, colleague)
  const scope = '?company=' + company.id
  await assert.rejects(requireChatAuthentication(db, outsider), /company has not been registered/)
  await assert.rejects(requireChatAuthentication(db, allowed), /active authentication orchestration/)
  const authentication = await call(administrator, 'orchestrations' + scope, {
    ...draft, endpoint: 'IT_ORCH_VerifyCompanyUser', toolName: 'verify_company_user', operation: 'authentication',
    permissions: { mode: 'members' },
  })
  assert.deepEqual(await requireChatAuthentication(db, allowed), { companyId: company.id, orchestration: 'IT_ORCH_VerifyCompanyUser' })

  const partner = { partner: { provider: 'google', subject: 'verified-subject' }, chats: new Map() }
  await assert.rejects(requireChatAuthentication(db, partner), /Choose a company/)
  await assert.rejects(selectPartnerCompany(db, allowed, { slug: 'company' }, 'workspace'), { status: 401 })
  const anotherTenant = randomUUID()
  const otherAdmin = { ...administrator, microsoftIdentity: { tenantId: anotherTenant, objectId: randomUUID() } }
  const otherCompany = await call(platform, 'companies', {
    name: 'Other company', slug: 'other', tenantId: anotherTenant, administrator: enrol(otherAdmin),
  })
  await assert.rejects(selectPartnerCompany(db, partner, { slug: 'other' }, 'workspace'), { status: 403 })
  await selectPartnerCompany(db, partner, { slug: 'company', companyId: otherCompany.id }, 'first-workspace')
  assert.deepEqual(partner.agentCaller, { ...partner.partner, companyId: company.id })
  assert.deepEqual(await requireChatAuthentication(db, partner), { companyId: company.id, orchestration: 'IT_ORCH_VerifyCompanyUser' })
  await assert.rejects(call(partner, 'context'), { status: 401 })
  partner.jde = { name: 'Verified partner', companyScope: 'first-company' }
  partner.chats.set('existing', {})
  await call(otherAdmin, 'companies/' + otherCompany.id, { name: 'Other company', customerChatEnabled: true })
  await selectPartnerCompany(db, partner, { slug: 'other' }, 'second-workspace')
  assert.equal(partner.workspaceId, 'second-workspace')
  assert.equal(partner.agentCaller.companyId, otherCompany.id)
  assert.equal(partner.jde, undefined)
  assert.equal(partner.chats.size, 0)
  await assert.rejects(requireChatAuthentication(db, partner), /active authentication orchestration/)
  await call(otherAdmin, 'companies/' + otherCompany.id, { name: 'Other company', customerChatEnabled: false })
  await assert.rejects(requireChatAuthentication(db, partner), /unavailable for partner access/)
  await assert.rejects(call(administrator, 'users' + scope, enrol(outsider)), { status: 403 })
  await call(administrator, 'users' + scope, enrol(guest))
  await requireWorkspaceAccess(db, guest)
  const directory = await call(administrator, 'users' + scope)
  const allowedRecord = directory.items.find(item => item.object_id === allowed.microsoftIdentity.objectId)
  const colleagueRecord = directory.items.find(item => item.object_id === colleague.microsoftIdentity.objectId)
  const adminRecord = directory.items.find(item => item.object_id === administrator.microsoftIdentity.objectId)
  assert.equal(allowedRecord.role, 'user')
  assert.equal(adminRecord.role, 'company_admin')
  await assert.rejects(call(allowed, 'context'), { status: 403 })

  const tool = await call(administrator, 'orchestrations' + scope, {
    ...draft, permissions: { mode: 'restricted', roles: [], users: [allowedRecord.id] },
  })
  const token = randomBytes(32).toString('base64url')
  env.NEXUS_CONFIGURATION_TOKENS = JSON.stringify({ [company.id]: token })
  handle = router()
  const service = '/api/configuration/' + company.id + '?user='
  const headers = { authorization: 'Bearer ' + token }
  assert.deepEqual((await call(undefined, service + allowedRecord.id, undefined, headers)).orchestrations.map(item => item.id), [tool.id])
  assert.deepEqual((await call(undefined, service + colleagueRecord.id, undefined, headers)).orchestrations, [])
  await call(administrator, 'orchestrations/' + authentication.id + '/deactivated' + scope, { expected: authentication.version })
  await assert.rejects(requireChatAuthentication(db, allowed), /active authentication orchestration/)
  await call(administrator, 'users/' + allowedRecord.id + scope, { role: 'user', active: false })
  await assert.rejects(requireWorkspaceAccess(db, allowed), { status: 403 })
  await call(platform, 'users/' + adminRecord.id + scope, { role: 'company_admin', active: false })
  assert.deepEqual(await search('company'), [])
  await assert.rejects(requireWorkspaceAccess(db, colleague), { status: 403 })
  await assert.rejects(call(undefined, service + colleagueRecord.id, undefined, headers), { status: 403 })
})
