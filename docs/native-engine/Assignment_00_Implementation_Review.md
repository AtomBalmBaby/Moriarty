# Moriarty 0.2.0 Native Engine — Assignment 0 Implementation Review

**Assignment:** 0 — Architectural familiarization and implementation contract review
**Author:** Moriarty Two (Jarvis)
**Branch reviewed:** `feature/native-engine` @ `100627fb`
**Date:** 2026-12-16
**Governing authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md` (Revision 1.0)
**Status:** Accepted. Revised to record the operator disposition of 2026-12-16 and the authorized Assignment 1.

---

## 0. How to read this document

Every substantive statement is marked with one of four classes. This distinction is required by §14 of the assignment and mirrors the specification's own discipline (§16, §18.2).

| Marker | Meaning |
|---|---|
| **[V]** | Verified repository fact, observed in this assignment by reading source or running inspection commands. A source path and, where useful, a line number is given. |
| **[R]** | Architectural requirement taken from the governing specification. A section number or invariant ID is cited. |
| **[P]** | Proposed implementation decision made in this review. Not approved until the operator accepts it. |
| **[?]** | Unresolved question, apparent deficiency or genuine blocker. Reported rather than compensated for. |

No test suites were run. No live inference was performed. No dependencies were installed. No provider configuration was changed. No models were removed, replaced, downloaded or migrated. The repository's production databases were not touched.

---

## 0.1 Operator disposition (2026-12-16)

Assignment 0 was accepted. The operator's disposition supplements the governing specification and **supersedes** the proposals below where they conflict. Approved decisions are marked **[A]**; the proposals they replace remain in place for traceability, with their superseding status noted at each location.

| # | Approved decision | Supersedes in this review |
|---|---|---|
| D1 | **[A]** Fetch and integrate `origin/week51` into `feature/native-engine`; preserve unrelated local modifications, particularly `.github/copilot-instructions.md`. | §2.1, §2.2, §14.2 |
| D2 | **[A]** Approved layout: `engine/{CMakeLists.txt, include/moriarty/engine/, src/, tests/, protocol/}`, with native protocol specifications **inside** the engine subproject; existing `src/protocol/` remains independent. | §5 |
| D3 | **[A]** State identifiers use namespaced enums. `0x0000`–`0x00FF` are reserved for common system-defined states; subsystem states begin at `0x0100`. Do not prematurely populate the reserved range. | §6.1 (`using StateId = std::uint64_t`) |
| D4 | **[A]** Each state determines its own progression. Ordinary C++ `switch` statements; no handler registration, dispatch tables, transition maps or centralized transition controller. | §6.1 (`advance()` dispatching to a handler) |
| D5 | **[A]** Current state publicly readable through the common base, plus a public state-changing method for legitimate external requests such as reinitialization or shutdown. Internal code may assign its own state directly. The base accounts for state-entry timing and safe publication, and for external changes concurrent with execution. | §6.1 (protected-only state access) |
| D6 | **[A]** Instance independence: multiple instances of one implementation coexist, each with its own identity, state, runtime resources, timing and responsibilities. No centralized subsystem holding an array of instance states. | §6.1, §6.2 framing |
| D7 | **[A]** Mandatory native C++ switch formatting convention, recorded in durable native-engine coding instructions. | — (new requirement) |
| D8 | **[A]** Registered collection uses a standard-library linked list (`std::list`). No custom linked list, no full collection copy per traversal, no mandatory per-instance reentrancy guards, no priority queues, dependency graphs, domain timeouts or centralized arbitration. | §6.2 (vector snapshot, reentrancy guards) |
| D9 | **[A]** The mandatory `TransitionObserver` callback is **not accepted**. Diagnostic facilities consume safely published state and independent diagnostic records; the state machine must not know which consumers exist. | §6.6 |
| D10 | **[A]** Dependencies: C++20, CMake, standard containers/ownership/timing/concurrency, independent CTest, system SQLite, POSIX sockets for initial Linux networking. GLib not required. Bart's Lib remains a reference only. | §7.2, §7.3, §7.6 |
| D11 | **[A]** `simpleson` remains the preferred initial parser candidate, but its unicode decoding deficiency must be investigated and corrected or otherwise satisfactorily resolved **before adoption**. | §7.1 conclusion |
| D12 | **[A]** The production-bound hierarchical registry singleton is an instance-isolation problem: separate reusable registry functionality from its bound service environment. No manually maintained duplicate capability registry, no unnecessary native security architecture. | §8.3, §8.7 allow-list proposal |
| D13 | **[A]** The bundled reranker is an intentionally retained functional asset and demonstrated performance baseline. Do not repeat the removal experiment. Reranking must remain independent of its particular model and implementation. Provenance/licence investigation is separate and does not obstruct native foundation development. | §11.4, §14.2 |

None of these decisions authorizes state machine, scheduler, database, communication, codec, bridge, dashboard, inference or reranker implementation during Assignment 1. The detailed diagnostic implementation is deferred to its appropriate assignment.

---

## 1. Executive summary

**[V]** The repository is a TypeScript VS Code extension with no C++ subproject. There is no `engine/`, `protocol/specifications/` or `src/extension/engine-bridge/` directory. The native engine has not been started.

**[V]** The governing specification is complete, internally consistent and implementable. It fixes the architecture (SQL authority, incremental state machines, a deliberately ignorant scheduler, driver encapsulation, NOW/WAS separation) and explicitly lists what is still open (§18.2). It does not require redesign.

**[V]** Almost every functional capability the native engine will need already exists as a reusable TypeScript entry point:

- one generic hierarchical dispatch registry with JSON envelopes (`src/extension/hierarchical/registry.ts`);
- one dependency-injected tool collection with a single `run()` dispatch (`workspaceTools` in `src/extension/tools/workspace.ts`);
- abstract service contracts for managed command execution, sessions and evidence (`src/common/managed-command-contract.ts`);
- a provider-agnostic streaming inference contract with cancellation (`src/extension/inference/types.ts`);
- a provider registry with a named configuration per role, including Intent (`src/extension/inference/registry.ts`, `src/extension/providers/manager.ts`);
- a relational SQLite store with a versioned additive schema (`src/extension/todos/sqlite.ts`);
- a canvas/widget/session-journal UI framework with subscriptions (`src/extension/ui-framework/`).

**[V]** The bundled cross-encoder reranker is present, genuinely loaded and actively used. It is an 87 MB ONNX model plus a 2.4 MB SentencePiece vocabulary, run off the extension-host thread in worker threads. Its removal experiment exists only on an unmerged branch and was abandoned.

**[V]** The existing execution authority is procedural and must not be reproduced: `src/extension/tools/loop.ts` is a 3099-line ToolLoop that wraps a provider client's `chat()`; `src/extension/chat/index.ts` is 4409 lines of orchestration; `src/extension/chat/conversation-history.ts` stores assistant messages carrying `toolTranscript`/`toolSteps`/`toolNotes`; `SqliteFile.write` demands that its operation complete synchronously inside a transaction.

**Principal findings, with their disposition:**

1. **[A]** Reranker model provenance and licence are not recorded anywhere in the repository. The operator directed separate investigation and confirmed it **does not obstruct native foundation development**. See §11.4.
2. **[A]** `simpleson`'s `decode_string` silently drops unicode escapes (marked `#todo Unicode support` in its own source). The operator directed that this be investigated and corrected or otherwise satisfactorily resolved **before adoption**. See §7.1.
3. **[A]** The specification's root-level `protocol/` collided with the existing `src/protocol/`. Resolved: native protocol specifications belong **inside** the engine subproject; `src/protocol/` remains independent. See §5.
4. **[A]** The common dispatch registry is a production-bound singleton. Resolved by separating reusable registry functionality from its bound service environment. See §8.3.
5. **[A]** Two week51 commits were ahead of the branch point. **Integrated** into `feature/native-engine` under authorization as merge commit `1145815d`, with no conflicts. See §2.2.

**Disposition:** Assignment 0 is accepted. Assignment 1 (C++ subproject and build foundation) is authorized, beginning after this documentation checkpoint.

---

## 2. Repository and branching baseline

### 2.1 Verified state

**[V]** From `git.status()`:

- Branch: `feature/native-engine`
- Head: `100627fbf11a1779f282d75a6e69ff147559a2b4`, message "add spec", dated 2026-12-16, author Bart VandeBelt.
- Staged: none. Untracked: none.
- Unstaged modification: `.github/copilot-instructions.md`. This is a pre-existing working-tree change unrelated to this assignment and must be preserved.

**[V]** From `git.branch({all:true})`:

- `feature/native-engine` → `100627fb`, tracking `origin/feature/native-engine` at the same commit. Local and remote agree.
- `week51` → `80fc0b31`, tracking `origin/week51` at the same commit.
- `main` → `b9e215f1`; `origin/main` and `github/main` also at `b9e215f1`.
- Remotes: `origin` = `ssh://git@git.vandebelt.org:2224/AtomBalmBaby/moriarty.git`; `github` = `https://github.com/AtomBalmBaby/Moriarty.git`.

**[A]** `git fetch origin --prune` was performed under authorization. It produced no new refs; `origin/week51` remained `80fc0b31`, confirming the remote state reviewed above was current.

**[V]** Ancestry, derived from the two log ranges:

- `week51..feature/native-engine` = one commit: `100627fb` ("add spec").
- `feature/native-engine..week51` = two commits: `c6fae022` ("Fix sparse edit result verification") and `80fc0b31` (merge of `origin/week51` into `week51`).
- The branch point is therefore `77347eb0` ("Optimize integration test build isolation"), the parent of `100627fb` and an ancestor of `week51`.

**[V]** `feature/native-engine` contains no engine code. Its only divergence from week51 is the specification document itself.

### 2.2 Subsequent week51 changes relevant to the native engine

**[V]** `c6fae022` touches three files:

- `src/extension/tools/workspace.ts` — imports `sourceLineCount`; `edit_lines` sparse success now carries an added `lines` field; the binary/too-large and plan-failure error messages drop their leading backslash escapes; `edit_file` summaries drop backticks.
- `src/test/standalone/chat-tools.standalone.ts` and `src/test/standalone/line-edit.standalone.ts` — assertions updated to the new sparse shapes (`{ ok, hash, lines }`, `{ id, exit }`, `{ id, status, reason }`).
- `80fc0b31` is a merge of week51 with itself; the diff shows no additional content change.

**[P]** Recommend integrating both commits into `feature/native-engine` **before Assignment 1**. Reason: the bridge will carry these exact sparse mutation and Bash result shapes across the wire. Freezing the bridge contract against the pre-`c6fae022` shapes would require an immediate revision. The change is small, self-contained and already tested on week51.

**[?]** Not merged. §16 of the assignment forbids merge, rebase or cherry-pick without operator authorization. Awaiting decision.

### 2.3 Functional assets and dashboard infrastructure present?

**[V]** Yes, both are present. The functional entry points inventoried in §4 exist and are wired into production. The canvas/widget/session-journal framework exists and is instantiated during activation (`src/index.ts`, imports at lines 75–80; `applyMoriartyCanvasLocations(canvasHosts)` at line 942). Neither is a stub.

---

## 3. Architectural understanding

This section demonstrates understanding and draws out the practical implementation consequences. It does not restate the specification.

### 3.1 The governing concepts and what each one commits us to

**Moriarty is a general-purpose agent execution system.** **[R]** §1, §17 A20/A44/A46/A47. Practical consequence: the engine core must not `import` the `vscode` module, must not read `workspace.getConfiguration`, and must not assume a sidebar, a panel or a chat. Everything editor-specific stays behind a service the host supplies. The observable test of this is a build of the engine core that links no editor API at all.

**SQLite defines authoritative operational reality.** **[R]** §3.1, A22/A23/A51. Practical consequence: every durable fact has exactly one row that owns it. The engine's in-memory working structures, the NOW buffers, the dashboard's display state and the model's context projection are all derived. The implementation must therefore make "is this fact committed?" a queryable question, not a boolean kept in memory. A tool result cannot be delivered to the model before its row exists (§7.3), so the delivery decision is a SQL predicate, not a flag.

**State machines independently manage their progression.** **[R]** §4, A1/A26/A42. Practical consequence: a Bash worker's "submit → wait → resolve → persist → shutdown" sequence is state, not a suspended coroutine. Each state machine holds its own enum and its own `entered_at`. Nothing outside it knows which states exist.

**The scheduler provides execution opportunities without interpreting responsibilities.** **[R]** §5, A27/A28. Practical consequence: the scheduler's entire logic is "for each unfinished instance, give it a turn." It must contain no `switch` on domain state, no timeout arithmetic, no eligibility set, no priority queue. Any scheduler code that names a domain concept is a defect.

**Waiting state machines check their conditions and return promptly.** **[R]** §5, A25/A28. Practical consequence: a waiting machine's `advance()` is a comparison and a `return`. It still receives turns; the cost of many waiters is the cost of iterating them, which is why the scheduler must not busy-spin (§5: yield when appropriate).

**No execution subsystem may obstruct unrelated progression.** **[R]** §5, A3/A16/A18. Practical consequence: no `advance()` may block. Synchronous SQLite, synchronous filesystem calls, synchronous ONNX scoring and synchronous socket reads are all prohibited on the scheduling path. This is the sharpest contrast with the current TypeScript code — see §3.2.

**Database changes notify interested subsystems after successful persistence.** **[R]** §3.2, A23/A24. Practical consequence: notification happens only on commit, never on rollback. The dispatcher does not interpret business logic. Two patterns exist (simple table-level, shared-table) and the implementation chooses per consumer.

**Notification handlers perform minimal work and return promptly.** **[R]** §3.2, A24. Practical consequence: relevance analysis that needs SQL must be arranged elsewhere and its result enqueued. A handler is: predicate, enqueue, return.

**NOW is developing information; WAS is resolved information.** **[R]** §7.2, A34/A35. Practical consequence: the inference stream is assembled by an inference state machine. The agentic machine consumes only coherent committed objects. A partially assembled tool invocation must never execute. Live consumers see evolving data but never govern production speed.

**The agentic state machine consumes coherent resolved objects, not fragments.** **[R]** §7.3, A35/A36. Practical consequence: the agentic machine has no JSON assembly, no provider transport, no HTML, no context selection, no eviction, no provider retry. It is also not retired when a response ends — it waits for the next event.

**Drivers encapsulate implementation-specific complexity.** **[R]** §2, A20/A21/A47. Practical consequence: a C++ consumer calls an abstract service. Whether the implementation is native C++, remote TypeScript or an external driver is chosen outside the consumer and must not require consumer changes. `ExecutionEngine`, `SessionManager` and `EvidenceAdapter` in `src/common/managed-command-contract.ts` are already exactly this shape.

**Native and remotely implemented capabilities expose equivalent functional contracts.** **[R]** §10.3, A47/A48, V19. Practical consequence: two conforming implementations of one service must be interchangeable without modifying the consumer. This is a testable acceptance condition, not a slogan.

**Interface consumers do not own engine state or execution.** **[R]** §15.2, A7/A19/A37. Practical consequence: the dashboard and any chat client are consumers. Closing one does not stop the engine. Display state is reconstructed from queries and snapshots, never from a transcript the UI owns.

**The operating environment and communication implementations provide their respective security mechanisms.** **[R]** §14, A54/A55/A57. Practical consequence: no home-grown crypto, no security bureaucracy. Loopback plus an ephemeral host-supplied session credential for local operation; loopback alone is explicitly not authentication. Authentication is an interchangeable identity service, separate from operational identity.

### 3.2 How this differs from the existing TypeScript architecture

**[V]** Observed differences, each with its source:

| Current pattern | Source | Native requirement |
|---|---|---|
| Procedural ToolLoop wraps a provider client's `chat()` and drives tool calls through a call stack | `src/extension/tools/loop.ts` line 3098: `chat: (request, o) => new ToolLoop(client, workspace, options).run(request, o)`; 3099 lines | Persistent agentic state machine (A1, A36, §7.3). Do not port it line by line (§17.1). |
| Conversation history is a message array carrying per-reply transcript/steps/notes | `src/extension/chat/conversation-history.ts` lines 425–437 (`toolSteps`, `toolNotes`, `toolTranscript`); `src/extension/chat/turn.ts` `buildChatTurn` re-sends the array | SQL-owned typed history; context is a derived projection (§7.1, A22/A7). |
| Chat orchestration is one large class | `src/extension/chat/index.ts`, 4409 lines | Subsystems supply only what they need; no central controller accumulating responsibilities (§9, A14). |
| SQLite writes must complete synchronously inside a transaction | `src/extension/todos/sqlite.ts` line 811: `"TODO database writes must complete synchronously"`; `write()` wraps `database.transaction(...).immediate()` | Long DB work isolated or incrementally progressed (A16/A18). |
| Blocking synchronous filesystem calls on the extension-host thread | `src/extension/command/managed-execution.ts` lines 87–95 (`fs.statSync`, `fs.realpathSync`) and line 157 (`fs.mkdirSync`) inside `start()` | Isolate or yield (A16). |
| Reranker runs in worker threads precisely because ONNX wasm cannot be multithreaded and would block the host | `src/extension/embeddings/rerank-worker.ts` header comment; `ort.env.wasm.numThreads = 1` | Same discipline natively: blocking inference isolated in its own execution context. |
| Identity partly recovered from transport text | Specification §1.2 reports this as a foundational defect (audit §§1, 7–11) | Structured identities survive transport; no text parsing (A5). |
| Recovery uses synthetic continuation prompts | Specification §15.3 stage 8 and §17.1 | Delivery-controlled progression with explicit send/withhold/delete (A40). |

### 3.3 Existing patterns that must NOT be reproduced

**[R]** §17.1 lists ten explicitly rejected designs; §16 names the nonconforming conditions. The concrete list for this implementation:

1. A single procedural execution loop or one blocking call chain per assignment.
2. A scheduler with tool-specific states, timeouts, dependency eligibility or hardware-thread policy.
3. A global resource claims table, universal acquisition/arbitration or SQLite lock manager.
4. A central startup dependency resolver ordering subsystems through sequential awaits.
5. A mandatory external recovery investigator guessing missing outcomes or rerunning ambiguous work.
6. A UI-owned transcript as durable history; compaction as history deletion; synthetic Continue as recovery.
7. Mandatory per-subsystem tables or arbitrary JSON blobs replacing relational design.
8. A separate overseer engine or inter-agent protocol.
9. A bespoke GUI testing application, or mandatory external login for local development.
10. Porting Bart's Lib wholesale, recreating standard linked lists, or porting ToolLoop to C++ line by line.

**[P]** Additionally, and derived from **[V]** rather than from the specification: the bridge must not reuse the production `ToolLoop`, must not reconstruct a conversation from a message array, and must not treat the webview transcript as a source of facts.

---

## 4. Existing functional asset inventory

**[V]** All paths below are relative to the repository root. "Reuse suitability" is **[P]** — a proposal, not a finding.

### 4.1 Native tool registration and dispatch

| Item | Detail |
|---|---|
| Location | `src/extension/hierarchical/registry.ts` |
| Entry point | `MoriartyHierarchyRegistry` (line 114); module singleton `moriartyHierarchy` (line 854) |
| Public surface | `registerNamespace`, `registerMethod`, `registerResource`, `registerResult`, `registerParameter`, `registerReceiverHandler`, `parseChain`, `parseExpression`, `invoke`, `invokeChain`, `validate`, `query`, `grep`, `man`, `validateConformance` |
| Contracts | `MoriartyInvocation { expression, namespace, method, arguments, address?, selectors? }` (line 68); `MoriartyInvocationChain` (line 77); result envelopes `MoriartyResultEnvelope { ok:true, resultType, result, evidence? }` (line 94) and `MoriartyFailureEnvelope { ok:false, error:{ code, message, recovery?, field?, retryable?, executed? } }` (line 102) |
| Argument grammar | Positional and `name=value` tokens, quoted strings preserved exactly, registered defaults applied, duplicate/conflicting arguments refused with actionable recovery (lines 547–627) |
| Agentic-loop dependency | None. Pure registry and dispatch. |
| Reuse suitability | **Excellent.** This is already a generic JSON dispatch entry point with structured envelopes and capability discovery (`man`/`query`/`grep`). It is the natural bridge dispatch target. |
| Adaptation needed | Concurrency: handlers are async and mutate shared state; the singleton is global (see §8.3). |

**[V]** Registered namespaces on the shared registry: `bash` (`src/extension/bash/tool.ts` `registerBashHierarchy`, line 302), `git` (`src/extension/git/v2.ts`, line 108), `browser` (`src/extension/browser/tool.ts`, line 251), `bootstrap` (`src/extension/bootstrap/tool.ts`, line 63). Registration is a side effect of the host constructing those tools.

### 4.2 Flat tool collection dispatch

| Item | Detail |
|---|---|
| Location | `src/extension/tools/workspace.ts` |
| Entry point | `workspaceTools(root, ignoredGlobs, extras): WorkspaceTools` (line 2044) |
| Returned surface | `tools`, `orientation`, `instructions`, `instructionFiles()`, `invalidateRepairs()`, `run(call, context)` |
| `Tool` | `interface Tool extends ToolSpec { run(args, context?): Promise<ToolResult> }` (line 149) |
| `ToolResult` | line 77 — `output`, `summary`, `failed?`, `severity?`, `integrity?`, `rawOutput?`, `execution?`, `capture?`, `observationId?`, `error?`, `images?`, `final?` |
| `ToolContext` | line 133 — `signal?: AbortSignal`, `write?: OperationAuthorization`, `diagnostic?`, `source?` |
| Dependency injection | `ToolExtras` (line 1911): `edits`, `commands`, `managedCommands`, `codeSearch`, `workspaceSearch`, `editor`, `git`, `gitOptions`, `gitCallDecision`, `todos`, `evidence`, `mcp`, `access`, `fingerprintIndex`, `openFiles`, `browser`, `bootstrap`, `instructions`, `toolCallRepair` |
| Agentic-loop dependency | None in the collection itself. `run()` performs argument normalization, boundary checks, authorization, repair retention and mutation serialization — but no inference. |
| Reuse suitability | **Excellent.** Pure Node, explicitly documented as running "in the extension and in a headless eval" (file header, lines 4–6). Editor needs arrive as sinks. |
| Adaptation needed | `extras.todos` and `extras.evidence` currently bind to production repositories — must be omitted or redirected for the experimental engine (§8.4). |

### 4.3 Bash execution and retained streams

| Item | Detail |
|---|---|
| Locations | `src/extension/bash/tool.ts`; `src/extension/command/*` |
| Entry points | `bashTool(options): Tool` (bash/tool.ts line 466); `ManagedExecutionEngine` (command/managed-execution.ts line 53) |
| Abstract contracts | `ExecutionEngine` (`src/common/managed-command-contract.ts` line 422): `start`, `status`, `readOutput`, `wait`, `cancel`, `cancelSession`, `subscribe`. `SessionManager` (line 436). `EvidenceAdapter` (line 445). |
| Hierarchical surface | `bash.run()`, `bash(status)`, `bash.wait()`, `bash.cancel()`, `bash(s).run(cmd)`, `bash.exec(id).stdout/stderr/output.read/seek/tell/grep`; result contracts `bash_output_position`, `bash_output_page`, `bash_output_search` (bash/tool.ts lines 240–242) |
| Policy | Command policy refuses output redirection, pipes and chained commands, and prohibits `sleep` (bash/tool.ts lines 290–293) |
| Agentic-loop dependency | None. It is a service, already separated from the loop. |
| Reuse suitability | **Very good.** These three interfaces are the closest existing match to the specification's "abstract service with selected implementations". |
| Limitations | `start()` performs synchronous `fs.statSync`/`realpathSync`/`mkdirSync` (lines 87–95, 157) — blocking on the host thread, violating A16 if the bridge is used for Bash. Session serialization is already local to the session provider, matching §6. |

### 4.4 File operations and mutation results

| Item | Detail |
|---|---|
| Locations | `src/extension/tools/workspace.ts`, `more.ts`, `edit.ts`, `line-edit.ts`, `mutation-result.ts`, `source-resolver.ts`, `arguments.ts`, `fingerprint.ts` |
| Entry points | `createFile`, `editLines`, `moveFile`, `deleteFile`, `renameSymbol` (more.ts), `planReplacement` (edit.ts), `sparseMutationSuccess`/`sparseMutationFailure` (mutation-result.ts), `normalizeEditLinesArguments`/`contentHash` (line-edit.ts), `resolveSourceTarget` (source-resolver.ts) |
| Contracts | `EditSink` (workspace.ts line 179), `EditOutcome` (line 194), `FileOpsSink` (more.ts). Sparse results carry `{ ok, hash, lines }` on success and a structured `error` on failure. |
| Agentic-loop dependency | None. |
| Reuse suitability | **Good.** These are pure functions plus injected sinks. |
| Limitations | `edit_lines` requires `expected_hash` (workspace.ts lines 2282–2291) — a contract the bridge must preserve verbatim. Repair retention is in-memory and per-instance (`ToolCallRepairRegistry`). |

### 4.5 Git capabilities

| Item | Detail |
|---|---|
| Locations | `src/extension/git/v2.ts` (hierarchical), `src/extension/tools/more.ts` (`git`, legacy) |
| Entry point | `gitV2(view, options): Tool` (v2.ts line 209); selection by `resolveGitTool` (workspace.ts line 2026) gated on `moriarty.hierarchicalToolsEnabled` (`HIERARCHICAL_TOOLS_SETTING`, line 2008) |
| Contracts | Hierarchical `git` namespace with typed operations; `GitServiceOptions`; `GitHostCallDecision` supplied by the host (workspace.ts line 1984) |
| Agentic-loop dependency | None. |
| Reuse suitability | **Good** for the bridge; the legacy/​hierarchical choice is a driver-selection concern that must stay outside the engine (A20). |
| Limitations | Git store tables (`git_sessions`, `git_operations`, `git_change_ownership`) live in the production project database. |

### 4.6 MCP integration

| Item | Detail |
|---|---|
| Locations | `src/extension/chat/mcp-host.ts`, `src/extension/tools/mcp.ts`, workspace.ts |
| Entry points | `McpHost` (mcp-host.ts line 108); `McpSink { tools: McpToolSpec[], call(tool, args, context?) }` (workspace.ts line 1993); adapter `mcpTool` (line 1998) using `coerceArguments` |
| Contracts | MCP tool specs carry their own JSON schema (`ToolSpec.schema`, protocol.ts line 675) |
| Agentic-loop dependency | The host runs the servers; the call path is a sink. |
| Reuse suitability | **Good**, but third-party and permanently remote (spec §10.3 allows this). |
| Limitations | Server processes are host-owned; approval overrides are persisted host-side. |

### 4.7 Provider selection and inference transport

| Item | Detail |
|---|---|
| Locations | `src/extension/inference/types.ts`, `registry.ts`, `adapters/`, `src/protocol/client.ts`, `src/extension/providers/` |
| Entry points | `resolveInferenceProvider(config): InferenceClient` (registry.ts line 418); `resolveAgentInferenceProvider(config)` (line 429, deliberately bypasses the secret shield); `ProviderRegistry.resolve()` (line 295); `MoriartyProvider.getActiveProvider(type)` (providers/manager.ts line 384) |
| Contracts | `InferenceProvider` (types.ts line 302), `InferenceClient` (line 328), `ChatRequest` (line 207), `ChatChunk` (line 258: `content`, `reasoning`, `phase`, `usage`, `promptProgress`, `toolCalls`, `toolCallPreparations`, `finishReason`), `InferenceStream<T> = AsyncIterable<T>` (line 295), `InferenceOptions` (line 81: `signal`, `onBackend`, `onShield`, `repetition`, `trace`) |
| Registered adapters | `http`, `hosted`, `remote`, `chatgpt-plan`, `copilot` (registry.ts lines 347–394) |
| Agentic-loop dependency | None. The inference layer sits below the loop. |
| Reuse suitability | **Excellent.** Streaming is already an async iterable, which maps naturally onto NOW. Cancellation is already an `AbortSignal`. Provider-specific response shapes are already behind adapters (§2). |
| Limitations | `RemoteInferenceProvider` (`src/protocol/client.ts` line 78) already implements `InferenceProvider` over the gateway protocol — an existing precedent for a remote driver, but it is inference-only and not a general service transport. |

### 4.8 Intent provider configuration

| Item | Detail |
|---|---|
| Storage | `ACTIVE_INTENT_PROVIDER_STORAGE_KEY = "moriarty.active-intent-provider"` (`src/common/constants/storage.ts` line 3); mapped in `src/extension/providers/store.ts` line 25 |
| Commands | `moriarty.get-active-intent-provider`, `moriarty.set-active-intent-provider` (`src/common/constants/events.ts` lines 162, 171) |
| Entry point | `MoriartyProvider.getActiveIntentProvider()` (manager.ts line 399) |
| Consumer | `src/extension/chat/index.ts` `roleProvider()` (line 1345) falls back to the intent provider; inference is issued through `resolveInferenceProvider(provider).chat(...)` (line 1380) |
| Agentic-loop dependency | The plain-completion path does not need it. The intent-to-agent execution path does exist (`chat/execution-reconciliation.ts` `allIntentTasksComplete`, `TodoRepository.getActiveIntentContext`, `_awaitingDelivery` at chat/index.ts line 418) and **must be bypassed** (§10). |
| Reuse suitability | **Good.** Intent is an ordinary configured provider consumed through the ordinary registry. |

### 4.9 Evidence storage and retrieval

| Item | Detail |
|---|---|
| Locations | `src/extension/todos/evidence-access.ts`, `evidence-store.ts`, `evidence-consolidation.ts`, `evidence-context.ts`; `src/extension/tools/evidence.ts` |
| Entry points | `ProjectEvidenceAccess implements EvidenceAccess` (evidence-access.ts line 241); `evidenceTools(access, undefined, favourites)` registered by workspaceTools (line 2174) |
| Contracts | Bounded, continuable retrieval: `MAX_RETRIEVED_PAGE_CHARS`, `MAX_LINE_FRAGMENT_CHARS`, `DEFAULT_FILTER_LIMIT`, `MAX_FILTER_RESULTS`, `MAX_SEARCH_SCAN_BYTES` (lines 54–64). Streams: `stdout`, `stderr`, `terminal`, `payload`, `output`. |
| Schema | `todo_tool_observations`; Stage 11 additions `evidence_derived_records` and `evidence_derived_contributors` with immutability triggers (`sqlite.ts` lines 483–514) |
| Agentic-loop dependency | None. |
| Reuse suitability | **Very good.** This is the specification's "relational evidence graph", already built, immutable where it must be, and bounded. Directly reusable semantics for the Assignment 5 schema mapping. |
| Limitations | Bound to the production project database and project scope. |

### 4.10 Context management

| Item | Detail |
|---|---|
| Locations | `src/extension/context/projector.ts`, `strategies.ts`, `settings.ts`, `diagnostics.ts`; `src/extension/tools/budget.ts` |
| Entry points | `project(...)` (projector.ts line 218), `resolveCompactionStrategy`/`targetPercentFor` (strategies.ts), `planContext`/`fitResult`/`trimmedResult`/`TokenEstimator` (budget.ts) |
| Contracts | `ProjectorSettings`, `ProjectedSegment`, `ProjectionReference`, `ProjectionResult`; `CompactionTrigger`, `ContextDiagnosticsSink` |
| Agentic-loop dependency | Consumed by the loop today, but the algorithms are pure projection decisions. |
| Reuse suitability | **Good.** §13.3 already directs reuse of the context projector and budget planning behind a service contract, with transport-array authority removed. |
| Limitations | Today the projector operates on a message array; the native version must query authoritative records instead. |

### 4.11 TODO and project management

| Item | Detail |
|---|---|
| Locations | `src/extension/todos/repository.ts`, `project-storage.ts`, `project-home.ts`, `project-config.ts`; `src/extension/tools/todos.ts` |
| Entry points | `TodoRepository` (repository.ts line 926); `todoTools(repository, scope, onChanged, options)` (workspace.ts line 2173); `workspaceProjectFingerprint` (line 2504), `PROJECT_FINGERPRINT` (line 2503) |
| Contracts | `TodoWriteRequest`, `TodoToolOptions`, `EvidenceAccess`; schema `todo_projects`, `todo_lists`, `todo_items`, `todo_dependencies`, `todo_events`, `todo_evidence`, `todo_requests`, `todo_intent_plans`, `todo_intent_tasks`, `todo_tool_observations` |
| Agentic-loop dependency | The TODO tools are host-trusted-scope gated (`isUserAuthorized`); not loop-dependent. |
| Reuse suitability | **Good** for TODO semantics; §13.3 prefers reuse of sound relational structures. |
| Limitations | `todo_intent_plans`/`todo_intent_tasks` carry the intent-to-agent execution model, which the native engine replaces. |

### 4.12 Existing engine and project database infrastructure

| Item | Detail |
|---|---|
| Locations | `src/extension/todos/sqlite.ts`, `src/common/better-sqlite.ts`, `src/extension/embeddings/database.ts` |
| Entry points | `SqliteFile` (sqlite.ts line 707) with `initialize`, `read<T>`, `write<T>`, `close`; `closeTodoDatabases()` (line 827); `openBetterSqlite` (better-sqlite.ts line 68); `prepareProjectTodoStorage` (sqlite.ts line 860) |
| Durability settings | `busy_timeout = 5000`, `foreign_keys = ON`, `synchronous = FULL`, `journal_mode = WAL` (sqlite.ts lines 756–759). WAL requires local filesystem (line 703). |
| Schema versions | `BASE_SCHEMA_VERSION = 21` (line 522), `GIT_SCHEMA_VERSION = 22` (line 524); additive Stage 11 context tables; any other version is refused, never migrated or deleted (line 537) |
| Blocking behaviour | `write<T>` wraps `database.transaction(...).immediate()` and throws if the operation returns a Promise (line 811) — writes are synchronous |
| Agentic-loop dependency | None. |
| Reuse suitability | **Semantic reuse: very good. Connection reuse: poor.** The synchronous better-sqlite3 model cannot satisfy A16/A18 and cannot be shared with a C++ engine. |
| Note | Two physical databases exist today: the project TODO/evidence database and the embeddings database (`~/.moriarty/embeddings/<workspace>`, embeddings/index.ts line 95). This already resembles the spec's engine/project scope split, though not deliberately. |

### 4.13 Canvas, widget and dashboard infrastructure

| Item | Detail |
|---|---|
| Locations | `src/extension/ui-framework/*`, `src/extension/webview/canvas.ts`, `src/webview/widget-renderers.tsx`, `src/common/ui-framework/pipeline.ts` |
| Entry points | `UiFrameworkWidgetRegistry` (widget-registry.ts line 17), `UiFrameworkWidgetManager` (widget-manager.ts line 43), `UiFrameworkWidgetRuntime` (widget-runtime.ts line 67), `WidgetZeroSessionJournal` with `subscribeQuery` (session-journal.ts), `UiFrameworkClassicComposition` (classic-composition.ts line 20), `uiFrameworkPipeline` (pipeline-hub.ts), `MoriartyCanvasProvider` / `applyMoriartyCanvasLocations` (canvas.ts) |
| Contracts | `UiFrameworkWidgetTypeRegistration { id, title, ... }`, `UiFrameworkWidgetInstanceRegistration { id, typeId }`, `UiFrameworkWidgetInstanceState`, `UiFrameworkWidgetCapability`, `UiFrameworkWidgetProjection`, `UiFrameworkEnvelope`; canvases: `primary-sidebar`, `secondary-sidebar`, `editor-area`, `lower-panel` |
| Agentic-loop dependency | None. The framework is generic and already used for non-chat compositions. |
| Reuse suitability | **Good.** §15.2 designates this framework as the native engine development console. |
| Limitations | **[V]** `src/webview/widget-renderers.tsx` currently maps exactly one renderer (`clock`, line 20). New engine widgets need renderer registrations on both the extension and presentation sides — a real integration cost. |

### 4.14 Extension initialization and shutdown

**[V]** `src/index.ts`: `activate(context)` (line 237) constructs providers, index, UI framework, canvas hosts, status bar and journals; `WorkspaceIndex.open(context)` at line 409 is pushed onto `context.subscriptions`; `deactivate()` (line 952) closes the widget journal and calls `closeTodoDatabases()`.

**Reuse suitability:** the native engine needs its own lifecycle owner (§10.1). The extension's activate/deactivate is the host-managed subprocess lifecycle hook, not the engine's.

### 4.15 Existing build and test infrastructure

**[V]** `package.json` scripts: `build`/`package` → `node scripts/build.mjs`; `build-tests` → `tsc -p . --outDir .test-build`; `lint` → `eslint src`; `test` → `node ./scripts/test-harness.mjs --mode=vscode`; `test:sqlite`/`test:standalone` → `--mode=standalone`. Supporting scripts: `test-harness.mjs`, `test-artifacts.mjs`, `test-timing-report.mjs`, `moriarty-debug-lock.mjs`, `package-vscode.mjs`, `release-0.1.0.mjs`. `.vscode-test.js` configures VS Code integration tests. Harness env vars (`MORIARTY_TEST_WORKERS`, `MORIARTY_TEST_SCRATCH_ROOT`, `MORIARTY_TEST_REPORT_ROOT`, `MORIARTY_TEST_RETAIN_FAILED`) and the harness lock are documented in `.github/copilot-instructions.md`.

**Reuse suitability:** **[P]** reuse the harness's *isolation discipline* (scratch roots, report roots, retained failures, real exit codes) without coupling native tests to VS Code integration. Native tests should be CMake/CTest executables run independently (§13).

### 4.16 Distinguishing retained capability from replaced machinery

| Retain as functional capability | Replace as execution authority |
|---|---|
| Tool registry and dispatch, argument grammar, sparse result contracts | `ToolLoop` procedural call stack |
| `workspaceTools` collection with injected sinks | `buildChatTurn` message-array reconstruction |
| Managed command engine, sessions, retained streams, evidence adapter | In-memory operation lifecycle |
| Git hierarchical operations and change-ownership records | Chat orchestration's fragmented completion authority |
| MCP host and tool specs | Synthetic Continue / conversation retransmission recovery |
| Inference registry, adapters, streaming, cancellation | Webview-owned transcript and its mirror |
| Evidence graph, derived records, bounded retrieval | Context projection built from presentation arrays |
| Context projector and budget algorithms | Synchronous SQLite on the host thread |
| Reranker and embedding search | Legacy notes/replay |
| TODO repository semantics, project fingerprinting | Bootstrap-as-recovery |
| UI framework, canvas, session journal | Any UI-driven execution or UI-paced producer |

---

## 5. Proposed native subproject organization

**[R]** §15.1 proposes:

```text
Moriarty/
  engine/{CMakeLists.txt, include/, src/, tests/}
  protocol/{specifications/, schemas/}
  src/extension/engine-bridge/
  docs/
```

**[A] Approved layout** (operator decision D2). This resolves the reported collision:

```text
engine/
  CMakeLists.txt
  include/moriarty/engine/
  src/
  tests/
  protocol/          # native protocol specifications belong here
docs/native-engine/
```

The existing `src/protocol/` (TypeScript gateway/P2P and remote-inference protocol: `client.ts`, `handler.ts`, `peer.ts`, `websocket.ts`, `wire.ts`, `job.ts`, `types.ts`) remains independent and untouched. The engine remains independently buildable without requiring the TypeScript extension build or VS Code. The `protocol-spec/` alternative proposed above is **withdrawn**.

**[P]** Build isolation: `engine/build/` for CMake output, a dedicated native test artifact root, and no overlap with `out/`, `.test-build/`, `moriarty/` or any VSIX path. No production VSIX replacement, publishing, DB migration or Bootstrap deployment during foundation work (§15.1).

**[P]** Linux is the initial target. The same executable supports host-managed and independently managed operation; deployment arrangement is invisible to consumers through TCP/IP and implementation-independent contracts (§8 of the assignment, §10.1). Persistent container data must live outside the disposable container filesystem — proposed as a volume-mounted engine data directory resolved from configuration, never from the container's writable layer.

---

## 6. Proposed state machine and scheduler contracts

**[P]** Interfaces below are sketches for review, not implementations, and not frozen APIs (§11 leaves "actual class hierarchy, signatures, allocation/ownership model" open).

### 6.1 Base contract

```cpp
namespace moriarty::engine {

enum class Lifecycle { initializing, operational, shutting_down, finished };

using StateId = std::uint64_t;

class StateMachine {
public:
    virtual ~StateMachine() = default;
    virtual StateId id() const = 0;
    virtual bool is_finished() const = 0;
    virtual Lifecycle lifecycle() const = 0;
    virtual std::string_view state_name() const = 0;
    virtual void advance() = 0;          // one bounded opportunity; may do nothing
};

template <typename State>
class StateMachineBase : public StateMachine {
public:
    StateMachineBase(StateId id, State initial, std::string_view name);

    bool is_finished() const override;
    Lifecycle lifecycle() const override;
    std::string_view state_name() const override { return name_; }
    void advance() override;             // dispatches to the handler for state_

protected:
    State& state();
    void transition(State next);         // records entered_at_, emits a transition event
    void retire();                       // marks finished; scheduler removes after traversal
    std::chrono::steady_clock::time_point entered_at() const;
    std::chrono::milliseconds elapsed() const;   // monotonic; state-owned timing
};

}
```

Properties: `Lifecycle` is the externally visible vocabulary of §9 — observable phases, not a mandatory internal enum. `State` is a templated internal enum owned by the implementation (§4). `advance()` performs one or more inexpensive transitions within a bounded opportunity and may perform none.

### 6.2 Scheduler

```cpp
class Scheduler {
public:
    void add(const std::shared_ptr<StateMachine>& sm);   // thread-safe; safe during traversal
    void run_once();                                     // give every unfinished instance a turn
    std::size_t active_count() const;
};
```

Implementation discipline:

- **[A]** The registered collection is a standard-library linked list (`std::list`). No custom linked list, and **no full collection copy on every traversal**.
- **[A]** The list processor admits newly registered instances, traverses in order, gives each unfinished instance an execution opportunity, and destroys finished instances to release their ownership. Retirement is ordinary destruction of finished C++ objects — not a tracing garbage collector.
- **[A]** No mandatory per-instance reentrancy guard. Thread count and execution topology are implementation decisions, not prescribed without a demonstrated requirement.
- Retirement marks `finished`; removal happens after the traversal completes, never during it.
- No ready-set, no eligibility computation, no dependency graph, no priorities, no per-worker suspend/resume, no timeouts (§5, §17.1, §15.4).
- Cadence is implementation-dependent. The scheduler must yield rather than busy-spin when appropriate (§5, A31). No thread count, hardware topology or tick resolution is committed (§8 of the assignment).

### 6.3 Timing

**[P]** `std::chrono::steady_clock` for all elapsed measurement (§11). **[R]** A process-local monotonic timestamp is *not* a durable wall-clock deadline (§5). Proposed rule: state machines measure elapsed time monotonically; any deadline that must survive restart is stored as UTC in SQL and compared against a wall clock. Scheduler invocations are never counted as a clock (A31).

### 6.4 Dependency readiness

**[R]** §9: no central startup dependency resolver; a not-yet-ready dependency is an ordinary condition — check, return, check again.

**[P]** Proposed readiness publication: a service exposes `std::shared_ptr<T> try_acquire()` returning empty when not ready, with readiness set atomically before the service is published, and never exposed partially initialized. A consumer state machine holds its own "waiting for dependency" state. No sequenced startup awaits.

### 6.5 Thread-safe interaction

**[P]** Only where genuinely needed: the scheduler registry, readiness publication, and inherently serialized resources (e.g. a Bash session stream). Each subsystem serializes only its own inherently serialized resource (§6, A32). No global lock manager, no claims table, no mutex held across unrelated work or a remote round trip.

### 6.6 Diagnostic observation

**[A] The proposed mandatory `TransitionObserver` callback is not accepted** (operator decision D9). Diagnostic observation is not part of execution control, and the interface sketch above is withdrawn.

**[P] Revised approach:** every state machine's actual current state is publicly readable through the common base interface, so diagnostic facilities can consume safely published state information and independent diagnostic records. Where historical transitions are useful, provide an appropriate common diagnostic output mechanism. The producer must not synchronously execute arbitrary diagnostic consumers or depend on their responsiveness, and the state machine must not need to know which consumers exist.

Consumers may include the Moriarty dashboard, logs, external monitoring clients and other Moriarty instances. No mandatory observer registration or synchronous callbacks are introduced merely to support dashboard observation. The detailed diagnostic implementation is deferred to its appropriate assignment.

### 6.7 Representative transitions

Bash worker (§4):

```text
init → validate → submit → wait → resolve → persist → shutdown → finished
                      │      │
                      │      └─ timeout / failure → settle → shutdown
                      └─ return promptly after submission
```

Persistent subsystem (§9):

```text
constructing → schema_ready → registering_workers → operational → draining → finished
                              │
                              └─ schema_failed → report → finished
```

Both are honest about absence: a fatal runtime loss prevents cleanup, and the absence of an outcome remains explicit rather than fabricated (A39, §4).

---

## 7. Proposed dependency selections and evaluation requirements

**[A] Approved technical direction** (operator decision D10): C++20, CMake, standard C++ containers, ownership, timing and concurrency mechanisms, independent CTest verification, the system SQLite library for future persistence work, and POSIX sockets for the initial Linux networking implementation. GLib is not required unless a concrete need emerges. Bart's Lib remains an architectural reference, not a source dependency.

**[R]** §11: established libraries only where the standard library is inadequate; no general-purpose utility library to reproduce standard C++ functionality.

### 7.1 JSON — `gregjesl/simpleson` evaluation

**[V]** Investigated from its own documentation and source structure:

- **Licence:** MIT, © 2018 Gregory Eslinger. Permissive; requires retaining copyright and licence text. Compatible with a differently licensed Moriarty.
- **Form:** exactly two files, `json.h` and `json.cpp`. No external dependencies; standard library only (`<string>`, `<vector>`, `<utility>`, `<cstdio>`, `<stdexcept>`, `<cctype>`).
- **Standard:** C++98. Compiles under C++20 without issue.
- **Portability:** CI-validated on Windows (VS2015), Ubuntu (GCC/Clang), macOS (Clang), and ESP32 via ESP-IDF; x86 and x64, Debug and Release — twelve variants.
- **Build:** CMake target `simpleson` (static library), `target_include_directories(... PUBLIC .)`, `-Wall -Wextra -Werror`; CTest with per-file test executables; an `issues/` reproduction suite.
- **Maintenance:** version 1.1.0; AppVeyor CI; a manual release checklist; CodeQL on GitHub.

**Parsing interface:**

```cpp
json::jobject obj = json::jobject::parse(text);
json::jobject::tryparse(text, out);            // non-throwing
std::string s = obj.as_string();               // compact
std::string p = obj.pretty(1);
obj["key"].is_string();  obj["key"].as_array<T>();
json::reader stream;  stream.push(c);          // incremental, character-by-character
```

**Memory behaviour — the important finding:**

**[V]** Internal storage is `std::vector<std::pair<std::string,std::string>>` where **every value is stored as a JSON-encoded string** and parsed lazily on access. Consequences:

- Key lookup is **O(n) linear scan** (`has_key`, `get`, `set`, `list_keys`).
- **No iterators**; iteration is index-based.
- Nested structures use recursively allocated `sub_reader` objects → deep nesting risks stack depth.
- The whole document is held in memory; the project's own known limitations state it is "not suitable for very large datasets (>100 MB)".
- Proxy objects (`proxy`, `const_proxy`) hold references to the source `jobject`, so a proxy must not outlive its source.

**[V] Correctness defect relevant to this project:** `decode_string` **skips `\uXXXX` escapes without converting them**, marked `#todo Unicode support` in its own source. The parser validates the escape syntactically but the decoder drops it. Any string containing escaped non-ASCII would be silently corrupted.

**[?] This is a genuine blocker for using simpleson as the bridge decoder as-is.** The bridge will carry file content, tool output, Bash streams and model text — all of which can contain non-ASCII and lone surrogates.

**[P]** Proposed direction, for review rather than commitment:

1. Keep parser-specific types **inside the codec implementation only** (§8 of the assignment). JSON is a communication encoding, never the engine's internal data model.
2. Write the engine's own **tested string escape/unescape** and use it for all bridge serialization, independent of any library's decoder.
3. Evaluate simpleson under three specific tests before adopting it: (a) `\uXXXX` round-trip, (b) lone-surrogate handling from Node `JSON.stringify`, (c) deep-nesting stack behaviour at realistic protocol depths. If (a) fails, either patch the decoder locally under MIT attribution or hand-write a small strict decoder in the codec.
4. **Do not select `nlohmann/json`** as the default alternative (§8 of the assignment; the operator's prior memory problems).
5. Prefer **direct JSON generation using standard C++ strings, formatting or streams** for known message structures (§8). Envelopes are few and fixed; building document trees for them is unnecessary.

**[P]** Proposed escaping mechanism (to be implemented and tested in Assignment 8):

```text
escape_string(std::string_view) -> std::string
  "       -> \"
  \       -> \\
  < 0x20  -> \u00XX for 0x00-0x1F except the named short forms
  0x7F    -> optional \u007F
  UTF-8   -> passed through unchanged (valid JSON)
  lone surrogate / invalid UTF-8 -> rejected explicitly, never silently repaired

unescape_string: inverse, plus surrogate-pair reconstruction
```

Required property tests: embedded NUL, all control characters, embedded quotes and backslashes, invalid UTF-8 byte sequences from raw buffers, lone surrogates, and encode→decode round-trip equality for every case.

### 7.2 SQLite

**[P]** Link the system `libsqlite3` (already present on Linux distributions and in the current Node dependency chain indirectly) rather than vendoring the amalgamation. Use WAL, `synchronous = FULL`, `foreign_keys = ON` and `busy_timeout` to match the durability semantics already established in `src/extension/todos/sqlite.ts` (lines 756–759). Do not implement a lock manager above SQLite (§3.1, §6). Separate execution contexts use separate appropriately owned connections; multiple writers do not commit simultaneously to one file (§6).

### 7.3 Networking

**[P]** Use POSIX sockets directly for the initial Linux TCP target. C++20 provides no networking, and raw BSD sockets are an established OS facility rather than a library dependency — consistent with "use existing operating-system mechanisms" (§11). A `Transport` abstraction sits above it so TLS (mbedTLS or similar) can be added later without changing consumers (A50). TLS is not a prerequisite for loopback development (§14).

### 7.4 Threading and timing

**[P]** `std::thread`, `std::mutex`, `std::condition_variable`, `std::atomic`, `std::shared_ptr`. No bespoke thread manager, no linked-list reimplementation, no OS scheduler duplication (§11, §17.1). `std::chrono::steady_clock` for elapsed time.

### 7.5 Logging and profiling

**[P]** No logging library. A minimal monotonic-elapsed diagnostic writer satisfying §11's "simple monotonic elapsed-time instrumentation".

### 7.6 GLib

**[A] Not required.** §11 leaves it optional and the operator confirmed GLib is not needed unless a concrete need emerges. Reconsider only against a demonstrated requirement.

### 7.7 Evaluation requirements

**[P]** Each dependency must be evaluated in Assignment 2 against: licence and redistribution obligation, C++20 compatibility, maintenance activity, portability across the six deployment arrangements, parsing/serialisation interface, memory behaviour under realistic payloads, and isolated build reproducibility. No dependency is installed during Assignment 0 (§8).

---

## 8. Universal TypeScript bridge findings

### 8.1 Existing common dispatch entry points

**[V]** Two, both JSON-compatible:

1. **`moriartyHierarchy`** (`src/extension/hierarchical/registry.ts` line 854) — hierarchical namespaces and resources, `parseChain` + `invokeChain`, structured envelopes, `man`/`query`/`grep` discovery.
2. **`workspaceTools(...).run(call, context)`** (`src/extension/tools/workspace.ts` line 2196) — flat tool dispatch by name with structured `ToolResult`.

### 8.2 Existing JSON-compatible argument and result structures

**[V]** `MoriartyInvocation.arguments` is `Record<string, unknown>`; `ToolCall.args` is `ToolArguments`; results are `MoriartyEnvelope` or `ToolResult`. Both are plain JSON-serialisable objects. Error shapes already carry `code`, `message`, `recovery`, `field`, `retryable`, `executed` — which maps directly onto the specification's truthful-absence and structured-error requirements (A39, §8.3).

### 8.3 Capability discovery and registration

**[V]** `registerNamespace`, `registerMethod`, `registerResult`, `registerParameter`, `registerReceiverHandler` plus `man`/`query`/`grep` constitute discovery. `validateConformance()` checks that every declared method has a handler.

**[?] Entanglement — the most important bridge finding.** `moriartyHierarchy` is a **module-level singleton** whose namespaces are registered as side effects of the production host constructing tools (`registerBashHierarchy`, `gitV2`, browser, bootstrap). A bridge dispatching through it would reach **production-registered handlers that mutate production state** — including `bootstrap.install`, `bash.run`, and file edits against the real workspace.

**[P]** Proposed resolution, for review: the bridge exposes an **explicit allow-list of callable addresses** determined at bridge construction, not the whole registry. Discovery (`man`/`query`/`grep`) is exposed only over that allow-list. This satisfies §10.2's "Do not expose arbitrary reflection over process internals, arbitrary code evaluation, or unvalidated method access" and "The boundary should be narrow without requiring per-tool glue", without forking the registry.

### 8.4 Streaming, asynchronous results, cancellation, errors

**[V]**

- Async: every handler returns `Promise<unknown>`; `ExecutionEngine` methods are async; `InferenceStream<T>` is `AsyncIterable`.
- Cancellation: `ToolContext.signal?: AbortSignal`; `InferenceOptions.signal`; `ExecutionEngine.cancel`/`cancelSession`.
- Streaming: `ExecutionEngine.subscribe(listener)` returns an unsubscribe function; `SessionJournalSubscription`; `ExecutionEngine.readOutput` gives bounded paged retained streams.
- Errors: structured envelopes as above; `ToolResult.failed`/`error`.

**[P]** The bridge must therefore carry three message categories from day one: invocation, correlated result/error, and notification/stream. This matches §12.2's categories exactly.

### 8.5 Dependencies on VS Code extension state

**[V]** Via `ToolExtras`: `editor` (language servers, open files), `access` (`AccessPreflight`, host settings and recorded restrictions), `openFiles`, `fingerprintIndex`, `browser`, `bootstrap`, `gitCallDecision`. These require the editor. Editor-integrated services may legitimately use editor APIs inside their own implementation (§2), so this is acceptable — but the engine core must not depend on them.

### 8.6 Dependencies on the agentic loop that must be separated

**[V]**

- `ToolExtras.todos` binds `TodoRepository` and a host-trusted `TodoWriteRequest`.
- `ToolExtras.evidence` binds `EvidenceAccess` to the production project scope.
- `ToolExtras.managedCommands` binds the production `ManagedExecutionEngine`, config, scope and authorization snapshot.
- The `ToolLoop` itself is constructed only where a provider client's `chat()` is wrapped (loop.ts line 3098).

**[?] Therefore the bridge must be constructed with production scope bindings either omitted or redirected to the experimental engine's own databases and identities** (§10.2, §10.3). This is a concrete, required adaptation, not a nicety.

### 8.7 Smallest practical bridge abstraction

**[P]** Proposed — one mechanism, no per-tool glue:

```json
{ "type": "invoke", "id": "inv-001", "method": "tools.invoke",
  "payload": { "name": "read_file", "arguments": { "path": "README.md" } } }

{ "type": "result", "id": "inv-001", "result": { "output": "...", "summary": "..." } }

{ "type": "invoke", "id": "inv-002", "method": "hierarchy.invoke",
  "payload": { "expression": "bash.run({\"command\":\"npm test\"})" } }
```

Three exposed methods only:

| Method | Delegates to | Purpose |
|---|---|---|
| `tools.invoke` | `workspaceTools(...).run(call, context)` | flat tool contract, preserving hierarchical tool semantics and sparse result policies |
| `hierarchy.invoke` | `moriartyHierarchy.parseChain` + `invokeChain` | hierarchical invocation, preserved exactly |
| `service.<name>` | explicitly registered service objects | functions not already on a dispatcher (e.g. inference, rerank) |

Correlation identity is transport-level and must have an explicit relationship to authoritative invocation/execution identities, never conflated with them and never extracted from text (§10.2, A5).

**[A] Superseding resolution** (operator decision D12): the production-bound `moriartyHierarchy` singleton is an instance-isolation problem. **Separate reusable registry functionality from its bound service environment**, exposing explicitly registered functionality against the appropriate service instances and operational identities. Do **not** create a manually maintained duplicate capability registry, and do **not** introduce an unnecessary native security architecture. The allow-list framing proposed above is **withdrawn** in favour of registry separation.

**[R]** The TypeScript agentic loop must not become a second execution authority. **[P]** The bridge exposes **no** method that starts a reply, continues a reply or drives a tool loop; it exposes functions, not orchestration. Experimental engine operations must not accidentally use the development agent's production conversations, evidence, TODOs or managed execution state.

**[P]** The bridge is a permanent extensibility mechanism (§10.3), not disposable scaffolding — so the registry separation, correlation semantics and stream categories must be designed as a contract, documented in `engine/protocol/`, not improvised in code. Bridge implementation is deferred to its designated assignment.

---

## 9. Dashboard integration proposal

**[R]** §15.2: all new engine output goes straight into the new dashboard from the first executable; the existing canvas/dashboard framework becomes the native engine development console; no disposable separate GUI; the dashboard must not be necessary to run the engine; refresh/render/subscription must not pace the engine.

**[V]** Available infrastructure: widget registry, widget manager, widget runtime, session journal with `subscribeQuery`, pipeline hub, resource monitor, four canvas locations, and a presentation-side renderer map.

**[P]** Proposed minimum integration:

1. **New widget type** `native-engine` registered through `UiFrameworkWidgetRegistry`, placed in `lower-panel` or `secondary-sidebar`.
2. **Presentation renderer** added to `src/webview/widget-renderers.tsx` — required, since that map currently holds only `clock`.
3. **Initial telemetry transport: process stdout**, captured by an isolated non-blocking adapter. §15.2 explicitly permits this until structured communication exists.
4. **Later transport: structured telemetry over the common engine control contract**, replacing transitional diagnostics when the protocol exists (§10 of the assignment).
5. **Observer seam:** the engine emits transitions and lifecycle events to a non-blocking `TransitionObserver`; a slow or absent dashboard consumer never slows the engine (A19, V03, V17).

**[P]** Minimum displayed information, matching the assignment's list:

| Information | Source |
|---|---|
| Engine initialization and shutdown | lifecycle events |
| Engine connectivity | transport state events |
| State machine creation and retirement | registry events |
| Current state machine states | periodic snapshot query |
| State transitions | `TransitionObserver` |
| Timeout and failure information | state-machine emitted events |
| Engine diagnostic output | captured process output, initially |

**[P]** Explicit fixture/real distinction: test fixtures and simulation must be labelled as such, never presented as runtime telemetry (§15.2).

**[R]** Engine execution must not depend on dashboard availability or responsiveness (§10, A37, V17, V18). A dashboard disconnect stops nothing.

---

## 10. Intent provider integration findings

**[V]** Entry points for the first native inference experiment:

| Need | Existing interface |
|---|---|
| Submit an inference request | `resolveInferenceProvider(config).chat(request, options)` (registry.ts line 418) or `resolveAgentInferenceProvider(config)` (line 429) |
| Receive streaming response | `InferenceStream<ChatChunk>` = `AsyncIterable<ChatChunk>` (types.ts line 295) |
| Observe completion | `ChatChunk.finishReason` (`stop`/`length`), `usage`, and stream termination |
| Observe failure | `InferenceError` with kind; `toInferenceError` normalises; repetition and reconnection surfaced on chunks |
| Cancel | `InferenceOptions.signal: AbortSignal`; `abortable()` in `registry.ts` line 86; `ReconnectionStatus` for recovery |
| Resolve provider-specific structures | behind `InferenceAdapter.create(config)`; adapters registered per provider kind (lines 347–394) |
| Verify which backend served a request | `InferenceOptions.onBackend(name)` (types.ts line 94) — needed for V10's independent backend verification |
| Provider configuration | `MoriartyProvider.getActiveIntentProvider()` (manager.ts line 399), stored under `moriarty.active-intent-provider` |

**[P]** Preserve the existing provider abstraction. Do not embed Skynet-specific logic in the native engine: the engine calls an abstract `inference.chat` service; the bridge resolves it through the registry; the adapter handles provider dialects.

**[?]** The Skynet assignment to Intent is a **planned operator configuration**, not a verified fact (§10.4). No provider configuration was inspected for Skynet, and no live inference was initiated. Assignment 5 must verify the actual configured backend independently, using `onBackend`.

**[?] Open decision:** ordinary chat inference goes through `resolveInferenceProvider`, which applies the secret shield; the existing code notes that agent inference deliberately bypasses the shield because tool arguments are executable payloads and must reach the provider unchanged (registry.ts lines 424–429). Which path the native engine's first inference uses must be decided explicitly at Assignment 5.

**[?]** The intent-to-agent execution loop (`chat/execution-reconciliation.ts`, `TodoRepository.getActiveIntentContext`, `_awaitingDelivery`) must **not** be invoked. The bridge exposes plain completion, not intent orchestration.

**[R]** Two's development environment and the experimental engine must retain separate operational identities and databases (§10.4, §10.3). **[P]** Proposed: a distinct engine data directory and distinct project scope for the experimental engine, never the production `~/.moriarty` project database.

---

## 11. Embedded model inventory and bundled reranker

### 11.1 Inventory of embedded or bundled models

**[V]** Exactly two model artifacts exist, both committed by `78617144` ("actually add the models"):

| Artifact | Size | Format | Role |
|---|---|---|---|
| `models/reranker.onnx` | 87,245,802 bytes (83.2 MiB) | ONNX | Cross-encoder relevance scorer |
| `models/spm.model` | 2,464,616 bytes (2.35 MiB) | SentencePiece vocabulary | Tokenizer for the reranker |

`du -sh models` reports 86M total. `assets/` contains no model artifacts (images, icons, fonts, one HTML harness, one reporter script).

**[V]** No other embedded inference runtime exists. Verified:

- Embeddings use a **configured external provider**: `Embedder` resolves `ACTIVE_EMBEDDINGS_PROVIDER_STORAGE_KEY` through `resolveProviderEndpoint` (`src/extension/embeddings/index.ts` lines 52–56).
- The inference adapters are `http`, `hosted`, `remote`, `chatgpt-plan`, `copilot` — all external.
- `onnxruntime-web` is imported only by `src/extension/embeddings/rerank-worker.ts`.

**[?] Functionality depending on an embedded model rather than a configured external provider: only reranking.** Every other inference-dependent capability (chat, FIM, embeddings, intent, completion) depends on a configured external provider.

### 11.2 Reranker implementation

**[V]** `src/extension/embeddings/reranker.ts` (207 lines) and `src/extension/embeddings/rerank-worker.ts` (116 lines):

- **Runtime dependencies:** `onnxruntime-web` `^1.18.0` and `toxe` `^1.1.0`, both `devDependencies`, bundled into the extension. WASM execution provider; `ort.env.wasm.numThreads = 1` (the worker exists precisely because ONNX wasm cannot be multithreaded under Node and `session.run` would block its thread).
- **Initialisation:** `Promise.all([ort.InferenceSession.create(modelPath, { executionProviders: ["wasm"] }), tokenizer.loadModel()])`; a single `{ ready: true }` or `{ ready: false, error }` message is posted once.
- **Scoring:** tokens `MAX_TOKENS = 512` per pair, `MAX_QUERY_TOKENS = 64`; ids `PAD_ID = 0`, `CLS_ID = 1`, `SEP_ID = 2`; inputs `input_ids` and `attention_mask` as `int64`; output tensor `logits`, each value passed through `sigmoid` (`rank.ts` line 56) giving one 0..1 probability per passage.
- **Memory:** the source comment states each worker holds its own copy, ~150 MB. `POOL_SIZE = Math.min(3, Math.max(1, Math.floor(os.cpus().length / 4)))` — so up to three workers, each with a private model copy.
- **Unloading:** `IDLE_MS = 5 * 60_000`; idle workers are shut down and the next search reloads them (~0.7 s per the comment). `shutdown()` terminates every worker; `dispose()` calls it. `WorkspaceIndex.dispose()` calls `reranker.dispose()`, which is pushed onto `context.subscriptions` at `src/index.ts` line 410.
- **Failure handling:** a worker failure sets `_broken` and logs once; `rerank()` returns `undefined` and the caller falls back to retrieval order with the note "The reranker is unavailable, so scores are retrieval order" (`search.ts` lines 232–234). This is honest degradation, consistent with A39.

### 11.3 Consumers and entry points

**[V]**

- `WorkspaceIndex` (`src/extension/embeddings/index.ts`) owns the `Reranker`, the `Embedder`, the `EmbeddingDatabase`, the `WorkspaceIndexer` and the `WorkspaceSearch`; opened at `src/index.ts` line 409.
- `WorkspaceSearch.searchDetailed()` (search.ts line 135) performs: embed → retrieve (vectors + BM25 keywords, fused by rank) → **rerank** (line 224) → widen → tidy. Progress stages include `"reranking"` (messaging/protocol.ts line 469).
- Threshold: `DEFAULT_RERANK_THRESHOLD = 0.08` (`src/common/constants/misc.ts` line 35), configurable via `moriartyRerankThreshold` (`src/common/constants/context.ts` line 11), read at `src/extension/chat/context.ts` line 212 and `src/extension/chat/tool-sinks.ts` line 2145.
- Reached by the chat context pipeline and the `search_code` tool through `ToolExtras.codeSearch`/`workspaceSearch`.

**[P]** The reranker is **active functionality**, not retired. The removal experiment is confined to `origin/experiment/no-reranker` (commit `1dfaf3d7`, "experiment: remove bundled reranker", branched from `b9e215f1` on 2026-12-14) and was never merged. `docs/Week51_Backlog.md` line 59 records "The bundled reranker is retained for 0.1.0. Its experimental removal is separate work." `docs/Moriarty_0.1.0_Release_Closeout.md` lines 138–143 and 266–271 withdraw the earlier package-size blocker and confirm the models are untouched with no download subsystem introduced. **The removal experiment will not be reconsidered or repeated.**

### 11.4 Licensing and redistribution

**[A] Separate investigation required; not a foundation blocker.** Model provenance and licensing must be established before further redistribution decisions. This does not obstruct native engine development.

Evidence gathered:

- Only one commit touches `models/`: `78617144` "actually add the models".
- Repository-wide search for `reranker.onnx` finds only the two closeout-document mentions and `reranker.ts` itself. No licence, source, model card, version or download URL is recorded.
- Binary inspection of `reranker.onnx` found the string `onnxruntime` and many occurrences of `bert` (consistent with a BERT-family cross-encoder graph), but **no** `keras`, `tensorflow`, `sentence-transformers`, `MiniLM`, `marco`, `distilbert`, `torch`, `pytorch` or `hf_` metadata strings. ONNX metadata props appear absent or minimal.
- `.vscodeignore` does **not** exclude `models/`, so both files are bundled into the published VSIX.

**[P]** Consequences and required action:

1. Before any native integration or redistribution decision, the operator must supply the source model identity and its licence.
2. Bundling 83 MB under an undocumented licence is an existing exposure that should be settled independently of the native engine work.
3. This assignment does not remove, replace, download or migrate the models.

### 11.5 Suitability for reuse

**Through the TypeScript bridge — [P], immediately suitable:**

Expose reranking as an **independently registered capability**, not as an incidental detail of search. Proposed: a `rerank` service (or a `rerank` namespace on the existing hierarchy) with a contract of `{ query, passages, limit? } → { scores?: number[], unavailable?: string }`, preserving the existing honest-unavailable behaviour. Consumers call an abstract service; the implementation may be the existing worker pool or, later, native C++ — interchangeable without consumer changes (A20, A47, V19).

**Eventual native C++ integration — [P], deferred:**

- Inference runtime: ONNX Runtime native (the ONNX file is already the portable artifact).
- Tokenisation: a SentencePiece-compatible implementation reading the existing `spm.model`.
- These are substantial dependencies with their own licence obligations, and per §11 of the assignment they are a small implementation decision, not an architectural redesign.

**[R]** The native engine architecture must accommodate embedded inference capabilities **without making them mandatory dependencies of the core engine**.

**[P]** Proposed mechanism: an **optional subsystem state machine** that registers only when its model files are present and loadable, publishes readiness explicitly, and reports truthful unavailability when they are not (A39, §9). The scheduler, agentic machine and core services contain no knowledge of embedded models. A deployment without the models runs correctly with reranking absent — exactly the behaviour the TypeScript implementation already has.

---

## 12. Recommended implementation sequence

**[P]** Consistent with §15.3 and the assignment's twelve assignments. Genuine dependencies are marked; independent opportunities are marked.

| # | Assignment | Depends on | Independently verifiable result |
|---|---|---|---|
| 1 | C++ subproject and build foundation | Assignment 0 review; §14 items 1–3 decided | Clean CMake configure/build on Linux; isolated build output; no editor or DB dependency |
| 2 | Generic state machine infrastructure and scheduler | 1 | Multiple persistent and temporary SMs advance independently; wait/timeout/init/shutdown/retirement demonstrated |
| 3 | Dashboard connectivity and live diagnostics | 1 (and 2 for meaningful content) | Engine output visible in the canvas; engine runs with the dashboard closed |
| 4 | SQLite foundation and scoped database management | 1 | Commit an input and a result; concurrent readers and a writer; slow DB work isolated |
| 5 | Database change notifications and subsystem integration | 4 | Correct relevance analysis; handler returns promptly; rollback not announced; restart rebuilds pending work |
| 6 | TCP communication infrastructure | 1 | Bidirectional echo between C++ and TS; fragmented and coalesced frames; multiple correlation ids; clean shutdown |
| 7 | JSON codec and bidirectional invocation | 6, and §7.1 escaping decision | Codec round-trip tests pass including the Unicode cases; framed invocation over TCP |
| 8 | Universal TypeScript bridge | 7, and §8.3/§8.6 scope decisions | An existing read-only tool executes through generic dispatch without the legacy loop |
| 9 | Intent provider integration and first inference | 8, and operator Skynet configuration | Real inference through Intent; backend verified independently via `onBackend` |
| 10 | NOW/WAS stream resolution | 9 | Live partial content visible; coherent record committed before dispatch; partial invocation never executes |
| 11 | First native agentic execution cycle | 10 | Instruction → inference → read-only tool → recorded result → further inference → final response → waiting |

**[P]** Genuinely parallelisable once contracts are agreed (§15.4): assignments 1–3 (foundation), 4–5 (persistence) and 6–7 (communications) can proceed concurrently **after** the shared contracts are frozen. Assignment 3 needs only assignment 1. Assignments 4 and 6 are independent of each other.

**[P]** Sequencing caution: assignment 8 depends on the §8.3 allow-list decision and the §8.6 scope-separation decision. Those must be settled before the bridge work starts, or the bridge will reach production state.

**[P]** Reranker integration is not in this sequence. It enters at the functional-expansion stage as an independently exposed capability (§11.5), after the bridge and its contract exist.

**[P]** No assignment is combined with another, and no subsequent stage begins automatically.

---

## 13. Verification strategy

**[R]** §16: stage-specific, evidence-driven, demonstrating architecture as a system. Unit tests where useful, contract tests at the cross-language boundary, live representative behaviour for architectural acceptance. Test count is not a substitute for working progression.

**[P]** Proposed approach for the initial stages:

1. **Native tests as independent CTest executables** under `engine/tests/`, reusing the repository harness's isolation discipline (scratch roots, report roots, retained failures, real exit codes) but **not coupled to VS Code integration tests** (§13 of the assignment).
2. **No complete existing integration or standalone suites are run during this investigative assignment** — none were run here.
3. **Focus on observable architectural behaviour**, mapped to the specification's own gates:

| Gate | Native-stage demonstration |
|---|---|
| V01 | Several simultaneous workers advance at distinct states; dynamic admission and retirement safe; actual state traces recorded |
| V02 | Waiting SM checks and returns, still receives recurring turns, owns its timeout; elapsed time independent of pass count |
| V03 | Deliberately slow DB/I-O/CPU work does not freeze unrelated scheduler, dashboard or cancellation; measured progression gaps |
| V04 | Consumers never use partially ready dependencies; failed init handled by the dependent SM; shutdown ordering safe |
| V08 | Partial/coalesced frames, simultaneous requests, malformed/oversized messages, disconnect and late responses; structured correlation trace |
| V09 | An existing JSON function/tool executes through generic dispatch without the old loop; adding a conforming service does not change transport or controller |
| V11 | Live partial content visible; coherent record committed before dispatch; partial tool invocation never executes |
| V17 | Close and reopen the dashboard during active work; engine remains responsive; display reconstructs from queries and snapshots |
| V18 | Hosted process exits with its owner through controlled shutdown; independent engine survives client exit |
| V19 | Two conforming implementations of one service interchangeable without modifying the consumer |

4. **Each stage reports** branch/commit, build command, artifact identity, isolated database/host configuration, procedure, expected and observed behaviour, timing/correlation evidence, failures and limitations (§16).
5. **Explicit evidence classes** — source review, automated tests, synthetic fixtures, live inference and operator-observed UI results are never conflated. Self-reported success is not external evidence (§10.4).

---

## 14. Architectural risks and unresolved implementation decisions

### 14.1 Risks

| # | Risk | Why it matters |
|---|---|---|
| R1 | **[A]** Reranker licence/provenance unrecorded | Separate investigation before further redistribution decisions. **Does not obstruct native foundation development** (§11.4). |
| R2 | **[?] `simpleson` drops `\uXXXX` on decode** | Silent corruption of any non-ASCII payload crossing the bridge (§7.1). |
| R3 | **[?] Bridge reaches production-registered handlers** | `bootstrap.install`, `bash.run` and file edits would mutate real state through an experimental engine (§8.3). |
| R4 | **[?] Production scope bindings in `ToolExtras`** | `todos`, `evidence` and `managedCommands` bind production repositories; experimental work could be recorded as production facts, violating A0 and §10.3 (§8.6). |
| R5 | **[?] Synchronous SQLite and sync filesystem calls** | A16/A18 are unmet today in `SqliteFile.write` and `ManagedExecutionEngine.start`; the bridge inherits this if reused unchanged (§3.2, §4.3, §4.12). |
| R6 | Scheduling cadence undecided | A31 forbids dependence on tick resolution, but the engine still needs a real yield strategy; premature commitment would bake in hardware assumptions (§8). |
| R7 | Singleton registry as global mutable state | Any concurrency across bridge invocations interacts with production registrations; ownership model is open (§18.2). |
| R8 | Two physical databases already exist without a deliberate scope design | Mapping onto engine/project scopes needs an explicit contract before DDL (§13.1, §13.2). |

### 14.2 Unresolved decisions requiring operator input

| Decision | Needed before | Status |
|---|---|---|
| Reranker model identity and licence | Further redistribution decisions | **[A]** Separate investigation; not a foundation blocker |
| Integrate `c6fae022` and `80fc0b31` into `feature/native-engine`? | Assignment 1 | **[A] Done** — merged as `1145815d`, no conflicts |
| Subproject paths: specification's literal `protocol/` vs `protocol-spec/` | Assignment 1 | **[A] Decided** — `engine/protocol/`; `src/protocol/` independent |
| JSON codec choice and escaping implementation | JSON codec assignment | **[A]** simpleson preferred; unicode deficiency resolved before adoption |
| Bridge registry separation and scope isolation | Bridge assignment | **[A]** registry separated from its bound service environment |
| Shield path for engine inference (`resolveInferenceProvider` vs `resolveAgentInferenceProvider`) | Assignment 9 | **[?] Open** |
| Skynet endpoint/model and reachability | Assignment 9 | **[?] Operator configuration; unverified** |
| Host credential bootstrap and host-death detection | Assignments 3/4 | **[?] Open (§18.2)** |
| Scheduling cadence and thread arrangement | Assignment 2 | **[?] Open (§18.2)** |
| Schema version, keys, DDL and retention; existing schema reuse map | Assignment 4 | **[?] Open (§18.2)** |

### 14.3 Apparent deficiencies reported rather than compensated

1. **Specification §15.1 layout collides with existing `src/protocol/`.** Reported in §5. No compensating mechanism introduced.
2. **Specification §10.2 prefers "existing common tool dispatch and inventory" as reuse points, but the existing dispatch is a production-mutating singleton.** Reported in §8.3; the operator resolved it by directing separation of reusable registry functionality from its bound service environment, without a duplicate capability registry and without a native security architecture.
3. **The specification's non-blocking requirement conflicts with the synchronous SQLite write model the specification simultaneously recommends reusing semantically (§13.3).** Resolution: reuse the *relational semantics*, not the connection model. Stated in §4.12.

---

## 15. Proposed scope and acceptance criteria for Assignment 1

**[A] Authorized scope** (operator §13) — C++ subproject and build foundation only. The deliverables below are the operator's own requirements:

**Deliverables**

1. `engine/CMakeLists.txt` (or the operator-approved alternative path) building an independently buildable C++20 target.
2. Isolated build and test output paths, disjoint from `out/`, `.test-build/`, `moriarty/` and any VSIX path.
3. Standard-library-only dependency set: containers, `std::chrono::steady_clock`, RAII ownership, `std::thread`/`mutex`/`atomic`. No utility library, no Bart's Lib port, no JSON library yet.
4. A minimal executable that can be built and run on Linux.
5. A short provenance record: branch, commit, build command, artifact identity.

**Explicitly out of scope for Assignment 1**

- No state machine classes or scheduler (Assignment 2).
- No SQLite, sockets, JSON codec, dashboard widget or bridge.
- No inference, provider changes, model changes or live testing.
- No merge, rebase, cherry-pick, Bootstrap, reinstall, packaging or window reload.
- No modification of production databases, provider configurations or the working tree's existing `.github/copilot-instructions.md` change.

**Acceptance criteria**

| # | Criterion |
|---|---|
| A1-1 | Clean CMake configure and build from a fresh build directory on Linux, with no warnings under `-Wall -Wextra`. |
| A1-2 | Build is reproducible: a second clean configure produces the same target set. |
| A1-3 | Build output is isolated; nothing is written outside the designated native build root. |
| A1-4 | No editor API, database, network or inference dependency is linked or referenced. |
| A1-5 | The existing TypeScript build and test infrastructure remain unaffected and untouched. |
| A1-6 | The executable runs and exits with a reported exit code; no test suite is claimed as passing unless actually run. |
| A1-7 | Provenance recorded: branch, commit, build command, artifact identity, observed behaviour, limitations. |

**Preconditions**

- Subproject path naming — **resolved** by D2 (`engine/protocol/`).
- Integrating the two week51 commits — **resolved** by D1 (merged as `1145815d`).
- Reranker provenance is **not** a precondition for Assignment 1; it governs further redistribution decisions only.

---

## 16. Completion boundary

**[V]** Assignment 0 itself produced exactly one new file, `docs/native-engine/Assignment_00_Implementation_Review.md`. No source file was modified during the review. The governing specification was not modified during Assignment 0. Nothing was committed or pushed during Assignment 0. No engine implementation was begun, no dependencies installed, no live inference initiated, and no models touched.

**Assignment 0 is accepted by the operator.** Assignment 1 is authorized and executed separately, with the documentation checkpoint committed distinctly before the implementation checkpoint. Assignment 2 has not been begun.