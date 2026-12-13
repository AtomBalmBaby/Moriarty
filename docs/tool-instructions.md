# Tool instruction catalogue

## Format

The bundled catalogue is `src/extension/tools/bundled-tool-instructions.json`. It is a JSON array
of declarative tool entries:

```json
[
  {
    "name": "read_file",
    "description": "Read a workspace file.",
    "guidance": "Use bounded ranges.",
    "parameters": [
      { "name": "path", "description": "Workspace-relative file path.", "type": "string" }
    ]
  }
]
```

The migration utility `npm run migrate-tool-instructions -- --write` mechanically extracts
static native tool definitions with TypeScript's AST. Dynamic expressions and spreads are
written to `tool-instruction-migration-report.json` for manual review; they are never inferred
as executable behaviour.

## Override locations

- User: `moriarty.toolInstructions`, a VS Code resource setting.
- Project: `.moriarty/tool-instructions.json`, only when the workspace is trusted and
  `moriarty.toolInstructionsProjectOverridesEnabled` is enabled.
- Provider/model: use `provider` and `model` fields in array entries.

Override entries may replace `description`, `guidance`, `usage`, `examples`, individual
`parameters`, `errors`, or `continuation`. They do not replace executable handlers, JSON
schemas, validation, authorization, or tool names.

## Resolution

The effective precedence is bundled defaults, user overrides, project overrides, provider
overrides, then model overrides. Provider/model entries in the catalogue are applied only
when their scope matches. Within a scope, model-specific entries are more specific than
provider entries.

Unknown `{{variable}}` references are preserved and reported. They are never replaced with
invented values. Active tool-loop snapshots retain one resolved instruction set for the life
of the request, while a later reload affects only subsequent requests.

## Read-file continuation

The existing `read_file` refusal/line-limit behavior is deliberately unchanged. A separate
proposal is needed to return partial evidence with whole-file fingerprints and
`start_line=...` continuation coordinates. It must also integrate with context-budget
trimming and evidence retention before implementation.
