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

export interface MoriartyNamespaceContract {
  name: string
  parent?: string
  purpose: string
  methods: MoriartyMethodContract[]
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

export class MoriartyHierarchyRegistry {
  private readonly namespaces = new Map<string, MoriartyNamespaceContract>()
  private readonly vocabulary = new Map<string, MoriartyParameterConcept>()
  private readonly methodHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()
  private readonly resultContracts = new Map<string, MoriartyResultContract>()

  registerParameter(concept: MoriartyParameterConcept): void {
  const existing = this.vocabulary.get(concept.name)
  if (existing && (existing.type !== concept.type || existing.description !== concept.description || existing.units !== concept.units || existing.constraints !== concept.constraints))
      throw new Error(`Moriarty parameter vocabulary conflict for ${concept.name}`)
    this.vocabulary.set(concept.name, concept)
  }

  registerNamespace(contract: MoriartyNamespaceContract, handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {}): void {
    const existing = this.namespaces.get(contract.name)
    if (existing) {
      for (const method of contract.methods)
        if (!existing.methods.some((entry) => entry.name === method.name)) existing.methods.push(method)
    } else {
      this.namespaces.set(contract.name, contract)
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
    if (existing && JSON.stringify(existing) !== JSON.stringify(contract))
      throw new Error(`Moriarty result contract conflict for ${contract.type}`)
    this.resultContracts.set(contract.type, contract)
  }

  registerMethod(namespace: string, method: MoriartyMethodContract, handler: (args: Record<string, unknown>) => Promise<unknown>): void {
    const contract = this.namespaces.get(namespace)
    if (!contract) throw new Error(`Moriarty namespace is not registered: ${namespace}`)
    if (contract.methods.some((entry) => entry.name === method.name)) throw new Error(`Moriarty method already registered: ${namespace}.${method.name}`)
    contract.methods.push(method)
    this.methodHandlers.set(`${namespace}.${method.name}`, handler)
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
    if (address === "root" || address === "")
      return { ok: true, result: { scope: "root", namespaces: [...this.namespaces.values()] } }
    const [namespaceName, methodName] = address.split(".", 2)
    const namespace = this.namespaces.get(namespaceName)
    if (!namespace) return { ok: true, result: { found: false, address } }
    if (!methodName) return { ok: true, result: { found: true, namespace } }
    const method = namespace.methods.find((entry) => entry.name === methodName)
    return { ok: true, result: method ? { found: true, namespace: namespaceName, method } : { found: false, address } }
  }

  validate(namespace: string, method: string, args: Record<string, unknown>): { ok: true } | { ok: false; error: { code: string; message: string; field?: string; retryable: boolean } } {
    const contract = this.namespaces.get(namespace)?.methods.find((entry) => entry.name === method)
    if (!contract) return { ok: false, error: { code: "UNKNOWN_METHOD", message: `Unknown method ${namespace}.${method}`, retryable: false } }
    const allowed = new Set(contract.parameters.map((parameter) => parameter.name))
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

  private parseBody(body: string, namespace: string, method: string): Record<string, unknown> | undefined {
    const trimmed = body.trim()
    if (!trimmed) return {}
    const jsonLike = trimmed
      .replace(/^'([^']*)'$/, '"$1"')
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, '$1"$2"$3')
    try {
      if (jsonLike.startsWith("{")) {
        const parsed = JSON.parse(jsonLike)
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
      }
      const primitive = JSON.parse(jsonLike.startsWith("'") ? JSON.stringify(jsonLike.slice(1, -1)) : jsonLike) as unknown
      const contract = this.namespaces.get(namespace)?.methods.find((entry) => entry.name === method)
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

  parseChain(expression: string): MoriartyInvocationChain | undefined {
    const trimmed = expression.trim().replace(/;\s*$/, "")
    const descriptorMatch = /^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\.(man|query|grep)\s*\(\s*\)$/.exec(trimmed)
    if (descriptorMatch)
      return { invocations: [], composition: [{ method: descriptorMatch[3] as "query" | "grep" | "man", arguments: { address: `${descriptorMatch[1]}.${descriptorMatch[2]}` } }] }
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
    const handler = this.methodHandlers.get(`${invocation.namespace}.${invocation.method}`)
    if (!handler) throw new Error(`Unknown method ${invocation.namespace}.${invocation.method}`)
    const validation = this.validate(invocation.namespace, invocation.method, invocation.arguments)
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
      const validation = this.validate(invocation.namespace, invocation.method, invocation.arguments)
      if (!validation.ok) return { ok: false, error: validation.error }
      const handler = this.methodHandlers.get(`${invocation.namespace}.${invocation.method}`)
      if (!handler) return { ok: false, error: { code: "UNKNOWN_METHOD", message: `Unknown method ${invocation.namespace}.${invocation.method}`, retryable: false } }
      receiver = await handler(invocation.arguments)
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
