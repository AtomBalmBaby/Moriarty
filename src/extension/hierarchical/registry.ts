import { toolInstructionCatalog } from "../tools/tool-instructions"

export type MoriartyParameterType = "string" | "integer" | "boolean" | "array" | "object"
export interface MoriartyParameterConcept {
  name: string
  type: MoriartyParameterType
  description: string
  units?: string
  constraints?: string
}

export interface MoriartyParameterContract {
  name: string
  description?: string
  optional?: boolean
  type?: MoriartyParameterType
  shorthandIndex?: number
  schema?: Record<string, unknown>
}

export interface MoriartyMethodContract {
  name: string
  purpose: string
  parameters: MoriartyParameterContract[]
  resultType: string
  manual: string
  examples?: string[]
}

export interface MoriartySelectorContract {
  segment: string
  parameter: string
  type: MoriartyParameterType
}

export interface MoriartyResourceContract {
  name: string
  parent: string
  purpose: string
  selector?: MoriartySelectorContract
  methods: MoriartyMethodContract[]
  manual: string
}

export interface MoriartyNamespaceContract {
  name: string
  parent?: string
  purpose: string
  methods: MoriartyMethodContract[]
  resources?: MoriartyResourceContract[]
  selectors?: MoriartySelectorContract[]
  manual: string
}

export interface MoriartyResultContract {
  type: string
  fields: string[]
  operations: Array<"query" | "grep" | "man">
  manual: string
}

export interface MoriartyInvocation {
  expression: string
  namespace: string
  method: string
  arguments: Record<string, unknown>
  address?: string[]
  selectors?: Record<string, string>
}

export interface MoriartyInvocationChain {
  invocations: MoriartyInvocation[]
  composition: Array<{ method: "query" | "grep" | "man"; arguments: Record<string, unknown> }>
}

export interface MoriartyQueryResult<T = unknown> {
  ok: true
  result: T
}

export interface MoriartyResultEnvelope<T = unknown> {
  ok: true
  resultType: string
  result: T
  evidence?: unknown
}

/** Why an envelope reports a failure, so a chain can stop on it and the cause survives. */
export interface MoriartyFailureEnvelope {
  ok: false
  error: { code: string; message: string; recovery?: string; field?: string; retryable?: boolean; executed?: boolean }
}

export type MoriartyEnvelope<T = unknown> = MoriartyResultEnvelope<T> | MoriartyFailureEnvelope

/** Whether an envelope reports a failure. */
const failed = (envelope: unknown): boolean =>
  Boolean(envelope) && typeof envelope === "object" && (envelope as { ok?: unknown }).ok === false


export class MoriartyHierarchyRegistry {
  private readonly namespaces = new Map<string, MoriartyNamespaceContract>()
  private readonly vocabulary = new Map<string, MoriartyParameterConcept>()
  private readonly resources = new Map<string, MoriartyResourceContract>()
  private readonly methodHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
  private readonly resultContracts = new Map<string, MoriartyResultContract>()

  registerParameter(concept: MoriartyParameterConcept): void {
    const existing = this.vocabulary.get(concept.name)
    if (existing) {
      const equivalent = existing.type === concept.type &&
        existing.description === concept.description &&
        existing.units === concept.units &&
        existing.constraints === concept.constraints
      if (!equivalent)
        throw new Error(`Moriarty parameter vocabulary conflict for ${concept.name}`)
    }
    this.vocabulary.set(concept.name, concept)
  }

  registerNamespace(contract: MoriartyNamespaceContract, handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {}): void {
    const existing = this.namespaces.get(contract.name)
    if (existing) {
      for (const method of contract.methods) {
        const prior = existing.methods.find((entry) => entry.name === method.name)
        if (prior) {
          if (JSON.stringify(prior) !== JSON.stringify(method))
            throw new Error(`Moriarty method contract conflict for ${contract.name}.${method.name}`)
        } else {
          existing.methods.push(method)
        }
      }
      for (const resource of contract.resources ?? []) this.registerResource(resource)
      for (const selector of contract.selectors ?? []) {
        if (!existing.selectors?.some((entry) => JSON.stringify(entry) === JSON.stringify(selector)))
          existing.selectors = [...(existing.selectors ?? []), selector]
      }
    } else {
      this.namespaces.set(contract.name, contract)
      for (const resource of contract.resources ?? []) this.registerResource(resource)
    }
    for (const method of contract.methods) {
      const key = `${contract.name}.${method.name}`
      for (const parameter of method.parameters) {
        const concept = this.vocabulary.get(parameter.name)
        if (concept && parameter.type !== undefined && concept.type !== parameter.type)
          throw new Error(`Moriarty parameter type conflict: ${parameter.name}`)
      }
      if (handlers[method.name]) this.methodHandlers.set(key, handlers[method.name])
    }
  }

  registerResult(contract: MoriartyResultContract): void {
    const existing = this.resultContracts.get(contract.type)
    if (existing) {
      if (JSON.stringify(existing.fields) !== JSON.stringify(contract.fields))
        throw new Error(`Moriarty result contract conflict for ${contract.type}`)
      const operations = [...new Set([...existing.operations, ...contract.operations])]
      this.resultContracts.set(contract.type, { ...existing, operations })
    } else {
      this.resultContracts.set(contract.type, contract)
    }
  }

  registerMethod(namespace: string, method: MoriartyMethodContract, handler: (args: Record<string, unknown>) => Promise<unknown>): void {
    const contract = this.namespaces.get(namespace)
    if (!contract) throw new Error(`Moriarty namespace is not registered: ${namespace}`)
    if (contract.methods.some((entry) => entry.name === method.name)) throw new Error(`Moriarty method already registered: ${namespace}.${method.name}`)
    contract.methods.push(method)
    this.methodHandlers.set(`${namespace}.${method.name}`, handler)
  }

  registerResource(resource: MoriartyResourceContract): void {
    const key = `${resource.parent}.${resource.name}`
    const existing = this.resources.get(key)
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(resource))
        throw new Error(`Moriarty resource contract conflict for ${key}`)
      return
    }
    this.resources.set(key, resource)
  }

  registerReceiverHandler(namespace: string, receiverAddress: string, handler: (args: Record<string, unknown>) => Promise<unknown>): void {
    this.methodHandlers.set(`${namespace}.${receiverAddress}`, handler)
  }

  getNamespace(name: string): MoriartyNamespaceContract | undefined {
    return this.namespaces.get(name)
  }

  getParameter(name: string): MoriartyParameterConcept | undefined {
    return this.vocabulary.get(name)
  }

  getResultContract(type: string): MoriartyResultContract | undefined {
    return this.resultContracts.get(type)
  }

  getNamespaces(): readonly MoriartyNamespaceContract[] {
    return [...this.namespaces.values()]
  }

  validateConformance(): void {
    for (const namespace of this.namespaces.values()) {
      for (const method of namespace.methods) {
        if (!this.methodHandlers.has(`${namespace.name}.${method.name}`))
          throw new Error(`Moriarty conformance conflict: missing handler ${namespace.name}.${method.name}`)
        for (const parameter of method.parameters) {
          const concept = this.vocabulary.get(parameter.name)
          if (concept && parameter.type !== undefined && concept.type !== parameter.type)
            throw new Error(`Moriarty conformance conflict: ${namespace.name}.${method.name}.${parameter.name} type mismatch`)
        }
      }
    }
    for (const resource of this.resources.values()) {
      const parent = resource.parent
      for (const method of resource.methods) {
        if (!this.methodHandlers.has(`${parent}.${resource.name}.${method.name}`))
          throw new Error(`Moriarty conformance conflict: missing handler ${parent}.${resource.name}.${method.name}`)
        for (const parameter of method.parameters) {
          const concept = this.vocabulary.get(parameter.name)
          if (concept && parameter.type !== undefined && concept.type !== parameter.type)
            throw new Error(`Moriarty conformance conflict: ${parent}.${resource.name}.${method.name}.${parameter.name} type mismatch`)
        }
      }
    }
  }

  query(scope = "root", pattern?: string, limit = 100): MoriartyQueryResult<unknown> {
    const matches = [...this.namespaces.values()].filter((namespace) => {
      if (scope !== "root" && namespace.name !== scope && namespace.parent !== scope) return false
      if (!pattern) return true
      const haystack = `${namespace.name} ${namespace.purpose} ${namespace.manual} ${namespace.methods.map((method) => `${method.name} ${method.purpose} ${method.manual}`).join(" ")}`
      return haystack.toLowerCase().includes(pattern.toLowerCase())
    }).slice(0, limit)
    return { ok: true, result: { scope, namespaces: matches } }
  }

  grep(scope: string, pattern: string, limit = 100): MoriartyQueryResult<unknown> {
    return this.query(scope, pattern, limit)
  }

  man(address: string): MoriartyQueryResult<unknown> {
    if (address === "root" || address === "") {
      const namespaces = [...this.namespaces.values()].map((namespace) => ({
        name: namespace.name,
        purpose: namespace.purpose,
        instructions: (() => {
          try {
            const resolved = toolInstructionCatalog.resolve(namespace.name)
            return {
              ...(resolved.entry.description ? { description: resolved.entry.description } : {}),
              ...(resolved.entry.guidance ? { guidance: resolved.entry.guidance } : {})
            }
          } catch {
            return undefined
          }
        })(),
        operations: namespace.methods
          .filter((method) => method.name !== "man")
          .map((method) => ({ name: method.name, purpose: method.purpose }))
      }))
      return {
        ok: true,
        result: {
          address: "root",
          conventions: {
            syntax: "namespace.resource(selector).method(arguments)",
            arguments: "Native JSON values",
            discovery: "Use man() for scoped instructions",
            grep: "Use regex or literal with resource-addressed grep",
          },
          namespaces
        }
      }
    }
    const [namespaceName, methodName] = address.split(".", 2)
    const namespace = this.namespaces.get(namespaceName)
    if (!namespace) return { ok: true, result: { found: false, address } }
    if (!methodName) return {
      ok: true,
      result: {
        address: namespaceName,
        found: true,
        purpose: namespace.purpose,
        instructions: (() => {
          try {
            const resolved = toolInstructionCatalog.resolve(namespaceName)
            return {
              ...(resolved.entry.description ? { description: resolved.entry.description } : {}),
              ...(resolved.entry.guidance ? { guidance: resolved.entry.guidance } : {}),
              ...(resolved.entry.usage ? { usage: resolved.entry.usage } : {}),
              ...(resolved.entry.examples?.length ? { examples: resolved.entry.examples } : {})
            }
          } catch {
            return undefined
          }
        })(),
        operations: namespace.methods
          .filter((method) => method.name !== "man")
          .map((method) => ({
            name: method.name,
            purpose: method.purpose,
            parameters: method.parameters.map((parameter) => ({
              name: parameter.name,
              type: parameter.type,
              required: parameter.optional !== true
            })),
            returns: this.resultContracts.get(method.resultType)?.fields ?? []
          })),
        usage: namespace.manual
      }
    }
    const addressParts = address.split(".")
    if (addressParts.length >= 3) {
      let parent = namespaceName
      let resource: MoriartyResourceContract | undefined
      for (const segment of addressParts.slice(1, -1)) {
        resource = this.resources.get(`${parent}.${segment}`)
        if (!resource) break
        parent = `${parent}.${segment}`
      }
      const resourceMethodName = addressParts[addressParts.length - 1]
      const resourceMethod = resource?.methods.find((entry) => entry.name === resourceMethodName)
      if (resource && resourceMethod) {
        return {
          ok: true,
          result: {
            address,
            found: true,
            purpose: resourceMethod.purpose,
            parameters: resourceMethod.parameters
              .filter((parameter) => parameter.name !== "sessionId" && parameter.name !== "executionId")
              .map((parameter) => ({
                name: parameter.name,
                type: parameter.type,
                required: parameter.optional !== true
              })),
            returns: this.resultContracts.get(resourceMethod.resultType)?.fields ?? [],
            usage: resourceMethod.manual
          }
        }
      }
    }
    const method = namespace.methods.find((entry) => entry.name === methodName)
    if (!method) return { ok: true, result: { found: false, address } }
    return {
      ok: true,
      result: {
        address: `${namespaceName}.${methodName}`,
        found: true,
        purpose: method.purpose,
        parameters: method.parameters.map((parameter) => ({
          name: parameter.name,
          type: parameter.type,
          required: parameter.optional !== true
        })),
        returns: this.resultContracts.get(method.resultType)?.fields ?? [],
        usage: method.manual
      }
    }
  }

  validate(namespace: string, method: string, args: Record<string, unknown>, address?: string[]): { ok: true } | { ok: false; error: { code: string; message: string; field?: string; retryable: boolean } } {
    let contract = this.namespaces.get(namespace)?.methods.find((entry) => entry.name === method)
    if (address && address.length > 1) {
      let parent = namespace
      let resource: MoriartyResourceContract | undefined
      for (const segment of address.slice(1)) {
        resource = this.resources.get(`${parent}.${segment}`)
        if (!resource) break
        parent = `${parent}.${segment}`
      }
      contract = resource?.methods.find((entry) => entry.name === method) ?? contract
    }
    if (!contract) return { ok: false, error: { code: "UNKNOWN_METHOD", message: `Unknown method ${namespace}.${method}`, retryable: false } }
    if (method === "grep") {
      const contractUsesRegexOrLiteral = contract.parameters.some((parameter) => parameter.name === "regex") ||
        contract.parameters.some((parameter) => parameter.name === "literal")
      if (contractUsesRegexOrLiteral) {
        const hasRegex = typeof args.regex === "string"
        const hasLiteral = typeof args.literal === "string"
        if (hasRegex && hasLiteral)
          return { ok: false, error: { code: "INVALID_ARGUMENT", message: "grep accepts only one of regex or literal", field: "regex/literal", retryable: true } }
        if (!hasRegex && !hasLiteral)
          return { ok: false, error: { code: "MISSING_ARGUMENT", message: "grep requires exactly one of regex or literal", field: "regex/literal", retryable: true } }
      }
    }
    const allowed = new Set(contract.parameters.map((parameter) => parameter.name))
    const namespaceContract = this.namespaces.get(namespace)
    for (const selector of namespaceContract?.selectors ?? [])
      allowed.add(selector.parameter)
    if (address && address.length > 1) {
      let parent = namespace
      for (const segment of address.slice(1)) {
        const resource = this.resources.get(`${parent}.${segment}`)
        if (resource?.selector) allowed.add(resource.selector.parameter)
        if (!resource) break
        parent = `${parent}.${segment}`
      }
    }
    for (const field of Object.keys(args))
      if (!allowed.has(field)) return { ok: false, error: { code: "UNKNOWN_ARGUMENT", message: `Unknown argument ${field} for ${namespace}.${method}`, field, retryable: true } }
    for (const parameter of contract.parameters) {
      if (!parameter.optional && !(parameter.name in args))
        return { ok: false, error: { code: "MISSING_ARGUMENT", message: `Missing required argument: ${parameter.name}`, field: parameter.name, retryable: true } }
      if (parameter.name in args) {
        const value = args[parameter.name]
        const expected = parameter.type ?? this.vocabulary.get(parameter.name)?.type
        const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value
        if (expected && ((expected === "integer" && (!Number.isInteger(value))) || (expected !== "integer" && actual !== expected)))
          return { ok: false, error: { code: "INVALID_ARGUMENT", message: `Invalid type for ${parameter.name}: expected ${expected}`, field: parameter.name, retryable: true } }
      }
    }
    return { ok: true }
  }

  /** The closing quote of the string starting at `start`, or -1 when it is never closed. Backslash escapes are
   *  skipped, so an escaped quote does not end the string. */
  private static closingQuote(text: string, start: number): number {
    for (let index = start + 1; index < text.length; index++) {
      const char = text[index]
      if (char === "\\") { index++; continue }
      if (char === text[start]) return index
    }
    return -1
  }

  /** Quotes bare object keys and single-quoted strings, and leaves every character a string value holds exactly
   *  as it was written. An unterminated string is returned verbatim, so the call is refused rather than quietly
   *  changed. Normalization never rewrites what is inside a string. */
  private normalizeArguments(body: string): string {
    let normalized = ""
    let index = 0
    while (index < body.length) {
      const char = body[index]
      if (char === "\"" || char === "'") {
        const end = MoriartyHierarchyRegistry.closingQuote(body, index)
        if (end < 0) return normalized + body.slice(index)
        // A double-quoted string is already JSON; a single-quoted one is spelled the way JSON does.
        normalized += char === "\"" ? body.slice(index, end + 1) : JSON.stringify(body.slice(index + 1, end))
        index = end + 1
        continue
      }
      const key = /^([A-Za-z_$][\w$]*)(\s*:)/.exec(body.slice(index))
      if (key) {
        normalized += `"${key[1]}"${key[2]}`
        index += key[0].length
        continue
      }
      normalized += char
      index += 1
    }
    return normalized
  }

  private parseBody(body: string, namespace: string, method: string, methodContract?: MoriartyMethodContract): Record<string, unknown> | undefined {
    const trimmed = body.trim()
    if (!trimmed) return {}
    const normalized = this.normalizeArguments(trimmed)
    try {
      if (normalized.startsWith("{")) {
        const parsed = JSON.parse(normalized)
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
      }
      const primitive = JSON.parse(normalized) as unknown
      const contract = methodContract ?? this.namespaces.get(namespace)?.methods.find((entry) => entry.name === method)
      const shorthand = contract?.parameters.find((entry) => entry.shorthandIndex === 0)
      if (!shorthand) return { value: primitive }
      return { [shorthand.name]: primitive }
    } catch {
      return undefined
    }
  }

  parseExpression(expression: string): MoriartyInvocation | undefined {
    const chain = this.parseChain(expression)
    return chain?.invocations[0]
  }

  private normalizeSelectorValue(value: string): string {
    const trimmed = value.trim()
    if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
      return trimmed.slice(1, -1)
    return trimmed
  }

  parseChain(expression: string): MoriartyInvocationChain | undefined {
    const trimmed = expression.trim().replace(/;\s*$/, "")
    const descriptorMatch = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\.(man|query|grep)\s*\(\s*\)$/.exec(trimmed)
    if (descriptorMatch)
      return { invocations: [], composition: [{ method: descriptorMatch[3] as "query" | "grep" | "man", arguments: { address: `${descriptorMatch[1]}.${descriptorMatch[2]}` } }] }
    const compositionIndex = trimmed.indexOf(").")
    if (compositionIndex >= 0) {
      const first = trimmed.slice(0, compositionIndex + 1)
      const suffix = trimmed.slice(compositionIndex + 2)
      const common = /^([A-Za-z_$][\w$]*)\s*\(([^]*)\)$/.exec(suffix)
      if (common && ["man", "query", "grep"].includes(common[1])) {
        const chain = this.parseChain(first)
        if (!chain) return undefined
        const body = common[2].trim()
        const args = body ? { pattern: this.parseBody(body, chain.invocations[0]?.namespace ?? "", common[1])?.pattern ?? body.replace(/^['"]|['"]$/g, "") } : {}
        chain.composition.push({ method: common[1] as "man" | "query" | "grep", arguments: args })
        return chain
      }
    }
    const callMatch = /^(.+)\.([A-Za-z_$][\w$]*)\s*\(/.exec(trimmed)
    if (callMatch) {
      const addressPrefix = callMatch[1]
      const methodName = callMatch[2]
      const open = trimmed.lastIndexOf("(")
      if (open < 0) return undefined
      let depth = 1
      let close = -1
      let quote = ""
      for (let index = open + 1; index < trimmed.length; index++) {
        const char = trimmed[index]
        if (quote) {
          if (char === "\\") index++
          else if (char === quote) quote = ""
          continue
        }
        if (char === "\"" || char === "'") quote = char
        else if (char === "{") depth++
        else if (char === "}") depth--
        else if (char === "(") depth++
        else if (char === ")") { depth--; if (depth === 0) { close = index; break } }
      }
      if (close !== trimmed.length - 1) return undefined

      const segments = addressPrefix.split(".")
      if (!segments.length) return undefined
      const namespaceSegment = segments.shift()!
      const namespaceMatch = /^([A-Za-z_$][\w$]*)(?:\(([^)]+)\))?$/.exec(namespaceSegment)
      if (!namespaceMatch) return undefined
      const namespaceName = namespaceMatch[1]
      const namespace = this.namespaces.get(namespaceName)
      if (!namespace) return undefined

      const args: Record<string, unknown> = {}
      const selectors: Record<string, string> = {}
      if (namespaceMatch[2]) {
        const selector = namespace.selectors?.find((entry) => entry.segment === namespaceMatch[1])
        if (!selector) return undefined
        const value = this.normalizeSelectorValue(namespaceMatch[2])
        args[selector.parameter] = value
        selectors[selector.parameter] = value
      }

      const address: string[] = [namespaceName]
      let parent = namespaceName
      let resolvedResource: MoriartyResourceContract | undefined
      for (const segmentText of segments) {
        const segmentMatch = /^([A-Za-z_$][\w$]*)(?:\(([^)]+)\))?$/.exec(segmentText)
        if (!segmentMatch) return undefined
        const segmentName = segmentMatch[1]
        const resource = this.resources.get(`${parent}.${segmentName}`)
        if (!resource) return undefined
        resolvedResource = resource
        address.push(segmentName)
        if (segmentMatch[2]) {
          if (!resource.selector) return undefined
          const value = this.normalizeSelectorValue(segmentMatch[2])
          args[resource.selector.parameter] = value
          selectors[resource.selector.parameter] = value
        }
        parent = `${parent}.${segmentName}`
      }

      const contract = resolvedResource
        ? resolvedResource.methods.find((entry) => entry.name === methodName)
        : namespace.methods.find((entry) => entry.name === methodName)
      if (!contract) return undefined
      const body = trimmed.slice(open + 1, close).trim()
      const bodyArgs = this.parseBody(body, namespaceName, methodName, contract)
      if (!bodyArgs) return undefined
      Object.assign(args, bodyArgs)
      return {
        invocations: [{
          expression: trimmed,
          namespace: namespaceName,
          method: contract.name,
          arguments: args,
          address,
          selectors
        }],
        composition: []
      }
    }

    const invocations: MoriartyInvocation[] = []
    const composition: Array<{ method: "query" | "grep" | "man"; arguments: Record<string, unknown> }> = []
    let cursor = 0
    while (cursor < trimmed.length) {
      const callMatch = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/.exec(trimmed.slice(cursor))
      if (!callMatch) {
        const common = /^\.([A-Za-z_$][\w$]*)\s*\(([^]*)\)/.exec(trimmed.slice(cursor))
        if (common && ["query", "grep", "man"].includes(common[1]) && invocations.length) {
          composition.push({ method: common[1] as "query" | "grep" | "man", arguments: common[2].trim() ? { pattern: common[2].replace(/^['"]|['"]$/g, "") } : {} })
          break
        }
        return undefined
      }
      const address = callMatch[1]
      const open = cursor + callMatch[0].lastIndexOf("(")
      let depth = 1
      let close = -1
      for (let index = open + 1; index < trimmed.length; index++) {
        const char = trimmed[index]
        if (char === "\\") index++
        else if (char === "\"") { while (++index < trimmed.length && trimmed[index] !== "\"") if (trimmed[index] === "\\") index++ }
        else if (char === "'") { while (++index < trimmed.length && trimmed[index] !== "'") if (trimmed[index] === "\\") index++ }
        else if (char === "{") depth++
        else if (char === "}") depth--
        else if (char === "(") depth++
        else if (char === ")") { depth--; if (depth === 0) { close = index; break } }
      }
      if (close < 0) return undefined
      const parts = address.split(".")
      if (parts.length !== 2) return undefined
      const body = trimmed.slice(open + 1, close).trim()
      const args = this.parseBody(body, parts[0], parts[1])
      if (!args) return undefined
      invocations.push({ expression: `${address}(${body})`, namespace: parts[0], method: parts[1], arguments: args })
      cursor = close + 1
      if (cursor >= trimmed.length) break
      if (trimmed[cursor] !== ".") return undefined
    }
    return invocations.length || composition.length ? { invocations, composition } : undefined
  }

  async invoke(invocation: MoriartyInvocation): Promise<unknown> {
    const receiverAddress = invocation.address?.slice(1).join(".")
    const handler = (receiverAddress ? this.methodHandlers.get(`${invocation.namespace}.${receiverAddress}.${invocation.method}`) : undefined) ??
      this.methodHandlers.get(`${invocation.namespace}.${invocation.method}`)
    if (!handler) throw new Error(`Unknown method ${invocation.namespace}.${invocation.method}`)
    const validation = this.validate(invocation.namespace, invocation.method, invocation.arguments, invocation.address)
    if (!validation.ok) return { ok: false, error: validation.error }
    return handler(invocation.arguments)
  }

  async invokeChain(chain: MoriartyInvocationChain): Promise<unknown> {
    if (!chain.invocations.length && chain.composition.length) {
      const operation = chain.composition[0]
      if (operation.method === "man")
        return this.man(typeof operation.arguments.address === "string" ? operation.arguments.address : "")
      if (operation.method === "query")
        return this.query(typeof operation.arguments.address === "string" ? operation.arguments.address : "root")
      return this.grep(typeof operation.arguments.address === "string" ? operation.arguments.address : "root", "")
    }
    let receiver: unknown
    for (const invocation of chain.invocations) {
      const validation = this.validate(invocation.namespace, invocation.method, invocation.arguments, invocation.address)
      if (!validation.ok) return { ok: false, error: validation.error }
      const receiverAddress = invocation.address?.slice(1).join(".")
      const handler = (receiverAddress ? this.methodHandlers.get(`${invocation.namespace}.${receiverAddress}.${invocation.method}`) : undefined) ??
        this.methodHandlers.get(`${invocation.namespace}.${invocation.method}`)
      if (!handler) return { ok: false, error: { code: "UNKNOWN_METHOD", message: `Unknown method ${invocation.namespace}.${invocation.method}`, retryable: false } }
      receiver = await handler(invocation.arguments)
      // A stage that failed stops the chain, so no dependent stage runs on a failure it cannot see through.
      if (failed(receiver)) return receiver
    }
    for (const operation of chain.composition)
      receiver = this.applyResultOperation(receiver, operation)
    return receiver
  }

  private applyResultOperation(receiver: unknown, operation: { method: "query" | "grep" | "man"; arguments: Record<string, unknown> }): unknown {
    if (receiver && typeof receiver === "object") {
      const envelope = receiver as Partial<MoriartyResultEnvelope>
      if (envelope.resultType) {
        const contract = this.resultContracts.get(envelope.resultType)
        if (!contract || !contract.operations.includes(operation.method))
          return { ok: false, error: { code: "UNSUPPORTED_COMPOSITION", message: `Result type ${envelope.resultType ?? "unknown"} does not support ${operation.method}`, retryable: false } }
        if (operation.method === "man") return { ok: true, result: { found: true, resultType: envelope.resultType, contract } }
        if (operation.method === "query") return { ok: true, result: { fields: contract.fields, resultType: envelope.resultType } }
        if (operation.method === "grep") {
          const pattern = typeof operation.arguments.pattern === "string" ? operation.arguments.pattern : ""
          const text = JSON.stringify(envelope.result)
          return { ok: true, result: { matches: text.toLowerCase().includes(pattern.toLowerCase()) ? [pattern] : [] } }
        }
      }
    }
    return { ok: false, error: { code: "UNSUPPORTED_COMPOSITION", message: `Cannot apply ${operation.method} to this result`, retryable: false } }
  }

}


export const moriartyHierarchy = new MoriartyHierarchyRegistry()
moriartyHierarchy.registerResult({
  type: "moriarty_manual",
  fields: ["address", "found", "purpose", "operations", "parameters", "returns", "usage"],
  operations: ["man"],
  manual: "Scoped hierarchical usage instructions."
})
