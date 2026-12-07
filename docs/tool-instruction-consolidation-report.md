# Tool Instruction Consolidation Report

## Implementation

- Added a JSON-array bundled catalogue in
  `src/extension/tools/bundled-tool-instructions.json`.
- Added a lightweight catalogue/service for lookup, user/project/provider/model
  overrides, variable substitution, diagnostics, revision tracking, restoration,
  and active-loop snapshots.
- Added VS Code settings and project-file hot reload in
  `twinny.toolInstructions` and `.twinny/tool-instructions.json`.
- Added a TypeScript AST migration utility:
  `npm run migrate-tool-instructions -- --write`,
  `--transform-source`, `--verify-source`, and `--verify`.
- Native tool objects spread `toolInstructionCatalog.lookupRequired(name)`; executable
  handlers, runtime mode properties and authorization remain local.
- Tool-loop instructions are snapshotted in the loop constructor. Overrides do
  not mutate execution, validation, authorization, or request objects already
  in progress.

## Migration

- Mechanically extracted 32 native tool definitions.
- The migration report identified 8 dynamic/manual cases, including `SYMBOL_PARAMETERS`,
  dynamically composed edit schemas, and runtime mode descriptions.
- The utility reports rather than guesses dynamic expressions.
- Migrated source tools retain only executable handlers and runtime-dependent
  properties; static names, descriptions, parameters, guidance and schemas come
  from the JSON catalogue.

### Manual exception review

1. `find_references` and `go_to_definition`: parameter lists alias `SYMBOL_PARAMETERS`,
   so the catalogue cannot safely copy them without also duplicating its mutation-free
   source constants. Runtime behaviour remains in the implementation.
2. `rename_symbol`: combines slices and indexed elements of `SYMBOL_PARAMETERS`; the
   spread shape is declarative but requires source-side constant extraction before a
   mechanically complete catalogue entry can be generated.
3. `twinny_todo_update`: status and priority enums are spread from shared arrays. The
   authoritative enum constants remain with the executable implementation.
4. `create_file`: description and guidance change with the edit sink mode.
   Runtime mode selection remains authoritative.
5. `edit_lines`: combines concatenated guidance, examples, dynamic operation schemas,
   and fingerprint constraints. These values are best preserved in executable source
   until an AST evaluator can safely expand all shared constants.
6. `edit_file`: description and guidance index `sink.mode`; legacy implementation
   metadata remains runtime-dependent.
7. `run_command`: description varies with ask/apply command approval mode.
   Approval remains independent of instruction text.

## Verification

- TypeScript build: passed.
- Production build: passed.
- Lint: passed with existing repository warnings.
- Focused tool-instruction suite: 6 passing.
- ABE, tool-loop, chat-tools and more-tools suites: 187 passing, 1 existing
  `read_file` line-cap advertisement expectation failing in the supplied branch.
- Full standalone suite: 1377 passing, 11 failing before the final override-only
  integration; the crashes were removed, with the dynamic `read_file` expectation
  and its broader unrelated failures requiring baseline comparison.

## Measurements

- Catalogue entries: 32.
- Catalogue construction/list lookup: approximately 0.15 ms.
- 10,000 `read_file` resolutions: 75.63 ms.
- Average resolution: approximately 7.56 microseconds.
- These are local microbenchmarks, not inference-token or latency projections.

## Limitations

- MCP/external tool descriptions remain externally supplied and are preserved.
- Nested dynamic schemas require manual migration review.
- Provider/model overrides use array entries with optional `provider` and `model`
  fields.
- The existing `read_file` refusal behavior was not changed.
- VS Code integration tests were not run in this environment.

## Follow-up

- Manually review the migration report's dynamic entries.
- Add bidirectional widget/pipeline adapters only in the interface-overhaul work.
- Implement partial `read_file` continuation separately after context/evidence
  coordination.
- Add request-size and effective-schema benchmarks to the benchmark harness.
