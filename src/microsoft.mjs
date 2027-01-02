import { ConfidentialClientApplication, InteractionRequiredAuthError } from '@azure/msal-node'
import {
  ConnectionSettings,
  CopilotStudioClient,
  ScopeHelper,
} from '@microsoft/agents-copilotstudio-client'
import { uuidPattern } from './admin/config.mjs'

const graphScopes = ['https://graph.microsoft.com/User.Read']
const globalAdministrator = '62e90394-69f5-4237-9190-012177145e10'
const personalAccountsTenant = '9188040d-6c67-4c5b-b112-36a304b66dad'

async function graph(token, path) {
  const response = await fetch('https://graph.microsoft.com/v1.0/' + path, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`Graph returned HTTP ${response.status}`)
  return response.json()
}

export function microsoft({ tenantId, clientId, clientSecret, connection, partnerConnection, origin, s2s, service = s2s,
  selfOnboarding = false, localCompanyRegistration = false }) {
  const hostAuthority = 'https://login.microsoftonline.com/' + tenantId
  const authority = s2s || selfOnboarding ? 'https://login.microsoftonline.com/organizations' : hostAuthority
  const agentIdentity = service && new ConfidentialClientApplication({
    auth: { clientId: service.clientId, clientSecret: service.clientSecret, authority: hostAuthority },
  })
  const redirectUri = origin + '/auth/callback'
  const companyOptions = connection && { ...connection, tenantId, appClientId: clientId }
  const partnerOptions = partnerConnection && { ...partnerConnection, tenantId, appClientId: service.clientId }
  const companyScope = companyOptions && ScopeHelper.getScopeFromSettings(new ConnectionSettings(companyOptions))
  const partnerScope = partnerOptions && ScopeHelper.getScopeFromSettings(new ConnectionSettings(partnerOptions))
  const invokeScope = companyScope?.replace(/\.default$/, 'CopilotStudio.Copilots.Invoke')

  return {
    begin(hostOnly = false) {
      return new ConfidentialClientApplication({ auth: { clientId, authority: hostOnly ? hostAuthority : authority, clientSecret } })
    },
    signInUrl(client, { state, challenge, nonce, hostOnly }) {
      return client.getAuthCodeUrl({
        redirectUri, state, nonce, codeChallenge: challenge, codeChallengeMethod: 'S256',
        scopes: graphScopes, extraScopesToConsent: !s2s && (!selfOnboarding || hostOnly) && invokeScope ? [invokeScope] : undefined,
        prompt: 'select_account',
      })
    },
    async finish(client, { code, verifier, nonce, hostOnly }) {
      const result = await client.acquireTokenByCode({
        code, redirectUri, scopes: graphScopes, codeVerifier: verifier, nonce,
      })
      const callerTenant = result.tenantId?.toLowerCase()
      const claims = result.idTokenClaims
      const objectId = claims?.oid
      const validOrganization = uuidPattern.test(callerTenant) && callerTenant !== personalAccountsTenant &&
        typeof objectId === 'string' && uuidPattern.test(objectId) &&
        typeof claims.tid === 'string' && claims.tid.toLowerCase() === callerTenant &&
        claims.iss === `https://login.microsoftonline.com/${callerTenant}/v2.0` &&
        typeof claims.aud === 'string' && claims.aud.toLowerCase() === clientId.toLowerCase() &&
        Number.isFinite(claims.exp) && claims.exp * 1000 > Date.now()
      if (!result.account || (selfOnboarding
        ? !validOrganization || (hostOnly && callerTenant !== tenantId.toLowerCase())
        : s2s
        ? !s2s.tenants.includes(callerTenant) || typeof objectId !== 'string' || !objectId
        : callerTenant !== tenantId.toLowerCase())) {
        throw Object.assign(new Error('Microsoft returned an unexpected account or tenant.'), { errorCode: 'unexpected_identity' })
      }
      if (result.idTokenClaims?.nonce !== nonce) {
        throw Object.assign(new Error('Microsoft returned an unexpected sign-in nonce.'), { errorCode: 'nonce_mismatch' })
      }
      const [profile, organization] = await Promise.allSettled([
        graph(result.accessToken, 'me?$select=displayName,givenName,mail,userPrincipalName,userType'),
        graph(result.accessToken, 'organization?$select=id,displayName,verifiedDomains'),
      ])
      const me = profile.status === 'fulfilled' ? profile.value : {}
      const org = organization.status === 'fulfilled' ? organization.value.value?.[0] : undefined
      const domain = org?.verifiedDomains?.find(domain => domain.isDefault)?.name ??
        org?.verifiedDomains?.find(domain => domain.isInitial)?.name
      const canRegisterCompany = localCompanyRegistration || (Array.isArray(claims?.wids) && claims.wids.includes(globalAdministrator))
      const companyClaimExpires = selfOnboarding && canRegisterCompany
        ? Math.min(claims.exp * 1000, Date.now() + 600_000) : undefined
      return {
        client,
        account: result.account,
        microsoftIdentity: { tenantId: callerTenant, objectId, userType: me.userType },
        companyClaimExpires,
        ...(s2s ? { agentCaller: { tenantId: callerTenant, objectId } } : {}),
        profile: {
          name: me.displayName || result.account.name || result.account.username,
          firstName: me.givenName,
          email: me.mail || me.userPrincipalName || result.account.username,
        },
        organization: {
          id: org?.id || result.tenantId,
          name: org?.displayName,
          domain,
        },
      }
    },
    logoutUrl() {
      const url = new URL(authority + '/oauth2/v2.0/logout')
      url.searchParams.set('post_logout_redirect_uri', origin)
      return url.href
    },
    async turn(session, conversation, input) {
      const options = session.partner ? partnerOptions : companyOptions
      const agentScope = session.partner ? partnerScope : companyScope
      if (!options) throw Object.assign(new Error('Connect Copilot Studio to use the agent.'), { status: 503 })
      const useService = Boolean(s2s || session.partner)
      if (useService && !agentIdentity) throw Object.assign(new Error('Configure the agent service connection for partner access.'), { status: 503 })
      let token
      try {
        token = useService
          ? await agentIdentity.acquireTokenByClientCredential({ scopes: [agentScope] })
          : await session.client.acquireTokenSilent({ account: session.account, scopes: [agentScope] })
      } catch (error) {
        if (error instanceof InteractionRequiredAuthError) {
          if (selfOnboarding && !useService) {
            throw Object.assign(new Error('Reconnect your Microsoft work account to grant access to the agent.'), { status: 428 })
          }
          throw Object.assign(new Error('Sign in again to renew access to the agent.'), { status: 401 })
        }
        throw error
      }
      if (!token?.accessToken) throw new Error('Microsoft returned no agent access token.')
      // Endpoint discovery updates the client's settings. Keep those changes local to this client.
      const client = new CopilotStudioClient(new ConnectionSettings(options), token.accessToken)
      if (!conversation.upstreamId) {
        const started = await client.startConversationWithResponse({ emitStartConversationEvent: false, locale: 'en-US' })
        if (!started.conversationId) throw new Error('Copilot Studio returned no conversation ID')
        conversation.upstreamId = started.conversationId
      }
      const replies = []
      const results = []
      const request = typeof input === 'string' ? { type: 'message', text: input } : input
      for await (const activity of client.executeStreaming(request, conversation.upstreamId)) {
        if (activity.type === 'endOfConversation') conversation.closed = true
        if (activity.type === 'event' && activity.name === 'nexus.jde.result') results.push(activity.value)
        if (activity.type !== 'message') continue
        const actions = (activity.suggestedActions?.actions ?? [])
          .filter(action => action.type === 'imBack' && typeof action.value === 'string')
          .slice(0, 8)
          .map(action => ({ label: action.title || action.value, value: action.value }))
        const text = activity.text?.trim() || (activity.attachments?.length
          ? 'This reply contains a card or attachment. Open your agent in Copilot Studio or another supported channel to view it.'
          : '')
        if (text || actions.length) replies.push({ text, actions })
      }
      return { replies, results, closed: Boolean(conversation.closed) }
    },
  }
}
