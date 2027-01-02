import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { decoded, defaultVerificationOrchestration, fail, slugPattern, string, uuidPattern } from './config.mjs'

const hash = value => createHash('sha256').update(value).digest()
export const first = async (query, sql, args = []) => (await query(sql, args))[0]

export const partnerCompanyEligible = `c.active = 1 AND c.customer_chat_enabled = 1 AND EXISTS (
  SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
  WHERE m.company_id = c.id AND m.role = 'company_admin' AND m.active = 1 AND u.active = 1 AND u.tenant_id = t.tenant_id
)`

async function partnerCompany(db, condition, value) {
  if (!db) fail('Company selection is temporarily unavailable.', 503)
  const company = await first(db.query, `SELECT c.id, c.name, c.slug FROM companies c
    JOIN company_tenants t ON t.company_id = c.id WHERE ${condition} AND ${partnerCompanyEligible}`, [value])
  if (!company) fail('This company is unavailable for partner access. Choose a participating company.', 403)
  return company
}

export async function selectPartnerCompany(db, session, body, workspaceId) {
  if (!session?.partner) fail('Sign in as a vendor or customer to select a company.', 401)
  const slug = string(body?.slug, 'company slug', 100, true, slugPattern)
  const company = await partnerCompany(db, 'c.slug = ?', slug)
  if (session.company?.id !== company.id) {
    session.chats.clear()
    delete session.jde
    delete session.jdeAuthentication
    delete session.jdeControl
    delete session.orderContexts
    session.workspaceId = workspaceId
  }
  session.company = company
  session.agentCaller = { ...session.partner, companyId: company.id }
  return company
}

export async function activeVerificationOrchestration(query, company, endpoint) {
  const candidates = await query(`SELECT DISTINCT endpoint FROM orchestrations WHERE company_id = ?
    AND active = 1 AND archived = 0 AND (operation = 'authentication' OR LOWER(endpoint) = LOWER(?))
    ${endpoint ? 'AND LOWER(endpoint) = LOWER(?)' : ''} ORDER BY endpoint`,
  endpoint ? [company, defaultVerificationOrchestration, endpoint] : [company, defaultVerificationOrchestration])
  if (candidates.length === 1) return candidates[0]
  return candidates.find(candidate => candidate.endpoint.toLowerCase() === defaultVerificationOrchestration.toLowerCase())
}

export async function requireChatAuthentication(db, session) {
  if (session?.partner && !session.company) fail('Choose a company before verifying your JDE account.', 403)
  const company = session?.partner
    ? (await partnerCompany(db, 'c.id = ?', session.company.id)).id
    : await requireWorkspaceAccess(db, session)
  const mapping = await first(db.query, "SELECT jde_connection FROM connector_mappings WHERE company_id = ? AND status = 'configured'", [company])
  const connection = decoded(mapping?.jde_connection)
  const orchestration = await activeVerificationOrchestration(db.query, company, connection?.verificationOrchestration)
  if (!orchestration) fail('Your company needs an active authentication orchestration. Ask your company administrator to configure it.', 403)
  const baseUrl = connection?.verificationBaseUrl || connection?.baseUrl
  return { companyId: company, orchestration: orchestration.endpoint, ...(baseUrl ? { baseUrl } : {}) }
}

export function accessPolicy(env = process.env) {
  const superAdmins = new Set((env.NEXUS_SUPER_ADMINS ?? '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean))
  for (const identity of superAdmins) {
    const parts = identity.split(':')
    if (parts.length !== 2 || parts.some(part => !uuidPattern.test(part))) throw new Error('NEXUS_SUPER_ADMINS must contain Entra tenant:object ID pairs.')
  }
  const serviceTokens = new Map()
  const hashes = new Set()
  const entries = JSON.parse(env.NEXUS_CONFIGURATION_TOKENS || '{}')
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('NEXUS_CONFIGURATION_TOKENS must be a JSON object.')
  for (const [company, token] of Object.entries(entries)) {
    if (!uuidPattern.test(company) || typeof token !== 'string' || !/^[\w-]{43,128}$/.test(token) || hashes.has(token)) {
      throw new Error('Configure a unique random base64url service token for each company ID.')
    }
    hashes.add(token)
    serviceTokens.set(company.toLowerCase(), hash(token))
  }
  const platformRole = user => superAdmins.has(user.tenant_id + ':' + user.object_id)
  return {
    platformRole,
    identities: [...superAdmins].map(identity => identity.split(':')),
    authenticateService(company, authorization) {
      const token = /^Bearer ([\w-]{43,128})$/.exec(authorization ?? '')?.[1]
      if (!token) fail('A service credential is required.', 401)
      const expected = serviceTokens.get(company)
      if (!expected || !timingSafeEqual(hash(token), expected)) fail('The service cannot access this company.', 403)
    },
    async actor(db, session) {
      const identity = session?.microsoftIdentity
      if (!identity || !uuidPattern.test(identity.tenantId) || !uuidPattern.test(identity.objectId)) fail('Sign in with Microsoft to continue.', 401)
      if (!db) fail('Administration database is unavailable.', 503)
      const keys = [identity.tenantId.toLowerCase(), identity.objectId.toLowerCase()]
      let user = await first(db.query, 'SELECT * FROM users WHERE tenant_id = ? AND object_id = ?', keys)
      const superAdmin = superAdmins.has(keys.join(':'))
      if (!user && superAdmin) {
        try {
          await db.query('INSERT INTO users (id, tenant_id, object_id, email, display_name, active) VALUES (?, ?, ?, ?, ?, 1)',
            [randomUUID(), ...keys, (session.profile?.email ?? '').slice(0, 254), (session.profile?.name ?? 'Nexus administrator').slice(0, 160)])
        } catch (error) {
          if (error.code !== 'ER_DUP_ENTRY') throw error
        }
        user = await first(db.query, 'SELECT * FROM users WHERE tenant_id = ? AND object_id = ?', keys)
      }
      if (!user?.active) fail('Your account has no administrative access.', 403)
      return { id: user.id, superAdmin, name: user.display_name }
    },
  }
}

export async function adminCompanies(query, actor) {
  if (actor.superAdmin) return query('SELECT id, slug, name, active FROM companies ORDER BY name, id')
  return query(`SELECT c.id, c.slug, c.name, c.active FROM companies c JOIN memberships m ON m.company_id = c.id
    JOIN users u ON u.id = m.user_id LEFT JOIN company_tenants t ON t.company_id = c.id
    WHERE m.user_id = ? AND m.role = 'company_admin' AND m.active = 1 AND c.active = 1
      AND (t.tenant_id IS NULL OR t.tenant_id = u.tenant_id) ORDER BY c.name, c.id`, [actor.id])
}

export async function scope(query, actor, company, required = false) {
  if (actor.superAdmin) {
    if (!company && !required) return null
    if (!company) fail('Select a company.')
    if (!(await first(query, 'SELECT id FROM companies WHERE id = ?', [company]))) fail('Company not found.', 404)
    return company
  }
  const companies = await adminCompanies(query, actor)
  if (!companies.length) fail('Your account has no administrative access.', 403)
  if (!company && companies.length === 1) return companies[0].id
  if (!company) fail('Select one of your assigned companies.')
  if (!companies.some(item => item.id === company)) fail('Your account cannot administer this company.', 403)
  return company
}

export function activeCompanyAdmin(query, company, tenant) {
  return first(query, `SELECT u.id FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.company_id = ? AND m.role = 'company_admin' AND m.active = 1 AND u.active = 1 AND u.tenant_id = ? LIMIT 1`,
  [company, tenant])
}

export async function requireWorkspaceAccess(db, session) {
  const identity = session?.microsoftIdentity
  if (!identity || !uuidPattern.test(identity.tenantId) || !uuidPattern.test(identity.objectId)) fail('Sign in with Microsoft to continue.', 401)
  if (!db) fail('Company onboarding is unavailable. Contact your Nexus administrator.', 503)
  const tenant = identity.tenantId.toLowerCase()
  const objectId = identity.objectId.toLowerCase()
  const company = await first(db.query, 'SELECT company_id FROM company_tenants WHERE tenant_id = ?', [tenant])
  if (!company) fail('Your company has not been registered in Nexus.', 403)

  await db.transaction(async query => {
    const id = company.company_id
    const workspace = await first(query, 'SELECT active FROM companies WHERE id = ? FOR UPDATE', [id])
    if (!workspace?.active || !(await activeCompanyAdmin(query, id, tenant))) {
      fail('Your company needs an active workspace and company administrator.', 403)
    }
    const account = await first(query, `SELECT u.id, u.active, m.active AS membership_active
      FROM users u LEFT JOIN memberships m ON m.company_id = ? AND m.user_id = u.id
      WHERE u.tenant_id = ? AND u.object_id = ?`, [id, tenant, objectId])
    if (account && (!account.active || (account.membership_active != null && !account.membership_active))) {
      fail('Your Nexus workspace access is inactive.', 403)
    }
    if (account?.membership_active) return
    if (identity.userType !== 'Member') fail('Ask your company administrator to add you to Nexus.', 403)

    const email = (session.profile?.email ?? '').slice(0, 254)
    const name = (session.profile?.name ?? 'Nexus member').slice(0, 160)
    const user = account?.id ?? randomUUID()
    if (!account) {
      await query('INSERT INTO users (id, tenant_id, object_id, email, display_name, active) VALUES (?, ?, ?, ?, ?, 1)',
        [user, tenant, objectId, email, name])
    }
    await query(`INSERT INTO memberships (company_id, user_id, role, active, email, display_name, jde_identity)
      VALUES (?, ?, 'user', 1, ?, ?, '{}')`, [id, user, email, name])
    await query(`INSERT INTO audit_logs (id, company_id, actor_id, action, entity_type, entity_id, summary, changes)
      VALUES (?, ?, ?, 'membership.created', 'user', ?, 'Joined through the registered Entra tenant.', '{}')`,
    [randomUUID(), id, user, user])
  })
  return company.company_id
}
