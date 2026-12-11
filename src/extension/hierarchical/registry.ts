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

export interface MoriartyInvocation {
  expression: string
  namespace: string
  method: string
  arguments: Record<string, unknown>
}

export interface MoriartyQueryResult<T = unknown> {
  ok: true
  result: T
}

export class MoriartyHierarchyRegistry {
  private readonly namespaces = new Map<string, MoriartyNamespaceContract>()
  private readonly vocabulary = new Map<string, MoriartyParameterConcept>()
  private readonly methodHandlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>()

  registerParameter(concept: MoriartyParameterConcept): void {
    const existing = this.vocabulary.get(concept.name)
    if (existing && (existing.type !== concept.type || existing.description !== concept.description))
      throw new Error(`Moriarty parameter vocabulary conflict for ${concept.name}`)
    this.vocabulary.set(concept.name, concept)
  }

  registerNamespace(contract: MoriartyNamespaceContract, handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {}): void {
    if (this.namespaces.has(contract.name)) throw new Error(`Moriarty namespace already registered: ${contract.name}`)
    for (const method of contract.methods) {
      const key = `${contract.name}.${method.name}`
      if (this.methodHandlers.has(key)) throw new Error(`Moriarty method already registered: ${key}`)
      for (const parameter of method.parameters) {
        const concept = this.vocabulary.get(parameter.name)
        if (concept && parameter.type !== undefined && concept.type !== parameter.type)
          throw new Error(`Moriarty parameter type conflict: ${parameter.name}`)
      }
      if (handlers[method.name]) this.methodHandlers.set(key, handlers[method.name])
    }
    this.namespaces.set(contract.name, contract)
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
      return { ok: true, result: { scope: "root", namespaces: [...this.namespaces.values()] } }
    }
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

  parseExpression(expression: string): MoriartyInvocation | undefined {
    const trimmed = expression.trim().replace(/;\s*$/, "")
    const match = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(([^]*)\)$/.exec(trimmed)
    if (!match) return undefined
    const address = match[1]
    const parts = address.split(".")
    if (parts.length !== 2) return undefined
    const body = match[2].trim()
    let args: Record<string, unknown>
    if (body === "") args = {}
    else {
      try {
        const jsonLike = body
          .replace(/^'([^']*)'$/, '"$1"')
          .replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, '$1"$2"$3')
        if (jsonLike.startsWith("{")) {
          args = JSON.parse(jsonLike) as Record<string, unknown>
        } else {
          const primitive = JSON.parse(jsonLike) as unknown
          const contract = this.namespaces.get(parts[0])?.methods.find((entry) => entry.name === parts[1])
          const shorthand = contract?.parameters.find((entry) => entry.shorthandIndex === 0)
          args = shorthand ? { [shorthand.name]: primitive } : { value: primitive }
        }
      } catch {
        return undefined
      }
    }
    return { expression: trimmed, namespace: parts[0], method: parts[1], arguments: args }
  }

  async invoke(invocation: MoriartyInvocation): Promise<unknown> {
    const handler = this.methodHandlers.get(`${invocation.namespace}.${invocation.method}`)
    if (!handler) throw new Error(`Unknown method ${invocation.namespace}.${invocation.method}`)
    const validation = this.validate(invocation.namespace, invocation.method, invocation.arguments)
    if (!validation.ok) return { ok: false, error: validation.error }
    return handler(invocation.arguments)
  }
}

export const moriartyHierarchy = new MoriartyHierarchyRegistry()
