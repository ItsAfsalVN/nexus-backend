import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { basename, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { actionJde, chatJde, publicJde, requireJde, verifyJde } from './src/jde.mjs'
import { administration } from './src/admin/api.mjs'
import { database } from './src/admin/db.mjs'
import { requireChatAuthentication, requireWorkspaceAccess } from './src/admin/access.mjs'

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
const s2s = process.env.NEXUS_AGENT_AUTH === 'service' ? {
  clientId: process.env.AGENT_CLIENT_ID?.trim(),
  clientSecret: process.env.AGENT_CLIENT_SECRET?.trim(),
  tenants: (process.env.CUSTOMER_TENANT_IDS ?? '').split(',').map(value => value.trim().toLowerCase()).filter(Boolean),
} : undefined
if (s2s && (!guid.test(s2s.clientId) || !s2s.clientSecret || !s2s.tenants.length || s2s.tenants.some(id => !guid.test(id)) ||
    s2s.clientId.toLowerCase() === settings.clientId?.toLowerCase())) {
  throw new Error('Service mode requires a separate AGENT_CLIENT_ID, AGENT_CLIENT_SECRET, and a CUSTOMER_TENANT_IDS allowlist.')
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
let live
if (s2s || Object.values(settings).some(Boolean) || agentConfigured) {
  if (!Object.values(settings).every(Boolean)) {
    throw new Error('Set ENTRA_TENANT_ID, ENTRA_CLIENT_ID, and ENTRA_CLIENT_SECRET in .env.')
  }
  if ((s2s || agentConfigured) && !connection.directConnectUrl && (!connection.environmentId || !connection.schemaName)) {
    throw new Error('Set COPILOT_AGENT_CONNECTION_URL, or set both COPILOT_AGENT_ENVIRONMENT_ID and COPILOT_AGENT_SCHEMA_NAME.')
  }
  if (!guid.test(settings.tenantId) || !guid.test(settings.clientId)) throw new Error('Use GUIDs for the Entra IDs.')
  if (connection.directConnectUrl) {
    const endpoint = URL.parse(connection.directConnectUrl)
    if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash) {
      throw new Error('Set COPILOT_AGENT_CONNECTION_URL to the HTTPS connection string from the Copilot Studio App channel.')
    }
  } else if (agentConfigured && (!/^[a-z0-9-]+$/i.test(connection.environmentId) || !/^[a-z0-9_-]+$/i.test(connection.schemaName))) {
    throw new Error('Use the values from Copilot Studio advanced settings for COPILOT_AGENT_ENVIRONMENT_ID and COPILOT_AGENT_SCHEMA_NAME.')
  }
  const { microsoft } = await import('./src/microsoft.mjs')
  live = microsoft({ ...settings, connection: agentConfigured ? connection : undefined, origin, s2s })
}

const root = fileURLToPath(new URL('../frontend/dist/', import.meta.url))
const db = await database()
const admin = administration(db, { readBody: readJson, send: json })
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
    return json(res, 200, {
      mode: live ? 'live' : 'preview',
      agentConnected: agentConfigured,
      profile: session?.profile,
      organization: session?.organization,
      jde: publicJde(session?.jde),
      expiresAt: session?.expires,
      workspaceId: session?.workspaceId,
    })
  }
  if (live && req.method === 'GET' && path === '/auth/login') {
    if (!secure && req.headers.host !== publicUrl.host) return redirect(res, origin + '/auth/login' + url.search)
    if (pending.size >= 500) return json(res, 503, { error: 'Sign-in is busy. Try again shortly.' })
    const prior = readCookie(req, pendingCookie)
    pending.delete(prior)
    const flow = { state: id(), nonce: id(), verifier: id(), client: live.begin(), expires: Date.now() + 600_000,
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
    pending.delete(flowId)
    const clear = cookie(pendingCookie, '', 0)
    const code = url.searchParams.get('code')
    if (!flow || url.searchParams.get('state') !== flow.state) {
      return signInFailure(res, clear, 'expired')
    }
    if (!code || url.searchParams.has('error')) {
      return signInFailure(res, clear, 'authorization', url.searchParams.get('error_description'))
    }
    try {
      const identity = await live.finish(flow.client, { code, verifier: flow.verifier, nonce: flow.nonce })
      if (flow.destination === '/') {
        try {
          await requireWorkspaceAccess(db, identity)
        } catch (error) {
          // Keep Microsoft sign-in available for administrators. The chatbot request checks access again and reports the denial.
          if (!error.status || error.status >= 500) console.error('Chatbot onboarding failed', error.code || error.name)
        }
      }
      sessions.delete(sessionId)
      if (sessions.size >= 1000) return redirect(res, '/?signIn=busy', [clear])
      const key = id()
      sessions.set(key, { ...identity, chats: new Map(), workspaceId: id(), expires: Date.now() + 8 * hour * 1000 })
      return redirect(res, flow.destination, [clear, cookie(sessionCookie, key, 8 * hour)])
    } catch (error) {
      const reason = error.errorCode === 'nonce_mismatch' || error.errorCode === 'unexpected_identity'
        ? error.errorCode : 'token'
      return signInFailure(res, clear, reason, error.errorMessage || error.message, error.errorNo)
    }
  }
  if (live && req.method === 'POST' && path === '/api/logout') {
    sessions.delete(sessionId)
    res.setHeader('Set-Cookie', cookie(sessionCookie, '', 0))
    return json(res, 200, { url: live.logoutUrl() })
  }
  if (req.method === 'POST' && (path === '/api/jde/profile' || path === '/api/jde/action')) {
    if (!session) return json(res, 401, { error: 'Sign in with Microsoft to use the order workspace.' })
    if (!agentConfigured) return json(res, 503, { error: 'Connect Copilot Studio to use the order workspace.' })
    const authentication = await requireChatAuthentication(db, session)
    const body = await readJson(req)
    const run = path === '/api/jde/profile' ? () => verifyJde(live, session, authentication) : () => {
      requireJde(session, authentication)
      return actionJde(live, session, body)
    }
    return json(res, 200, await businessRequest(sessionId, session, run))
  }
  if (req.method === 'POST' && path === '/api/chat') {
    if (!session) return json(res, 401, { error: 'Sign in with your Microsoft work account to chat.' })
    if (!agentConfigured) return json(res, 503, { error: 'Connect Copilot Studio to chat.' })
    requireJde(session, await requireChatAuthentication(db, session))
    const body = await readJson(req)
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    const chatId = body?.chatId
    if (!message || message.length > 8000 || typeof chatId !== 'string' || !/^[a-f0-9-]{36}$/i.test(chatId)) {
      return json(res, 400, { error: 'Enter a message of 1 to 8,000 characters in a valid chat.' })
    }
    let chat = session.chats.get(chatId)
    if (!chat) {
      if (session.chats.size >= 100) return json(res, 429, { error: 'Sign in again to start more conversations.' })
      chat = {}
      session.chats.set(chatId, chat)
    }
    if (chat.closed) return json(res, 409, { error: 'This conversation ended. Start a new chat.' })
    return json(res, 200, await businessRequest(sessionId, session, () => chatJde(live, session, chat, message)))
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
        error: error.status ? error.message : 'Could not reach the service. Check your Microsoft permissions and try again.',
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
