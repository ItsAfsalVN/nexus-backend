import { randomUUID } from 'node:crypto'
import { first } from './access.mjs'
import { uuid } from './actions.mjs'
import { choice, decoded, fail, json, record } from './config.mjs'

const counts = (input, fields) => {
  if (!record(input)) return null
  return Object.fromEntries(fields.flatMap(field => Number.isSafeInteger(input[field]) && input[field] >= 0 ? [[field, input[field]]] : []))
}
const errorCodes = ['invalid_input', 'access_denied', 'confirmation_required', 'routing_unavailable', 'timeout', 'upstream_error', 'other']

// The future execution adapter can record sanitized outcomes through this server-side function.
export function recordExecution(db, input) {
  const company = uuid(input.companyId, 'company ID')
  const orchestration = uuid(input.orchestrationId, 'orchestration ID')
  const user = input.userId ? uuid(input.userId, 'user ID') : null
  const conversation = input.conversationId ? uuid(input.conversationId, 'conversation ID') : null
  const correlation = input.correlationId ? uuid(input.correlationId, 'correlation ID') : randomUUID()
  const status = choice(input.status, ['succeeded', 'failed', 'cancelled'], 'execution status')
  if (!Number.isInteger(input.version) || input.version < 1) fail('Invalid configuration version.')
  const start = new Date(input.startedAt)
  const end = new Date(input.completedAt)
  const duration = end - start
  if (!input.startedAt || !input.completedAt || !Number.isFinite(duration) || duration < 0 || duration > 2147483647) fail('Invalid execution duration.')
  const request = counts(input.request, ['parameterCount', 'requestBytes'])
  const response = counts(input.response, ['recordCount', 'responseBytes'])
  const error = status === 'failed' ? { code: errorCodes.includes(input.errorCode) ? input.errorCode : 'other' } : null
  return db.transaction(async query => {
    const row = await first(query, 'SELECT config FROM orchestration_versions WHERE company_id = ? AND orchestration_id = ? AND version = ?',
      [company, orchestration, input.version])
    if (!row) fail('Configuration version not found.', 404)
    if (user && !(await first(query, 'SELECT user_id FROM memberships WHERE company_id = ? AND user_id = ?', [company, user]))) fail('Membership not found.', 404)
    const id = randomUUID()
    const { endpoint } = decoded(row.config)
    await query(`INSERT INTO execution_logs (id, company_id, user_id, conversation_id, orchestration_id, version, endpoint, status,
      started_at, completed_at, duration_ms, request_details, response_details, error_details, correlation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, company, user, conversation, orchestration, input.version, endpoint,
      status, start, end, duration, request && json(request), response && json(response), error && json(error), correlation])
    return { id, correlation }
  })
}
