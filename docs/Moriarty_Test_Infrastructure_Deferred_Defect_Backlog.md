# Moriarty Test Deferred Application Defect Backlog

This backlog records application/suite defects found during harness verification. It does not authorize application fixes as part of this infrastructure closeout.

## Deferred clusters

1. **Read-file and edit-operation controller**
   - 37 failures in the structured run.
   - Evidence: incomplete state transitions, replay/dispatch counts, persisted evidence and approval requirements.
   - Next action: run controller suites independently with the same deterministic provider and isolated project home; classify assertion versus implementation defects.

2. **Prompt Compiler and Feedback**
   - 14 failures.
   - Evidence: contexts provide no `storageUri`, missing trace directories, and one legacy-setting assertion.
   - Next action: update fixture context only after reproducing under original runner; no production behavior change.

3. **Chat edit_file**
   - 10 failures.
   - Evidence: `/tmp` scratch paths are outside the isolated workspace; some undo/save and diagnostics assertions also differ.
   - Next action: run inside a workspace-root scratch and compare.

4. **Agent reply and end-to-end sequencing**
   - 7 failures.
   - Evidence: Continue, corrective turns, recovery planning and stop/restart sequencing differ.
   - Next action: targeted sequenced runs with scripted providers.

5. **Inference, inline edit, provider validation, gateway and agent registry**
   - Evidence: `fsPath` context defects, live-model validation, stale diagnostic text, undo state and startup selection.
   - Next action: one targeted suite per cluster under the original runner and the harness.
