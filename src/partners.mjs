import { ConfidentialClientApplication } from '@azure/msal-node'
import { uuidPattern } from './admin/config.mjs'

const microsoftAuthority = 'https://login.microsoftonline.com/common'
const microsoftScopes = ['openid', 'profile', 'email']

function partnerIdentity(provider, subject, { email, name, given_name }) {
  const address = typeof email === 'string' ? email.slice(0, 254) : ''
  return {
    partner: { provider, subject },
    profile: {
      name: (typeof name === 'string' && name.trim()) || address || 'Partner account',
      firstName: typeof given_name === 'string' ? given_name : undefined,
      email: address,
    },
  }
}

async function providerJson(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error('Identity provider request failed.')
  return response.json()
}

export function partnerProviders(origin, env = process.env) {
  const providers = new Map()
  for (const [provider, prefix] of [['google', 'PARTNER_GOOGLE'], ['microsoft', 'PARTNER_MICROSOFT']]) {
    const clientId = env[prefix + '_CLIENT_ID']?.trim()
    const clientSecret = env[prefix + '_CLIENT_SECRET']?.trim()
    if (!clientId && !clientSecret) continue
    if (!clientId || !clientSecret || (provider === 'microsoft' && !uuidPattern.test(clientId))) {
      throw new Error(`Configure both ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET.`)
    }
    if (provider === 'microsoft' && clientId.toLowerCase() === env.ENTRA_CLIENT_ID?.trim().toLowerCase()) {
      throw new Error('Partner Microsoft sign-in requires a separate app registration.')
    }
    const redirectUri = `${origin}/auth/partner/${provider}/callback`
    if (provider === 'google') {
      providers.set(provider, {
        signInUrl({ state, challenge }) {
          return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile',
            state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
          })
        },
        async finish({ code, verifier }) {
          const { access_token: token } = await providerJson('https://oauth2.googleapis.com/token', {
            method: 'POST', body: new URLSearchParams({
              code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri,
              code_verifier: verifier, grant_type: 'authorization_code',
            }),
          })
          if (typeof token !== 'string' || !token) throw new Error('Google returned no access token.')
          const profile = await providerJson('https://openidconnect.googleapis.com/v1/userinfo', {
            headers: { Authorization: `Bearer ${token}` },
          })
          if (typeof profile.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(profile.sub)) {
            throw new Error('Google returned no valid subject.')
          }
          return partnerIdentity(provider, profile.sub, profile)
        },
      })
    } else {
      const client = () => new ConfidentialClientApplication({ auth: { clientId, clientSecret, authority: microsoftAuthority } })
      providers.set(provider, {
        signInUrl({ state, challenge, nonce }) {
          return client().getAuthCodeUrl({ redirectUri, state, nonce, codeChallenge: challenge,
            codeChallengeMethod: 'S256', scopes: microsoftScopes, prompt: 'select_account' })
        },
        async finish({ code, verifier, nonce }) {
          const { idTokenClaims: claims } = await client().acquireTokenByCode({
            code, redirectUri, scopes: microsoftScopes, codeVerifier: verifier, nonce,
          })
          const tenant = claims?.tid
          if (typeof tenant !== 'string' || !uuidPattern.test(tenant) ||
              claims.iss !== `https://login.microsoftonline.com/${tenant}/v2.0` || claims.aud !== clientId ||
              claims.nonce !== nonce || !Number.isFinite(claims.exp) || claims.exp <= Date.now() / 1000 ||
              typeof claims.sub !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(claims.sub)) {
            throw new Error('Microsoft returned an unexpected identity.')
          }
          return partnerIdentity(provider, claims.sub, { ...claims, email: claims.email || claims.preferred_username })
        },
      })
    }
  }
  return providers
}
