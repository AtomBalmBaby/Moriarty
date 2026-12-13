# Moriarty Integration Failure Acceptance Matrix

Source run: `moriarty-2026-11-30T19-46-17-631Z-a1b5d135`

Revision: `4c5889e5d95a98d85fd4a84b56da991776c6f034`

Result: 1,075 discovered/executed, 983 passing, 81 failing, 11 pending, 0 skipped.

## Workspace-context fixture correction

Post-correction run: `moriarty-2026-11-30T21-02-26-781Z-c965cfd3`

Dirty-tree result: 1,075 discovered/executed, 987 passing, 77 failing, 11 pending, 0 skipped.

Authoritative clean-commit run: `moriarty-2026-11-30T21-09-53-024Z-14a61909`

Result: 1,075 discovered/executed, 986 passing, 78 failing, 11 pending, 0 skipped.
Revision: `b0019e16b8bcb8b1b6544c191c42e5145149951c`.

Established root cause: invalid integration fixtures omitted `globalStorageUri` and `storageUri` from `vscode.ExtensionContext` objects passed to `Chat`. Real VS Code supplies these URIs; the fixtures violated that context contract. Production behavior was not changed.

Before the correction, 16 of the 81 failures contained the exact exception `Cannot read properties of undefined (reading 'fsPath')`:

- Prompt Compiler and Feedback: 12
- Inference layer chat: 4

The 12 affected Prompt Compiler titles were:

- the compiler is a disabled capability by default and never calls a provider then
- compiling returns only text for the composer: it creates no TODOs and sends no chat
- a compiler failure is reported on its own and leaves Feedback working
- Feedback plans TODOs for an ordinary prompt with the compiler disabled, without duplicates
- an ordinary chat with agent mode off still gets Feedback TODOs
- a compiled execution prompt still starts Feedback and the first chat request sees the plan
- Feedback disabled plans nothing and calls no provider
- a Feedback provider error is visible and does not masquerade as an empty plan
- compilation resolves default, custom, and None instructions while enforcing JSON
- chat effective prompt preview uses only chat instructions
- legacy base-instruction settings are still honored
- includes bounded prior prompt/response history as context only

The 4 affected Inference chat titles were:

- the chat feature resolves its provider through the registry
- stopping all generations cancels a one-shot chat request
- a command's attached code stays in the conversation for the follow-up
- a template after a new conversation carries none of the old one

The post-correction suites contain 0 failures with `fsPath` in the diagnostic. The dirty-tree suite run showed 77 failures (a 4-failure reduction), while the authoritative clean-commit run showed 78 failures (a 3-failure reduction) because one additional Hash-verified native line-edit title failed in that run. The title-level set shows 4 Prompt titles resolved; the remaining 12 affected identities now expose separate downstream fixtures/assertions or no longer fail with `fsPath`. The 4 Inference chat identities remain in the suite with a different bridge-fixture diagnostic and are outside this correction.

Changed fixtures:

- `src/test/suite/prompt-compiler.test.ts`: default `makeContext()` now supplies `globalStorageUri` and `storageUri`.
- `src/test/suite/inference.test.ts`: `contextWith()` and `chatContext()` now supply `globalStorageUri` and `storageUri`.

## Inference bridge-fixture correction

Post-correction isolated reproduction and suite run:

- Four title run IDs: `75706a49`, `44b8b160`, `7d706e0d`, `5f2bc029`
- Each reproduced `this._bridge.handle is not a function` before correction.
- Complete Inference suite: `moriarty-2026-11-30T21-36-51-564Z-6e1ed59c`, 39 discovered, 38 passing, 1 failing. The sole remaining failure is the explicitly out-of-scope native reasoning/model fixture.

Exact authoritative post-correction commit: `53c51d48847c1b5684084164e32904054bd03a01`

- Complete run: `moriarty-2026-11-30T21-44-28-446Z-d09dcc96`
- Result: 1,075 discovered/executed, 991 passing, 73 failing, 11 pending, 0 skipped.
- Title-level comparison to the 986/78 baseline found 5 resolved titles and 0 newly failing titles.

The 5 resolved titles are:

- the four Inference layer chat titles listed above
- `Hash-verified native line edits / the same ranges read ascending and descending leave identical content`

The Hash-verified title is retained as nondeterministic evidence: it was failing in the 986/78 baseline and resolved in this exact run, with no source change to that suite.

Root cause:

- `stubBridge()` in `src/test/suite/inference.test.ts` implemented `emit` but omitted `ExtensionBridge.handle`, even though `Chat` constructor registration calls `handle`.
- The fixture was incomplete relative to the real `ExtensionBridge` contract in `src/extension/messaging/bridge.ts`.
- Production behaviour was not changed.

Storage isolation:

- Fixed temporary directories for the previous workspace-context correction were replaced with per-call `mkdtempSync` directories.
- Prompt Compiler and Inference storage roots are tracked and removed by suite teardown.
- `stubBridge.handle` is now a no-op registration compatible with the test fixture's emitted-event contract.

## Read-file controller workspace-setting correction

Established root cause:

- The Read-file acceptance fixture updated only `twinny.feedback.enabled` at `ConfigurationTarget.Global`.
- A workspace-scoped value could override the global value, leaving Feedback disabled and preventing the TODO plan from starting.
- The diagnostic reproduced `feedbackEnabled=false` and `controllerScope=undefined` before the correction.
- The fixture now sets and restores `feedback.enabled` at both Global and Workspace targets.

Representative failing-before run:

- `moriarty-2026-11-30T22-01-16-206Z-d4dbf44c`
- Title: the read_file investigation is controller-verified, persisted, reused after reopen, and isolated by project
- Result: 1 discovered, 1 failing, 1 model request, no read dispatch.

Post-correction complete Agent reply suite:

- `moriarty-2026-11-30T22-22-25-803Z-2d8767cc`
- 73 discovered/executed, 64 passing, 9 failing.
- 36 Read-file/evidence titles resolved across the main Read-file and edit-recovery clusters.

Exact committed full integration run:

- Revision: `0f86b7799abe02d7bb332410e44c79b36a468077`
- Run: `moriarty-2026-11-30T22-27-40-323Z-fc123e58`
- 1,075 discovered/executed, 1,027 passing, 37 failing, 11 pending, 0 skipped.
- Title-level result against the 991/73 baseline: 36 resolved, 0 newly failing.

The 2 remaining Read-file controller failures are separate and not assigned to this correction:

1. `the webview renewal handler dispatches an authorized renewal to the repository, and no other route can renew` - activation remains, but no renewal is recorded.
2. `dispatches a git read, an approved commit and a denied send through the real agent turn` - the turn keeps mixed Git/edit ownership evidence and does not satisfy the expected host commit request.

## Prompt Compiler and Feedback workspace-setting correction

Established root cause:

- `resetSettings()` and `setSetting()` in `src/test/suite/prompt-compiler.test.ts` changed only the Global configuration target.
- Workspace-scoped values could override the test setup, so legacy/current Prompt Compiler and Feedback settings remained inconsistent.
- The same pattern also made model request/trace assertions nondeterministic or disabled the compiler/Feedback behavior under test.

Correction:

- Snapshot original Global and Workspace values for every setting in `SETTING_KEYS`.
- Reset every setting at both Global and Workspace targets before each test.
- Apply test values at both targets.
- Restore both targets in teardown.
- Existing prompt-storage roots remain tracked and removed in teardown.

Before evidence:

- Isolated legacy title: run `moriarty-2026-12-01T02-32-31-184Z-13348eb7`, 1 discovered, 1 failing, diagnostic `false == true`.

After evidence:

- Isolated legacy title: `moriarty-2026-12-01T02-35-34-570Z-563fe7de`, 1 passing.
- Complete Prompt suite: `moriarty-2026-12-01T02-36-51-198Z-602a8277`, 16 discovered, 16 passing.

Exact committed full integration run:

- Revision: `f8749069ba87aacd39be1dc9f67d5bff6ed6c827`
- Run: `moriarty-2026-12-01T02-38-32-806Z-4071dc8e`
- 1,075 discovered/executed, 1,037 passing, 27 failing, 11 pending, 0 skipped.
- Title-level comparison with the 1,027/37 baseline: 10 Prompt titles resolved, 0 newly failing.

Standalone:

- Clean rerun: `moriarty-2026-12-01T02-47-15-462Z-e6c4034a`, 1,487 passing, 0 failing.
- An earlier parallel build/standalone run is retained as stale-build evidence only: `moriarty-2026-12-01T02-46-37-306Z-ae276a99`, 1,486 passing, 2 compiled-webview failures.

## Chat edit_file workspace-fixture correction

Established root cause:

- `src/test/suite/chat-edit.test.ts` created every test file under a fresh `/tmp/twinny-chat-edit-*` directory but never opened that directory as a VS Code workspace folder.
- `InlineEditService` intentionally refuses edits and creates outside the active workspace unless approved.
- The suite therefore received false authorization/refusal diagnostics before exercising save, pending diff, undo and stale-range behaviour.

Correction:

- Each test setup opens its temp directory as the sole VS Code workspace folder and restores the previous folder set afterward.
- A temp ExtensionContext supplies unique `globalStorageUri` and `storageUri`.
- Teardown closes editors, restores the workspace folders, and removes the temp directory in nested `finally` blocks.

Before evidence:

- Representative run: `moriarty-2026-12-01T02-59-11-764Z-f5161118`
- `apply writes and saves each edit in turn, and undo takes one back`: 1 failing, `first.ok=false` instead of `true`.

Post-fixture complete Chat suite:

- Run: `moriarty-2026-12-01T03-02-26-715Z-d90e3b19`
- 23 discovered/executed, 19 passing, 4 failing.
- The workspace opening resolved 6 baseline Chat titles.

Exact committed full integration run:

- Revision: `2743d73d2c00d7b9872d20bffe40b71d91132899`
- Run: `moriarty-2026-12-01T03-04-44-957Z-3fb512cc`
- 1,075 discovered/executed, 1,043 passing, 21 failing, 11 pending, 0 skipped.
- Title-level comparison with the 1037/27 baseline: 6 Chat titles resolved, 0 newly failing.

The 6 resolved titles are:

- review shows a pending diff, writes nothing until accepted, and holds further edits
- an edit that removes lines takes their line breaks too
- refuses when the lines changed since the model read them
- create_file in apply mode makes the folders and the file, and refuses an existing one
- create_file in review mode opens the file unsaved until accepted
- the editor reports diagnostics, what is open and selected, and says when it cannot rename

The 4 remaining Chat failures are separate and require later assignments:

1. `apply writes and saves each edit in turn, and undo takes one back`: editor undo leaves the second edit intact.
2. `what a reply changed is listed, opens beside what it was, and can be undone`: ReplyChanges undo leaves a new file in place.
3. `create_file save-time formatting is reconciled and duplicate invocation is idempotent`: save-time formatting did not report `created_and_transformed`.
4. `an applied edit comes back with the errors it brought into the file, and only those`: diagnostics are classified as `not there before` instead of on changed lines.

No production edit-lines code was changed and no edit-lines-reliability branch was incorporated.

## ReplyChanges undo correction

Established common mechanism:

- The first undo investigation found two separate mechanisms.
- Native editor undo still leaves the second saved edit intact; no speculative delay or test shortcut was introduced.
- ReplyChanges used `workspace.fs.delete()` for newly created files after building a `WorkspaceEdit`.
- The file deletion mechanism did not reconcile reliably with open documents and edit state.

Correction:

- `src/extension/chat/reply-changes-editor.ts` now adds `WorkspaceEdit.deleteFile` for newly created files.
- Restored and modified files remain on the existing `WorkspaceEdit.replace`/save path.
- No native undo production shortcut was added.

Evidence:

- Before: `moriarty-2026-12-01T03-04-44-957Z-3fb512cc` had `what a reply changed is listed, opens beside what it was, and can be undone` failing.
- After: `moriarty-2026-12-01T03-32-31-287Z-475bf4bc`, 1 discovered, 1 passing.
- Complete Chat suite after the ReplyChanges fix: `moriarty-2026-12-01T03-34-20-979Z-fdea9600`, 23 discovered, 20 passing, 3 failing.

Exact committed full integration run:

- Revision: `85ea414c65527c0a3c892c8d2b95029a32022fcb`
- Run: `moriarty-2026-12-01T03-36-44-553Z-1718c984`
- 1,075 discovered/executed, 1,044 passing, 20 failing, 11 pending, 0 skipped.
- Title-level comparison with the 1043/21 baseline: 1 title resolved, 0 newly failing.

The native undo title remains:

- `apply writes and saves each edit in turn, and undo takes one back`

Excluded assignment failures remain separate:

- `create_file save-time formatting is reconciled and duplicate invocation is idempotent`
- `an applied edit comes back with the errors it brought into the file, and only those`

Standalone final rerun:

- `moriarty-2026-12-01T03-47-21-833Z-9a035491`
- 1,487 passing, 0 failing.

## Native editor undo limitation

Affected title: `apply writes and saves each edit in turn, and undo takes one back`

Before and after of the native title:

- Original baseline run: `moriarty-2026-12-01T03-36-44-553Z-1718c984`
- Independent native undo reproduction: `moriarty-2026-12-01T03-28-23-363Z-f5161118` and later attempts
- Minimal independent VS Code fixture: `moriarty-2026-12-01T04-03-39-158Z-8b4ad11c`
- Retried full suite: `moriarty-2026-12-01T04-07-18-340Z-874f5f2f`

The exact baseline and retried run are identical: 1,044 passing, 20 failing, 11 pending, 0 skipped.

Established result:

- The test uses `InlineEditService.chatEdit` with the native `editor.edit` plus `document.save` path.
- The first edit and second edit both create saved document versions.
- The generic VS Code `undo` command does not produce a separate undo back to the first saved snapshot in the test host.
- A minimal independent fixture using `TextEditor.edit` with `undoStopBefore/After` and `TextDocument.save` produces the same result.
- The minimal fixture was removed from source after the diagnostic run; no custom undo stack or speculative delay was introduced.

This is classified as an architectural limitation of VS Code undo grouping across independently saved editor transactions, not as a demonstrated code defect with a safe in-tree correction. The native title remains unresolved.

The test's explicit active-editor and no-op undo experiments were not retained as source changes because they did not change the result.

## Save-time create transformation correction

Resolved title:

- `create_file save-time formatting is reconciled and duplicate invocation is idempotent`

Root cause:

- Apply-create used `WorkspaceEdit.createFile` with requested content.
- The opened document was clean, so `chatCreate` skipped `document.save()`.
- Save-time formatters therefore never ran and the result stayed `created` instead of `created_and_transformed`.

Correction:

- Apply-create creates an empty file.
- The requested content is inserted through `TextEditor.edit`, making the buffer dirty.
- `document.save()` runs, allowing `onWillSaveTextDocument` formatting.
- Persisted text is read back and compared with requested text to set `createStatus` and `postSave` authoritatively.

Exact verification:

- Isolated title: `moriarty-2026-12-01T04-49-00-250Z-d3964b27`, 1 passing.
- Complete integration: `moriarty-2026-12-01T04-52-44-961Z-d739be67`, 1,045 passing, 19 failing, 11 pending.
- Standalone: `moriarty-2026-12-01T05-01-08-135Z-886050e4`, 1,487 passing.
- Title-level baseline comparison: 1 resolved, 0 newly failing.

Remaining Chat titles:

- `apply writes and saves each edit in turn, and undo takes one back`
- `an applied edit comes back with the errors it brought into the file, and only those`

## Diagnostic classification limitation

Title:

- `an applied edit comes back with the errors it brought into the file, and only those`

Reproduction:

- Isolated run: `moriarty-2026-12-01T05-11-51-524Z-9f4c966b`
- The title reports `not there before` for a diagnostic already present in a cold file.

Established finding:

- The title crosses open and cold file phases.
- The first broken edit is introduced on a changed line, but later cold-file stages do not reliably provide an authoritative pre-edit diagnostic baseline.
- The existing observer uses deterministic quiet/maximum windows and document versions, but cannot prove a preexisting diagnostic for an unopened cold file.
- A range-only classification change was investigated and reverted because it did not pass the title.
- No source correction is claimed.

Partial create/recovery limitation:

- Save-time formatting is corrected; partial file-creation recovery remains outside this assignment.

Final exact result:

- Run: `moriarty-2026-12-01T05-29-03-451Z-6f1bfbb5`
- 1,045 passing, 19 failing, 11 pending, 0 skipped.
- Baseline comparison: 0 resolved and 0 newly failing.
- Complete Chat suite: 21 passing, 2 failing; native undo and diagnostic classification remain.
- Standalone: 1,487 passing.

Recommended decision:

- Require an architectural diagnostic-baseline contract or explicit language-server readiness acknowledgement before changing semantics.
- Do not add a custom diagnostic stack or weaken the assertion.

## Agent reply workspace-scope correction

Established root cause:

- The Agent reply suite updated `feedback.enabled` at Global scope only.
- A Workspace-scoped value could override that setting and prevent Feedback planning/projection.
- The fixture now snapshots, sets and restores both Global and Workspace values.

Before evidence:

- Representative: `moriarty-2026-12-01T05-52-56-758Z-0c8b27dc`
- `the implementing chat receives only its bounded active intent-task projection`: 1 failing.

Resolved baseline titles:

- the implementing chat receives only its bounded active intent-task projection
- Continue resumes the existing task plan: same plan ID, TODO IDs and goal, and no planning request
- an incomplete implementation report automatically dispatches a corrective turn
- stopping during Feedback verification starts no continuation, and the late verdict cannot restart the reply
- stopping at a scheduled continuation starts no corrective turn
- stopping while a child TODO proposal awaits Feedback creates no child and starts no further step
- a recovery deletion of an in-scope component is rejected and automatically reviewed

Complete Agent suite:

- `moriarty-2026-12-01T06-03-33-705Z-240cb84f`
- 73 discovered, 71 passing, 2 remaining Read-file failures.

Exact post-correction full suite:

- `moriarty-2026-12-01T06-07-42-008Z-42a48d52`
- 1,075 discovered/executed, 1,052 passing, 12 failing, 11 pending.
- 7 Agent titles resolved, 0 newly failing.

Remaining 12 failures:

- 2 Read-file acceptance
- 2 Inline edit region
- 2 Chat edit_file
- 1 Provider validation
- 1 Gateway agent policy
- 1 Inference cancellation
- 1 Git dispatch
- 1 Generation tracker
- 1 custom agent registry

Standalone:

- `moriarty-2026-12-01T06-16-44-094Z-7f6d7e54`, 1,487 passing.

## Remaining independent failure groups

Exact final run: `moriarty-2026-12-01T15-07-08-978Z-30a8dcd8`

Exact counts: 1,075 discovered, 1,056 passing, 8 failing, 11 pending.

Resolved from the 1052/12 baseline:

- Provider reasoning normalization: Qvac unsupported reasoning normalizes to `undefined`.
- Native OpenAI-compatible reasoning fixture: valid model, local endpoint and test key.
- Gateway agent policy: the fixture disables Secret Shield for agent-rule behavior.
- Generation terminal: the test now emits the real host terminal event.
- Unsafe Git precedence was reverted; no Git production change remains.

Remaining exact failures:

| Group | Count | Titles |
|---|---:|---|
| Read-file controller | 2 | webview renewal dispatch; Git read/commit/send mixed ownership |
| Inline edit region | 2 | merged diff undo; one-hunk undo |
| Chat edit_file | 2 | native saved-edit undo; cold/preexisting diagnostic classification |
| Custom agent registry | 1 | startupSelection sibling setting |
| Git dispatch | 1 | host-fact whole-file ownership |

No source correction was retained for the remaining title set. Inline and Chat undo are under the documented native undo limitation; diagnostic classification is under the documented cold-baseline limitation.

## Regression comparison

The historical register records 80 failures, 983 passing and 11 pending. It does not retain an exact historical JSONL title set at the referenced run location, so title-level set equality cannot be proved. At suite-cluster level, every 80-failure cluster is represented in the 81-failure acceptance run. The only arithmetic difference is that the Read-file controller cluster is 28 in the acceptance run versus 27 in the historical register.

| Classification | Count | Basis |
|---|---:|---|
| Pre-existing by established cluster | 80 | The historical register lists the same suite clusters and counts, except the Read-file count delta |
| Newly introduced | 0 confirmed | No historical title-level JSONL is available; no title is marked confirmed-new |
| Resolved | 0 confirmed | The acceptance run has no net resolved suite-cluster count |
| Changed in behaviour | 0 confirmed | No historical title-level structured diagnostic set is available for exact comparison |
| Environment-dependent | suspected | Prompt context, editor/undo, VS Code settings and live completion cases need environment classification |
| Not yet understood | 36+ | Read-file controller/edit recovery, agent reply and editor clusters need focused reproduction |

The `28 versus 27` Read-file difference is not assigned as a confirmed new regression. It is a title-count discrepancy that requires a retained historical title inventory.

## Failure-group distribution

### 1. Read-file acceptance, production controller

- Failures: 28
- Historical: 27
- Representative diagnostics: `Cannot read properties of undefined (reading 'fsPath')` contamination in some tests; controller/fixture assertions show wrong state or missing evidence in others.
- Relevant code: `src/extension/chat/index.ts`, `src/extension/todos/feedback.ts`, `src/extension/todos/source-validity.ts`, `src/test/suite/chat-turn.test.ts`.
- Confirmed: all 28 failures execute in the Read-file acceptance suite and are genuine suite failures in this run.
- Suspected cause: shared context/workspace fixtures, stale accepted facts or persisted-state setup may be feeding false negative controller states. Not enough evidence to assign one root cause across all titles.
- Focused reproduction: run `src/test/suite/chat-turn.test.ts --grep='Read-file acceptance, production controller'` and split by title; capture `fsPath`, workspace roots and persisted Todo scope for one pass and one fail.
- Recommended action: classify fixtures first, then repair only confirmed controller defects. Preserve existing behavioural assertions.
- Affected tests:
  - the read_file investigation is controller-verified, persisted, reused after reopen, and isolated by project
  - an answer that also quotes a superseded fingerprint is delivered on the first reply, with the authoritative fingerprint
  - a placeholder answer is not delivered after the tasks complete; the authoritative read_file fingerprint is delivered instead
  - a planner path that contradicts current accepted evidence is repaired before the implementer runs, and the trusted fact is assessed without completing the task
  - a fresh accepted fact that satisfies the request is delivered with its exact values, without another source read
  - with no accepted fact, discovery locates the source and captures authoritative evidence without inventing a path
  - a successful read of the correct source does not satisfy criteria that name another path, and the controller stops instead of looping
  - repeated unchanged Feedback rejection stops on the no-progress budget, however often the model claims completion
  - an invalid full_line range read is rejected with corrective guidance, and a corrected ranged read succeeds
  - an answer missing its fingerprint is withheld from the webview and corrected before delivery
  - an answer that never supplies its required values exhausts the correction budget, is shown marked unverified, and stops the turn
  - an invalid verification identity is repaired from its exact diagnostic, then the real read_file implementation is located
  - a planner that keeps returning invalid contracts stops at the planning budget with the exact diagnostic and changes nothing
  - a retryable provider parser failure resumes the same task without another user message
  - a provider timeout is not retried and stops the task with the provider error
  - stopping during a provider parser failure starts no retry and no resume
  - repeated failed tool calls with no new evidence stop the task with a no-progress reason
  - a restarted conversation reuses the persisted read and resumes the blocked task without re-reading
  - a none lookup does not satisfy an accepted-fact existence requirement
  - a recorded fact is not reused after the declaration it proved changes
  - an unresolved user approval is not bypassed by a satisfied plan or a model completion claim
  - a command run after activation proves a fresh-execution requirement, with causal order persisted across reopen
  - an explicit renewal demands a new execution, and repeated reviews without renewal rerun nothing
  - a longer command that shares a planned command's first 500 characters does not satisfy it; the exact planned command does
  - the webview renewal handler dispatches an authorized renewal to the repository, and no other route can renew
  - a source change invalidates command proof that covered the previous source revision
  - a trusted approval runs the command, an always-approved exact command is not prompted again, and the requirement is then proven
  - dispatches a git read, an approved commit and a denied send through the real agent turn

### 2. Prompt Compiler and Feedback

- Failures: 14
- Representative diagnostic: `Cannot read properties of undefined (reading 'fsPath')` at `src/extension/chat/index.ts:288`.
- Relevant code: `src/test/suite/prompt-compiler.test.ts`, `src/extension/chat/index.ts`, `src/extension/chat/prompt-compiler.ts`, `src/extension/chat/context.ts`.
- Confirmed: the suite has a shared `Chat` context that lacks a usable `workspace.workspaceFolders[0].uri` in at least one representative failure.
- Suspected cause: contaminated or incomplete VS Code workspace/context fixture, plus possibly stale state between cases.
- Focused reproduction: run one representative title in isolation, then the full 14-title suite; compare the context fixture and host `fsPath`.
- Recommended action: repair the workspace/context fixture and isolate state. Only then decide whether any remaining assertion is an application defect.
- Affected tests: all 14 titles under this suite in the structured failure inventory.

### 3. Read-file edit-operation recovery

- Failures: 10
- Representative diagnostic: lost/replay reconciliation assertions such as edit dispatch, settled state or replay counts remaining wrong.
- Relevant code: `src/extension/chat/line-edit.ts`, `src/extension/chat/edit-sinks.ts`, `src/extension/chat/tool-sinks.ts`, `src/extension/todos/repository.ts`, `src/test/suite/chat-turn.test.ts`.
- Confirmed: all 10 recovery titles fail under the acceptance run.
- Suspected cause: shared persisted edit-operation state or lost-response/editor timing contamination.
- Focused reproduction: run the 10 titles individually, resetting durable project storage and editor state before each.
- Recommended action: distinguish lost before dispatch, lost after dispatch and diverged-target cases before changing reconciliation logic.

### 4. Chat edit_file

- Failures: 10
- Representative diagnostic: editor state, undo, save-time formatting or diagnostics differ from assertions.
- Relevant code: `src/test/suite/chat-edit.test.ts`, `src/extension/chat/tool-sinks.ts`, `src/extension/tools/workspace.ts`, `src/extension/edit`.
- Suspected cause: VS Code test-host editor timing, unsaved buffer state or workspace-fixture isolation.
- Environment-dependent: high confidence because editor undo/save/reveal behavior is host-test dependent.
- Focused reproduction: run each Chat edit_file title in a fresh isolated workspace with visible and hidden editor instrumentation.
- Recommended action: repair host fixtures before source changes; preserve apply/review and stale-range guarantees.

### 5. Agent reply, end to end

- Failures: 7
- Representative diagnostic: continuation, corrective turns or recovery counts differ from the scripted sequence.
- Relevant code: `src/extension/chat/index.ts`, `src/extension/agent`, `src/extension/todos/feedback.ts`, `src/test/suite/agent-reply.test.ts`.
- Suspected cause: shared planner/plan state, context contamination or obsolete sequencing fixtures.
- Focused reproduction: run titles with a fresh Todo repository and deterministic scripted model turns.
- Recommended action: first verify plan IDs and pending state; correct fixtures or production sequencing only after reproduction.

### 6. Inference chat

- Failures: 4
- Representative diagnostic: provider registry resolution and cancellation/template-follow-up state differ.
- Relevant code: `src/extension/chat/index.ts`, `src/extension/generations.ts`, `src/test/suite/inference.test.ts`.
- Suspected cause: provider bootstrap/registry isolation or shared operation state.
- Focused reproduction: run `src/test/suite/inference.test.ts` with deterministic provider fixture and isolated operation IDs.
- Recommended action: validate provider registry setup and per-operation cancellation isolation before changing inference code.

### 7. Inline edit region

- Failures: 2
- Representative diagnostic: merged diff and hunk settlement differ from editor state.
- Relevant code: `src/test/suite/inline-edit-region.test.ts`, `src/extension/chat/inline-edit.ts`.
- Environment-dependent: suspected due VS Code document/editor timing.
- Focused reproduction: run both titles after a fresh document open and instrument accepted hunk ranges.

### 8. Provider validation normalizeProvider

- Failures: 1
- Representative diagnostic: expected `reasoningEffortAuto` to be `true`; actual `reasoningEffort` was `medium` and the auto flag assertion was wrong.
- Relevant code: `src/extension/providers/validation.ts`, `src/test/suite/provider-validation.test.ts`.
- Suspected cause: normalization contract mismatch or stale/incorrect test expectation.
- Focused reproduction: run `src/test/suite/provider-validation.test.ts --grep='unsupported reasoning'`.
- Recommended action: verify normalized provider contract against `normalizeProvider`, then correct code or fixture, not the assertion without evidence.

### 9. Gateway policy

- Failures: 1
- Representative diagnostic: agent policy permits/refuses a request differently from fixture expectation.
- Relevant code: `src/test/suite/gateway.test.ts`, `src/extension/gateway`.
- Suspected cause: fixture-policy or isolated process state.
- Environment-dependent: possible.
- Focused reproduction: run `src/test/suite/gateway.test.ts --grep='agent rules'` in a fresh harness instance.

### 10. Inference cancellation

- Failures: 1
- Representative diagnostic: native OpenAI chat does not expose expected explicit reasoning effort forwarding.
- Relevant code: `src/test/suite/llama-chat-cancellation.test.ts` or the named suite, `src/extension/inference`.
- Historical: same single cluster is recorded as live/inference cancellation in the register.
- Environment-dependent: suspected provider protocol/fixture differences.
- Focused reproduction: run native chat fixture without live inference and compare reasoning-effort payload.

### 11. Git dispatch

- Failures: 1
- Representative diagnostic: real repository read/approval/dispatch expectation differs.
- Relevant code: `src/extension/tools/more.ts`, `src/test/suite/git.test.ts`.
- Historical: register recorded this as a Git dispatch cluster.
- Suspected cause: stale Git fixture or incorrect host fact/attribution.
- Focused reproduction: run the Git dispatch suite in an isolated repository and local bare remote.

### 12. Generation tracker

- Failures: 1
- Representative diagnostic: stop command/review continuation state differs from the streaming chat expectation.
- Relevant code: `src/extension/generations.ts`, `src/test/suite/generations.test.ts`.
- Suspected cause: operation-state or stop-event fixture.
- Focused reproduction: run the named generation tracker title with one streaming operation and no queue contamination.

### 13. Custom agent registry

- Failures: 1
- Representative diagnostic: `startupSelection` remains `default` rather than `lastUsed`.
- Relevant code: `src/extension/agents/registry.ts`, `src/extension/chat/index.ts:1470`, `src/test/suite/agents.test.ts`.
- Confirmed: VS Code workspace configuration and registry persistence are in scope.
- Suspected cause: workspace/global settings contamination or dotted-key update behavior.
- Focused reproduction: run the title alone with original settings restored before and after, inspecting the `agents.startupSelection` key.

## Pending tests

Total: 11.

| Count | Suite | Reason |
|---:|---|---|
| 4 | Live completion provider | Explicitly skipped unless `TWINNY_LIVE=1`; ordinary integration run sets live inference off |
| 6 | Hash-verified native line edits | Explicit `test.skip` entries; disabled because VS Code undo stacks or test-host save/undo behavior are unreliable |
| 1 | Persistent workspace intelligence index | Explicit `test.skip`; disabled because test-host readiness and rename-hit timing are intermittent |

No pending test was a discovery failure or launcher failure. They are explicit source skips or live-only skips.

## Final residual closeout

Final exact run: `moriarty-2026-12-01T15-07-08-978Z-30a8dcd8`

- 1,056 passing
- 8 failing
- 11 pending
- 1,075 total

The 8 failures are:

| Failure | Classification | Material impact |
|---|---|---|
| Inline edit region: streams a merged diff, then accepting keeps only the new lines | Architectural/VS Code undo limitation | Low |
| Inline edit region: settles one hunk at a time | Architectural/VS Code undo limitation; equivalent root not assumed | Low |
| Git dispatch: real repository read asks for no approval | Deferred to Moriarty-three Git tool reliability | Medium |
| Chat edit_file: apply undo takes one back | Architectural/VS Code undo limitation | Low to medium |
| Chat edit_file: diagnostic classification | Diagnostic baseline limitation | Medium |
| Custom agent startupSelection | Confirmed VS Code sibling-setting fixture limitation | Low |
| Read-file renewal handler | Confirmed unresolved production/fixture boundary | Medium |
| Read-file mixed Git read/commit/send | Deferred to Moriarty-three Git reliability | Medium |

Confirmed corrections retained:

- Qvac unsupported reasoning normalization
- OpenAI-compatible reasoning fixture
- Gateway Secret Shield/agent-rules fixture
- Generation stop terminal fixture
- Agent reply workspace Feedback scope
- Save-time create transformation
- Chat, Agent and provider workspace fixture isolation
- ReplyChanges file deletion through `WorkspaceEdit`

Unsafe Git precedence changes were reverted because standalone Git ownership and attribution coverage regressed. No Git redesign or attribution change is retained.

Recommendation:

- This branch is a substantially improved integration baseline.
- It is suitable for integration into `week49` only when the two Chat/Inline undo and diagnostic residuals are recorded as limitations and Moriarty-three retains Git coordination authority.
- Acceptance is not "fully green": 8 integration failures and 11 pending tests remain.

## week49 integration closeout

- Acceptance revision: `e9edfe24d0770e12c5df90f51641a62c029ba94a`
- Merge commit: `be5fd5a394dbfda402ea4c799202d22739fdb066`
- Integrated chat correction: `5e072ec03585a12817a1a319a27502eab470b74a`
- Standalone: `moriarty-2026-12-01T15-59-44-876Z-56deb357`, 1,491 passing.
- VS Code: `moriarty-2026-12-01T15-52-04-046Z-2e3b4a66`, 1,056 passing, 8 failing, 11 pending.
- Title comparison: no newly failing title compared with the accepted baseline.
- TypeScript compilation, build, lint and diff check passed.

# Legacy 4.3.18 pre-identity-migration baseline

Date: 2026-12-13

Integrated revision: `757c308c` (merge commit for `interface-overhaul` and `week50`).

Authoritative report: `test-results/1c5e91e68d86/moriarty-2026-12-13T22-26-06-538Z-5d6bb534/run.json`

Integration counts: 1,104 discovered, 1,046 passed, 45 failed, 13 pending, exit 1.

The 45 failures are known unresolved baseline issues. No repair is part of this integration.

## Failing test identities

### Connect to team

- replacing active personal settings needs consent and preserves the original providers
- a policy is shown before connecting, kept on apply, refreshed from the gateway, and released on leave

### managed-command VS Code integration

- production Chat native tools background wait and completion continuation
- managed-command production sink persists evidence and host delivery

### Inference layer chat

- generation shows the reply as it streams, whole or in parts

### Git dispatch in the extension host

- one tool name, and a real repository read asks for no approval

### Chat edit_file

- an applied edit comes back with the errors it brought into the file, and only those

### custom agent registry

- startupSelection is registered beside the agents object and survives agent profile changes

### Read-file acceptance, production controller

- the real hook stores the raw bytes of one tool result before the loop fits them
- the read_file investigation is controller-verified, persisted, reused after reopen, and isolated by project
- an answer that also quotes a superseded fingerprint is delivered on the first reply, with the authoritative fingerprint
- a placeholder answer is not delivered after the tasks complete; the authoritative read_file fingerprint is delivered instead
- a planner path that contradicts current accepted evidence is repaired before the implementer runs, and the trusted fact is assessed without completing the task
- a fresh accepted fact that satisfies the request is delivered with its exact values, without another source read
- with no accepted fact, discovery locates the source and captures authoritative evidence without inventing a path
- a successful read of the correct source does not satisfy criteria that name another path, and the controller stops instead of looping
- an invalid full_line range read is rejected with corrective guidance, and a corrected ranged read succeeds
- an answer missing its fingerprint is withheld from the webview and corrected before delivery
- an answer that never supplies its required values exhausts the correction budget, is shown marked unverified, and stops the turn
- an invalid verification identity is repaired from its exact diagnostic, then the real read_file implementation is located
- a retryable provider parser failure resumes the same task without another user message
- a provider timeout is not retried and stops the task with the provider error
- stopping during a provider parser failure starts no retry and no resume
- repeated failed tool calls with no new evidence stop the task with a no-progress reason
- a restarted conversation reuses the persisted read and resumes the blocked task without re-reading
- a none lookup does not satisfy an accepted-fact existence requirement
- a recorded fact is not reused after the declaration it proved changes
- a command run after activation proves a fresh-execution requirement, with causal order persisted across reopen
- an explicit renewal demands a new execution, and repeated reviews without renewal rerun nothing
- a longer command that shares a planned command's first 500 characters does not satisfy it; the exact planned command does
- the webview renewal handler dispatches an authorized renewal to the repository, and no other route can renew
- a source change invalidates command proof that covered the previous source revision
- a trusted approval runs the command, an always-approved exact command is not prompted again, and the requirement is then proven
- dispatches a git read, an approved commit and a denied send through the real agent turn

### Read-file acceptance, production controller edit operation recovery

- an unsettled edit from another window is not replayed but a later valid edit dispatches
- an edit applied before its response is lost is reconciled from the editor and never applied again
- an edit lost before the editor ran is reconciled as absent, is not replayed, and a new proposal is checked afresh
- a lost line-edit response is reconciled once and the line is never inserted twice
- an edit whose target matches neither its original nor intended text is diverged, preserved, and not authoritative
- a lost file-creation response is reconciled as applied, and creating over an existing file is refused before dispatch
- an untracked edit reconciles another conversation's applied edit, which releases the target, and records its own edit
- an untracked edit is allowed despite another conversation's diverged edit evidence
- a no-task file creation whose response is lost is never created twice, and a later create over it is refused
- recovery notes still reach the model when the TODO plan cannot be loaded
- a plan read that fails after an edit settles keeps the record, pauses continuation, and says why
