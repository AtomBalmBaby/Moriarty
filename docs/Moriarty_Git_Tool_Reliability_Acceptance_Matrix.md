# Moriarty Native Git Tool Reliability Acceptance Matrix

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

VS Git suite: 3 pass, 1 fail. The failing case concerns a missing host fact and attribution, not native read-only Git command coverage.

The git-stage8 suite was reproduced on detached published week49 `68daae7dce94424894c0f11b5215f6389f1bdd0e` with the same 21 pass / 14 fail pattern, establishing that it is a pre-existing baseline limitation rather than a regression from this branch.

Fresh post-correction counts:

- git-stage8: 22 pass, 14 fail
- git-tool-dispatch: 26 pass
- git-attribution: 9 pass
- git-ssh-auth: 4 pass
- more-tools: 17 pass
- VS Git suite: 3 pass, 1 fail

Observation `ca846597-d6bd-4ad7-8151-7cf1424f44aa` is reproduced as a passing native stage8 hunk-on-whole-agent-ownership case.
