# Moriarty Test Failure Register

## Current baseline and fixture repairs

The 2026-12-08 audit found that the previous 51/17 rerun incorrectly treated retired Feedback behavior as a root cause. `isFeedbackEnabled()` and legacy review transitions remain removed by commit `e155cde9` (`Simplify TODOs and remove Feedback review`); native TODO behavior must not be made dependent on that retired subsystem.

Test classification:
- Current supported functionality: native TODO tool availability, ordinary chat, evidence lookup, source/range/fingerprint handling, command and edit reconciliation, Git delivery, and project-isolated continuation.
- Migration required: agent-reply fixtures that still expect Feedback planning/review context or `in_review` completion claims must be rewritten for native TODO context and autonomous completion.
- Intentionally retired: the Feedback evaluator role, Feedback planning/review provider settings, Feedback status events, legacy review turns, and model-claim `in_review` review flows.

Reconciled in this assignment: the bounded active-task projection test was rewritten to assert native TODO state directly. The Continue test now validates resumed plan identity without an exact model-request count. Feedback-only evaluation/review tests and an obsolete panel-approval test were removed or migrated because those contracts are retired. MCP and edit/recovery fixtures retain live native behavior; managed `run_command` now records before/after repository snapshots in the reply change view.

## 2026-12-08 week50 D/F/H closure

- F: cancelled-operation regression coverage verifies no late provider completion event or newer-operation overwrite.
- H: VS Code launcher inherited `ELECTRON_RUN_AS_NODE=1` and VS Code IPC variables; `src/test/runTest.ts` now removes those variables for the test Electron process. The launcher subsequently executes integration tests. The focused `agent-reply.test.ts` run is still red: 24 passing, 44 failing, 0 skipped; failures are recorded rather than weakened and remain a material limitation.

Baseline branch: `week49-test-repair`

Starting `week49` commit: `703a3f9ed98f4d3f7d596fbc87f34aae84dfd147`

Baseline structured standalone run: `test-results/moriarty-2026-11-30T13-23-21-261Z-cf53921c`

- 72 standalone files
- 1486 test instances: 1317 passing, 169 failing, 0 pending
- VS Code integration: blocked before launch by DNS failure resolving `update.code.visualstudio.com` (`EAI_AGAIN`)

Confirmed infrastructure fixtures:

- Standalone Git fixtures inherited remote commit-signing configuration. The harness now clears injected `GIT_CONFIG_COUNT` entries and uses an isolated global/system Git configuration.
- Webview standalone tests lacked `localStorage`. The composer fixture now installs JSDOM's `window.localStorage` in the test globals.
- Reproduction: `npm run test:sqlite -- --file=command-snapshot.standalone.ts --file=composer-operation.standalone.ts`
- Result: 51 passing, 0 failing.
- Changed files: `scripts/test-harness.mjs`, `src/test/standalone/composer-operation.standalone.ts`
- Commit: not yet created for this fixture repair.
## Standalone repair baseline

Post-repair structured run: `test-results/moriarty-2026-11-30T18-18-45-090Z-0c324b01`

- 72 standalone files
- 1486 test instances: 1486 passing, 0 failing, 0 pending, 0 skipped

Resolved repairs:

- Harness Git fixture isolation for injected signing and author configuration.
- JSDOM `localStorage` fixture for composer webview tests.
- Compact Git model-facing results preserve commit, push, recovery and prepared-entry evidence while `rawOutput` retains the authoritative record.
- Shared project config reload now uses content identity, so rapid same-size rewrites are detected.
- Migration backup refusal honors directory write bits even in root test environments.
- Source validity honors read permission bits even in root test environments.
- Obsolete source assertions were corrected for the current no-inference-preference and Git compact-result contracts.

Verification commands:

- `npm run test:sqlite -- --file=git-stage8.standalone.ts`: 35 passing.
- `npm run test:sqlite -- --file=command-snapshot.standalone.ts --file=composer-operation.standalone.ts`: 51 passing.
- `npm run test:sqlite -- --file=evidence-storage.standalone.ts`: 19 passing.
- `npm run test:sqlite -- --file=git-tool-dispatch.standalone.ts`: 24 passing.
- `npm run test:sqlite -- --file=git-transaction.standalone.ts`: 29 passing.
- Full standalone: 1486 passing.

## Final verification and commits

- First repair commit: `8a02d7c976ddfc9d4fb7b9d72f2258b6762eb83c`
- Final repair commit: `aecf01001514fd8bc530cceae824467685842e74`
- Final standalone run: `test-results/moriarty-2026-11-30T18-20-56-716Z-6e547426`
- Final standalone totals: 1486 passing, 0 failing, 0 pending, 0 skipped.
- Compilation, production build, ESLint and `git diff --check`: passing.
- VS Code integration: not executed; the Electron launcher could not resolve `update.code.visualstudio.com` (`EAI_AGAIN`) in the remote environment.

Source: the latest post-fix structured run at `test-results/moriarty-2026-11-30T00-43-10-486Z-7c4352e3`.

Counts: 1074 test instances, 983 passing, 80 failing, 11 pending, 1073 unique full titles.

One cache title is declared twice in source, so one full title has two executions. It is not runner double-loading.

## Failure clusters

| Cluster | Count | Representative evidence | Classification | Disposition |
|---|---:|---|---|---|
| Read-file controller | 27 | persisted state, resume, approval and evidence assertions return incomplete or wrong state | Confirmed application suite defects or stale fixtures | Deferred backlog |
| Prompt Compiler and Feedback | 14 | `fsPath` undefined contexts and missing trace directories | Obsolete/contaminated test context fixture in 13 cases; trace cleanup fixture in 1 | Fix test context fixture only if rerun shows harness contamination |
| Chat edit_file | 10 | external `/tmp` files reported outside workspace; undo/edit state false | Harness workspace/authorization fixture conflict | Rerun representative suite; fix harness workspace mount if reproduced |
| Edit operation recovery | 10 | edit dispatch/reconciliation counts remain zero | Application/controller suite defect cluster | Deferred backlog |
| Agent reply, end to end | 7 | Continue planning, corrective turns and recovery counts differ | Application behavior or obsolete sequencing fixture | Deferred backlog |
| Inference chat | 4 | `fsPath` undefined in context | Obsolete test context fixture | Deferred backlog |
| Inline edit region | 2 | undo step retains/reverts the wrong text | Application or stale editor-fixture expectation | Deferred backlog |
| Provider validation | 1 | normalized unsupported reasoning differs from expected | Pre-existing or current-code assertion mismatch | Deferred backlog |
| Inference cancellation | 1 | live codellama model validation fails | Obsolete live-model fixture outside ordinary suite | Live-only or replace fixture |
| Git dispatch | 1 | host fact/attribution assertion differs | Application or fixture classification; representative original runner does not execute this suite in isolated inventory | Deferred pending targeted rerun |
| Gateway policy | 1 | Secret Shield error text differs | Demonstrably pre-existing or stale expected diagnostic | Deferred backlog |
| Custom agent registry | 1 | `startupSelection` remains `default` instead of `lastUsed` | Harness/settings contamination vs application behavior; isolated current run remains 1 fail, original run also fails unsaved-settings contamination | Deferred application fixture test |

No failure cluster has been hidden or removed from discovery.

## Independent acceptance review (2026-11-30)

### Repository and PR ancestry

- Acceptance branch: `week49-test-acceptance`
- Submitted tip: `d9272dc06ab0c95ae9d82e37a64edd080d3732ab`
- Original repair chain:
  - `8a02d7c976ddfc9d4fb7b9d72f2258b6762eb83c`
  - `aecf01001514fd8bc530cceae824467685842e74`
  - `d9272dc06ab0c95ae9d82e37a64edd080d3732ab`
- Baseline: `703a3f9ed98f4d3f7d596fbc87f34aae84dfd147`
- The PR head is an exact linear descendant of the baseline, and the baseline is its merge ancestor.
- The acceptance correction commit: `4c5889e5d95a98d85fd4a84b56da991776c6f034`.

### Independently reproduced baseline

- Exact baseline commit: `703a3f9ed98f4d3f7d596fbc87f34aae84dfd147`
- Inventory: 72 standalone test files.
- Local result: 1,469 passing, 17 failing, 0 pending, 0 skipped.
- Harness exit status: failed (`17` failing).
- Harness report: `test-results/moriarty-2026-11-30T19-30-56-507Z-17a2dc92/`
- This environment differs from the cloud report: the local baseline showed 17 failures, mainly Git isolation evidence and two webview build artifacts absent from the baseline worktree, not the cloud report's 169 failures.
- The 17-failure baseline is not acceptance evidence for the submitted tip; it establishes the independently reproduced local baseline.

### Submitted work review

- Harness Git isolation is confined to the standalone subprocess environment through `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL`, prompt blocking and test identity variables. It does not write user Git configuration and test identities remain subprocess-local.
- Git fixtures and model-visible result expansion are preserved with commit, push, approval, duplicate, remote SHA and recovery evidence. The submitted inventory reductions remain appropriate.
- JSDOM and the no-push original-SHA comparisons were confirmed in the submitted change.
- The submitted Base64 cache identity was rejected: it retained a duplicate full document and was unnecessarily inefficient.
- POSIX mode-bit restrictions in source validity and migration code were removed. Effective OS access is the correct contract; a mode bit is not equivalent to effective privilege. The tests now use `readText` or migration-injection boundaries for deterministic failures.
- The prefill source pattern was replaced by a behavioral operation-transition helper used by the webview and tested for same-operation preservation and unrelated-operation reset. A deliberately induced reset regression failed `1/7` focused tests and the correct implementation restored `7/7`.

### Corrective changes

- `src/extension/todos/project-config.ts`: read the file once, derive a SHA-256 identity from the captured text, parse that same text, cache the parsed document and never retain Base64 content.
- `src/test/standalone/evidence-storage.standalone.ts`: rapid same-size rewrites, identical timestamps, unchanged content, malformed JSON, file replacement, disappearance and recreation.
- `src/extension/todos/source-validity.ts`: removed artificial POSIX read-bit rejection.
- `src/extension/todos/sqlite.ts`: removed artificial POSIX write-bit rejection and added a test-only backup write boundary; real `VACUUM INTO` and symbolic-link protections remain.
- `src/test/standalone/todos-sqlite.standalone.ts`: unreadable source now uses deterministic reader failure instead of root-sensitive chmod behavior.
- `src/test/standalone/git-transaction.standalone.ts`: backup failure now uses deterministic injection rather than chmod behavior under a root process.
- `src/webview/inference-progress-operation.ts` and `src/webview/chat.tsx`: behavioral same-operation prefill transition.
- `src/test/standalone/copy-actions.standalone.ts`: behavioral prefill regression coverage plus later-round emission assertions.

### Final verification

- TypeScript compilation: passed.
- Standalone: `1487` passing, `0` failing, `0` pending, `0` skipped across `72` test files.
- Standalone report: `test-results/moriarty-2026-11-30T19-45-16-437Z-0d534c41/`
- Production build: passed.
- ESLint: passed with no reported problems.
- `git diff --check`: passed.
- VS Code integration: executed successfully but was not green: `983` passing, `81` failing, `11` pending, `0` skipped across `1075` discovered tests.
- Integration report: `test-results/moriarty-2026-11-30T19-46-17-631Z-a1b5d135/`
- Integration failures remain in Prompt Compiler and Feedback, provider normalization, chat/edit controllers, read-file, agent reply, edit recovery and other clusters represented in the earlier register. These include both stale fixtures and application-suite defects, and were not weakened or removed.

### Acceptance decision

- Standalone and static/build gates pass.
- VS Code integration executed and remains red.
- Acceptance is withheld and `week49` was not modified or pushed.
- No unresolved acceptance defect was hidden: the remaining integration gate is documented as a material limitation.

## 2026-11-30 integration-failure investigation

### Standalone reconciliation

The inconsistent standalone reports are both retained in structured results:

| Run | Revision | Invocation | Result | Cause |
|---|---|---|---|---|
| `moriarty-2026-11-30T19-35-41-298Z-fd86bbcc` | `d9272dc06ab0c95ae9d82e37a64edd080d3732ab` | `npm run test:sqlite`, no file/grep selection | 1,532 passing, 0 failing | No clean step ran before `build-tests`; stale compiled `out/test/standalone/*.standalone.js` artifacts were discovered |
| `moriarty-2026-11-30T19-45-16-437Z-0d534c41` | `4c5889e5d95a98d85fd4a84b56da991776c6f034` | `npm test` pretest: clean, build-tests, build, lint, then standalone? and complete integration | 1,487 passing, 0 failing | Clean rebuild removed stale JavaScript; both the PR-tip and corrected source trees lack 45 title names seen only in the stale run |

The 45-run difference is not 45 real source tests: 45 names in the 1,532 TAP result are absent from `d9272dc0` and `4c5889e5` source trees. The file-name inventory remained 72 in both clean comparisons. The reconciled standalone count is therefore 1,487 for the exact acceptance revision. The final run had 72 test files, 1,487 tests, 0 pending and 0 skipped.

### Integration run and matrix

- Completed run: `moriarty-2026-11-30T19-46-17-631Z-a1b5d135`
- Exact revision: `4c5889e5d95a98d85fd4a84b56da991776c6f034`
- 1,075 executed, 983 passing, 81 failing, 11 pending, 0 skipped.
- Structured JSONL: `test-results/moriarty-2026-11-30T19-46-17-631Z-a1b5d135/integration-results.jsonl`
- Full matrix: `docs/Moriarty_Integration_Failure_Access_Matrix.md`

The complete suite did launch and execute. It was not a DNS/launcher/discovery failure.

### Regression comparison

The historical baseline is 80 failures with 983 passing and 11 pending. The acceptance run is 81 failures with the same 983 passing and 11 pending. The historical run's exact title JSONL is not retained, so the extra Read-file cluster count (`28` versus `27`) is not classified as confirmed-new, confirmed-resolved or changed behavior. It is documented as a title-count discrepancy requiring historical title-level evidence.

At cluster level:

- Pre-existing: 80 established cluster failures in the historical register.
- Newly introduced: none confirmed.
- Resolved: none confirmed.
- Changed behavior: none confirmed at title level.
- Environment-dependent: live, VS Code undo/editor, settings and workspace-fixture contamination are suspected candidates.
- Not yet understood: controller/read/edit recovery and agent sequencing clusters require focused reproduction.

### Recommendation

The first corrective assignment should start with one high-frequency, well-defined fixture cluster:

1. Prompt Compiler and Feedback (`14` failures), because one representative has an exact `fsPath` fixture diagnostic and isolation can be checked directly.
2. Reproduce with one title and the 14-title suite.
3. Repair workspace/context fixture isolation only if the host fixture is confirmed contaminated.
4. Then pursue Read-file controller failures and edit recovery as separate assignments.

## Workspace-context fixture correction (2026-11-30)

This correction did not modify production code or the shared test harness.

Before: 81 failures, including 16 exact `Cannot read properties of undefined (reading 'fsPath')` failures.

After: 77 failures, 987 passing, 11 pending. The full suite has 0 failures with `fsPath` in the assertion.

- Exact affected suite identities: 12 Prompt Compiler and Feedback titles and 4 Inference layer chat titles.
- Root cause: fixture `ExtensionContext` objects omitted `globalStorageUri` and `storageUri`.
- Fixture correction: added real file URIs for storage directories in `src/test/suite/prompt-compiler.test.ts` and `src/test/suite/inference.test.ts`.
- Isolated reproduction before correction: run `moriarty-2026-11-30T20-56-05-098Z-808a1e4a`, 1 discovered, 1 failing.
- Relevant suite results:
  - Prompt suite dirty before final correction: `20-58-32-104Z-dd111618`, 16 discovered, 6 passing, 10 failing.
  - Prompt suite with corrected prompt fixture: `21-00-37-155Z-f6f4b45e`, 16 discovered, 6 passing, 10 failing.
  - Inference suite before inference fixture correction: `20-59-25-858Z-845a7715`, 39 discovered, 34 passing, 5 failing.
  - Inference suite after inference fixture correction: `21-01-19-015Z-f4d7db7e`, 39 discovered, 34 passing, 5 failing.
- Dirty-tree post-correction run: `moriarty-2026-11-30T21-02-26-781Z-c965cfd3`, 1075 discovered/executed, 987 passing, 77 failing, 11 pending.
- Authoritative clean-commit run: `moriarty-2026-11-30T21-09-53-024Z-14a61909`, revision `b0019e16b8bcb8b1b6544c191c42e5145149951c`, 1075 discovered/executed, 986 passing, 78 failing, 11 pending.
- Net integration failure reduction at the clean commit: 3 failures (81 to 78).
- Remaining `fsPath` failures: 0.
- Remaining Prompt suite failures: 10.
- Remaining Inference suite failures: 5, including 4 bridge-fixture failures and 1 unrelated reasoning/model fixture failure.

## Inference bridge-fixture correction (2026-11-30)

Authoritative post-correction commit: `53c51d48847c1b5684084164e32904054bd03a01`

Complete integration run: `moriarty-2026-11-30T21-44-28-446Z-d09dcc96`

- 1,075 discovered/executed
- 991 passing
- 73 failing
- 11 pending
- 0 skipped

Before correction, the following 4 titles each reproduced `this._bridge.handle is not a function`:

- `Inference layer chat / the chat feature resolves its provider through the registry`
- `Inference layer chat / stopping all generations cancels a one-shot chat request`
- `Inference layer chat / a command's attached code stays in the conversation for the follow-up`
- `Inference layer chat / a template after a new conversation carries none of the old one`

The fixture was incomplete: `stubBridge()` supplied `emit` but omitted `handle`, although `Chat` and `ChatContextBuilder` call the real `ExtensionBridge.handle` contract. The fixture in `src/test/suite/inference.test.ts` now supplies `handle`.

Storage isolation was strengthened for both newly corrected context fixtures:

- Previous fixed paths were replaced with `mkdtempSync` roots.
- Prompt Compiler roots are tracked and removed in suite teardown.
- Inference roots are tracked and removed in suite teardown.

The complete Inference suite is `38` passing and `1` failing. The one failure is the out-of-scope `native OpenAI chat keeps explicit reasoning effort forwarding` model/reasoning fixture.

Title-level comparison against the 986/78 baseline:

- 4 Inference bridge titles resolved.
- 1 Hash-verified native line-edit title resolved nondeterministically.
- 0 newly failing titles.
- The exact committed run is 991/73/11.


## ReplyChanges undo correction (2026-12-01)

Authoritative post-correction commit: `85ea414c65527c0a3c892c8d2b95029a32022fcb`

Complete integration run: `moriarty-2026-12-01T03-36-44-553Z-1718c984`

- 1,075 discovered/executed
- 1,044 passing
- 20 failing
- 11 pending
- 0 skipped

Title-level comparison against the 1043/21 baseline:

- `what a reply changed is listed, opens beside what it was, and can be undone` resolved.
- No newly failing title.

Root and correction:

- ReplyChanges used `workspace.fs.delete()` after a `WorkspaceEdit` for created files.
- It now schedules `WorkspaceEdit.deleteFile` atomically with other restoration operations.
- Restored/modified files keep the existing `WorkspaceEdit.replace` and save paths.
- No native undo shortcut or speculative delay was introduced.

The native apply undo title remains unresolved:

- `apply writes and saves each edit in turn, and undo takes one back`

It is separate from ReplyChanges restoration and requires a future editor-undo transaction investigation.

Standalone final rerun: `moriarty-2026-12-01T03-47-21-833Z-9a035491`, 1,487 passing, 0 failing.

## Chat edit_file workspace-fixture correction (2026-12-01)

Authoritative post-correction commit: `2743d73d2c00d7b9872d20bffe40b71d91132899`

Complete integration run: `moriarty-2026-12-01T03-04-44-957Z-3fb512cc`

- 1,075 discovered/executed
- 1,043 passing
- 21 failing
- 11 pending
- 0 skipped

The largest confirmed root in the Chat edit_file cluster was fixture workspace scope:

- temp files were created outside the active VS Code workspace,
- the suite did not open them as workspace folders,
- `InlineEditService` correctly refused out-of-workspace writes, creates and diffs.

The fixture now opens a temp folder, supplies temp context storage URIs, restores the previous workspace folder set, closes editors and removes temp resources in guarded teardown.

Complete Chat edit suite: `moriarty-2026-12-01T03-02-26-715Z-d90e3b19`, 23 discovered, 19 passing, 4 failing.

The workspace opening resolved these baseline Chat titles:

- review shows a pending diff, writes nothing until accepted, and holds further edits
- an edit that removes lines takes their line breaks too
- refuses when the lines changed since the model read them
- create_file in apply mode makes the folders and the file, and refuses an existing one
- create_file in review mode opens the file unsaved until accepted
- the editor reports diagnostics, what is open and selected, and says when it cannot rename

The exact remaining Chat titles are:

- apply writes and saves each edit in turn, and undo takes one back
- what a reply changed is listed, opens beside what it was, and can be undone
- create_file save-time formatting is reconciled and duplicate invocation is idempotent
- an applied edit comes back with the errors it brought into the file, and only those

No production edit-lines code was changed and no edit-lines-reliability branch was incorporated.

Standalone exact-commit rerun: `moriarty-2026-12-01T03-15-54-515Z-5683de75`, 1,487 passing, 0 failing.

One earlier standalone run `moriarty-2026-12-01T03-15-05-933Z-9cb46b0f` had a transient Git push timeout and 1 failure; the sequential rerun passed, so it is retained as nondeterministic evidence.

## Prompt Compiler workspace-setting correction (2026-12-01)

Authoritative post-correction commit: `f8749069ba87aacd39be1dc9f67d5bff6ed6c827`

Complete integration run: `moriarty-2026-12-01T02-38-32-806Z-4071dc8e`

- 1,075 discovered/executed
- 1,037 passing
- 27 failing
- 11 pending
- 0 skipped

The fixture in `src/test/suite/prompt-compiler.test.ts` was the largest common root. It reset and set only Global values, allowing Workspace values to override test state.

Correction:

- Snapshot original Global and Workspace values for each Prompt/Feedback setting.
- Reset and set both scopes.
- Restore both scopes in teardown.
- Retain and clean temporary storage roots.

Evidence:

- Isolated before: `moriarty-2026-12-01T02-32-31-184Z-13348eb7`, 1 failing.
- Isolated after: `moriarty-2026-12-01T02-35-34-570Z-563fe7de`, 1 passing.
- Complete Prompt suite: `moriarty-2026-12-01T02-36-51-198Z-602a8277`, 16 passing.
- Exact committed full suite resolves all 10 baseline Prompt failures and no newly failing identities.

Standalone final rerun: `moriarty-2026-12-01T02-47-15-462Z-e6c4034a`, 1,487 passing, 0 failing.

## Read-file workspace-setting correction (2026-11-30)

Authoritative post-correction commit: `0f86b7799abe02d7bb332410e44c79b36a468077`

Complete integration run: `moriarty-2026-11-30T22-27-40-323Z-fc123e58`

- 1,075 discovered/executed
- 1,027 passing
- 37 failing
- 11 pending
- 0 skipped

The established root was workspace configuration precedence in the Read-file fixture:

- `withWorkspace()` set `twinny.feedback.enabled` only at the global configuration target.
- A workspace-scoped value could override that global value and leave Feedback disabled.
- The diagnostic reproduced `feedbackEnabled=false` and `controllerScope=undefined`.
- The fixture now sets and restores `feedback.enabled` at both Global and Workspace targets.

Regression evidence:

- Representative before: `moriarty-2026-11-30T22-01-16-206Z-d4dbf44c`, 1 failure.
- Representative after: `moriarty-2026-11-30T22-21-35-767Z-0730ed02`, 1 passing.
- Complete Agent reply suite after correction: `moriarty-2026-11-30T22-22-25-803Z-2d8767cc`, 73 discovered, 64 passing, 9 failing.

Title-level comparison against the 991/73 baseline:

- 36 Read-file/evidence titles resolved.
- 0 newly failing titles.
- 2 Read-file titles remain and are not assigned to this correction:
  - `the webview renewal handler dispatches an authorized renewal to the repository, and no other route can renew`
  - `dispatches a git read, an approved commit and a denied send through the real agent turn`

Standalone:

- Initial exact-commit run `moriarty-2026-11-30T22-35-46-959Z-97665c06`: 1,486 passing, 1 failing, stale compiled-webview content in the one-failure run.
- Rerun after the production build: `moriarty-2026-11-30T22-36-32-382Z-a126eca6`, 1,487 passing, 0 failing, 0 pending, 0 skipped.

## Native editor undo limitation (2026-12-01)

Affected title: `apply writes and saves each edit in turn, and undo takes one back`

Independent reproduced failures:

- `moriarty-2026-12-01T03-28-23-363Z-f5161118`
- `moriarty-2026-12-01T03-30-56-890Z-0ef3da71`
- `moriarty-2026-12-01T04-02-04-491Z-90660ebb`
- `moriarty-2026-12-01T04-03-39-158Z-8b4ad11c`

The title uses `InlineEditService.chatEdit`/`applyDocumentLineEdits`, not the native `edit_lines` tool. It applies each edit with `TextEditor.edit` and saves the `TextDocument` after each transaction.

An independent minimal fixture used `TextEditor.edit`, `undoStopBefore: true`, `undoStopAfter: true`, `TextDocument.save`, and the generic VS Code undo command. It reproduced the same result: undo left `const a = 2` instead of returning to `const a = 1`.

Conclusion:

- No source correction was applied for native undo.
- No custom undo stack was introduced.
- No speculative delay or test-only shortcut was used.
- The result indicates the VS Code test-host undo contract does not guarantee separate undo snapshots for independently saved `TextEditor.edit` transactions in this sequence.
- This is an architectural limitation requiring an informed decision about whether native edit transactions should remain unsaved, use a single multi-edit transaction, or accept VS Code's saved-transaction grouping.

The current published baseline remains:

- 1,044 passing
- 20 failing
- 11 pending
- 1,075 total
- Authoritative run: `moriarty-2026-12-01T03-36-44-553Z-1718c984`
- Retried run: `moriarty-2026-12-01T04-07-18-340Z-874f5f2f`, 1,044 passing, 20 failing, 11 pending

## Save-time create transformation correction (2026-12-01)

Authoritative post-correction commit: `6634025eacd0cb53d42fe87ae3f2bb0372efc8a4`

Complete integration run: `moriarty-2026-12-01T04-52-44-961Z-d739be67`

- 1,075 discovered/executed
- 1,045 passing
- 19 failing
- 11 pending
- 0 skipped

Resolved title:

- `create_file save-time formatting is reconciled and duplicate invocation is idempotent`

Root cause:

- Apply-create used `WorkspaceEdit.createFile` with requested content.
- The open document was clean, so `chatCreate` skipped `document.save()`.
- No `onWillSaveTextDocument` event ran and formatting was not applied.

Correction:

- Apply-create creates an empty file.
- It opens the document and inserts requested content through `TextEditor.edit`.
- It explicitly saves the dirty document, allowing save-time formatters to run.
- It verifies persisted text and sets `createStatus` and `postSave` only from the authoritative final snapshot.

Evidence:

- Isolated before: `moriarty-2026-12-01T04-45-46-449Z-286ce17e`, 1 failing.
- Isolated after: `moriarty-2026-12-01T04-49-00-250Z-d3964b27`, 1 passing.
- Complete Chat suite: save-time formatting passes; native undo and diagnostics remain separate.
- Standalone final: `moriarty-2026-12-01T05-01-08-135Z-886050e4`, 1,487 passing.

## Final residual closeout (2026-12-01)

Exact final run: `moriarty-2026-12-01T15-07-08-978Z-30a8dcd8`

- 1,056 passing
- 8 failing
- 11 pending
- 1,075 total

Standalone: `moriarty-2026-12-01T15-16-30-385Z-1e2863ae`, 1,487 passing.

Resolved and retained corrections:

- Provider Qvac reasoning normalization
- OpenAI-compatible inference fixture
- Gateway agent-rule Secret Shield fixture
- Generation stop terminal fixture
- Agent reply Feedback workspace scope
- Save-time create content and result reconciliation
- ReplyChanges WorkspaceEdit file deletion
- Workspace fixture isolation for Chat edit tests

Unresolved/deferred material:

1. Two Inline edit region undo titles
2. Native Chat edit undo title
3. Cold-file diagnostic classification title
4. Webview TODO renewal dispatch title
5. Custom-agent `startupSelection` dotted sibling
6. Git mixed ownership/read/commit/send title
7. Git whole-file ownership dispatch title

Moriarty-three Git coordination:

- Moriarty-three owns native Git tool reliability and attribution work.
- Moriarty-one retains no unsafe Git precedence change and no Git redesign.

Acceptance recommendation:

- The branch is a sufficiently improved baseline for productive Moriarty work.
- It should integrate into `week49` only with residual limitations documented.
- It is not fully green and must not be represented as fully passing.

## Diagnostic classification limitation (2026-12-01)

Affected title: `an applied edit comes back with the errors it brought into the file, and only those`

Exact isolated reproduction:

- `moriarty-2026-12-01T05-11-51-524Z-9f4c966b`
- 1 failing.
- The cold-file stage reports a preexisting TypeScript diagnostic as `not there before`.

Exact current integration result:

- `moriarty-2026-12-01T05-29-03-451Z-6f1bfbb5`
- 1,045 passing
- 19 failing
- 11 pending
- 0 skipped
- Baseline comparison: 0 resolved and 0 newly failing for this title.

Complete Chat edit suite:

- 21 passing
- 2 failing
- Remaining: native undo and diagnostic classification.

Finding:

- The title crosses open-file and cold-file phases.
- Open-file diagnostics can use a captured baseline.
- An unopened cold file may not publish an authoritative pre-edit diagnostic snapshot before the edit.
- A range-only classification change was investigated and reverted because it did not pass the title.
- No custom diagnostic stack or assertion weakening was introduced.

Partial create/recovery limitation remains outside this assignment.

## Agent reply workspace-scope correction (2026-12-01)

Authoritative post-correction commit: `472ace80b54e43723c104679bbde9772b7d9554d`

Complete integration run: `moriarty-2026-12-01T06-07-42-008Z-42a48d52`

- 1,075 discovered/executed
- 1,052 passing
- 12 failing
- 11 pending
- 0 skipped

Established root:

- Agent reply tests updated `feedback.enabled` at Global scope only.
- Workspace scope could override the test setting and prevent plan/projection behavior.
- The fixture now snapshots, sets and restores both scopes.

Resolved titles:

- the implementing chat receives only its bounded active intent-task projection
- Continue resumes the existing task plan: same plan ID, TODO IDs and goal, and no planning request
- an incomplete implementation report automatically dispatches a corrective turn
- stopping during Feedback verification starts no continuation, and the late verdict cannot restart the reply
- stopping at a scheduled continuation starts no corrective turn
- stopping while a child TODO proposal awaits Feedback creates no child and starts no further step
- a recovery deletion of an in-scope component is rejected and automatically reviewed

Complete Agent suite:

- `moriarty-2026-12-01T06-03-33-705Z-240cb84f`
- 73 discovered, 71 passing, 2 Read-file failures remain in the same file.

Remaining 12 integration failures:

- 2 Read-file
- 2 Inline edit
- 2 Chat edit
- 1 provider validation
- 1 gateway policy
- 1 inference cancellation
- 1 Git dispatch
- 1 generation tracker
- 1 custom agent registry

Standalone: `moriarty-2026-12-01T06-16-44-094Z-7f6d7e54`, 1,487 passing.

## Remaining independent groups (2026-12-01)

Exact final run: `moriarty-2026-12-01T15-07-08-978Z-30a8dcd8`

- 1,075 discovered/executed
- 1,056 passing
- 8 failing
- 11 pending
- 0 skipped

Resolved from the 1052/12 baseline:

- Provider validation: unsupported Qvac reasoning is normalized to `undefined`.
- Inference cancellation: native reasoning title uses a valid local OpenAI-compatible model/key fixture.
- Gateway policy: agent-rule fixture disables Secret Shield.
- Generation tracker: host stop terminal is exercised through the test fixture.
- Git precedence experiment was reverted; it introduced standalone regressions and is not retained.

Remaining exact failures:

- 2 Read-file acceptance
- 2 Inline edit region
- 2 Chat edit_file
- 1 custom agent registry
- 1 Git dispatch

The custom startup sibling, Inline undo, Chat native undo and diagnostic classification remain architectural or fixture limitations. The Git title remains due the retained ownership/authorship contract. No remaining title in this assignment was weakened.

Standalone final: `moriarty-2026-12-01T15-16-30-385Z-1e2863ae`, 1,487 passing.

## week49 integration closeout

Acceptance revision: `e9edfe24d0770e12c5df90f51641a62c029ba94a`

Merge commit: `be5fd5a394dbfda402ea4c799202d22739fdb066`

Integrated chat correction: `5e072ec03585a12817a1a319a27502eab470b74a`

Integrated standalone:

- `moriarty-2026-12-01T15-59-44-876Z-56deb357`
- 1,491 passing, 0 failing, 0 pending, 0 skipped.

Integrated VS Code:

- `moriarty-2026-12-01T15-52-04-046Z-2e3b4a66`
- 1,056 passing, 8 failing, 11 pending, 0 skipped.
- No newly failing title compared with the accepted 1056/8/11 baseline.

Static verification:

- TypeScript compilation passed.
- Production build passed.
- ESLint passed.
- Git diff check passed.

## edit-lines-reliability integration closeout

Accepted edit branch revision: `f89b11a29762b6a1426d052b1ee8ffff30e97b60`

Merge commit: `bfe120b06494e5991635a1f939a831ecf80597f1`

The merge preserved the Moriarty PR #1 acceptance correction history and added the native edit-lines branch. It introduced no source conflicts.

Editing-specific verification:

- Standalone `line-edit`: 118 passing.
- Standalone `chat-tools`: 52 passing.
- Standalone `context-usage`: 22 passing.
- Standalone `llama-chat-cancellation`: 15 passing.
- VS Code `line-edit`: 64 passing, 6 pending.

Integrated standalone:

- `moriarty-2026-12-01T16-12-16-345Z-fcd33441`
- 1,513 passing, 0 failing, 0 pending, 0 skipped.
- This is 22 more passing instances than the prior accepted standalone baseline.

Integrated VS Code:

- `moriarty-2026-12-01T16-13-15-203Z-cb214f86`
- 1,082 discovered/executed, 1,063 passing, 8 failing, 11 pending.
- Title comparison with the accepted week49 baseline: no resolved or newly failing title; the 8 residual failures and 11 pending tests are retained.
- The edit branch added 7 passing VS Code test instances and no pending/skipped changes.

Static verification:

- Clean/compile/build passed.
- Standalone passed.
- VS Code residual baseline retained without new failures.
- ESLint passed.
- Git diff check passed.

## 2026-12-29 managed shell session hotfix — recorded regressions, not investigated

The hotfix corrects managed shell session exhaustion: optional session-count limits with zero meaning unlimited, resolved `.moriarty/config.json` consumption by the running engine, conversation completion/cancellation/switch/shutdown lifecycle reconciliation with explicit settlement before termination, operator capacity visibility over all retained sessions, and limit admissions that name the exact limit, consumption and occupying sessions. Its own verification passed: `managed-command-sessions` 18/18, `managed-command-config` 8/8, `managed-command-engine` 37/37 (all exit 0); ESLint on the changed files exit 0.

Outstanding regression failures, recorded as they stand and deliberately not investigated or corrected in this assignment:

- Standalone `chat-tools` (run `moriarty-2026-12-29T14-05-42-220Z-2daecd62`): 65 passing / 5 failing, exit 1. `edit_file plans against the open buffer and hands the change to the sink`, `create_file creates and replaces untracked and existing files inside the workspace`, and `the reply's notes keep each call and what it returned for the next turn` are documented pre-existing at earlier revisions. `native managed status wait read cancel session and batch operations use the engine` fails on its `/session-/` assertion, which never matched `sess-` identifiers — reproduced identically with the pre-hotfix envelope restored (run `moriarty-2026-12-29T14-10-38-865Z-068c2817`), so it is independent of the hotfix. `a command result keeps the stream references its sink named and invents no stream for them` uses a fake engine and untouched paths.
- Standalone `tool-loop` (run `moriarty-2026-12-29T14-11-16-380Z-a43a24c9`): 110 passing / 1 failing, exit 1 — `bash exposes trusted output and exit-code provenance to the completed-tool callback`, a fake-engine path untouched by the hotfix.
- Standalone enhancements + batches + tool-safety batch (run `moriarty-2026-12-29T14-11-54-381Z-10ea4123`): 56 passing / 2 failing, exit 1 — `grep shows a few matches per file so one noisy file does not hide the rest` and `a git command through bash is not intercepted, and the native tool's own reads stay allowed`, both fake-engine/grep paths untouched by the hotfix.
- Standalone native-capability-bridge + hierarchical-invocation batch (run `moriarty-2026-12-29T14-12-31-104Z-e1a1d8db`): 18 passing / 1 failing, exit 1 — `the production registry and the instruction catalog agree on the concise syntax`, a catalog-guidance literal on an untouched path.
- VS Code `managed-command.test.ts` (run `moriarty-2026-12-29T14-13-43-751Z-74d77fa6`): 3 passing / 1 failing, exit 1 — `production Chat native tools background wait and completion continuation` fails on ENOENT `resources/prompts/chat-base.default.md` inside the test scratch, a resource-copy infrastructure failure; the file exists in the workspace. The three engine integration tests pass.
- Full standalone suite (run `moriarty-2026-12-29T14-02-01-099Z-2f2a742f`): cancelled at 120 s by the managed execution timeout, exit 143, zero tests executed — recorded as not run, not a pass.

No assertion was weakened to obtain a pass. These failures remain a material limitation of the current tree and are left for a later assignment.
