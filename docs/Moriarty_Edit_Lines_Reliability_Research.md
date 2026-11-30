# Moriarty edit_lines Reliability Research

## Repository and evidence state

- Repository root: `/home/stark/source/moriarty-three`
- Integration baseline: `origin/week49` and `github/week49` both resolved to `68daae7dce94424894c0f11b5215f6389f1bdd0e`
- Implementation branch: `edit-lines-reliability`, created from `origin/week49`
- Historical database: `/home/stark/.twinny/project.sqlite`
- Preserved snapshot: `/home/stark/.copilot/session-state/d0e40631-4cf5-4cf3-80db-7466bed7f8b0/files/edit-lines-reliability/project.sqlite`

The source database was zero bytes and was not an SQLite database. The backup mechanism could only create an empty integrity-checked snapshot with zero schema objects. It retains no conversations, provider responses, tool fragments, invocation identities, parser errors, execution errors, replacement content, retries or successful recovery attempts. No authentic historical tool-call fragment was reconstructed or inferred.

## Pipeline

1. Provider SSE/HTTP chunks are adapted to `ChatToolCall` deltas.
2. `toolCallCollector` assembles calls by stream `index`, concatenating argument fragments once.
3. Native arguments arrive as a string and are parsed in `parseArguments`.
4. Text calls are boundary-scanned by `findToolCall` and parsed by `parseLenientJson`.
5. `argumentObject`/argument readers preserve JSON types.
6. `workspaceTools.run` dispatches `edit_lines`.
7. `planLineEdits` verifies the fingerprint, validates ranges and overlap, and plans bottom-to-top patches against the original snapshot.
8. The edit sink applies and optionally saves atomically, with reconciliation and result reporting.

## Established behavior

Standard JSON remains canonical. `JSON.parse` is first priority. A loose JSON repair is already used for raw line breaks, tabs and invalid backslashes. The repair layer now:

- Detects duplicate JSON object keys and refuses the call.
- Repairs only an unambiguous extra quote on the `path` property name.
- Keeps replacement text untouched; it does not unescape or rewrite content.

No diagnosis was found to support model-specific production workarounds. Existing provider/tool schemas and native/MCP dispatch remain unchanged.
