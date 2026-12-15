# Moriarty Native Git Tool Reliability Acceptance Matrix

**Authority:** Acceptance obligations for the Git domain. Required behavior is normative in
[Moriarty Git Integration Design](Moriarty_Git_Integration_Design.md); public hierarchy,
vocabulary and response requirements are normative in
[Moriarty Hierarchical Design](Moriarty_Hierarchical_Design.md), revision 3.3.
Entries below preserve prior runtime evidence and distinguish it from migration reruns.

| Requirement | Evidence | Status |
|---|---|---|
| `git remote -v` executes | Actual scratch-repository dispatch test; exact remote output asserted | Implemented and verified |
| `git remote get-url` executes | Scratch-repository dispatch test | Implemented and verified |
| Branch/tag/config/ref read forms execute | Broad scratch-repository dispatch test | Implemented and verified |
| Ordinary argument spacing/quotes | Existing splitArgs tests | Implemented and verified |
| Mutating subcommands remain refused | Existing and expanded bad-argument tests | Implemented and verified |
| External program/file escape options remain refused | Existing unsafe-option tests | Implemented and verified |
| Typed commit/push/branch operations retain safeguards | Existing git-tool-dispatch and transaction suites | Retained and rerun |
| Model guidance shows useful operations | Updated git tool description/guidance/args description | Implemented |
| Whole-file agent ownership accepts an explicit validated hunk | Native stage8/ownership reproduction for observation `ca846597-d6bd-4ad7-8151-7cf1424f44aa` | Implemented and verified |
| Complete live network capability | Not live-tested | Deferred; process policy remains |
| Native mutations for every mixed-family command | Not added | Documented future/workthrough gap |
| Named push remote/branch destinations | Local-bare named remote push test | Implemented and verified |
| Private index staged deletion | git-index-staging suite | Implemented and verified |
| Whole-file agent ownership with explicit hunk | git-stage8 ownership regression | Implemented and verified |
| Interrupted ownership recovery | Existing approval-attribution and stage evidence | Partially verified; unresolved 14 baseline stage8 failures |
| Git repeated push approval | Session/project typed GitApprovalStore regression | Implemented and verified |
| Narrow approval layout | CSS flex-wrap/nowrap regression | Implemented and verified |
| Approval repository identity | Captured `request.absolute` used for record and lookup; nested-repository store regression | Implemented and verified |
| Session lifetime across conversation switching/reopening | Session grant remains for reopened same conversation and excludes another conversation | Implemented and verified |
| Actual native repeated-push dispatch | First push prompted and stored session grant; second push executed locally without prompt | Implemented and verified |
| Publish newly created branch | Named-branch local bare remote regression | Implemented and verified |
| Private-index create plus staged deletion | HEAD entry, real-index entry, staged diff, unstaged diff and working-tree content plus unrelated staged deletion | Implemented and verified |
| Interrupted ownership recovery | Durable records exist, but no actual interrupted-conversation native recovery regression yet | Unresolved |

Fresh standalone counts:

- git-tool-dispatch: 26 pass
- git-baseline: 14 pass
- git-config: 16 pass
- git-transaction: 29 pass
- git-push-recovery: 12 pass
- git-attribution: 9 pass
- git-approval-attribution: 6 pass
- git-index-staging: 14 pass
- git-stage8: 21 pass, 14 fail
- git-ssh-auth: 4 pass
- more-tools: 17 pass
- Final focused approval store: 3 pass
- Final focused push recovery: 15 pass
- Final focused private-index staging: 15 pass

VS Git suite: 3 pass, 1 fail. The failing case concerns a missing host fact and attribution, not native read-only Git command coverage.

The git-stage8 suite was reproduced on detached published week49 `68daae7dce94424894c0f11b5215f6389f1bdd0e` with the same 21 pass / 14 fail pattern, establishing that it is a pre-existing baseline limitation rather than a regression from this branch.

Approval lifecycle:

| Requirement | Evidence | Status |
|---|---|---|
| Allow once | Store/call test and one-call ChatIndex approval path | Implemented |
| Always session | Session map keyed by repository and operation | Implemented |
| Always project | Project-memento persistence keyed by project home | Implemented |
| Repeated push no prompt | Store regression asks once, allows second matching push | Implemented |
| Call/detail identity independence | Grant key excludes operation ID, remote and branch details | Implemented |
| Narrow layout | CSS flex-wrap/nowrap test | Implemented |

After the whole-file hunk-precedence correction, git-stage8 is 22 pass / 14 fail. Fresh Git push dispatch is 26 pass, Git push recovery 12 pass, Git approval store/layout 2 pass, and VS Git is 3 pass / 1 fail on a host-fact attribution scenario.

## Approval lifecycle acceptance

| Requirement | Evidence | Status |
|---|---|---|
| Allow once is call-local | Git approval store test and ChatIndex answer path | Implemented |
| Always session authorizes repeated matching Git operations | Store session map keyed by kind/repository | Implemented |
| Always project persists across conversations | Store project memento keyed by project home | Implemented |
| Push approval not tied to operation/call ID | Store key excludes operation ID, remote and branch details | Implemented |
| Existing access/destructive approvals remain separate | Existing destructive and access stores unchanged | Retained |
| Narrow approval layout remains readable | CSS flex-wrap/nowrap regression | Implemented |

Fresh post-correction counts:

- git-stage8: 22 pass, 14 fail
- git-tool-dispatch: 26 pass
- git-attribution: 9 pass
- git-ssh-auth: 4 pass
- more-tools: 17 pass
- VS Git suite: 3 pass, 1 fail

Observation `ca846597-d6bd-4ad7-8151-7cf1424f44aa` is reproduced as a passing native stage8 hunk-on-whole-agent-ownership case.

Additional publication findings:

| Requirement | Evidence | Status |
|---|---|---|
| Explicit remote/branch push destination | git-push-recovery named destination test | Implemented and verified |
| Private index staged-diff reconciliation | git-index-staging equivalent creation/deletion/modification/partial cases | Implemented and verified |
| Temporary index, locking and complete entry modes | git-index-staging executable-mode, lock-failure and concurrent-index cases | Implemented and verified |
| Lock ownership race | Competing `index.lock` content remains unchanged after acquisition failure | Implemented and verified |
| Independent partial staging and conflict ambiguity | Exact HEAD/index/worktree/staged/unstaged regression cases | Implemented and verified |
| Interrupted ownership recovery | Existing evidence is insufficient for an actual interrupted-conversation acceptance claim | Unresolved |
| Approval repository identity | `request.absolute` capture and canonical repository store tests | Implemented and verified |
| Repeated native push lifecycle | 15-pass push-recovery suite including one-prompt repeated push | Implemented and verified |
| Newly named branch publication | 15-pass push-recovery suite including absent remote branch | Implemented and verified |
| Private index create/delete defect | Exact HEAD/index/worktree/staged and unstaged evidence | Implemented and verified |
