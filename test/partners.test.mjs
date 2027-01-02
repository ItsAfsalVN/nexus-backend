import assert from 'node:assert/strict'
import test from 'node:test'
import { ConfidentialClientApplication } from '@azure/msal-node'
import { partnerProviders } from '../src/partners.mjs'

test('Google authorization code exchange uses PKCE and the authenticated Google subject', async t => {
  const origin = 'http://localhost:5173'
  const provider = partnerProviders(origin, { PARTNER_GOOGLE_CLIENT_ID: 'fixture', PARTNER_GOOGLE_CLIENT_SECRET: 'test' }).get('google')
  const flow = { state: 'state', challenge: 'challenge', code: 'code', verifier: 'verifier' }
  const signIn = new URL(provider.signInUrl(flow))
  assert.equal(signIn.searchParams.get('redirect_uri'), origin + '/auth/partner/google/callback')
  assert.equal(signIn.searchParams.get('state'), flow.state)
  assert.equal(signIn.searchParams.get('code_challenge'), flow.challenge)
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(request.body.get('code_verifier'), flow.verifier)
      return Response.json({ access_token: 'fixture-token' })
    }
    assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo')
    assert.equal(request.headers.Authorization, 'Bearer fixture-token')
    return Response.json({ sub: 'stable-google-subject', email: 'shared@example.test' })
  })
  const identity = await provider.finish(flow)
  assert.deepEqual(identity.partner, { provider: 'google', subject: 'stable-google-subject' })
  assert.equal(identity.microsoftIdentity, undefined)
})

test('partner Microsoft accepts both personal and work identities on the separate common authority', async t => {
  const clientId = '11111111-1111-1111-1111-111111111111'
  const provider = partnerProviders('http://localhost:5173', {
    PARTNER_MICROSOFT_CLIENT_ID: clientId, PARTNER_MICROSOFT_CLIENT_SECRET: 'fixture',
  }).get('microsoft')
  const authorize = t.mock.method(ConfidentialClientApplication.prototype, 'getAuthCodeUrl', async options => options)
  await provider.signInUrl({ state: 'state', challenge: 'challenge', nonce: 'nonce' })
  assert.equal(authorize.mock.calls[0].arguments[0].redirectUri, 'http://localhost:5173/auth/partner/microsoft/callback')
  const claims = { aud: clientId, nonce: 'nonce', exp: Date.now() / 1000 + 60, email: 'shared@example.test' }
  t.mock.method(ConfidentialClientApplication.prototype, 'acquireTokenByCode', async () => ({ idTokenClaims: claims }))
  for (const [tenant, subject] of [['9188040d-6c67-4c5b-b112-36a304b66dad', 'personal-subject'],
    ['22222222-2222-2222-2222-222222222222', 'work-subject']]) {
    Object.assign(claims, { tid: tenant, iss: `https://login.microsoftonline.com/${tenant}/v2.0`, sub: subject })
    const identity = await provider.finish({ code: 'code', verifier: 'verifier', nonce: 'nonce' })
    assert.deepEqual(identity.partner, { provider: 'microsoft', subject })
    assert.equal(identity.microsoftIdentity, undefined)
  }
  await assert.rejects(provider.finish({ code: 'code', verifier: 'verifier', nonce: 'wrong' }), /unexpected identity/)
})
