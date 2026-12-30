import Ajv from 'ajv'
import Ajv2019 from 'ajv/dist/2019.js'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { parseDocument } from 'yaml'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'

export const endpointPattern = /^[A-Za-z][A-Za-z0-9_]{0,159}$/
export const toolPattern = /^[a-zA-Z0-9_-]{1,64}$/
export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export const slugPattern = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
export const operations = ['read_only', 'report_submission', 'data_modification', 'authentication']
export const defaultVerificationOrchestration = 'IT_ORCH_AuthenticateUser'
export const isAuthenticationOrchestration = (operation, endpoint) =>
  operation === 'authentication' || endpoint.toLowerCase() === defaultVerificationOrchestration.toLowerCase()
export const roles = ['company_admin', 'user']
export const json = value => JSON.stringify(value)
export const decoded = value => typeof value === 'string' ? JSON.parse(value) : value
export const own = (object, key) => Object.hasOwn(object ?? {}, key)
export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status })
}
export function object(value, name) {
  if (!record(value)) fail(name + ' must be an object.')
  return value
}
export function string(value, name, max, required = true, pattern) {
  if (value == null && !required) return ''
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max || (pattern && !pattern.test(value.trim()))) {
    fail('Enter a valid ' + name + '.')
  }
  return value.trim()
}
export function choice(value, choices, name) {
  if (!choices.includes(value)) fail('Select a valid ' + name + '.')
  return value
}
export function boolean(value, name) {
  if (typeof value !== 'boolean') fail(name + ' must be true or false.')
  return value
}
export function list(value, name, transform = item => item) {
  if (!Array.isArray(value) || value.length > 200) fail(name + ' must be a list of at most 200 items.')
  return [...new Set(value.map(transform))]
}
export function bounded(value, label) {
  let nodes = 0
  function visit(item, depth) {
    if (++nodes > 9000 || depth > 35) fail(label + ' is too complex.')
    if (item instanceof Date || (typeof item === 'number' && !Number.isFinite(item))) fail(label + ' must contain JSON values.')
    if (Array.isArray(item)) item.forEach(child => visit(child, depth + 1))
    else if (record(item)) Object.values(item).forEach(child => visit(child, depth + 1))
    else if (item !== null && !['string', 'number', 'boolean'].includes(typeof item)) fail(label + ' must contain JSON values.')
  }
  visit(value, 0)
  return value
}

const drafts = new Map([
  ['http://json-schema.org/draft-07/schema', Ajv],
  ['https://json-schema.org/draft-07/schema', Ajv],
  ['https://json-schema.org/draft/2019-09/schema', Ajv2019],
  ['https://json-schema.org/draft/2020-12/schema', Ajv2020],
])
function schemaEnvironment(schema) {
  const draft = schema?.$schema?.replace(/#$/, '') ?? 'http://json-schema.org/draft-07/schema'
  const Validator = drafts.get(draft)
  if (!Validator) fail('Use JSON Schema draft 7, 2019-09 or 2020-12.')
  const validator = new Validator({ strict: false, allErrors: false, ownProperties: true })
  addFormats(validator)
  const normalized = draft === 'https://json-schema.org/draft-07/schema' ? { ...schema, $schema: 'http://json-schema.org/draft-07/schema#' } : schema
  return { validator, normalized }
}

function compile(schema, label) {
  try {
    const { validator, normalized } = schemaEnvironment(schema)
    return validator.compile(normalized)
  } catch (error) {
    fail(label + ' is invalid. ' + error.message.slice(0, 350))
  }
}
export function schema(value, label) {
  if (typeof value !== 'boolean' && !record(value)) fail(label + ' must be a JSON Schema.')
  bounded(value, label)
  compile(value, label)
  return value
}

function pointerParts(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || /~(?![01])/.test(path)) fail('Use a JSON Pointer beginning with /.')
  return path.slice(1).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))
}
const pointerKey = value => value.replace(/~/g, '~0').replace(/\//g, '~1')
export function inputParameterCount(schema) {
  const visited = new Set()
  const properties = new Set()
  function visit(node) {
    if (!record(node) || visited.has(node)) return
    visited.add(node)
    for (const name of Object.keys(node.properties ?? {})) properties.add(name)
    for (const key of ['allOf', 'anyOf', 'oneOf']) {
      if (Array.isArray(node[key])) node[key].forEach(visit)
    }
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/') && !/~(?![01])/.test(node.$ref)) {
      let target = schema
      for (const part of pointerParts(node.$ref.slice(1))) {
        if (!own(target, part)) return
        target = target[part]
      }
      visit(target)
    }
  }
  visit(schema)
  return properties.size
}

function pathSchema(node, parts) {
  for (const part of parts) {
    if (!own(node?.properties, part)) fail('Parameter source must match a declared input property.')
    node = node.properties[part]
  }
  return node
}
const projectionKeywords = new Set([
  '$schema', 'type', 'title', 'description', 'properties', 'required', 'additionalProperties', 'deprecated', 'x-nexus-order',
])
export function agentSchema(input, sources) {
  const trusted = Object.entries(sources).filter(([, source]) => source.kind !== 'user')
  if (!trusted.length) return input
  const exposed = structuredClone(input)
  for (const [path] of trusted) {
    const parts = pointerParts(path)
    const last = parts.pop()
    let node = exposed
    for (let depth = 0; depth <= parts.length; depth += 1) {
      if (node.type !== 'object' || Object.keys(node).some(keyword => !projectionKeywords.has(keyword)) ||
        (own(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean')) {
        fail('Trusted parameter sources require explicit object properties. Move conditional or composite rules out of the containing object.')
      }
      node.additionalProperties = false
      if (depth === parts.length) {
        delete node.properties[last]
        if (node.required) node.required = node.required.filter(name => name !== last)
        if (Array.isArray(node['x-nexus-order'])) node['x-nexus-order'] = node['x-nexus-order'].filter(name => name !== last)
      } else node = pathSchema(node, [parts[depth]])
    }
  }
  return exposed
}

function sampleBody(node) {
  if (own(node, 'default')) return node.default
  if (node?.type === 'object') return Object.fromEntries(Object.entries(node.properties ?? {}).flatMap(([name, child]) => {
    const value = sampleBody(child)
    return value === undefined ? [] : [[name, value]]
  }))
}

export function preview(config) {
  const inputSchema = agentSchema(config.inputSchema, config.sources)
  const body = sampleBody(inputSchema) ?? {}
  for (const [path, source] of Object.entries(config.sources)) {
    if (source.kind !== 'fixed') continue
    const parts = pointerParts(path)
    const final = parts.pop()
    let node = body
    for (const key of parts) {
      if (!own(node, key) || !record(node[key])) Object.defineProperty(node, key, { value: {}, enumerable: true, configurable: true, writable: true })
      node = node[key]
    }
    Object.defineProperty(node, final, { value: source.value, enumerable: true, configurable: true, writable: true })
  }
  return {
    tool: { name: config.toolName, description: config.description, inputSchema },
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema,
    sources: config.sources,
    instructions: config.instructions,
    requiresConfirmation: config.requiresConfirmation,
    example: { endpoint: config.endpoint, body },
    unresolved: Object.entries(config.sources).filter(([, source]) => ['identity', 'company'].includes(source.kind)).map(([path]) => path),
  }
}

function presentation(value) {
  const input = object(value ?? {}, 'Output presentation')
  return {
    dataPath: input.dataPath ? checkedPath(input.dataPath) : '',
    recordPath: input.recordPath ? checkedPath(input.recordPath) : '',
    fields: list(input.fields ?? [], 'Presentation fields', entry => {
      object(entry, 'Presentation field')
      return {
        path: checkedPath(entry.path),
        label: string(entry.label, 'field label', 160, false),
        description: string(entry.description, 'field description', 1000, false),
        hidden: boolean(entry.hidden ?? false, 'Hidden field'),
        default: boolean(entry.default ?? false, 'Default field'),
      }
    }),
    dateFormat: string(input.dateFormat, 'date format preference', 100, false),
    table: string(input.table, 'table preferences', 2000, false),
  }
}
function checkedPath(input) {
  const value = string(input, 'JSON Pointer', 500)
  pointerParts(value)
  return value
}

export function configuration(input) {
  object(input, 'Configuration')
  const inputSchema = schema(input.inputSchema, 'Input schema')
  if (!record(inputSchema) || inputSchema.type !== 'object') fail('The input schema must declare an object at the root.')
  const outputSchema = schema(input.outputSchema, 'Output schema')
  const mapping = object(input.sources ?? {}, 'Parameter sources')
  const paths = Object.keys(mapping)
  if (paths.length > 200) fail('Configure at most 200 parameter sources.')
  let fixedValidator
  const schemaId = 'https://nexus.invalid/input-schema'
  const sources = Object.fromEntries(Object.entries(mapping).map(([path, entry]) => {
    const parts = pointerParts(path)
    pathSchema(inputSchema, parts)
    object(entry, 'Parameter source')
    const kind = choice(entry.kind, ['user', 'identity', 'fixed', 'company'], 'parameter source')
    if (kind !== 'user' && paths.some(other => other.startsWith(path + '/'))) fail('A trusted source cannot also have child mappings.')
    if (kind === 'fixed') {
      const value = bounded(entry.value, 'Fixed value')
      let check
      try {
        if (!fixedValidator) {
          const { validator, normalized } = schemaEnvironment(inputSchema)
          fixedValidator = validator.addSchema(normalized, schemaId)
        }
        const location = parts.map(name => '/properties/' + encodeURIComponent(pointerKey(name))).join('')
        check = fixedValidator.getSchema(schemaId + '#' + location)
      } catch {
        fail('Could not resolve the schema for a fixed parameter value.')
      }
      if (!check?.(value)) fail('A fixed value does not match its parameter schema.')
      return [path, { kind, value }]
    }
    if (kind === 'identity' || kind === 'company') return [path, { kind, path: checkedPath(entry.path) }]
    return [path, { kind }]
  }))
  const projected = agentSchema(inputSchema, sources)
  if (projected !== inputSchema) schema(projected, 'Agent input schema')
  const permission = withoutClassifications(object(input.permissions ?? {}, 'Permissions'))
  const permissions = {
    mode: choice(permission.mode ?? 'restricted', ['members', 'restricted'], 'permission mode'),
    roles: list(permission.roles ?? [], 'Allowed roles', value => choice(value, roles, 'application role')),
    users: list(permission.users ?? [], 'Allowed users', value => string(value, 'user ID', 36, true, uuidPattern).toLowerCase()),
  }
  const operation = choice(input.operation, operations, 'operation type')
  const requiresConfirmation = boolean(input.requiresConfirmation ?? false, 'Confirmation required')
  if (['report_submission', 'data_modification'].includes(operation) && (!requiresConfirmation || permissions.mode !== 'restricted')) {
    fail('Report and data-changing operations require confirmation and restricted permissions.')
  }
  return {
    displayName: string(input.displayName, 'display name', 160),
    toolName: string(input.toolName, 'tool name', 64, true, toolPattern).toLowerCase(),
    description: string(input.description, 'description', 8000, false),
    endpoint: string(input.endpoint, 'JDE orchestration name', 160, true, endpointPattern),
    category: string(input.category, 'category', 100, false),
    operation,
    httpMethod: input.httpMethod ? choice(input.httpMethod, methods, 'HTTP method') : '',
    operationId: string(input.operationId, 'operation ID', 200, false),
    inputSchema, outputSchema, sources, permissions,
    presentation: presentation(input.presentation),
    instructions: string(input.instructions, 'business instructions', 16000, false),
    requiresConfirmation: operation !== 'authentication' && requiresConfirmation,
    active: boolean(input.active ?? false, 'Active status'),
    ...(own(input, 'sample') ? { sample: bounded(input.sample, 'Sample response') } : {}),
  }
}

function withoutClassifications(permission) {
  const { classifications, ...current } = permission
  // Removing a required classification must never widen access to an existing tool.
  if (current.mode !== 'members' && classifications?.length) {
    return { mode: 'restricted', roles: [], users: [] }
  }
  return current
}

export function readOrchestrationConfig(stored) {
  const config = decoded(stored)
  return { ...config, permissions: withoutClassifications(config.permissions) }
}

export function permitted(permission, member) {
  if (permission.mode === 'members') return true
  return !!(permission.roles.length || permission.users.length) &&
    (!permission.roles.length || permission.roles.includes(member.role)) &&
    (!permission.users.length || permission.users.includes(member.user_id))
}

const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']
export function importOperations(source) {
  if (typeof source !== 'string' || source.length > 450_000) fail('Upload or paste a Swagger or OpenAPI definition up to 450 KB.')
  const fenced = /^```(?:json|ya?ml)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(source.trim())
  const definition = fenced?.[1] ?? source
  let spec
  try {
    const doc = parseDocument(definition, { schema: 'core', strict: true, uniqueKeys: true })
    if (doc.errors.length) throw doc.errors[0]
    spec = doc.toJS({ maxAliasCount: 0 })
  } catch (error) {
    if ((definition.match(/^(?:swagger|openapi):[ \t]*['"]?\d/gm)?.length ?? 0) > 1) {
      fail('The paste contains multiple API definitions. Copy one complete Swagger or OpenAPI definition without the surrounding chat text.')
    }
    fail('Could not parse the definition. ' + error.message.split('\n')[0].slice(0, 220))
  }
  bounded(spec, 'API definition')
  if (!(spec?.swagger === '2.0' || /^3\.\d+\.\d+$/.test(spec?.openapi ?? ''))) fail('Use Swagger 2.0 or OpenAPI 3.x.')
  const paths = object(spec.paths, 'API paths')
  const draft2020 = /^3\.[1-9]/.test(spec.openapi ?? '')
  const draft = 'https://json-schema.org/draft/2020-12/schema'
  function resolve(value) {
    if (!record(value) || !own(value, '$ref')) return value
    const ref = value.$ref
    if (typeof ref !== 'string' || !ref.startsWith('#/')) fail('Only local API references are supported.')
    let result = spec
    for (const key of pointerParts(ref.slice(1))) {
      if (!own(result, key)) fail('An API definition reference could not be resolved.')
      result = result[key]
    }
    return result
  }
  function structure(root) {
    const definitions = Object.create(null)
    const single = new Set(['items', 'additionalProperties', 'additionalItems', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema'])
    const maps = new Set(['properties', 'patternProperties', 'dependentSchemas', 'definitions', '$defs', 'dependencies'])
    const arrays = new Set(['oneOf', 'anyOf', 'allOf', 'prefixItems'])
    const plain = new Set(['title', 'type', 'description', 'format', 'default', 'examples', 'enum', 'const', 'required', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minItems', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties', 'minContains', 'maxContains', 'dependentRequired', 'readOnly', 'writeOnly', 'deprecated', 'contentEncoding', 'contentMediaType'])
    function convert(node) {
      if (typeof node === 'boolean') return node
      object(node, 'Imported schema')
      const result = {}
      if (own(node, '$ref')) {
        const ref = node.$ref
        const name = 'ref' + Object.keys(definitions).length
        if (!own(definitions, ref)) {
          definitions[ref] = { name }
          definitions[ref].schema = convert(resolve(node))
        }
        result.$ref = '#/$defs/' + definitions[ref].name
        if (!draft2020) return result
      }
      for (const [key, value] of Object.entries(node)) {
        if (single.has(key)) result[key] = Array.isArray(value) ? value.map(convert) : convert(value)
        if (maps.has(key)) result[key] = Object.fromEntries(Object.entries(object(value, key)).map(([name, child]) =>
          [name, key === 'dependencies' && Array.isArray(child) ? child : convert(child)]))
        if (arrays.has(key)) result[key] = list(value, key, convert)
        if (plain.has(key)) result[key] = bounded(value, key)
      }
      for (const [exclusive, limit] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
        if (typeof result[exclusive] === 'boolean') {
          if (result[exclusive] && typeof result[limit] === 'number') { result[exclusive] = result[limit]; delete result[limit] }
          else delete result[exclusive]
        }
      }
      if (node.nullable === true || node['x-nullable'] === true) {
        if (typeof result.type === 'string') result.type = [result.type, 'null']
        else return { anyOf: [result, { type: 'null' }] }
      }
      return result
    }
    const result = convert(record(root) && own(root, '$ref') && Object.keys(root).length === 1 ? resolve(root) : root)
    if (typeof result === 'boolean') return result
    if (Object.keys(definitions).length) result.$defs = {
      ...result.$defs, ...Object.fromEntries(Object.values(definitions).map(item => [item.name, item.schema])),
    }
    if (draft2020) result.$schema = draft
    return result
  }
  const contentSchema = container => {
    const content = container?.content ?? {}
    const key = Object.keys(content).find(type => type === 'application/json' || type.endsWith('+json'))
    return key ? content[key].schema : undefined
  }
  const result = []
  for (const [path, definition] of Object.entries(paths)) {
    for (const method of methods) {
      const operation = definition?.[method.toLowerCase()]
      if (!record(operation)) continue
      const endpoint = path.split('/').filter(Boolean).at(-1) ?? ''
      try {
        if (!path.startsWith('/') || !endpointPattern.test(endpoint)) fail('The path does not end in a registered JDE orchestration name.')
        const local = operation.parameters ?? []
        const shared = definition.parameters ?? []
        if (!Array.isArray(local) || !Array.isArray(shared)) fail('Operation parameters must be arrays.')
        const body = [...local, ...shared].map(resolve).find(parameter => parameter?.in === 'body')
        const input = structure(contentSchema(resolve(operation.requestBody)) ?? body?.schema ?? { type: 'object', properties: {} })
        if (record(input) && !input.type && (input.properties || input.$ref || input.allOf)) input.type = 'object'
        schema(input, 'Imported input schema')
        if (!record(input) || input.type !== 'object') fail('The operation does not have an object request schema.')
        const successes = Object.entries(operation.responses ?? {}).filter(([status]) => /^2(?:\d\d|XX)$/i.test(status))
        const response = successes.map(([, value]) => resolve(value)).map(value => contentSchema(value) ?? value?.schema).find(value => value !== undefined)
        const output = structure(response ?? {})
        schema(output, 'Imported output schema')
        const operationId = string(operation.operationId, 'operation ID', 200, false)
        const toolName = (operationId || endpoint).toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 64)
        const authentication = isAuthenticationOrchestration(undefined, endpoint)
        const readOnly = method === 'GET' || method === 'HEAD'
        result.push({ path, method, config: {
          operationId, httpMethod: method, endpoint, toolName, displayName: operation.summary || operationId || endpoint,
          description: operation.description || operation.summary || '', category: operation.tags?.[0] || '',
          operation: authentication ? 'authentication' : readOnly ? 'read_only' : 'data_modification',
          requiresConfirmation: !authentication && !readOnly,
          inputSchema: input, outputSchema: output,
        } })
      } catch (error) {
        if (!error.status) throw error
        result.push({ path, method, error: error.message })
      }
      if (result.length >= 100) fail('Import a definition with fewer than 100 operations.')
    }
  }
  if (!result.length) fail('No operations were found in this definition.')
  const orchestrations = new Map()
  for (const entry of result) {
    const key = entry.config?.endpoint.toLowerCase() ?? entry.path.split('/').filter(Boolean).at(-1)?.toLowerCase() ?? entry.path
    const current = orchestrations.get(key)
    // Prefer POST for JDE's JSON request body, but keep a valid alternative when POST cannot be imported.
    if (!current || (entry.config && (!current.config || (entry.method === 'POST' && current.method !== 'POST')))) {
      orchestrations.set(key, entry)
    }
  }
  return [...orchestrations.values()]
}

let activeValidators = 0
export function validateInWorker(task, value) {
  if (activeValidators >= 6) fail('Schema validation is busy. Try again shortly.', 429)
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { task, value }, resourceLimits: { maxOldGenerationSizeMb: 96 } })
    activeValidators += 1
    const timeout = setTimeout(() => {
      void worker.terminate()
      reject(Object.assign(new Error('Configuration validation exceeded its time limit.'), { status: 422 }))
    }, 3500)
    worker.once('message', ({ result, error }) => {
      clearTimeout(timeout)
      if (error) reject(Object.assign(new Error(error), { status: 400 }))
      else resolve(result)
    })
    worker.once('error', () => {
      clearTimeout(timeout)
      reject(Object.assign(new Error('Configuration validation could not complete.'), { status: 422 }))
    })
    worker.once('exit', () => {
      activeValidators -= 1
      clearTimeout(timeout)
      reject(Object.assign(new Error('Configuration validation stopped unexpectedly.'), { status: 422 }))
    })
  })
}

if (!isMainThread) {
  try {
    const { task, value } = workerData
    if (task === 'sample') {
      const check = compile(schema(value.schema, 'Output schema'), 'Output schema')
      const valid = check(bounded(value.sample, 'Sample response'))
      parentPort.postMessage({ result: { valid, errors: (check.errors ?? []).map(error => ({ path: error.instancePath, message: error.message })) } })
    } else if (task === 'import') parentPort.postMessage({ result: importOperations(value) })
    else if (task === 'schema') {
      schema(value.schema, 'Schema')
      parentPort.postMessage({ result: { valid: true } })
    } else parentPort.postMessage({ result: configuration(value) })
  } catch (error) {
    parentPort.postMessage({ error: String(error.message).slice(0, 450) })
  }
}
