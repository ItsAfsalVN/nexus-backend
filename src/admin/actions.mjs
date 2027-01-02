import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { activeCompanyAdmin, activeVerificationOrchestration, first, scope } from './access.mjs'
import { boolean, bounded, choice, decoded, endpointPattern, fail, inputParameterCount, json, object, own, readOrchestrationConfig, roles, slugPattern, string, uuidPattern } from './config.mjs'
import { credentialLifetime, decryptOnboardingCredentials, encryptOnboardingCredentials } from './onboarding-credentials.mjs'

const connectorStatuses = ['not_configured', 'pending', 'configured']
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const logoPattern = /^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]+={0,2}$/i
export const uuid = (value, name = 'ID') => string(value, name, 36, true, uuidPattern).toLowerCase()
export const platformOnly = actor => { if (!actor.superAdmin) fail('Platform administrator access is required.', 403) }
export const notFound = message => fail(message, 404)

async function audit(query, actor, company, action, entityType, entityId, summary, changes = {}) {
  await query(`INSERT INTO audit_logs (id, company_id, actor_id, action, entity_type, entity_id, summary, changes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [randomUUID(), company, actor.id, action, entityType, entityId, summary, json(changes)])
}

function tenantWrite(db, actor, company, work) {
  return db.transaction(async query => {
    if (!(await first(query, 'SELECT id FROM companies WHERE id = ? FOR UPDATE', [company]))) notFound('Company not found.')
    if (!(await first(query, 'SELECT id FROM users WHERE id = ? AND active = 1 FOR UPDATE', [actor.id]))) fail('Your account is inactive.', 403)
    await scope(query, actor, company, true)
    return work(query)
  })
}

export async function companyDetails(query, actor, id) {
  const info = await first(query, `SELECT c.*, t.tenant_id FROM companies c
    LEFT JOIN company_tenants t ON t.company_id = c.id WHERE c.id = ?`, [id])
  if (!info) notFound('Company not found.')
  const mapping = actor.superAdmin ? await first(query, 'SELECT tool, status, jde_connection FROM connector_mappings WHERE company_id = ?', [id]) : undefined
  const onboarding = actor.superAdmin ? await first(query, `SELECT r.requested_at, r.submitted_at, r.approved_at, r.orchestrator_url,
    r.credential_vault_url, u.display_name, u.email, c.revision AS credential_revision, c.expires_at AS credential_expires_at
    FROM company_onboarding_requests r JOIN users u ON u.id = r.requester_id
    LEFT JOIN company_onboarding_credentials c ON c.company_id = r.company_id AND c.expires_at > CURRENT_TIMESTAMP(3)
    WHERE r.company_id = ?`, [id]) : undefined
  const chatbotReady = !!(info.active && info.tenant_id && await activeCompanyAdmin(query, id, info.tenant_id))
  return { ...info, settings: decoded(info.settings), chatbot_ready: chatbotReady, onboarding,
    mapping: mapping && { tool: mapping.tool, status: mapping.status, jdeConnection: decoded(mapping.jde_connection) } }
}

async function registerTenant(query, company, tenant) {
  if (await first(query, 'SELECT company_id FROM company_tenants WHERE tenant_id = ?', [tenant])) {
    fail('This Entra tenant is already registered to a company.', 409)
  }
  await query('INSERT INTO company_tenants (company_id, tenant_id) VALUES (?, ?)', [company, tenant])
}

function companyFields(body, previous = {}) {
  return {
    name: string(body.name, 'company name', 160),
    description: string(body.description, 'company description', 8000, false),
    logo: string(body.logo, 'logo image', 270_000, false, body.logo ? logoPattern : undefined),
    instructions: string(body.instructions, 'company business instructions', 16000, false),
    customer_chat_enabled: own(body, 'customerChatEnabled')
      ? boolean(body.customerChatEnabled, 'Customer chat access') : !!previous.customer_chat_enabled,
    settings: own(body, 'settings') ? bounded(object(body.settings, 'Company preferences'), 'Company preferences') : previous.settings ?? {},
  }
}

function insertCompany(query, id, slug, info, active) {
  return query('INSERT INTO companies (id, slug, name, description, logo, instructions, active, customer_chat_enabled, settings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, slug, info.name, info.description, info.logo, info.instructions, active, info.customer_chat_enabled, json(info.settings)])
}

export async function companyOnboarding(db, session) {
  const tenant = session?.microsoftIdentity?.tenantId
  if (!db || !tenant) return
  const registered = await first(db.query, `SELECT r.company_id AS request_id, r.submitted_at, r.approved_at, u.object_id, u.active
    FROM company_tenants t LEFT JOIN company_onboarding_requests r ON r.company_id = t.company_id
    LEFT JOIN users u ON u.id = r.requester_id WHERE t.tenant_id = ?`, [tenant])
  if (registered) {
    if (!registered.request_id || registered.approved_at) return
    const requester = registered.active && registered.object_id === session.microsoftIdentity.objectId.toLowerCase()
    if (registered.submitted_at) return requester ? 'pending' : 'awaitingApproval'
    return requester ? 'connection' : 'awaitingConnection'
  }
  return session.companyClaimExpires > Date.now() ? 'register' : 'requiresAdmin'
}

export async function onboardCompany(db, session, body) {
  const identity = session?.microsoftIdentity
  if (!identity) fail('Sign in through Company sign-in to add your company.', 401)
  if (!db) fail('Company registration is temporarily unavailable.', 503)
  if (!(session.companyClaimExpires > Date.now())) fail('Sign in again as an Entra Global Administrator to add your company.', 403)
  const tenant = uuid(identity.tenantId, 'Entra tenant ID')
  const objectId = uuid(identity.objectId, 'Entra object ID')
  const info = companyFields({ name: body?.name })
  const slug = string(body?.slug, 'company slug', 100, true, slugPattern)
  const id = randomUUID()
  const email = (session.profile?.email || '').slice(0, 254)
  const name = (session.profile?.name || 'Company administrator').slice(0, 160)
  try {
    return await db.transaction(async query => {
      // The unique tenant mapping rolls back the company and membership on concurrent claims.
      await insertCompany(query, id, slug, info, false)
      await registerTenant(query, id, tenant)
      const account = await first(query, 'SELECT id, active FROM users WHERE tenant_id = ? AND object_id = ? FOR UPDATE', [tenant, objectId])
      if (account && !account.active) fail('Your Nexus account is inactive.', 403)
      const user = account?.id ?? randomUUID()
      if (!account) await query('INSERT INTO users (id, tenant_id, object_id, email, display_name, active) VALUES (?, ?, ?, ?, ?, 1)',
        [user, tenant, objectId, email, name])
      await query(`INSERT INTO memberships (company_id, user_id, role, active, email, display_name, jde_identity)
        VALUES (?, ?, 'company_admin', 1, ?, ?, '{}')`, [id, user, email, name])
      await query('INSERT INTO company_onboarding_requests (company_id, requester_id) VALUES (?, ?)', [id, user])
      await audit(query, { id: user }, id, 'company.onboarding_started', 'company', id, 'Registered a company and appointed its first administrator pending approval.', { tenantId: tenant })
      return { id, name: info.name, slug }
    })
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY' || error.code === 'ER_LOCK_DEADLOCK' || error.code === 'ER_LOCK_WAIT_TIMEOUT') {
      if (await first(db.query, 'SELECT company_id FROM company_tenants WHERE tenant_id = ?', [tenant])) {
        fail('This Entra tenant is already registered. Reload to open its workspace.', 409)
      }
      if (await first(db.query, 'SELECT id FROM companies WHERE slug = ?', [slug])) fail('That company slug is in use. Choose another.', 409)
      fail('Company registration is busy. Try again shortly.', 409)
    }
    throw error
  }
}

export async function submitCompanyOnboarding(db, session, body, credentialKey) {
  if (!session?.microsoftIdentity) fail('Sign in through Company sign-in to submit the connection details.', 401)
  if (!db) fail('Company registration is temporarily unavailable.', 503)
  const { tenantId, objectId } = session.microsoftIdentity
  const orchestrator = jdeBaseUrl(body?.orchestratorUrl, 'Orchestrator base URL')
  const credentials = body?.credentials
  if (credentials !== undefined) {
    if (!credentialKey) fail('Secure credential handoff is unavailable. Contact the Nexus super admin.', 503)
    if (typeof credentials?.username !== 'string' || !credentials.username.trim() || credentials.username.length > 254 ||
        typeof credentials.password !== 'string' || !credentials.password || credentials.password.length > 1024) {
      fail('Enter a valid JDE username and password.')
    }
  }
  await db.transaction(async query => {
    const tenant = await first(query, 'SELECT company_id FROM company_tenants WHERE tenant_id = ?', [tenantId.toLowerCase()])
    if (!tenant) fail('Register your company first.', 403)
    const company = tenant.company_id
    await first(query, 'SELECT id FROM companies WHERE id = ? FOR UPDATE', [company])
    const request = await first(query, `SELECT r.requester_id, r.submitted_at, r.approved_at, u.active, m.role, m.active AS membership_active
      FROM company_onboarding_requests r JOIN users u ON u.id = r.requester_id
      JOIN memberships m ON m.company_id = r.company_id AND m.user_id = u.id
      WHERE r.company_id = ? AND u.tenant_id = ? AND u.object_id = ?`, [company, tenantId.toLowerCase(), objectId.toLowerCase()])
    if (!request?.active || request.role !== 'company_admin' || !request.membership_active) {
      fail('The company administrator who registered the tenant must submit the connection details.', 403)
    }
    if (request.approved_at) fail('This company has already been approved.', 409)
    const actor = { id: request.requester_id }
    if (!request.submitted_at) {
      if (!orchestrator) fail('Enter the Orchestrator base URL.')
      await query(`UPDATE company_onboarding_requests SET orchestrator_url = ?,
        submitted_at = CURRENT_TIMESTAMP(3) WHERE company_id = ?`, [orchestrator, company])
      await audit(query, actor, company, 'company.onboarding_submitted', 'company', company, 'Submitted the company connection details for approval.')
    }
    if (credentials) {
      const revision = randomUUID()
      const encrypted = encryptOnboardingCredentials(credentialKey, company, revision, { username: credentials.username, password: credentials.password })
      await query('DELETE FROM company_onboarding_credentials WHERE company_id = ?', [company])
      await query('INSERT INTO company_onboarding_credentials (company_id, revision, encrypted_credentials, expires_at) VALUES (?, ?, ?, ?)',
        [company, revision, encrypted, new Date(Date.now() + credentialLifetime)])
      await audit(query, actor, company, 'company.onboarding_credentials_shared', 'company', company, 'Shared encrypted JDE connection credentials for approval.')
    }
  })
}

export function revealCompanyCredentials(db, actor, company, session, credentialKey) {
  platformOnly(actor)
  if (!credentialKey) fail('Secure credential handoff is unavailable.', 503)
  if (!(session?.signedInAt > Date.now() - 15 * 60_000)) fail('Sign in again to view the JDE credentials.', 428)
  return tenantWrite(db, actor, company, async query => {
    const row = await first(query, `SELECT c.revision, c.encrypted_credentials FROM company_onboarding_credentials c
      JOIN company_onboarding_requests r ON r.company_id = c.company_id
      WHERE c.company_id = ? AND r.approved_at IS NULL AND c.expires_at > CURRENT_TIMESTAMP(3)`, [company])
    if (!row) notFound('The shared credentials are unavailable or expired. Ask the company administrator to resubmit them.')
    let credentials
    try { credentials = decryptOnboardingCredentials(credentialKey, company, row.revision, row.encrypted_credentials) }
    catch { fail('Could not open the shared credentials. Ask the company administrator to resubmit them.', 503) }
    await audit(query, actor, company, 'company.onboarding_credentials_viewed', 'company', company, 'Viewed the JDE connection credentials.')
    return credentials
  })
}

export function approveCompany(db, actor, company, body) {
  platformOnly(actor)
  if (body?.connectorReady !== true) fail('Confirm that you copied the company’s connector and created and tested its connection.')
  return tenantWrite(db, actor, company, async query => {
    const request = await first(query, 'SELECT requester_id, submitted_at, approved_at FROM company_onboarding_requests WHERE company_id = ?', [company])
    if (!request) notFound('Company onboarding request not found.')
    if (request.approved_at) return companyDetails(query, actor, company)
    if (!request.submitted_at) fail('The company administrator must submit the connection details first.', 409)
    const shared = await first(query, `SELECT revision FROM company_onboarding_credentials
      WHERE company_id = ? AND expires_at > CURRENT_TIMESTAMP(3)`, [company])
    if (shared && shared.revision !== body.credentialRevision) fail('The shared credentials changed. Reload and confirm the connection before approval.', 409)
    const tenant = await first(query, 'SELECT tenant_id FROM company_tenants WHERE company_id = ?', [company])
    if (!tenant || !await activeCompanyAdmin(query, company, tenant.tenant_id)) fail('The company needs an active administrator.', 409)
    const mapping = await first(query, "SELECT tool, jde_connection FROM connector_mappings WHERE company_id = ? AND status = 'configured'", [company])
    const connection = decoded(mapping?.jde_connection)
    if (!mapping?.tool || !connection?.baseUrl || !await activeVerificationOrchestration(query, company, connection.verificationOrchestration)) {
      fail('Save a configured connector and Orchestrator base URL, and enable the company’s verification orchestration before approval.', 409)
    }
    await query(`UPDATE company_onboarding_requests SET approved_by = ?, approved_at = CURRENT_TIMESTAMP(3),
      credential_vault_url = NULL WHERE company_id = ?`, [actor.id, company])
    await query('DELETE FROM company_onboarding_credentials WHERE company_id = ?', [company])
    await query('UPDATE companies SET active = 1, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [company])
    await audit(query, actor, company, 'company.onboarding_approved', 'company', company, 'Approved the company after verifying its connector and connection.', { requesterId: request.requester_id })
    return companyDetails(query, actor, company)
  })
}

export function createCompany(db, actor, body, policy) {
  platformOnly(actor)
  const info = companyFields(body)
  const id = randomUUID()
  const slug = string(body.slug, 'company slug', 100, true, slugPattern)
  const active = boolean(body.active ?? true, 'Company status')
  const tenant = own(body, 'tenantId') ? uuid(body.tenantId, 'Entra tenant ID') : undefined
  const administrator = own(body, 'administrator') ? object(body.administrator, 'Company administrator') : undefined
  if (tenant && !administrator) fail('Appoint a company administrator when registering an Entra tenant.')
  if (administrator && !tenant) fail('Enter the company Entra tenant ID.')
  return db.transaction(async query => {
    await insertCompany(query, id, slug, info, active)
    await audit(query, actor, id, 'company.created', 'company', id, 'Created a company.', { active, customerChatEnabled: info.customer_chat_enabled })
    if (tenant && administrator) {
      await registerTenant(query, id, tenant)
      await writeMembership(query, actor, id, { ...administrator, tenantId: tenant, role: 'company_admin', active: true }, policy)
    }
    return companyDetails(query, actor, id)
  })
}

export function updateCompany(db, actor, company, body) {
  return tenantWrite(db, actor, company, async query => {
    if (!actor.superAdmin && (own(body, 'slug') || own(body, 'active') || own(body, 'mapping') || own(body, 'tenantId'))) fail('Platform administrator access is required for those fields.', 403)
    const previous = await companyDetails(query, actor, company)
    const info = companyFields(body, previous)
    const slug = own(body, 'slug') ? string(body.slug, 'company slug', 100, true, slugPattern) : previous.slug
    const active = own(body, 'active') ? boolean(body.active, 'Company status') : !!previous.active
    if (active && previous.onboarding && !previous.onboarding.approved_at) fail('Approve the company onboarding request before activating it.', 409)
    if (own(body, 'tenantId')) {
      const tenant = uuid(body.tenantId, 'Entra tenant ID')
      if (previous.tenant_id && previous.tenant_id !== tenant) fail('This company already has a registered Entra tenant.', 409)
      if (!previous.tenant_id) {
        await registerTenant(query, company, tenant)
        await audit(query, actor, company, 'company.tenant_registered', 'company', company, 'Registered the company Entra tenant.')
      }
    }
    const fields = Object.keys(info).filter(key => !isDeepStrictEqual(info[key],
      key === 'customer_chat_enabled' ? !!previous[key] : previous[key]))
    if (slug !== previous.slug) fields.push('slug')
    if (fields.length || active !== !!previous.active) {
      await query(`UPDATE companies SET slug = ?, name = ?, description = ?, logo = ?, instructions = ?, active = ?, customer_chat_enabled = ?, settings = ?,
        updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?`, [slug, info.name, info.description, info.logo, info.instructions, active, info.customer_chat_enabled, json(info.settings), company])
      if (fields.length) await audit(query, actor, company, 'company.updated', 'company', company, 'Updated company settings.', { fields })
      if (active !== !!previous.active) await audit(query, actor, company, active ? 'company.activated' : 'company.deactivated', 'company', company,
        active ? 'Activated a company.' : 'Deactivated a company.', { previous: !!previous.active, current: active })
    }
    return companyDetails(query, actor, company)
  })
}

function jdeBaseUrl(value, label) {
  const raw = string(value, label, 2048, false)
  if (!raw) return ''
  const url = URL.parse(raw)
  if (!/^https?:\/\//i.test(raw) || !url?.hostname || url.username || url.password || raw.includes('?') || raw.includes('#')) {
    fail(`${label} must be an HTTP or HTTPS URL without credentials, a query, or a fragment.`)
  }
  return url.href.replace(/\/+$/, '')
}

function companyJdeConnection(value) {
  object(value, 'JDE connection')
  const baseUrl = jdeBaseUrl(value.baseUrl, 'JDE base URL')
  const verificationBaseUrl = jdeBaseUrl(value.verificationBaseUrl, 'JDE verification base URL')
  const verificationOrchestration = string(value.verificationOrchestration, 'JDE verification orchestration', 160, false)
  if (verificationOrchestration && !endpointPattern.test(verificationOrchestration)) fail('Enter a valid JDE verification orchestration name.')
  return baseUrl || verificationBaseUrl || verificationOrchestration
    ? { baseUrl, verificationBaseUrl, verificationOrchestration }
    : null
}

export function saveMapping(db, actor, company, body) {
  platformOnly(actor)
  const status = choice(body.status, connectorStatuses, 'mapping status')
  const tool = string(body.tool, 'connector tool identifier', 160, status === 'configured', body.tool ? /^[\w.-]+$/ : undefined)
  return tenantWrite(db, actor, company, async query => {
    const previous = await first(query, 'SELECT tool, status, jde_connection FROM connector_mappings WHERE company_id = ?', [company])
    const previousConnection = decoded(previous?.jde_connection) ?? null
    const jdeConnection = own(body, 'jdeConnection') ? companyJdeConnection(body.jdeConnection) : previousConnection
    if (status === 'configured' && jdeConnection && !await activeVerificationOrchestration(query, company, jdeConnection.verificationOrchestration)) {
      fail('Register and enable the verification orchestration for this company before marking the JDE connection configured.')
    }
    const storedConnection = jdeConnection ? json(jdeConnection) : null
    if (previous) await query('UPDATE connector_mappings SET tool = ?, status = ?, jde_connection = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE company_id = ?', [tool || null, status, storedConnection, company])
    else await query('INSERT INTO connector_mappings (company_id, tool, status, jde_connection) VALUES (?, ?, ?, ?)', [company, tool || null, status, storedConnection])
    const identifierChanged = tool !== (previous?.tool ?? '')
    const connectionChanged = !isDeepStrictEqual(previousConnection, jdeConnection)
    if (!previous || identifierChanged || connectionChanged || status !== previous.status) await audit(query, actor, company, 'company.mapping_updated',
      'company', company, 'Updated execution connector mapping.', { previousStatus: previous?.status ?? null, status, identifierChanged, connectionChanged })
    return { tool, status, jdeConnection }
  })
}

export async function membership(query, company, user, policy) {
  const row = await first(query, `SELECT u.id, m.email, m.display_name, u.tenant_id, u.object_id, u.active AS account_active,
    m.company_id, m.role, m.active, m.updated_at FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.company_id = ? AND m.user_id = ?`, [company, user])
  if (!row) notFound('Membership not found.')
  return { ...row, platform_admin: policy.platformRole(row) }
}

export function saveMembership(db, actor, company, body, policy, userId) {
  return tenantWrite(db, actor, company, query => writeMembership(query, actor, company, body, policy, userId))
}

async function writeMembership(query, actor, company, body, policy, userId) {
  const role = choice(body.role, roles, 'application role')
  if (!actor.superAdmin && role !== 'user') fail('Only a platform administrator can appoint company administrators.', 403)
  const active = boolean(body.active ?? true, 'Membership status')
  const email = userId ? undefined : string(body.email, 'email', 254, true, emailPattern)
  const name = userId ? undefined : string(body.displayName, 'display name', 160)
  let user
  if (userId) {
    user = await first(query, `SELECT u.* FROM users u JOIN memberships m ON m.user_id = u.id WHERE m.company_id = ? AND u.id = ?`, [company, userId])
    if (!user) notFound('Membership not found.')
  } else {
    const keys = [uuid(body.tenantId, 'Entra tenant ID'), uuid(body.objectId, 'Entra object ID')]
    user = await first(query, 'SELECT * FROM users WHERE tenant_id = ? AND object_id = ?', keys)
    if (!user) {
      user = { id: randomUUID(), tenant_id: keys[0], object_id: keys[1] }
      await query('INSERT INTO users (id, tenant_id, object_id, email, display_name, active) VALUES (?, ?, ?, ?, ?, 1)',
        [user.id, ...keys, email, name])
    }
  }
  const tenant = await first(query, 'SELECT tenant_id FROM company_tenants WHERE company_id = ?', [company])
  if (tenant && user.tenant_id !== tenant.tenant_id && (!userId || active)) fail('Use an account in the company’s registered Entra tenant.', 403)
  if (!actor.superAdmin && policy.platformRole(user)) fail('Only a platform administrator can modify this membership.', 403)
  const previous = await first(query, 'SELECT role, active FROM memberships WHERE company_id = ? AND user_id = ?', [company, user.id])
  if (previous && !userId) fail('This company already has a membership for that account.', 409)
  if (!actor.superAdmin && previous?.role === 'company_admin') fail('Only a platform administrator can modify a company administrator.', 403)
  if (previous) await query('UPDATE memberships SET role = ?, active = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE company_id = ? AND user_id = ?', [role, active, company, user.id])
  else await query('INSERT INTO memberships (company_id, user_id, role, active, email, display_name, jde_identity) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [company, user.id, role, active, email, name, '{}'])
  if (!previous || role !== previous.role || active !== !!previous.active) {
    await audit(query, actor, company, previous ? 'membership.updated' : 'membership.created', 'user', user.id, 'Saved a company membership.', {
      previousRole: previous?.role ?? null, role, previousActive: previous ? !!previous.active : null, active,
    })
  }
  return membership(query, company, user.id, policy)
}

export function setAccountStatus(db, actor, id, body, policy) {
  platformOnly(actor)
  const active = boolean(body.active, 'Account status')
  return db.transaction(async query => {
    const user = await first(query, 'SELECT * FROM users WHERE id = ? FOR UPDATE', [id])
    if (!user) notFound('User not found.')
    if (!active && policy.platformRole(user)) fail('Remove the account from the platform administrator configuration first.', 409)
    if (active !== !!user.active) {
      await query('UPDATE users SET active = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [active, id])
      await audit(query, actor, null, 'user.account_status_updated', 'user', id, 'Updated platform account status.', { previous: !!user.active, current: active })
    }
    return { id, active }
  })
}

async function knownPermissions(query, company, config) {
  const { users } = config.permissions
  if (!users.length) return
  const values = await query('SELECT user_id FROM memberships WHERE company_id = ? AND user_id IN (' + users.map(() => '?').join(',') + ')', [company, ...users])
  if (values.length !== users.length) fail('Select user IDs belonging to this company.')
}

export async function orchestrationDetails(query, company, id) {
  const row = await first(query, `SELECT o.*, v.config FROM orchestrations o JOIN orchestration_versions v ON v.company_id = o.company_id
    AND v.orchestration_id = o.id AND v.version = o.version WHERE o.company_id = ? AND o.id = ?`, [company, id])
  if (!row) notFound('Orchestration not found.')
  return { ...row, config: readOrchestrationConfig(row.config) }
}

export async function orchestrationVersion(query, company, id, version) {
  const row = await first(query, 'SELECT version, config, actor_id, created_at FROM orchestration_versions WHERE company_id = ? AND orchestration_id = ? AND version = ?', [company, id, version])
  if (!row) notFound('Configuration version not found.')
  return { ...row, config: readOrchestrationConfig(row.config) }
}

export function saveOrchestration(db, actor, company, { id, expected, config, action = 'saved', restoreVersion }) {
  return tenantWrite(db, actor, company, async query => {
    const previous = id ? await orchestrationDetails(query, company, id) : undefined
    if (previous && expected !== previous.version) fail('Someone changed this configuration. Reload it before saving.', 409)
    if (previous?.archived && action !== 'restored') fail('Restore a configuration version to edit this archived orchestration.', 409)
    if (action === 'restored') config = (await orchestrationVersion(query, company, id, restoreVersion)).config
    if (action === 'archived') config = { ...previous.config, active: false }
    if (action === 'activated' || action === 'deactivated') config = { ...previous.config, active: action === 'activated' }
    await knownPermissions(query, company, config)
    const inputCount = inputParameterCount(config.inputSchema)
    const fields = Object.keys({ ...previous?.config, ...config }).filter(key => !isDeepStrictEqual(previous?.config[key], config[key]))
    if (previous && !fields.length && !['restored', 'archived'].includes(action)) return previous
    const version = (previous?.version ?? 0) + 1
    const key = id ?? randomUUID()
    const archived = action === 'archived'
    const data = [config.toolName, config.displayName, config.endpoint, config.category, config.operation, config.active, archived, version, inputCount]
    if (previous) await query(`UPDATE orchestrations SET tool_name = ?, display_name = ?, endpoint = ?, category = ?, operation = ?, active = ?,
      archived = ?, version = ?, input_count = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE company_id = ? AND id = ?`, [...data, company, key])
    else await query(`INSERT INTO orchestrations (tool_name, display_name, endpoint, category, operation, active, archived, version, input_count,
      company_id, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...data, company, key])
    await query(`INSERT INTO orchestration_versions (company_id, orchestration_id, version, config, actor_id) VALUES (?, ?, ?, ?, ?)`,
      [company, key, version, json(config), actor.id])
    const event = previous ? action : action === 'duplicated' ? action : 'registered'
    const labels = { saved: 'Updated', registered: 'Registered', duplicated: 'Duplicated', activated: 'Activated', deactivated: 'Deactivated', archived: 'Archived', restored: 'Restored' }
    await audit(query, actor, company, 'orchestration.' + event, 'orchestration', key, labels[event] + ' an orchestration configuration.', {
      fields, previousVersion: previous?.version ?? null, version, active: config.active, ...(restoreVersion && { restoredFrom: restoreVersion }),
    })
    return orchestrationDetails(query, company, key)
  })
}

export function platformSettings(db, actor, body) {
  platformOnly(actor)
  const settings = {
    name: string(body.name, 'platform name', 160),
    supportEmail: string(body.supportEmail, 'support email', 254, false, body.supportEmail ? emailPattern : undefined),
    instructions: string(body.instructions, 'platform instructions', 8000, false),
  }
  return db.transaction(async query => {
    const previous = await first(query, 'SELECT settings FROM platform_settings WHERE id = 1 FOR UPDATE')
    if (previous) await query('UPDATE platform_settings SET settings = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = 1', [json(settings)])
    else await query('INSERT INTO platform_settings (id, settings) VALUES (1, ?)', [json(settings)])
    if (!isDeepStrictEqual(settings, decoded(previous?.settings))) await audit(query, actor, null, 'platform.settings_updated', 'platform', 'platform', 'Updated platform settings.')
    return settings
  })
}
