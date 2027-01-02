import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const scope = new Set(['account', 'purchase.list', 'purchase.details', 'purchase.print', 'sales.list', 'sales.details', 'sales.print'])
const wrappers = {
  'purchase.list': 'IT_DREQ_GetPurchaseOrders',
  'sales.list': 'IT_DREQ_GetSalesOrders',
  'purchase.details': 'IT_DREQ_GetPODetails',
  'sales.details': 'IT_DREQ_GetSODetails',
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' ? value.trim().slice(0, 300) || undefined : undefined
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const integer = value => Number.isSafeInteger(value) && value > 0 ? value : undefined
const currency = value => /^[a-z]{3}$/i.test(text(value) ?? '') ? value.trim().toUpperCase() : undefined
const date = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return
  const parsed = new Date(value + 'T00:00:00Z')
  if (Number.isFinite(+parsed) && parsed.toISOString().startsWith(value + 'T')) return value
}

function fail(status, message, errorCode) {
  return Object.assign(new Error(message), { status, errorCode })
}

function invalidReply() {
  return fail(502, 'The agent did not return the expected structured JDE response. Ask your workspace administrator to verify the agent connection.', 'jde_response_invalid')
}

export function publicJde(profile) {
  if (!profile) return undefined
  const { name, group, capabilities, orderTypes } = profile
  return { name, group, capabilities, orderTypes }
}

function normalizedProfile(data) {
  const addressNumber = integer(data.AddressNumber)
  const searchType = text(data.SearchType)?.toUpperCase()
  const name = text(data.AlphaName)
  const companyScope = text(data.companyScope)
  if (!addressNumber || !searchType || !name || !companyScope || !Array.isArray(data.capabilities)) throw invalidReply()
  const capabilities = [...new Set(data.capabilities.filter(value => scope.has(value)))]
    .filter(value => !value.endsWith('.print') || data.printIdempotent === true)
  const orderTypes = {}
  for (const category of ['purchase', 'sales']) {
    const values = data.orderTypes?.[category]
    orderTypes[category] = Array.isArray(values) ? values.slice(0, 100).flatMap(value => {
      const code = text(value?.code)
      return code && code.length <= 18 ? [{ code, label: text(value.label) ?? code }] : []
    }) : []
  }
  return { addressNumber, name, companyScope, group: ['V', 'C'].includes(searchType) ? searchType : 'Other', capabilities, orderTypes }
}

function payload(reply, operation, requestId) {
  const value = reply.results.find(result => result?.requestId === requestId && result?.operation === operation && result?.version === 1)
  if (!value) throw invalidReply()
  if (value.status === 'denied') throw fail(403, operation === 'authenticate'
    ? 'Your sign-in could not be matched to an authorized JDE account for this company.'
    : 'Your JDE account is not authorized for this request.')
  if (value.status === 'failed') throw fail(502, 'JDE could not complete the request.', 'jde_execution_failed')
  if (value.status !== 'ok' || !object(value.data)) throw invalidReply()
  const execution = text(value.data.jde__status)
  if (execution && execution.toUpperCase() !== 'SUCCESS') throw fail(502, 'JDE could not complete the request.', 'jde_execution_failed')
  return value.data
}

export async function verifyJde(agent, session, authentication) {
  if (session.jde && isDeepStrictEqual(session.jdeAuthentication, authentication)) return publicJde(session.jde)
  // This first turn has no prior chat history and accepts no browser-supplied identity fields.
  const control = {}
  const requestId = randomUUID()
  const request = requestEvent(requestId, 'authenticate', {}, undefined, undefined, session.agentCaller)
  if (authentication) request.value.authentication = authentication
  const reply = await agent.turn(session, control, request)
  const data = payload(reply, 'authenticate', requestId)
  if ((Object.hasOwn(data, 'isAuthenticated') && data.isAuthenticated !== true) ||
      (session.partner && (data.isAuthenticated !== true || !authentication ||
        data.companyId !== authentication.companyId || !['V', 'C'].includes(text(data.SearchType)?.toUpperCase())))) {
    throw fail(403, 'Your sign-in could not be matched to an authorized JDE account for this company.')
  }
  const profile = normalizedProfile(data)
  if (session.jde) session.chats?.clear()
  session.jde = profile
  session.jdeAuthentication = authentication
  session.jdeControl = control
  session.orderContexts = new Map()
  if (!session.partner || !session.printRequests) session.printRequests = new Map()
  return publicJde(profile)
}

export function requireJde(session, authentication = session.jdeAuthentication) {
  if (!session.jde) throw fail(403, 'Verify your JDE account before using the order workspace.')
  if (!isDeepStrictEqual(session.jdeAuthentication, authentication)) {
    throw fail(403, 'Your company’s JDE authentication changed. Sign in again to verify your account.')
  }
  return session.jde
}

function requireCapability(profile, operation) {
  if (!profile.capabilities.includes(operation)) throw fail(403, 'Your JDE account is not authorized for this request.')
}

function filterInput(value, profile, category) {
  if (value !== undefined && !object(value)) throw fail(400, 'Use valid order filters.')
  const { orderNumber, orderType, fromDate, toDate, maximumRecords = 10 } = value ?? {}
  if (orderNumber !== undefined && !integer(orderNumber)) throw fail(400, 'Enter a positive whole order number.')
  if (!integer(maximumRecords) || maximumRecords > 50) throw fail(400, 'Enter a record limit between 1 and 50.')
  if ((fromDate !== undefined && !date(fromDate)) || (toDate !== undefined && !date(toDate))) throw fail(400, 'Use valid YYYY-MM-DD dates.')
  if (fromDate && toDate && fromDate > toDate) throw fail(400, 'The start date must be on or before the end date.')
  if (orderType !== undefined && !profile.orderTypes[category].some(type => type.code === orderType)) {
    throw fail(400, 'Choose an order type available for your account.')
  }
  return {
    AddressNumber: profile.addressNumber,
    MaximumRecords: maximumRecords,
    ...(orderNumber === undefined ? {} : { OrderNumber: orderNumber }),
    ...(orderType === undefined ? {} : { OrderType: orderType }),
    ...(fromDate === undefined ? {} : { FromDate: fromDate }),
    ...(toDate === undefined ? {} : { ToDate: toDate }),
  }
}

function orderSummary(row, category, profile) {
  const orderNumber = integer(row['Order Number'])
  if (!orderNumber) throw invalidReply()
  const addressNumber = integer(row['Address Number'])
  if (addressNumber !== undefined && addressNumber !== profile.addressNumber) throw invalidReply()
  return {
    category, orderNumber, addressNumber, orderType: text(row['Order Type']),
    orderTypeDescription: text(row['Order Type_desc']), orderCompany: text(row['Order Company']),
    orderCompanyDescription: text(row['Order Company_desc']), businessUnit: text(row['Business Unit']),
    businessUnitDescription: text(row['Business Unit_desc']), addressName: text(row['Address Number_desc']),
    shipToNumber: integer(row['Ship To Number']), shipToName: text(row['Ship To Number_desc']),
    requestDate: date(row['Request Date']), orderDate: date(row['Order Date']),
    carrierNumber: integer(row['Carrier Number']),
    transportation: text(row['Mode Of Transportation']) ?? text(row['Mode of Transportation']),
    orderAmount: number(row['Order Amount']), amountOpen: number(row['Amount Open']),
    currency: currency(row['Currency Code']),
    relatedOrder: category === 'sales' ? text(row['Related PO/SO No']) : undefined,
  }
}

function orderLine(row, category) {
  const lineNumber = number(row['Line Number'])
  if (lineNumber === undefined) throw invalidReply()
  return {
    lineNumber, itemNumber: text(row['Item Number']), itemDescription: text(row['Item Number_desc']),
    description1: text(row['Description Line 1']), description2: text(row['Description Line 2']),
    lastStatus: text(row['Last Status']), lastStatusDescription: text(row['Last Status_desc']),
    nextStatus: text(row['Next Status']), nextStatusDescription: text(row['Next Status_desc']),
    quantityOrdered: number(row['Quantity Ordered']), unit: text(row['Unit Of Measure']),
    unitDescription: text(row['Unit Of Measure_desc']), extendedPrice: number(row['Extended Price']),
    quantityReceived: category === 'purchase' ? number(row['Quantity Received']) : undefined,
    unitPrice: number(row[category === 'purchase' ? 'Unit Cost' : 'Unit Price']),
    documentNumber: category === 'sales' ? integer(row['Document Number']) : undefined,
  }
}

function rowset(data, operation, normalize, limit) {
  const wrapper = data[wrappers[operation]]
  if (!object(wrapper) || !Array.isArray(wrapper.rowset) || !wrapper.rowset.every(object) ||
      !Number.isSafeInteger(wrapper.records) || wrapper.records < 0 || typeof wrapper.moreRecords !== 'boolean') {
    throw invalidReply()
  }
  return {
    records: wrapper.rowset.slice(0, limit).map(normalize),
    recordCount: wrapper.records,
    moreRecords: wrapper.moreRecords || wrapper.rowset.length > limit || wrapper.records > wrapper.rowset.length,
  }
}

function rememberOrder(session, order) {
  const ref = randomUUID()
  if (session.orderContexts.size >= 1000) session.orderContexts.delete(session.orderContexts.keys().next().value)
  session.orderContexts.set(ref, order)
  return { ...order, ref }
}

function accountInfo(data, profile) {
  if (data.AddressNumber !== undefined && data.AddressNumber !== profile.addressNumber) throw invalidReply()
  return {
    name: text(data.AlphaName), addressBookId: text(data.LongAddressNumber) ?? integer(data.LongAddressNumber),
    businessUnit: text(data.BusinessUnit),
    addressLine: text(data.AddressLine), city: text(data.City), country: text(data.Country),
    county: text(data.CountyAddress), state: text(data.State), postalCode: text(data.PostalCode),
  }
}

function requestEvent(requestId, operation, input, profile, context, caller) {
  return {
    type: 'event', name: 'nexus.jde.request',
    value: { version: 1, requestId, operation, input, companyScope: profile?.companyScope, context, caller },
  }
}

async function exchange(agent, session, conversation, operation, input, context, requestId = randomUUID()) {
  const reply = await agent.turn(session, conversation,
    requestEvent(requestId, operation, input, session.jde, context, session.agentCaller))
  return { data: payload(reply, operation, requestId) }
}

export async function actionJde(agent, session, body) {
  const profile = requireJde(session)
  const operation = body?.operation
  requireCapability(profile, operation)
  const category = operation.split('.')[0]
  // Reuse the profile's control conversation, which never receives user-authored chat.
  if (session.jdeControl.closed) session.jdeControl = {}
  const control = session.jdeControl
  if (operation.endsWith('.list')) {
    const input = filterInput(body.filters, profile, category)
    const { data } = await exchange(agent, session, control, operation, input)
    const result = rowset(data, operation, row => orderSummary(row, category, profile), input.MaximumRecords)
    return { type: 'orders', category, ...result, records: result.records.map(row => rememberOrder(session, row)) }
  }
  if (operation === 'account') {
    const { data } = await exchange(agent, session, control, operation, { AddressNumber: profile.addressNumber })
    return { type: 'account', account: accountInfo(data, profile) }
  }
  const order = typeof body.orderRef === 'string' ? session.orderContexts.get(body.orderRef) : undefined
  if (!order || category !== order.category) throw fail(404, 'This order selection is unavailable. Search for the order again.')
  const context = { orderCompany: order.orderCompany }
  const input = { AddressNumber: profile.addressNumber, ...(order.orderType ? { OrderType: order.orderType } : {}) }
  if (operation.endsWith('.details')) {
    const { data } = await exchange(agent, session, control, operation, { ...input, OrderNumber: order.orderNumber }, context)
    return {
      type: 'details', category, order,
      ...rowset(data, operation, row => orderLine(row, category), 500),
    }
  }
  if (body.confirmed !== true) throw fail(400, 'Confirm the print request before submitting it.')
  const partnerScope = session.partner ? [session.company.id, profile.companyScope, profile.addressNumber] : []
  const printKey = JSON.stringify([...partnerScope, category, order.orderNumber, order.orderType, order.orderCompany])
  const previous = session.printRequests.get(printKey)
  if (previous?.result) return previous.result
  if (previous) throw fail(409, 'This print request is already submitted or its outcome is unknown. Check with your print administrator.')
  if (session.printRequests.size >= 500) throw fail(429, 'This session has reached its print request limit.')
  const print = { requestId: randomUUID() }
  session.printRequests.set(printKey, print)
  const uncertain = () => fail(502, 'JDE did not confirm print submission. Check with your print administrator before trying again.', 'jde_print_unconfirmed')
  let result
  try {
    result = await exchange(agent, session, control, operation, { ...input, OrderNo: order.orderNumber }, context, print.requestId)
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error
    throw uncertain()
  }
  const jobNumber = integer(result.data['Job Number'])
  if (!jobNumber) throw uncertain()
  print.result = { type: 'print', orderNumber: order.orderNumber, jobNumber }
  return print.result
}

export async function chatJde(agent, session, conversation, message) {
  const profile = requireJde(session)
  const requestId = randomUUID()
  const reply = await agent.turn(session, conversation,
    requestEvent(requestId, 'chat', { text: message, AddressNumber: profile.addressNumber }, profile, undefined, session.agentCaller))
  const replies = reply.replies
  for (const result of reply.results) {
    const operation = result?.operation
    if (result?.requestId !== requestId || result?.version !== 1 || !profile.capabilities.includes(operation) ||
        operation.endsWith('.print')) continue
    const data = payload(reply, operation, requestId)
    const category = operation.split('.')[0]
    let structured
    if (operation === 'account') {
      structured = { type: 'account', account: accountInfo(data, profile) }
    } else if (operation.endsWith('.list')) {
      const rows = rowset(data, operation, row => orderSummary(row, category, profile), 50)
      structured = { type: 'orders', category, ...rows, records: rows.records.map(row => rememberOrder(session, row)) }
    } else if (operation.endsWith('.details')) {
      structured = {
        type: 'details', category, orderNumber: integer(result.orderNumber),
        ...rowset(data, operation, row => orderLine(row, category), 500),
      }
    }
    if (structured) replies.push({ text: '', actions: [], structured })
  }
  return { replies, closed: reply.closed }
}
