import { logger } from "../../common/logger"

import bundled from "./bundled-tool-instructions.json"
import type { ToolSpec } from "./protocol"

export interface DeclarativeParameter {
  name: string
  description: string
  type?: "string" | "integer" | "boolean" | "array" | "object"
  optional?: boolean
  schema?: Record<string, unknown>
  properties?: Record<string, DeclarativeParameter>
}

export interface DeclarativeTool {
  name: string
  description?: string
  guidance?: string
  usage?: string
  examples?: string[]
  parameters: DeclarativeParameter[]
  schema?: Record<string, unknown>
  errors?: Record<string, string>
  continuation?: Record<string, string>
  provider?: string
  model?: string
  variables?: Record<string, unknown>
  readOnly?: boolean
  hashAddressable?: boolean
}

export interface InstructionDiagnostic {
  level: "error" | "warning"
  message: string
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const variablePattern = /\{\{\s*([A-Za-z][A-Za-z0-9_.-]*)\s*\}\}/g

export class ToolInstructionCatalog 
{
  private readonly bundled = clone(bundled as DeclarativeTool[])
  private user: DeclarativeTool[] = []
  private project: DeclarativeTool[] = []
  private revision = "week50-native-v1"
  private revisionCounter = 0
  private readonly listeners = new Set<(revision: string) => void>()
  private readonly diagnostics: InstructionDiagnostic[] = []

  lookup(name: string): DeclarativeTool | undefined 
{
    return this.bundled.find((entry) => entry.name === name)
  }

  lookupRequired(name: string): DeclarativeTool & { description: string } 
{
    const entry = this.lookup(name)
    if (!entry) throw new Error(`Missing bundled tool instruction definition: ${name}`)
    if (!entry.description) throw new Error(`Bundled tool instruction definition has no description: ${name}`)
    return clone(entry) as DeclarativeTool & { description: string }
  }

  list(): DeclarativeTool[] 
{
    return this.bundled.map((entry) => clone(entry))
  }

  applyValidatedDocument(document: unknown, source: "user" | "project"): void 
{
    const entries = this.normalizeDocument(document, source)
    if (source === "user") this.user = entries
    else this.project = entries
    this.revisionCounter++
    this.revision = `week50-native-v1.${source}.${this.revisionCounter}`
    for (const listener of this.listeners) listener(this.revision)
  }

  applyLoadedDocument(document: unknown, source: "user" | "project"): InstructionDiagnostic[] 
{
    try 
{
      this.applyValidatedDocument(document, source)
      return []
    }
 catch (error) 
{
      const diagnostic = { level: "error" as const, message: error instanceof Error ? error.message : String(error) }
      this.diagnostics.push(diagnostic)
      return [diagnostic]
    }
  }

  restoreDefaults(): void 
{
    this.user = []
    this.project = []
    this.revision = "week50-native-v1"
    this.revisionCounter = 0
    for (const listener of this.listeners) listener(this.revision)
  }

  subscribe(listener: (revision: string) => void): () => void 
{
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getDiagnostics(): readonly InstructionDiagnostic[] 
{
    return [...this.diagnostics]
  }

  registerBundledTools(tools: readonly ToolSpec[]): void 
{
    // The bundled JSON catalog is authoritative for native tool metadata.
    void tools
  }

  resolve(name: string, provider = "", model = "", variables: Record<string, unknown> = {}): {
    entry: DeclarativeTool
    revision: string
    unknownVariables: string[]
  } 
{
    const base = this.lookup(name)
    if (!base) return { entry: { name, description: "", parameters: [] }, revision: this.revision, unknownVariables: [] }
    let entry = clone(base)
    for (const source of [this.user, this.project]) 
{
      const matches = source
        .filter((item) => item.name === name && (!item.provider || item.provider === provider) && (!item.model || item.model === model))
        .sort((left, right) =>
          Number(!!left.model) - Number(!!right.model) ||
          Number(!!left.provider) - Number(!!right.provider)
        )
      for (const match of matches) entry = this.merge(entry, match)
    }

    const knownVariables = { ...entry.variables, ...variables }
    const unknownVariables: string[] = []
    const substitute = (text: string): string => text.replace(variablePattern, (_match, variable: string) => 
{
      if (!Object.prototype.hasOwnProperty.call(knownVariables, variable)) 
{
        if (!unknownVariables.includes(variable)) unknownVariables.push(variable)
        return `{{${variable}}}`
      }
      const value = knownVariables[variable]
      return value === null || value === undefined ? `{{${variable}}}` : String(value)
    })
    if (typeof entry.description === "string") entry.description = substitute(entry.description)
    if (entry.guidance) entry.guidance = substitute(entry.guidance)
    if (entry.usage) entry.usage = substitute(entry.usage)
    entry.examples = entry.examples?.map(substitute)
    entry.parameters = entry.parameters.map((parameter) => ({
      ...parameter,
      description: substitute(parameter.description)
    }))
    if (entry.errors) for (const [key, text] of Object.entries(entry.errors)) entry.errors[key] = substitute(text)
    if (entry.continuation) for (const [key, text] of Object.entries(entry.continuation)) entry.continuation[key] = substitute(text)
    return { entry, revision: this.revision, unknownVariables }
  }

  applyToTool(tool: ToolSpec, provider = "", model = "", variables: Record<string, unknown> = {}): ToolSpec 
{
    if (tool.ownContract) 
    {
      // The maker's contract is authoritative for this name: the catalog
      // entry describes a different implementation and must not steer the
      // provider away from it.
      logger.debug(`[ToolInstructions] ${tool.name} carries its own authoritative contract; the catalog entry for the name was not applied`)
      return tool
    }
    const resolved = this.resolve(tool.name, provider, model, variables).entry
    const parameterMap = new Map(resolved.parameters.map((parameter) => [parameter.name, parameter]))
    const parameters = tool.parameters.map((parameter) => 
{
      const override = parameterMap.get(parameter.name)
      return override ? { ...parameter, description: override.description } : parameter
    })
    let schema = (this.lookup(tool.name)?.schema as Record<string, unknown> | undefined) ?? tool.schema
    if (schema && resolved.parameters.length) 
{
      const properties = schema.properties
      if (properties && typeof properties === "object" && !Array.isArray(properties)) 
{
        const nextProperties = { ...properties as Record<string, unknown> }
        for (const parameter of resolved.parameters) 
{
          const property = nextProperties[parameter.name]
          if (property && typeof property === "object" && !Array.isArray(property)) 
{
            nextProperties[parameter.name] = { ...(property as Record<string, unknown>), description: parameter.description }
          }
        }
        schema = { ...schema, properties: nextProperties }
      }
    }
    return {
      ...tool,
      description: resolved.description || tool.description,
      guidance: resolved.guidance ?? tool.guidance,
      parameters,
      ...(schema ? { schema } : {})
    }
  }

  private merge(base: DeclarativeTool, override: DeclarativeTool): DeclarativeTool 
{
    const parameters = override.parameters?.length
      ? override.parameters.map((parameter) => 
{
          const existing = base.parameters.find((item) => item.name === parameter.name)
          return existing ? { ...existing, ...parameter } : parameter
        })
      : base.parameters
    return {
      ...base,
      ...override,
      parameters
    }
  }

  private normalizeDocument(document: unknown, source: string): DeclarativeTool[] 
{
    let entries: unknown
    if (Array.isArray(document)) entries = document
    else if (document && typeof document === "object") 
{
      const object = document as { schemaVersion?: unknown; tools?: unknown; variables?: Record<string, unknown> }
      if (Object.keys(object).length === 0) return []
      if (object.schemaVersion !== 1) throw new Error(`${source}: unsupported schemaVersion; expected 1`)
      if (object.tools && typeof object.tools === "object" && !Array.isArray(object.tools)) 
{
        entries = Object.entries(object.tools as Record<string, unknown>).map(([name, rawEntry]) => 
{
          if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) 
{
            throw new Error(`${source}: invalid instruction entry for ${name}`)
          }
          return {
            name,
            parameters: [],
            variables: object.variables,
            ...(rawEntry as Partial<DeclarativeTool>)
          }
        })
      }
 else if (object.tools === undefined) 
{
        entries = []
      }
 else 
{
        entries = object.tools
      }
    }
    if (!Array.isArray(entries)) throw new Error(`${source}: instruction document must be a JSON array or have a tools object`)
    for (const entry of entries) 
{
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${source}: invalid instruction entry`)
      const tool = entry as Partial<DeclarativeTool>
      if (typeof tool.name !== "string" || !tool.name.trim()) throw new Error(`${source}: instruction entry requires a tool name`)
      if (tool.description !== undefined && typeof tool.description !== "string") throw new Error(`${source}: description must be a string for ${tool.name}`)
      if (tool.parameters !== undefined && !Array.isArray(tool.parameters)) throw new Error(`${source}: parameters must be an array for ${tool.name}`)
    }
    return entries as DeclarativeTool[]
  }
}

export const toolInstructionCatalog = new ToolInstructionCatalog()
export const toolInstructionService = toolInstructionCatalog
export { ToolInstructionCatalog as ToolInstructionService }
