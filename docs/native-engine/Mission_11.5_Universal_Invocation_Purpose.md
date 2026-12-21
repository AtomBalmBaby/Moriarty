# Moriarty Mission 11.5 — Universal Tool Invocation Purpose

**Mission:** a universal `purpose` metadata parameter for model-originated tool calls.
**Branch:** `feature/native-engine` (base: `b9891d73`, the branch head before this mission).
**Status:** implemented, regression-covered, built and committed. Remaining work is operator
acceptance.

This record lets a fresh chat resume the mission without re-deriving the architecture. Read
`docs/native-engine/Native_Coding_Conventions.md` for the governing conventions.

**Purpose is descriptive metadata, never an execution prerequisite.**

## 1. What the mission required

Introduce one universal `purpose` parameter that every model-originated tool call may carry,
describing the intended operation in eight words or less. Establish the common parameter
mechanism centrally so future universal parameters reuse the same infrastructure, carry the
purpose through NOW and commit it alongside the invocation in WAS, make it available to
FlexTool and context management, and display it alongside the operation identity when it is
available.

Explicitly out of scope: purpose validation, the eight-word enforcement, tool-call repair,
additional inference for purpose metadata, per-tool purpose descriptions, individual tool
implementation changes, and any WAS compaction or redesign.

## 2. What is implemented (all committed)

### The engine setting — `tools.invocationPurpose`

`ModelToolSettings` in `engine/include/moriarty/engine/model_tool_adapter.h` is the setting
surface. It is a boolean enabled by default and loads through the existing engine
configuration infrastructure (`Configuration::optionalBoolean`), so an absent section states
the documented default and a present value of another kind is reported rather than coerced.
Both model-facing request paths read it through the published configuration store:
`InferenceRequestExecution::resolve()` and `ProviderConnection::resolve()`.

`ModelToolSettings::offeredParameters()` returns the universal parameters this configuration
offers, in instruction order. Empty when disabled.

### The common parameter mechanism — `engine/src/model_tool_adapter.cpp`

The existing model-tool adapter is the single implementation site. Nothing else knows about
universal parameters:

- `CommonParameterDeclaration` — one declaration of a universal parameter: its name, its
  model-facing JSON Schema type and its single instruction line.
- `universalCommonParameters()` — the one declaration site. Today it holds `purpose`. A
  future universal parameter joins this collection and no capability declaration, no
  individual tool declaration and no tool implementation changes.
- `commonParameterInstruction(parameters)` — the model-facing common tool parameters
  instruction section: its heading followed by every offered parameter's instruction line,
  each stated exactly once. Empty when nothing is offered.
- `encodeCatalog(catalog, tools, message, commonParameters)` — every applicable function
  schema is augmented with `"purpose": { "type": "string" }`. The parameter is never added to
  `required`, and an operation that declares the same name keeps its own declaration. The
  adapter records what it offered, so `commonParameterSection()` and
  `applyCommonParameterInstruction()` state nothing when the encoding offered nothing.

The declared instruction is exactly:

```text
purpose: Provide for all tool calls. Describe the intended operation in 8 words or less.
```

It is stated once in the common section and never repeated inside an individual tool
declaration.

`applyCommonParameterInstruction()` leads the request messages with that section when the
encoding offered the universal parameters. Leading position keeps the request prefix identical
across every turn of the tool loop. A disabled configuration adds no message.

The augmentation is implementation-language independent, so a native capability and a
remotely bridged capability registered through the universal contract are offered the same
parameters by the same encoding.

### Canonical invocation metadata — `CanonicalToolCall::purpose`

`translateCall` extracts the model's own statement into canonical metadata and removes the
universal parameter from the operation arguments, so no tool implementation ever receives it.

- A missing purpose stays empty; absence is reported as absence, never fabricated.
- An empty, excessive or non-string purpose is reported as absence.
- None of these makes an otherwise valid invocation incomplete: `complete`, `argumentsParsed`
  and the receiver requirement are untouched, and no problem is reported.
- No repair is requested and no additional inference is produced for purpose metadata.
- Argument text that never parsed into a coherent object stays incomplete and states no
  purpose: nothing is invented from a fragment.

### NOW and WAS

- `NowToolCall::purpose` — `NowTracker::toolSettled` carries the canonical call's purpose, so
  the evolving activity reports what the model stated. `session.now` reports it when present.
- `ToolCallCommit::purpose` — the committed tool-invocation payload states `"purpose"` only
  when the invocation actually carried one. Both commitment paths
  (`InferenceRequestExecution` and `ProviderConnection`) carry it.
- Historical purposes are preserved regardless of the current configuration setting: the
  committed payload is written from the canonical call, and the setting governs only what is
  offered to the model.
- An invocation that stated no purpose commits no `purpose` member, so no consumer can read a
  fabricated one.

### Context management

`ContextItem::purpose` — the deterministic context builder reads the purpose its record
committed, so context management carries exactly what WAS states. It affects no selection,
no ranking and no exclusion.

### Presentation

- `content-subject.js` — `committedPurpose()` reads a committed payload's purpose and reports
  an unparsable payload as stating none. Both subject shapes carry `purpose`, and a
  non-empty purpose is presented as an identity fact alongside the others.
- `conversation.js` (WAS) — a tool invocation whose record states a purpose presents
  `purpose: …` alongside its arguments. A record that states none presents nothing extra: no
  missing-purpose indicator, no warning, and the existing presentation is retained.
- FlexTool and NOW host the same normalized subject through the shared content host, so one
  widget implementation presents the stated purpose for committed and evolving information
  alike. WAS was not compacted or redesigned.

## 3. What is deliberately not done

- Purpose is not a required schema property and its validity is never checked.
- The eight-word limit is not enforced anywhere.
- Purpose is never forwarded as an operation-specific argument, so no tool implementation
  changed and no dispatch path changed.
- No purpose is fabricated when the model supplied none.
- No tool-call repair, retry or extra inference is triggered by purpose metadata.
- No WAS compaction, redesign or new history store.

## 4. Verification

New focused native checks, each with its own real exit code:

- `inference-common-tool-parameters` — every applicable schema of a native operation, a
  receiver-dependent resource operation and a remotely bridged operation carries
  `"purpose": { "type": "string" }`; it is never a required property; no individual tool
  declaration repeats the common instruction; the instruction is declared exactly once; a
  disabled encoding offers neither the parameter nor the instruction and still encodes the
  catalog.
- `inference-purpose-metadata` — a stated purpose becomes canonical metadata and is not
  forwarded as an argument while the operation's own arguments are carried unchanged; a
  missing, empty, excessive, malformed and never-assembled purpose never makes the invocation
  incomplete; the common instruction leads the request exactly once and a disabled encoding
  adds nothing.
- `inference-invocation-purpose-setting` — enabled by default; an absent configuration states
  the documented default; a configured `false` offers no universal parameter; a value of the
  wrong kind is reported rather than coerced.
- `session-purpose-persistence` — NOW carries the stated purpose for its tool call; the
  committed payload states the purpose alongside its invocation and states none for an
  invocation that stated none; context management carries exactly what its record committed.

Web coverage in `engine/web/tests/flex_tool_test.mjs`:

- `purpose is presented alongside the identity when a record states one` — the WAS entry
  presents the stated purpose, an entry that stated none presents nothing extra, the
  normalized subject carries it for both provenances, and an unparsable payload states none.
- `NOW carries the stated purpose of the call in progress` — the evolving subject carries the
  stated purpose and none when the call stated none.

Results on this tree: engine build exit 0, CTest 233/233 passed exit 0, web tests 36/36 passed
exit 0.

## 5. Known limitations

- The engine configuration is the only authority for this setting; there is no editor overlay
  and no automatic reload, consistent with the existing configuration infrastructure.
- Live provider acceptance of the common instruction section is operator-level work: no live
  inference was performed for this mission.

## 6. Presentation correction after live acceptance

Live acceptance confirmed the purpose is committed correctly in WAS: the live session's
deletion invocation carries `"purpose":"Delete temporary lorem file"` alongside its canonical
metadata, and the listings of the same session state none. FlexTool showed it in the raw
payload, but the conversation entry did not visibly present it — the presentation was a
separate `purpose: …` line and the served asset still carried the previous cache key.

The presentation is now the operation name carrying the purpose it states:

```text
filesystem_delete — Delete temporary lorem file
```

- `conversation.js` composes the entry's first line from the record's own content (the
  operation name) and the payload's committed `purpose` member — canonical invocation
  metadata, never the operation arguments, and never a generated replacement description.
  The existing argument display is retained unchanged until a dedicated content widget exists
  for that operation. When purpose is absent, the operation name stands alone with nothing
  added: no missing-purpose indicator and no warning.
- `content-subject.js` carries the same presentation as subject data: `identity` is the
  operation name with the purpose it states, for both provenances, so NOW applies the same
  principle through the shared content host. The purpose is no longer stated as a separate
  fact, so it is presented exactly once.
- `content-default.js` renders `subject.identity` when the information carries one and presents
  nothing when it does not, so an absent purpose states nothing and a subject carrying neither
  an operation name nor a purpose presents no identity element.
- `.content-subject-identity` in `style.css` presents it as data through text nodes only.
- The served asset cache keys of `conversation.js`, `content-subject.js` and
  `content-default.js` are bumped, so a cached copy of the previous presentation cannot
  survive the correction. The engine reads each asset per request, so no restart is required
  beyond the browser revalidating.

Focused coverage: the conversation entry renders `filesystem_delete — Delete temporary lorem
file` with its arguments retained and renders the operation name alone for a record that states
no purpose; a subject reads an argument-level `purpose` as no invocation metadata and an
unparsable payload as stating none; the universal widget presents the identity and presents
nothing for a subject that carries neither. `npm run test:web` 37/37 passed exit 0. No engine
code changed, so the native suite is unaffected by this correction.