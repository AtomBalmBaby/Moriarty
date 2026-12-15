# Moriarty Native Git Tool Reliability Audit

> **Document role:** Historical audit record. It preserves observed defects and their recorded
> baseline. Applicable Git requirements are owned by
> [Moriarty Git Integration Design](Moriarty_Git_Integration_Design.md); this audit does not
> override that design or the framework reference.

## Original observed defect

`git remote -v` was rejected by `readOnlyGitArgs` because `remote` was not in `READ_ONLY_GIT`. The refusal said the tool only read a short allowlist and directed the model to `run_command`. The command was read-only and should have been executed directly.

## Historical evidence

The available local project database had 68 recorded Git tool observations at audit time, including no normalized observation that named `remote`. Therefore the original `git remote -v` refusal is established by the assignment and a reproduced regression test, not by a restored database record. No authentic raw provider fragment or model identity was reconstructed.

## Architecture

- `src/extension/tools/helpers.ts` splits and classifies legacy `args` commands.
- `src/extension/tools/more.ts` registers native `git` and dispatches legacy/text arguments and typed operations.
- `src/extension/git/service.ts` executes repository reads and typed mutation/recovery operations, pins Git output behavior and preserves evidence/transaction behavior.
- `src/extension/tools/operation-authorization.ts` maps Git typed operations to existing approval requirements.
- `src/extension/git/policy.ts` retains user-configured workflow and task restrictions.

The legacy `args` route is centralized enough to expand without a second parser.

## Before and after

Before: read-only subcommands were `status`, `diff`, `log`, `show`, `blame`, `branch`, `shortlog`, `ls-files`, and `rev-parse`. `branch` was effectively restricted to listing by a positional-option regex.

After: the read-only set includes remote, tag, describe, for-each-ref, show-ref, rev-list, merge-base, reflog, ls-tree, cat-file, check-ignore, check-attr, diff-tree, diff-index, diff-files, symbolic-ref, config, worktree, stash, submodule, count-objects, name-rev, show-branch, grep, notes and ls-remote.

Mixed-purpose subcommands are classified narrowly:

- `remote`: read forms remain read-only; add/remove/rename/set-url/set-head/prune/update are rejected.
- `branch`: listing/options remain read-only; delete/move/copy/upstream/reflog/edit options are refused or directed to typed branch tools.
- `tag`: listing/format/filter forms remain read-only; annotated, signed, delete and force forms are refused.
- `config`: read/list/get forms remain read-only; add/unset/rename/remove/replace forms are refused.
- `stash`: list/show remain read-only; mutation actions remain refused.
- `worktree`: list remains read-only; add/remove/move/lock/unlock/prune remain refused.
- `submodule`: status remains read-only; mutations and foreach remain refused.
- `reflog`: show/list remain read-only; expire/delete remain refused.
- `notes`: list/show remain read-only; mutation actions remain refused.
- `symbolic-ref`: read remains read-only; delete remains refused.

Ordinary formatting, pathspec and revision arguments remain literal arguments passed to Git. Global options before the subcommand are preserved. Unsafe external-program/output/path options remain restricted.

## Removed restrictions

- `remote`, including `remote -v`, `remote get-url`, `remote show -n` and ordinary listing variants.
- Listing and filtering forms for `tag`, `branch`, `for-each-ref`, `show-ref`, `ls-tree`, `config` and related read-only families.
- Formatting options that do not execute external programs or write files.

## Retained restrictions

External diff/textconv execution, file output, no-index outside-repository comparisons, ignored-file and external-file reads remain restricted because they can execute programs or escape workspace scope.

Git mutations use existing typed Git operations and existing approval/transaction behavior. Shell `run_command` remains separate and does not gain duplicate native Git authorization.

## Verification record

Fresh standalone runs:

- `git-tool-dispatch`: 26 pass
- `git-baseline`: 14 pass
- `git-config`: 16 pass
- `git-transaction`: 29 pass
- `git-push-recovery`: 12 pass
- `git-attribution`: 9 pass
- `git-approval-attribution`: 6 pass
- `git-index-staging`: 14 pass
- `git-stage8`: 22 pass, 14 fail
- `git-ssh-auth`: 4 pass
- `more-tools`: 17 pass

The git-stage8 suite reproduced 21 pass and 14 fail on published week49 and 22 pass and 14 fail after the hunk ownership correction. The extra passing case is the explicit hunk on whole-file agent ownership scenario. The remaining 14 failures are pre-existing transaction/attribution-stage failures observed at both revisions.

Fresh VS Git suite: 3 pass, 1 fail. The failure is the extension-host attribution scenario that requires a host fact, not read-only Git command coverage.

Observation `ca846597-d6bd-4ad7-8151-7cf1424f44aa` is now corrected: whole-file agent ownership plus an explicit patch does not require hunk-level evidence, while the patch itself is checked against the real diff and mixed/unknown ownership remains protected.

## Remaining capability gaps

- Native mutations for remote, tag, stash, worktree and submodule are not added in this assignment.
- Network characteristics remain governed by existing process/environment policy.
- `git config --get-regexp` and similarly standard read forms are accepted through the broad config classifier where syntax is otherwise ordinary.
- Aliases are handled by Git only if the subcommand is recognized; unknown alias names are not selectively allowlisted.

## Verification record

Fresh standalone runs:

- git-tool-dispatch: 26 pass
- git-baseline: 14 pass
- git-config: 16 pass
- git-transaction: 29 pass
- git-push-recovery: 12 pass
- git-attribution: 9 pass
- git-approval-attribution: 6 pass
- git-index-staging: 14 pass
- git-stage8: 22 pass, 14 fail after ownership hunk fix
- git-ssh-auth: 4 pass
- more-tools: 17 pass

The git-stage8 suite was also run on detached week49 baseline `68daae7dce94424894c0f11b5215f6389f1bdd0e`; it reproduced 21 pass and 14 fail. This records the failures as pre-existing in the published baseline, not as regressions from read-only Git expansion.

VS Git suite: 3 pass, 1 fail. The remaining failure is an extension-host host-fact/attribution scenario, not a read-only Git command failure.

## Publication defect follow-up

- Named push destinations: `git push` now permits an explicitly named configured remote and branch instead of requiring only the project config's one destination. A missing remote branch is published as a newly created branch; force is never sent.
- Interrupted ownership recovery: the existing approval-attribution and git-stage evidence remains 6/6 approval-attribution and the staged/hunk suites retain recovery behavior. The Stage 8 suite has 22 pass/14 fail on current and week49 baseline for unrelated transaction scenarios.
- Private index: successful commit reconciliation updates only the committed selected paths and preserves unrelated staged content and genuine uncommitted changes. It does not require byte-for-byte real-index preservation across HEAD.
- Whole-file agent ownership: explicit hunk patches are allowed when the host proves the file whole as agent-owned and the patch is validated against the real diff. Mixed/unknown/human ownership still requires hunk/explicit authorship as appropriate.
- New branches: an authorized non-force push now sends when the remote branch name is absent. Git creates that configured/destination branch instead of refusing solely because `ls-remote` returned no existing ref.
- Private-index mixed create/delete: a commit of a newly created file is verified against HEAD, real-index entries, staged diff, unstaged diff and working-tree contents while an unrelated staged deletion remains staged.
- Private-index reconciliation: reconciliation uses a temporary copy of the operator's original index, complete mode/blob tree and index entries, checked Git operations, and an `index.lock` publish. Concurrent live-index modification and reconciliation failures leave the live index untouched or report unresolved explicitly.
- Index lock ownership: reconciliation removes `index.lock` only after this operation acquired it exclusively. An acquisition race or pre-existing lock leaves competing lock content intact.
- Partial staging: reconciliation compares staged, committed and working complete entries relative to the new HEAD. Independent staged and committed changes preserve the operator index; genuinely conflicting staged/committed/working states retain the operator index and report unresolved.
- Interrupted ownership: commit/preparation ownership facts are durable in `git_change_ownership`, but the independent review requires an actual interrupted-conversation scenario through native recovery before this finding can be marked resolved. It is therefore not currently accepted as resolved solely from store or stage evidence.

## Approval lifecycle

Git approval recording now uses the repository identity captured in the original typed
approval request. It does not derive a repository again from `workspaceRoot()` when
the webview answers. This matters for nested repositories and multi-root workspaces:
the grant and lookup are both keyed by `request.absolute`, canonically resolved for
disk identity.

Session grants are keyed by conversation/session ID and canonical repository and
remain effective across ordinary turns and automatic continuation rounds. Reopening
the same conversation restores the session grant; switching to a different
conversation does not receive it. Project grants are independently keyed by project
home and canonical repository and require the explicit project-lifetime answer.

The native push approval regression exercises the push service, approval store and
actual local bare remote dispatch. The first matching push invokes the approval
callback and records "Always allow this session"; the second matching push executes
without another prompt.

Git push/commit/prepare/create/switch approvals are keyed by repository and operation kind, not tool-call ID, generation ID or remote/branch text. Allow once remains one call. Always for session remains in memory for the conversation host; Always for project persists under the project home. The existing file/destructive stores remain separate.

The approval action row wraps on narrow sidebars and keeps button labels on one line.

## Approval lifecycle correction

Git push/commit/prepare/create/switch approvals now use a typed `GitApprovalStore` keyed by repository and operation kind, independent of tool-call ID, generation ID or destination details. Allow once remains call-local. Always for session covers matching operations for the conversation; Always for project persists for that project home.

The approval action row wraps at narrow widths and keeps button labels on one line. Other native tools continue to use their existing access/destructive stores.

## Publication defect follow-up

- Named remote/branch push: passed in a local-bare-regression test.
- Private index staged-diff reconciliation: creation, modification, deletion, rename and partial staging are covered by git-index-staging.
- Interrupted/repeated ownership: existing approval-attribution suite passed 6/6.
- Agent-owned whole-file explicit hunk: passed as a 118? no; stage8 suite gained one passing case and is now 22 pass/14 fail.
- VS Git suite: 3 pass, 1 fail. The fail remains the extension-host host-fact attribution scenario.

Fresh approval regressions: Git approval store and layout 2/2 pass. Existing push recovery 12/12 and Git dispatch 26/26 pass.

## Agent-owned whole-file hunk selection

Observation `ca846597-d6bd-4ad7-8151-7cf1424f44aa` was a native `prepare_commit` call with an explicit file path and patch. The file was host-proved agent-owned at whole-file granularity but had no hunk records, and the old `splitFor` path incorrectly refused `git_hunk_selection_required`.

Correct precedence:

- Explicit hunk evidence remains the exact split mechanism.
- Agent-owned whole-file evidence is sufficient for a whole-file commit and for an explicitly supplied patch if the patch applies and adds exactly what the real diff contains.
- Mixed or unknown ownership still requires hunk or explicit authorship resolution.
- Human-owned whole-file evidence is not treated as agent-owned.
- Approval decisions remain permission facts, not authorship facts.

This correction is narrow and preserves hunk mismatch, mixed ownership and explicit authorship protections.
