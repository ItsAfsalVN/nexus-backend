import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actionJde, chatJde, publicJde, requireJde, verifyJde } from './src/jde.mjs'
import { administration } from './src/admin/api.mjs'
import { companyOnboarding, onboardCompany, submitCompanyOnboarding } from './src/admin/actions.mjs'
import { database } from './src/admin/db.mjs'
import { onboardingCredentialKey } from './src/admin/onboarding-credentials.mjs'
import { requireChatAuthentication, requireWorkspaceAccess, selectPartnerCompany } from './src/admin/access.mjs'
import { customerChatCompanies } from './src/admin/queries.mjs'
import { partnerProviders } from './src/partners.mjs'

try {
  process.loadEnvFile(fileURLToPath(new URL('./.env', import.meta.url)))
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}

const port = Number(process.env.PORT || 3000)
const host = process.env.HOST || '127.0.0.1'
const development = process.argv.includes('--dev')
const publicUrl = new URL(development ? 'http://localhost:5173' : process.env.APP_ORIGIN || 'http://localhost:5173')
const origin = publicUrl.origin
const secure = publicUrl.protocol === 'https:'
if (publicUrl.href !== origin + '/' ||
    (!secure && (publicUrl.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(publicUrl.hostname)))) {
  throw new Error('APP_ORIGIN must be an HTTPS origin or a loopback HTTP origin.')
}

const settings = {
  tenantId: process.env.ENTRA_TENANT_ID?.trim(),
  clientId: process.env.ENTRA_CLIENT_ID?.trim(),
  clientSecret: process.env.ENTRA_CLIENT_SECRET?.trim(),
}
const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const selfOnboarding = process.env.NEXUS_COMPANY_SELF_ONBOARDING === 'true'
const onboardingAdminEmail = process.env.NEXUS_ONBOARDING_ADMIN_EMAIL?.trim()
if (selfOnboarding && onboardingAdminEmail && !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z0-9]+$/i.test(onboardingAdminEmail)) {
  throw new Error('NEXUS_ONBOARDING_ADMIN_EMAIL must be a single email address.')
}
const localCompanyRegistration = development && ['127.0.0.1', '::1', 'localhost'].includes(host) &&
  process.env.NEXUS_LOCAL_COMPANY_REGISTRATION === 'true'
const service = {
  clientId: process.env.AGENT_CLIENT_ID?.trim(),
  clientSecret: process.env.AGENT_CLIENT_SECRET?.trim(),
}
const serviceConfigured = Boolean(service.clientId || service.clientSecret)
if (serviceConfigured && (!guid.test(service.clientId) || !service.clientSecret ||
    service.clientId.toLowerCase() === settings.clientId?.toLowerCase() ||
    service.clientId.toLowerCase() === process.env.PARTNER_MICROSOFT_CLIENT_ID?.trim().toLowerCase())) {
  throw new Error('Configure a separate AGENT_CLIENT_ID and AGENT_CLIENT_SECRET for the agent service.')
}
const s2s = process.env.NEXUS_AGENT_AUTH === 'service' ? {
  tenants: (process.env.CUSTOMER_TENANT_IDS ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean),
} : undefined
if (s2s && !serviceConfigured) throw new Error('Company service mode requires agent service credentials.')
if (s2s && !selfOnboarding && (!s2s.tenants.length || s2s.tenants.some(id => !guid.test(id)))) {
  throw new Error('Company service mode requires a CUSTOMER_TENANT_IDS allowlist when self-service onboarding is disabled.')
}
const connection = {
  environmentId: (process.env.COPILOT_AGENT_ENVIRONMENT_ID ?? process.env.environmentId)?.trim() || undefined,
  schemaName: (process.env.COPILOT_AGENT_SCHEMA_NAME ?? process.env.schemaName)?.trim() || undefined,
  directConnectUrl: (process.env.COPILOT_AGENT_CONNECTION_URL ??
    (process.env.directConnectUrl?.trim() || process.env.COPILOT_CONNECTION_URL))?.trim() || undefined,
  cloud: (process.env.COPILOT_AGENT_CLOUD ?? process.env.cloud)?.trim() || undefined,
  customPowerPlatformCloud: (process.env.COPILOT_AGENT_CUSTOM_POWER_PLATFORM_CLOUD ?? process.env.customPowerPlatformCloud)?.trim() || undefined,
  copilotAgentType: (process.env.COPILOT_AGENT_TYPE ?? process.env.copilotAgentType)?.trim() || undefined,
  useExperimentalEndpoint: (process.env.COPILOT_AGENT_USE_EXPERIMENTAL_ENDPOINT ??
    process.env.useExperimentalEndpoint)?.trim().toLowerCase() === 'true',
}
const agentConfigured = Boolean(connection.directConnectUrl || connection.environmentId || connection.schemaName)
const partnerAgentUrl = process.env.PARTNER_COPILOT_AGENT_CONNECTION_URL?.trim()
if (partnerAgentUrl && (!serviceConfigured || !validAgentUrl(partnerAgentUrl))) {
  throw new Error('Set PARTNER_COPILOT_AGENT_CONNECTION_URL to the HTTPS App channel connection string and configure agent service credentials.')
}
const partnerConnection = partnerAgentUrl ? { ...connection, directConnectUrl: partnerAgentUrl }
  : s2s && agentConfigured ? connection : undefined

function validAgentUrl(value) {
  const endpoint = URL.parse(value)
  return endpoint && endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password && !endpoint.hash
}

let live
if (selfOnboarding || s2s || Object.values(settings).some(Boolean) || agentConfigured || partnerConnection) {
  if (!Object.values(settings).every(Boolean)) {
    throw new Error('Set ENTRA_TENANT_ID, ENTRA_CLIENT_ID, and ENTRA_CLIENT_SECRET in .env.')
  }
  if ((s2s || agentConfigured) && !connection.directConnectUrl && (!connection.environmentId || !connection.schemaName)) {
    throw new Error('Set COPILOT_AGENT_CONNECTION_URL, or set both COPILOT_AGENT_ENVIRONMENT_ID and COPILOT_AGENT_SCHEMA_NAME.')
  }
  if (!guid.test(settings.tenantId) || !guid.test(settings.clientId)) throw new Error('Use GUIDs for the Entra IDs.')
  if (connection.directConnectUrl) {
    if (!validAgentUrl(connection.directConnectUrl)) {
      throw new Error('Set COPILOT_AGENT_CONNECTION_URL to the HTTPS connection string from the Copilot Studio App channel.')
    }
  } else if (agentConfigured && (!/^[a-z0-9-]+$/i.test(connection.environmentId) || !/^[a-z0-9_-]+$/i.test(connection.schemaName))) {
    throw new Error('Use the values from Copilot Studio advanced settings for COPILOT_AGENT_ENVIRONMENT_ID and COPILOT_AGENT_SCHEMA_NAME.')
  }
  const { microsoft } = await import('./src/microsoft.mjs')
  live = microsoft({ ...settings, connection: agentConfigured ? connection : undefined, partnerConnection, origin, s2s, selfOnboarding,
    localCompanyRegistration, service: serviceConfigured ? service : undefined })
}

const root = fileURLToPath(new URL('../frontend/dist/', import.meta.url))
const db = await database()
if (selfOnboarding && !db) throw new Error('Company self-service onboarding requires the Nexus database.')
const credentialKey = onboardingCredentialKey()
const admin = administration(db, { readBody: readJson, send: json, credentialKey })
if (db) {
  const purgeExpiredCredentials = () => db.query('DELETE FROM company_onboarding_credentials WHERE expires_at <= CURRENT_TIMESTAMP(3)')
    .catch(error => console.error('Expired onboarding credential cleanup failed', error.code || error.name))
  void purgeExpiredCredentials()
  setInterval(purgeExpiredCredentials, 60 * 60_000).unref()
}
const providers = partnerProviders(origin)
const pending = new Map()
const sessions = new Map()
const hour = 3600
const sessionCookie = secure ? '__Host-nexus-session' : 'nexus-session'
const pendingCookie = secure ? '__Host-nexus-flow' : 'nexus-flow'
const id = () => randomBytes(32).toString('base64url')
const cookie = (name, value, age) =>
  `${name}=${value}; Path=/; Max-Age=${age}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
const contentTypes = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2',
}
function readCookie(req, name) {
  return req.headers.cookie?.split(';').map(pair => pair.trim()).find(pair => pair.startsWith(name + '='))?.slice(name.length + 1)
}
function active(map, key) {
  const item = map.get(key)
  if (item?.expires > Date.now()) return item
  map.delete(key)
}
function startSession(previous, identity) {
  if (!sessions.has(previous) && sessions.size >= 1000) return
  sessions.delete(previous)
  const key = id()
  const signedInAt = Date.now()
  const session = { ...identity, chats: new Map(), workspaceId: id(), signedInAt, expires: signedInAt + 8 * hour * 1000 }
  sessions.set(key, session)
  return { session, header: cookie(sessionCookie, key, 8 * hour) }
}
function agentAvailable(session) {
  if (session?.partner) return Boolean(partnerConnection)
  return agentConfigured && (!selfOnboarding || Boolean(s2s) || !session?.microsoftIdentity ||
    session.microsoftIdentity.tenantId === settings.tenantId.toLowerCase())
}
function publicSession(session, onboarding) {
  return {
    mode: live || providers.size ? 'live' : 'preview',
    companySignIn: Boolean(live),
    partnerSignIn: { google: providers.has('google'), microsoft: providers.has('microsoft') },
    agentConnected: agentAvailable(session),
    companyOnboarding: onboarding,
    onboardingCredentialHandoff: Boolean(credentialKey) && (onboarding === 'connection' || onboarding === 'pending'),
    onboardingAdminEmail: onboarding === 'pending' ? onboardingAdminEmail || undefined : undefined,
    companyAgentSignIn: selfOnboarding && !s2s && Boolean(session?.microsoftIdentity) && agentAvailable(session),
    profile: session?.profile,
    organization: session?.organization,
    partner: session?.partner,
    company: session?.company && { name: session.company.name, slug: session.company.slug },
    jde: publicJde(session?.jde),
    expiresAt: session?.expires,
    workspaceId: session?.workspaceId,
  }
}
setInterval(() => {
  for (const map of [pending, sessions]) {
    for (const key of map.keys()) active(map, key)
  }
}, 60_000).unref()

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}
function redirect(res, url, cookies = []) {
  res.writeHead(303, { Location: url, 'Set-Cookie': cookies })
  res.end()
}
function signInFailure(res, clearCookie, reason, details = '', errorNo) {
  const code = typeof details === 'string' ? details.match(/\bAADSTS\d{4,8}\b/)?.[0] : undefined
  const query = new URLSearchParams({ signIn: reason })
  if (code) query.set('code', code)
  else if (/^\d{4,8}$/.test(String(errorNo ?? ''))) query.set('code', `AADSTS${errorNo}`)
  console.warn('Microsoft sign-in failed', reason, query.get('code') ?? '')
  return redirect(res, '/?' + query, [clearCookie])
}
async function readJson(req, limit = 36_000) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw Object.assign(new Error('Expected a JSON request.'), { status: 415 })
  }
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw Object.assign(new Error('Request is too large.'), { status: 413 })
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error('Invalid JSON request.'), { status: 400 }) }
}

async function businessRequest(sessionId, session, run) {
  if (session.busy) throw Object.assign(new Error('Wait for your current request to finish.'), { status: 409 })
  session.busy = true
  let timeout
  const operation = Promise.resolve().then(run).finally(() => { session.busy = false })
  try {
    const result = await Promise.race([operation, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Object.assign(new Error(
        'The agent did not respond in time. If you submitted a print request, check its status with your print administrator.',
      ), { status: 504 })), 90_000)
    })])
    if (active(sessions, sessionId) !== session) throw Object.assign(new Error('Sign in again to continue.'), { status: 401 })
    return result
  } finally {
    clearTimeout(timeout)
  }
}

function requireCurrentWorkspace(session, body) {
  if (session.partner && body?.workspaceId !== session.workspaceId) {
    throw Object.assign(new Error('Your workspace changed. Reload the page and try again.'), { status: 409 })
  }
}

async function handle(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
  const url = new URL(req.url, origin)
  const path = url.pathname
  if (path === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return json(res, 200, { status: 'ok' })
  }
  const sessionId = readCookie(req, sessionCookie)
  const session = active(sessions, sessionId)
  if (req.method === 'POST' && req.headers.origin !== origin) {
    return json(res, 403, { error: 'Request origin is not allowed.' })
  }
  if (path.startsWith('/api/admin/') || path.startsWith('/api/configuration/')) {
    try {
      return await admin(req, res, url, session)
    } catch (error) {
      if (error.status) throw error
      if (error.code === 'ER_DUP_ENTRY') return json(res, 409, { error: 'A record with that identifier already exists.' })
      if (['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].includes(error.code)) return json(res, 409, { error: 'The configuration is being updated. Reload and try again.' })
      console.error('Administration request failed', error.code || error.name)
      return json(res, 503, { error: 'Administration is temporarily unavailable. Check the database connection and migrations.' })
    }
  }
  if (req.method === 'GET' && path === '/api/session') {
    const onboarding = selfOnboarding ? await companyOnboarding(db, session) : undefined
    return json(res, 200, publicSession(session, onboarding))
  }
  if (selfOnboarding && req.method === 'POST' && path === '/api/company/onboard') {
    if (!session?.microsoftIdentity) return json(res, 401, { error: 'Sign in through Company sign-in to add your company.' })
    const body = await readJson(req, 4096)
    return json(res, 201, await businessRequest(sessionId, session, () => onboardCompany(db, session, body)))
  }
  if (selfOnboarding && req.method === 'POST' && path === '/api/company/onboard/submit') {
    if (!session?.microsoftIdentity) return json(res, 401, { error: 'Sign in through Company sign-in to submit the connection details.' })
    const body = await readJson(req, 9000)
    await businessRequest(sessionId, session, () => submitCompanyOnboarding(db, session, body, credentialKey))
    return json(res, 200, { status: 'pending' })
  }
  if (req.method === 'GET' && path === '/api/customer-chat/companies') {
    if (!session?.partner) return json(res, 401, { error: 'Sign in as a vendor or customer to find your company.' })
    if (!db) return json(res, 503, { error: 'Company search is temporarily unavailable.' })
    return json(res, 200, await customerChatCompanies(db.query, url.searchParams))
  }
  if (req.method === 'POST' && path === '/api/customer-chat/company') {
    if (!session?.partner) return json(res, 401, { error: 'Sign in as a vendor or customer to select a company.' })
    const body = await readJson(req)
    await businessRequest(sessionId, session, () => {
      requireCurrentWorkspace(session, body)
      return selectPartnerCompany(db, session, body, id())
    })
    return json(res, 200, publicSession(session))
  }
  const partnerRoute = /^\/auth\/partner\/(google|microsoft)\/(login|callback)$/.exec(path)
  if (req.method === 'GET' && partnerRoute) {
    const [, provider, action] = partnerRoute
    const handler = providers.get(provider)
    if (!handler) return redirect(res, '/?signIn=partner')
    if (!secure && req.headers.host !== publicUrl.host) return redirect(res, origin + path + url.search)
    const prior = readCookie(req, pendingCookie)
    if (action === 'login') {
      pending.delete(prior)
      if (pending.size >= 500) return redirect(res, '/?signIn=busy')
      const flow = { provider, state: id(), nonce: id(), verifier: id(), expires: Date.now() + 600_000 }
      const challenge = createHash('sha256').update(flow.verifier).digest('base64url')
      const signInUrl = await handler.signInUrl({ ...flow, challenge })
      const flowId = id()
      pending.set(flowId, flow)
      return redirect(res, signInUrl, [cookie(pendingCookie, flowId, 600)])
    }
    const flow = active(pending, prior)
    const code = url.searchParams.get('code')
    if (!flow || flow.provider !== provider || flow.state !== url.searchParams.get('state')) {
      return redirect(res, '/?signIn=expired')
    }
    pending.delete(prior)
    const clear = cookie(pendingCookie, '', 0)
    if (!code || url.searchParams.has('error')) return redirect(res, '/?signIn=partner', [clear])
    try {
      const identity = await handler.finish({ ...flow, code })
      const started = startSession(session && sessionId, identity)
      if (!started) return redirect(res, '/?signIn=busy', [clear])
      return redirect(res, '/', [clear, started.header])
    } catch (error) {
      console.warn('Partner sign-in failed', provider, error.errorCode || error.name)
      return redirect(res, '/?signIn=partner', [clear])
    }
  }
  if (live && req.method === 'GET' && path === '/auth/login') {
    if (!secure && req.headers.host !== publicUrl.host) return redirect(res, origin + '/auth/login' + url.search)
    const prior = readCookie(req, pendingCookie)
    pending.delete(prior)
    if (pending.size >= 500) return json(res, 503, { error: 'Sign-in is busy. Try again shortly.' })
    const hostOnly = selfOnboarding && !s2s && url.searchParams.get('agent') === 'host'
    const flow = { state: id(), nonce: id(), verifier: id(), hostOnly, client: live.begin(hostOnly), expires: Date.now() + 600_000,
      destination: url.searchParams.get('next') === 'admin' ? '/?next=admin' : '/' }
    const challenge = createHash('sha256').update(flow.verifier).digest('base64url')
    const signInUrl = await live.signInUrl(flow.client, { ...flow, challenge })
    const flowId = id()
    pending.set(flowId, flow)
    return redirect(res, signInUrl, [cookie(pendingCookie, flowId, 600)])
  }
  if (live && req.method === 'GET' && path === '/auth/callback') {
    const flowId = readCookie(req, pendingCookie)
    const flow = active(pending, flowId)
    const clear = cookie(pendingCookie, '', 0)
    const code = url.searchParams.get('code')
    if (!flow || flow.provider || url.searchParams.get('state') !== flow.state) {
      return redirect(res, '/?signIn=expired')
    }
    pending.delete(flowId)
    if (!code || url.searchParams.has('error')) {
      return signInFailure(res, clear, 'authorization', url.searchParams.get('error_description'))
    }
    try {
      const identity = await live.finish(flow.client, { code, verifier: flow.verifier, nonce: flow.nonce, hostOnly: flow.hostOnly })
      if (flow.destination === '/') {
        try {
          await requireWorkspaceAccess(db, identity)
        } catch (error) {
          // Keep Microsoft sign-in available for administrators. The chatbot request checks access again and reports the denial.
          if (!error.status || error.status >= 500) console.error('Chatbot onboarding failed', error.code || error.name)
        }
      }
      const started = startSession(session && sessionId, identity)
      if (!started) return redirect(res, '/?signIn=busy', [clear])
      return redirect(res, flow.destination, [clear, started.header])
    } catch (error) {
      const reason = error.errorCode === 'nonce_mismatch' || error.errorCode === 'unexpected_identity'
        ? error.errorCode : 'token'
      return signInFailure(res, clear, reason, error.errorMessage || error.message, error.errorNo)
    }
  }
  if (req.method === 'POST' && path === '/api/logout') {
    sessions.delete(sessionId)
    pending.delete(readCookie(req, pendingCookie))
    res.setHeader('Set-Cookie', [cookie(sessionCookie, '', 0), cookie(pendingCookie, '', 0)])
    return json(res, 200, { url: session?.partner ? '/' : live?.logoutUrl() ?? '/' })
  }
  if (req.method === 'POST' && (path === '/api/jde/profile' || path === '/api/jde/action')) {
    if (!session) return json(res, 401, { error: 'Sign in to use the order workspace.' })
    const body = await readJson(req)
    const run = async () => {
      requireCurrentWorkspace(session, body)
      const authentication = await requireChatAuthentication(db, session)
      if (!agentAvailable(session)) {
        throw Object.assign(new Error('JDE verification is unavailable. Contact your Nexus administrator.'), { status: 503 })
      }
      if (path === '/api/jde/profile') return verifyJde(live, session, authentication)
      requireJde(session, authentication)
      return actionJde(live, session, body)
    }
    return json(res, 200, await businessRequest(sessionId, session, run))
  }
  if (req.method === 'POST' && path === '/api/chat') {
    if (!session) return json(res, 401, { error: 'Sign in to chat.' })
    const body = await readJson(req)
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    const chatId = body?.chatId
    if (!message || message.length > 8000 || typeof chatId !== 'string' || !/^[a-f0-9-]{36}$/i.test(chatId)) {
      return json(res, 400, { error: 'Enter a message of 1 to 8,000 characters in a valid chat.' })
    }
    return json(res, 200, await businessRequest(sessionId, session, async () => {
      requireCurrentWorkspace(session, body)
      requireJde(session, await requireChatAuthentication(db, session))
      if (!agentAvailable(session)) throw Object.assign(new Error('JDE chat is unavailable. Contact your Nexus administrator.'), { status: 503 })
      let chat = session.chats.get(chatId)
      if (!chat) {
        if (session.chats.size >= 100) throw Object.assign(new Error('Sign in again to start more conversations.'), { status: 429 })
        chat = {}
        session.chats.set(chatId, chat)
      }
      if (chat.closed) throw Object.assign(new Error('This conversation ended. Start a new chat.'), { status: 409 })
      return chatJde(live, session, chat, message)
    }))
  }
  if (secure && (req.method === 'GET' || req.method === 'HEAD')) {
    const asset = ['/', '/admin', '/admin/'].includes(path) ? 'index.html' : path === '/nexus-mark.webp' ? 'nexus-mark.webp'
      : /^\/assets\/[\w.-]+\.(js|css|png|webp)$/.test(path) ? 'assets/' + basename(path)
      : /^\/fonts\/Poppins-(Regular|Medium|SemiBold)\.woff2$/.test(path) ? 'fonts/' + basename(path) : null
    if (asset) {
      try {
        const body = await readFile(resolve(root, asset))
        res.writeHead(200, { 'Content-Type': contentTypes[extname(asset)] })
        return res.end(req.method === 'HEAD' ? undefined : body)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        if (asset === 'index.html') return json(res, 503, { error: 'Build the frontend with npm run build, then reload.' })
      }
    }
  }
  return json(res, 404, { error: 'Page not found.' })
}

const server = createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!error.status || error.status >= 500) console.error('Request failed', error.errorCode || error.name)
    if (!res.headersSent && !res.destroyed) {
      json(res, error.status || 502, {
        error: error.status ? error.message : 'Could not reach the service. Try again shortly.',
      })
    }
  })
})

server.once('error', error => {
  if (error.code !== 'EADDRINUSE') throw error
  console.error(`Nexus could not start because ${host}:${port} is already in use. Stop the existing process to free the backend port.`)
  process.exitCode = 1
})
server.listen(port, host, () => console.log(`Nexus backend (${live ? 'connected mode' : 'preview'}) listening on ${host}:${port} with app origin ${origin}`))
