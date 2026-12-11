import * as assert from "node:assert/strict"
import { test } from "node:test"

import { toolDefinition, type ToolSpec } from "../../extension/tools/protocol"
import { ToolInstructionService } from "../../extension/tools/tool-instructions"

const tool = (): ToolSpec => ({
  name: "read_file",
  description: "Read lines from a file.",
  guidance: "Use start_line and end_line.",
  parameters: [
    { name: "path", description: "Workspace file.", type: "string" },
    { name: "start_line", description: "First line.", optional: true, type: "integer" }
  ],
  schema: {
    type: "object",
    required: ["path"],
    properties: {
      path: { type: "string", description: "Workspace file." },
      options: {
        type: "object",
        properties: {
          range: { type: "object", properties: { start: { type: "integer", description: "Start." } } }
        }
      }
    }
  }
})

test("catalogue edits change effective provider tool definitions", () => 
{
  const service = new ToolInstructionService()
  service.applyValidatedDocument([
    { name: "read_file", description: "Provider-facing catalogue description.", parameters: [] }
  ], "user")
  const effective = service.applyToTool(tool(), "ollama", "model")
  assert.equal(effective.description, "Provider-facing catalogue description.")
  assert.equal(toolDefinition(effective).description, "Provider-facing catalogue description.")
})

test("bundled parity is established from native ToolSpec values", () => 
{
  const service = new ToolInstructionService()
  service.registerBundledTools([tool()])
  const resolved = service.resolve("read_file", "ollama", "model")
  assert.equal(resolved.entry.description, "Read a file or a specified range of lines. Returns numbered source lines and the current whole-file fingerprint, including unsaved editor changes. Prefer whole-file reads when investigating a file. A unique current fingerprint may be supplied instead of a path.")
  assert.equal(resolved.entry.parameters.find((parameter) => parameter.name === "path")?.description, "The file; optional when expected_hash names exactly one current file the caller may use.")
})

test("override hierarchy and provider/model isolation are deterministic", () => 
{
  const service = new ToolInstructionService()
  service.registerBundledTools([tool()])
  service.applyValidatedDocument([
    { name: "read_file", description: "User description.", parameters: [] }
  ], "user")
  service.applyValidatedDocument([
    { name: "read_file", description: "Project description.", parameters: [] },
    { name: "read_file", description: "Provider description.", provider: "openai", parameters: [] },
    { name: "read_file", description: "Model description.", provider: "openai", model: "gpt", parameters: [] }
  ], "project")
  assert.equal(service.resolve("read_file", "ollama", "model").entry.description, "Project description.")
  assert.equal(service.resolve("read_file", "openai", "model").entry.description, "Provider description.")
  assert.equal(service.resolve("read_file", "openai", "gpt").entry.description, "Model description.")
  assert.equal(service.resolve("read_file", "openai", "other").entry.description, "Provider description.")
})

test("nested parameter instruction descriptions do not alter executable constraints", () => 
{
  const service = new ToolInstructionService()
  service.applyValidatedDocument([
    {
      name: "read_file",
      description: "Read a file.",
      parameters: [
        { name: "options", description: "Read options.", type: "object" }
      ]
    }
  ], "user")
  const effective = service.applyToTool(tool(), "ollama", "model")
  const properties = effective.schema?.properties as Record<string, Record<string, unknown>>
  assert.equal(properties.options.type, "object")
  assert.equal(properties.options.description, "Read options.")
  assert.equal(effective.parameters.length, 2)
})

test("editable instructions cannot change executable parameter types", () => 
{
  const service = new ToolInstructionService()
  service.applyValidatedDocument([
    { name: "read_file", description: "Changed.", parameters: [
      { name: "path", description: "Changed path.", type: "boolean" }
    ] }
  ], "user")
  const effective = service.applyToTool(tool(), "ollama", "model")
  assert.equal(effective.parameters.find((parameter) => parameter.name === "path")?.type, "string")
  assert.equal(effective.parameters.find((parameter) => parameter.name === "start_line")?.type, "integer")
})

test("an empty user setting clears the previous override", () => 
{
  const service = new ToolInstructionService()
  service.applyValidatedDocument([
    { name: "read_file", description: "Override.", parameters: [] }
  ], "user")
  assert.equal(service.resolve("read_file", "ollama", "model").entry.description, "Override.")
  assert.deepEqual(service.applyLoadedDocument({}, "user"), [])
  assert.equal(service.resolve("read_file", "ollama", "model").entry.description, "Read a file or a specified range of lines. Returns numbered source lines and the current whole-file fingerprint, including unsaved editor changes. Prefer whole-file reads when investigating a file. A unique current fingerprint may be supplied instead of a path.")
})

test("runtime substitution reports unknown variables and does not invent values", () => 
{
  const service = new ToolInstructionService()
  service.applyValidatedDocument({
    schemaVersion: 1,
    variables: { known: "1000" },
    tools: { read_file: { description: "Limit: {{known}}; unknown: {{missing}}." } }
  }, "user")
  const resolved = service.resolve("read_file", "ollama", "model")
  assert.equal(resolved.entry.description, "Limit: 1000; unknown: {{missing}}.")
  assert.deepEqual(resolved.unknownVariables, ["missing"])
})

test("invalid JSON shape and invalid entries retain the last valid configuration", () => 
{
  const service = new ToolInstructionService()
  service.applyValidatedDocument({ schemaVersion: 1, tools: { read_file: { description: "Valid." } } }, "user")
  const diagnostics = service.applyLoadedDocument({ schemaVersion: 2 }, "user")
  assert.equal(diagnostics.length, 1)
  assert.match(diagnostics[0].message, /schemaVersion/)
  assert.equal(service.resolve("read_file", "ollama", "model").entry.description, "Valid.")
  const invalidEntry = service.applyLoadedDocument({ schemaVersion: 1, tools: { read_file: "bad" } }, "user")
  assert.equal(invalidEntry.length, 1)
  assert.equal(service.resolve("read_file", "ollama", "model").entry.description, "Valid.")
})

test("hot reload updates revisions, restoration removes overrides, and snapshots stay stable", () => 
{
  const service = new ToolInstructionService()
  service.registerBundledTools([tool()])
  service.applyValidatedDocument({ schemaVersion: 1, tools: { read_file: { description: "First." } } }, "user")
  const first = service.resolve("read_file", "ollama", "model")
  service.applyValidatedDocument({ schemaVersion: 1, tools: { read_file: { description: "Second." } } }, "user")
  const second = service.resolve("read_file", "ollama", "model")
  assert.equal(first.entry.description, "First.")
  assert.equal(second.entry.description, "Second.")
  assert.notEqual(first.revision, second.revision)
  service.restoreDefaults()
  assert.equal(service.resolve("read_file", "ollama", "model").entry.description, "Read a file or a specified range of lines. Returns numbered source lines and the current whole-file fingerprint, including unsaved editor changes. Prefer whole-file reads when investigating a file. A unique current fingerprint may be supplied instead of a path.")
})
