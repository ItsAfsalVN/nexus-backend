import assert from 'node:assert/strict'
import test from 'node:test'
import { ConfidentialClientApplication } from '@azure/msal-node'
import { actionJde, chatJde, publicJde, requireJde, verifyJde } from '../src/jde.mjs'
import { microsoft } from '../src/microsoft.mjs'

const identity = {
  AddressNumber: 8017, AlphaName: 'Test Member', SearchType: 'C', companyScope: 'test-company',
  capabilities: ['account', 'purchase.list', 'purchase.details', 'purchase.print', 'sales.list', 'sales.details', 'sales.print'],
  orderTypes: { purchase: [{ code: 'T1', label: 'Test PO' }], sales: [{ code: 'T2', label: 'Test SO' }] },
  printIdempotent: true,
}
const order = {
  'Order Number': 713, 'Order Type': 'T1', 'Order Company': 'TEST', 'Address Number': identity.AddressNumber,
  'Order Date': '2026-06-01', 'Order Amount': 123.4567, 'Amount Open': 0, 'Currency Code': 'KWD',
}
const line = {
  'Line Number': 1.125, 'Item Number': 'T-1', 'Description Line 1': 'Fixture',
  'Last Status': '10', 'Last Status_desc': 'Received', 'Next Status': '20', 'Next Status_desc': 'Review',
  'Quantity Ordered': 0.5, 'Unit Of Measure': 'EA', 'Unit Of Measure_desc': 'Each', 'Extended Price': 0.012345,
}
const wrapped = (key, rowset, moreRecords = false) => ({ [key]: { tableId: 'fixture', rowset, records: rowset.length, moreRecords } })
const ok = data => ({ status: 'ok', data })

function fixture(overrides = {}) {
  const requests = []
  const handlers = {
    authenticate: () => ok(identity),
    account: () => ok({ AddressNumber: identity.AddressNumber, AlphaName: identity.AlphaName, City: 'Fixture City' }),
    'purchase.list': () => ok(wrapped('IT_DREQ_GetPurchaseOrders', [{ ...order, 'Mode Of Transportation': 'Ocean' }], true)),
    'sales.list': () => ok(wrapped('IT_DREQ_GetSalesOrders', [{ ...order, 'Order Type': 'T2', 'Mode of Transportation': 'Road', 'Total Cost': 100, 'Related PO/SO No': 'REL-1' }])),
    'purchase.details': () => ok(wrapped('IT_DREQ_GetPODetails', [{ ...line, 'Quantity Received': 0, 'Unit Cost': 0.02469 }])),
    'sales.details': () => ok(wrapped('IT_DREQ_GetSODetails', [{ ...line, 'Document Number': 51, 'Unit Price': 0.02469 }])),
    'purchase.print': () => ok({ 'Job Number': 901, 'Execution Server': 'internal', jde__status: 'SUCCESS' }),
    'sales.print': () => ok({ 'Job Number': 902, jde__status: 'SUCCESS' }),
    ...overrides,
  }
  const agent = {
    async turn(_session, conversation, request) {
      const value = request.value
      assert.equal(request.type, 'event')
      assert.equal(request.name, 'nexus.jde.request')
      requests.push({ ...value, conversation })
      const response = await handlers[value.operation](value)
      if (response.replies) return response
      return { results: [{ version: 1, operation: value.operation, requestId: value.requestId, ...response }], replies: [], closed: false }
    },
  }
  return { agent, session: {}, requests }
}

test('JDE is required before chat or operations and a failed verification grants no access', async () => {
  const { agent, session, requests } = fixture({ authenticate: () => ({ status: 'denied' }) })
  await assert.rejects(actionJde(agent, session, { operation: 'sales.list' }), { status: 403 })
  await assert.rejects(chatJde(agent, session, {}, 'Show orders'), { status: 403 })
  assert.equal(requests.length, 0)
  await assert.rejects(verifyJde(agent, session), { status: 403 })
  assert.equal(publicJde(session.jde), undefined)
  assert.deepEqual(requests[0].input, {})
  assert.equal(requests[0].companyScope, undefined)
})

test('verification sends the server-selected company orchestration and rejects stale profiles', async () => {
  const { agent, session, requests } = fixture()
  const authentication = { companyId: 'company-a', orchestration: 'IT_ORCH_VerifyCompanyUser', baseUrl: 'https://jde.example.test:8443' }
  await verifyJde(agent, session, authentication)
  assert.deepEqual(requests[0].authentication, authentication)
  assert.deepEqual(requests[0].input, {})
  await verifyJde(agent, session, { ...authentication })
  assert.equal(requests.length, 1)
  assert.throws(() => requireJde(session, { ...authentication, orchestration: 'IT_ORCH_VerifyOtherUser' }), { status: 403 })
  assert.equal(requireJde(session, authentication).addressNumber, identity.AddressNumber)
})

test('JDE authentication rejects an explicit no-match response even when execution succeeds', async () => {
  const { agent, session } = fixture({ authenticate: () => ok({ ...identity, isAuthenticated: false }) })
  await assert.rejects(verifyJde(agent, session), { status: 403 })
  assert.equal(session.jde, undefined)
})

test('partner verification requires an affirmative vendor or customer match in the selected company', async () => {
  const authentication = { companyId: 'company-a', orchestration: 'IT_ORCH_VerifyCompanyUser' }
  for (const reply of [identity, { ...identity, isAuthenticated: true, companyId: 'company-b' },
    { ...identity, SearchType: 'E', isAuthenticated: true, companyId: 'company-a' }]) {
    const { agent, session } = fixture({ authenticate: () => ok(reply) })
    session.partner = { provider: 'google', subject: 'account-id' }
    await assert.rejects(verifyJde(agent, session, authentication), { status: 403 })
    assert.throws(() => requireJde(session), { status: 403 })
  }
  const { agent, session, requests } = fixture({
    authenticate: () => ok({ ...identity, isAuthenticated: true, companyId: authentication.companyId }),
  })
  session.partner = { provider: 'google', subject: 'account-id' }
  session.agentCaller = { ...session.partner, companyId: authentication.companyId }
  assert.equal((await verifyJde(agent, session, authentication)).group, 'C')
  await actionJde(agent, session, { operation: 'account' })
  assert.deepEqual(requests[1].caller, session.agentCaller)
  assert.equal(requests[1].companyScope, identity.companyScope)
  assert.throws(() => requireJde(session, { ...authentication, companyId: 'company-b' }), { status: 403 })
})

test('V, C and Other are display groups and no permission is inferred from SearchType', async () => {
  for (const [searchType, group] of [['v', 'V'], ['C', 'C'], ['E', 'Other']]) {
    const { agent, session, requests } = fixture({
      authenticate: () => ok({ ...identity, SearchType: searchType, capabilities: ['account', 'purchase.print', 'unsupported'], printIdempotent: false }),
    })
    const profile = await verifyJde(agent, session)
    assert.equal(profile.group, group)
    assert.deepEqual(profile.capabilities, ['account'])
    assert.equal(profile.addressNumber, undefined)
    await verifyJde(agent, session)
    await assert.rejects(actionJde(agent, session, { operation: 'purchase.list' }), { status: 403 })
    assert.equal(requests.length, 1)
  }
})

test('lists apply validated filters and normalize only the JDE rowset', async () => {
  const { agent, session, requests } = fixture()
  await verifyJde(agent, session)
  for (const invalid of [{ orderNumber: 2.5 }, { maximumRecords: 51 }, { fromDate: '2026-02-30' },
    { fromDate: '2026-12-28', toDate: '2026-12-01' }, { orderType: 'unlisted' }]) {
    await assert.rejects(actionJde(agent, session, { operation: 'purchase.list', filters: invalid }), { status: 400 })
  }
  const purchase = await actionJde(agent, session, { operation: 'purchase.list' })
  assert.deepEqual(requests[1].input, { AddressNumber: identity.AddressNumber, MaximumRecords: 10 })
  assert.equal(requests[0].conversation, requests[1].conversation)
  assert.equal(purchase.records[0].transportation, 'Ocean')
  assert.equal(purchase.records[0].amountOpen, 0)
  assert.equal(purchase.records[0].orderAmount, 123.4567)
  assert.equal(purchase.moreRecords, true)
  assert.equal(purchase.records[0].totalCost, undefined)
  const sales = await actionJde(agent, session, { operation: 'sales.list', filters: {
    orderNumber: 713, orderType: 'T2', fromDate: '2026-06-01', toDate: '2026-06-30', maximumRecords: 50, AddressNumber: 9999,
  } })
  assert.deepEqual(requests[2].input, {
    AddressNumber: identity.AddressNumber, OrderNumber: 713, OrderType: 'T2', FromDate: '2026-06-01', ToDate: '2026-06-30', MaximumRecords: 50,
  })
  assert.equal(requests[2].companyScope, identity.companyScope)
  assert.equal(sales.records[0].transportation, 'Road')
  assert.equal(sales.records[0].relatedOrder, 'REL-1')
  assert.equal(sales.records[0].totalCost, undefined)
})

test('details use OrderNumber, session-owned references, and category-specific line fields', async () => {
  const { agent, session, requests } = fixture()
  const stranger = {}
  await verifyJde(agent, session)
  await verifyJde(agent, stranger)
  for (const category of ['purchase', 'sales']) {
    const list = await actionJde(agent, session, { operation: `${category}.list` })
    const selection = { operation: `${category}.details`, orderRef: list.records[0].ref }
    await assert.rejects(actionJde(agent, stranger, selection), { status: 404 })
    await assert.rejects(actionJde(agent, session, { ...selection, operation: category === 'purchase' ? 'sales.details' : 'purchase.details' }), { status: 404 })
    const result = await actionJde(agent, session, selection)
    assert.deepEqual(requests.at(-1).input, { AddressNumber: identity.AddressNumber, OrderNumber: 713, OrderType: category === 'purchase' ? 'T1' : 'T2' })
    assert.deepEqual(requests.at(-1).context, { orderCompany: 'TEST' })
    assert.equal(result.order.currency, 'KWD')
    assert.equal(result.records[0].lineNumber, 1.125)
    assert.equal(result.records[0].extendedPrice, 0.012345)
    assert.equal(result.records[0].lastStatusDescription, 'Received')
    assert.equal(result.records[0].unitDescription, 'Each')
    assert.equal(result.records[0].quantityReceived, category === 'purchase' ? 0 : undefined)
    assert.equal(result.records[0].documentNumber, category === 'sales' ? 51 : undefined)
  }
})

test('print requires explicit confirmation, uses OrderNo, and blocks duplicate in-flight or uncertain submissions', async () => {
  let release
  const queued = new Promise(resolve => { release = resolve })
  const { agent, session, requests } = fixture({ 'purchase.print': () => queued, 'sales.print': () => ({ status: 'failed' }) })
  await verifyJde(agent, session)
  const purchase = await actionJde(agent, session, { operation: 'purchase.list' })
  const purchaseRequest = { operation: 'purchase.print', orderRef: purchase.records[0].ref }
  await assert.rejects(actionJde(agent, session, purchaseRequest), { status: 400 })
  const pending = actionJde(agent, session, { ...purchaseRequest, confirmed: true })
  await assert.rejects(actionJde(agent, session, { ...purchaseRequest, confirmed: true }), { status: 409 })
  release(ok({ 'Job Number': 901, jde__status: 'SUCCESS', 'Execution Server': 'internal' }))
  const print = await pending
  assert.deepEqual(print, { type: 'print', orderNumber: 713, jobNumber: 901 })
  assert.deepEqual(requests.at(-1).input, { AddressNumber: identity.AddressNumber, OrderNo: 713, OrderType: 'T1' })
  assert.deepEqual(await actionJde(agent, session, { ...purchaseRequest, confirmed: true }), print)
  assert.equal(requests.filter(request => request.operation === 'purchase.print').length, 1)
  const sales = await actionJde(agent, session, { operation: 'sales.list' })
  const salesRequest = { operation: 'sales.print', orderRef: sales.records[0].ref, confirmed: true }
  await assert.rejects(actionJde(agent, session, salesRequest), { status: 502 })
  await assert.rejects(actionJde(agent, session, salesRequest), { status: 409 })
  assert.equal(requests.filter(request => request.operation === 'sales.print').length, 1)
})

test('account, empty, mismatched row identity, and execution failure are handled explicitly', async () => {
  const { agent, session } = fixture({
    'purchase.list': () => ok(wrapped('IT_DREQ_GetPurchaseOrders', [])),
    'sales.list': () => ok(wrapped('IT_DREQ_GetSalesOrders', [{ ...order, 'Address Number': 789 }])),
    'purchase.details': () => ok({ jde__status: 'ERROR' }),
  })
  await verifyJde(agent, session)
  const account = await actionJde(agent, session, { operation: 'account', AddressNumber: 100 })
  assert.equal(account.account.city, 'Fixture City')
  const empty = await actionJde(agent, session, { operation: 'purchase.list' })
  assert.deepEqual(empty.records, [])
  assert.equal(empty.moreRecords, false)
  await assert.rejects(actionJde(agent, session, { operation: 'sales.list' }), { status: 502 })
})

test('sales print displays the actual job, and an unsuccessful detail orchestration exposes no rows', async () => {
  const { agent, session, requests } = fixture({
    'sales.details': () => ok({ ...wrapped('IT_DREQ_GetSODetails', [line]), jde__status: 'ERROR' }),
  })
  await verifyJde(agent, session)
  const list = await actionJde(agent, session, { operation: 'sales.list' })
  const orderRef = list.records[0].ref
  await assert.rejects(actionJde(agent, session, { operation: 'sales.details', orderRef }), { status: 502 })
  assert.deepEqual(await actionJde(agent, session, { operation: 'sales.print', orderRef, confirmed: true }),
    { type: 'print', orderNumber: 713, jobNumber: 902 })
  assert.deepEqual(requests.at(-1).input, { AddressNumber: identity.AddressNumber, OrderNo: 713, OrderType: 'T2' })
})

test('chat retains Markdown, accepts correlated authorized reads, and suppresses print events', async () => {
  const { agent, session } = fixture({
    // Only the correlated read can become an interactive response.
    chat: request => ({
      replies: [{ text: 'Here is the **order**.', actions: [] }], closed: false,
      results: [
        { version: 1, requestId: 'mismatched', operation: 'sales.details', status: 'ok', data: {} },
        { version: 1, requestId: request.requestId, operation: 'sales.print', status: 'ok', data: { 'Job Number': 99 } },
        { version: 1, requestId: request.requestId, operation: 'sales.details', status: 'ok', orderNumber: 713,
          data: wrapped('IT_DREQ_GetSODetails', [line]) },
      ],
    }),
  })
  await verifyJde(agent, session)
  const result = await chatJde(agent, session, {}, 'Show details')
  assert.equal(result.replies.length, 2)
  assert.equal(result.replies[0].text, 'Here is the **order**.')
  assert.equal(result.replies[1].structured.orderNumber, 713)
  assert.equal(result.replies[1].structured.order, undefined)
})

test('the installed Agents SDK transports custom request and typed result activities', async context => {
  const tenant = '11111111-1111-1111-1111-111111111111'
  const connectionUrl = 'https://example.00.environment.api.powerplatform.com/copilotstudio/example/conversations'
  const microsoftAgent = microsoft({
    tenantId: tenant, clientId: tenant, clientSecret: 'fixture',
    connection: { directConnectUrl: connectionUrl }, origin: 'http://localhost:3000',
  })
  const client = {
    async acquireTokenSilent() { return { accessToken: 'sdk-test-token' } },
  }
  const session = { client, account: { username: 'fixture@example.test' } }
  const headers = { 'Content-Type': 'text/event-stream' }
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    const body = JSON.parse(init.body)
    if (path.endsWith('/conversations')) {
      assert.equal(body.emitStartConversationEvent, false)
      return new Response('event: activity\ndata: {"type":"event","conversation":{"id":"test-conversation"}}\n\nevent: end\ndata: {}\n\n', { headers })
    }
    assert.equal(body.conversationId, 'test-conversation')
    assert.equal(body.activity.name, 'nexus.jde.request')
    const { operation, requestId } = body.activity.value
    assert.equal(operation, 'authenticate')
    const result = JSON.stringify({ type: 'event', name: 'nexus.jde.result',
      value: { operation, requestId, version: 1, ...ok(identity) } })
    return new Response('event: activity\ndata: ' + result + '\n\nevent: end\ndata: {}\n\n', { headers })
  })
  const result = await verifyJde(microsoftAgent, session)
  assert.equal(result.name, identity.AlphaName)
  assert.equal(result.group, 'C')
})

test('partner verification calls the dedicated agent with the application token', async context => {
  const tenantId = '11111111-1111-1111-1111-111111111111'
  const partner = { provider: 'microsoft', subject: 'verified-subject' }
  const authentication = { companyId: 'company-a', orchestration: 'IT_ORCH_VerifyCompanyUser' }
  const agent = microsoft({
    tenantId, clientId: tenantId, clientSecret: 'web-fixture', origin: 'http://localhost:5173',
    connection: { directConnectUrl: 'https://example.00.environment.api.powerplatform.com/copilotstudio/company/conversations' },
    partnerConnection: { directConnectUrl: 'https://example.00.environment.api.powerplatform.com/copilotstudio/partner/conversations' },
    service: { clientId: '22222222-2222-2222-2222-222222222222', clientSecret: 'agent-fixture' },
  })
  const token = context.mock.method(ConfidentialClientApplication.prototype, 'acquireTokenByClientCredential',
    async () => ({ accessToken: 'application-fixture' }))
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = new URL(url).pathname
    assert.match(path, /\/copilotstudio\/partner\//)
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer application-fixture')
    const headers = { 'Content-Type': 'text/event-stream' }
    if (path.endsWith('/conversations')) {
      return new Response('event: activity\ndata: {"type":"event","conversation":{"id":"partner-conversation"}}\n\nevent: end\ndata: {}\n\n', { headers })
    }
    const { activity } = JSON.parse(init.body)
    const { operation, requestId, caller } = activity.value
    assert.equal(operation, 'authenticate')
    assert.deepEqual(caller, { ...partner, companyId: authentication.companyId })
    const data = { ...identity, isAuthenticated: true, companyId: authentication.companyId }
    const result = JSON.stringify({ type: 'event', name: 'nexus.jde.result', value: { operation, requestId, version: 1, ...ok(data) } })
    return new Response('event: activity\ndata: ' + result + '\n\nevent: end\ndata: {}\n\n', { headers })
  })
  const session = { partner, agentCaller: { ...partner, companyId: authentication.companyId } }
  assert.equal((await verifyJde(agent, session, authentication)).group, 'C')
  assert.equal(token.mock.callCount(), 1)
})

test('shared-agent sign-in rejects unenrolled tenant claims and forwards only verified caller context', async context => {
  const host = '11111111-1111-1111-1111-111111111111'
  const customer = '22222222-2222-2222-2222-222222222222'
  const objectId = '33333333-3333-3333-3333-333333333333'
  const service = microsoft({
    tenantId: host, clientId: host, clientSecret: 'web-fixture', origin: 'http://localhost:3000',
    connection: { directConnectUrl: 'https://example.00.environment.api.powerplatform.com/copilotstudio/example/conversations' },
    s2s: { tenants: [customer], clientId: objectId, clientSecret: 'agent-fixture' },
  })
  const finish = tenantId => service.finish({
    async acquireTokenByCode() {
      return { tenantId, account: { username: 'fixture@example.test' },
        idTokenClaims: { oid: objectId, nonce: 'verified' }, accessToken: 'graph-fixture' }
    },
  }, { code: 'fixture', verifier: 'fixture', nonce: 'verified' })
  await assert.rejects(finish(host), { errorCode: 'unexpected_identity' })
  context.mock.method(globalThis, 'fetch', async () => Response.json({}))
  const session = await finish(customer)
  const { agent, requests } = fixture()
  await verifyJde(agent, session)
  assert.deepEqual(requests[0].caller, { tenantId: customer, objectId })
})

test('company self-service accepts a new Entra tenant and requires a verified Global Administrator claim to register', async context => {
  const host = '11111111-1111-1111-1111-111111111111'
  const customer = '22222222-2222-2222-2222-222222222222'
  const objectId = '33333333-3333-3333-3333-333333333333'
  const settings = { tenantId: host, clientId: host, clientSecret: 'fixture', origin: 'http://localhost:5173', selfOnboarding: true }
  const provider = microsoft(settings)
  const localProvider = microsoft({ ...settings, localCompanyRegistration: true })
  context.mock.method(globalThis, 'fetch', async () => Response.json({}))
  const claims = { tid: customer, iss: `https://login.microsoftonline.com/${customer}/v2.0`, aud: host, oid: objectId,
    exp: Date.now() / 1000 + 3600, nonce: 'verified' }
  const finish = (extra = {}, hostOnly = false, auth = provider) => auth.finish({ async acquireTokenByCode() {
    return { tenantId: customer, idTokenClaims: { ...claims, ...extra }, account: { username: 'fixture@example.test' }, accessToken: 'fixture' }
  } }, { code: 'fixture', verifier: 'fixture', nonce: 'verified', hostOnly })
  assert.equal((await finish()).companyClaimExpires, undefined)
  assert.ok((await finish({ wids: ['62e90394-69f5-4237-9190-012177145e10'] })).companyClaimExpires > Date.now())
  assert.ok((await finish({}, false, localProvider)).companyClaimExpires > Date.now())
  await assert.rejects(finish({ nonce: 'wrong' }, false, localProvider), { errorCode: 'nonce_mismatch' })
  await assert.rejects(finish({ iss: 'https://login.microsoftonline.com/unrelated/v2.0' }), { errorCode: 'unexpected_identity' })
  await assert.rejects(finish({}, true), { errorCode: 'unexpected_identity' })
})
