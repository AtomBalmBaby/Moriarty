# Moriarty: Native Git Merge Operations

> **Document role:** Historical implementation and verification record. It describes merge
> behavior and measured evidence from the recorded baseline, not a public hierarchy naming
> proposal. Enduring Git merge requirements are in
> [Moriarty Git Integration Design](Moriarty_Git_Integration_Design.md), section 7.5.

**Branch:** `feature/hierarchical-git-merge` (from `week50` at `fa412ac5`)
**Scope:** The registered `git` namespace's merge operations, and sparse delivery of ordinary Git results
**Design reference:** `docs/Moriarty_Hierarchical_Design.md` (revision 3.0)

## 1. What was added

Three operations join the existing registered `git` namespace. No second Git tool, no competing public
identity, and no separate merge subsystem were introduced: the operations reuse the existing hierarchical
execution service, the existing operation-authorization lifecycle, the existing persistent approval store, and
the existing evidence and recovery machinery.

| Method | Purpose | Parameters |
|---|---|---|
| `git.merge()` | Merge a named branch into the checked-out branch | `branch`, `remoteBranch`, `repository`, `message`, `noFastForward`, `onlyFastForward` |
| `git.merge_continue()` | Complete a merge after its conflicts were settled; named paths settle natively | `repository`, `paths`, `message` |
| `git.merge_abort()` | End a merge git left in progress | `repository` |

Preferred invocation:

```javascript
git.merge({"branch":"feature/example"})
```

`git.merge`, `git.merge_continue` and `git.merge_abort` are discoverable through `git.query()`,
`git.grep()` and `git.man()`, and the merge result type `git_merge` is registered so those operations are
applicable to an actual returned result.

## 2. The parameter vocabulary

`branch` keeps its registered meaning everywhere: a **local branch name**. A remote-tracking reference is a
different concept, so it is registered once centrally as **`remoteBranch`** — "the remote and the branch it
holds, such as `origin/feature/example`" — rather than widening `branch` to cover both. `git.merge()` names
exactly one of the two; naming both is refused as `git_argument_conflict`. This preserves rule H1: one concept,
one canonical name and meaning everywhere.

`noFastForward` and `onlyFastForward` are registered as two distinct concepts, not aliases: one always makes a
merge commit, the other refuses one unless a fast-forward is possible. Asking for both in one call is refused
before anything runs.

## 3. Merge outcomes

A merge reports one of six outcomes, read from the state git left rather than from its exit code:

| Outcome | Meaning |
|---|---|
| `fast_forward` | HEAD advanced to the source commit; no merge commit was made |
| `merge_commit` | A merge commit was made, carrying both parents |
| `already_up_to_date` | Nothing moved |
| `conflict` | The merge is in progress with paths unsettled |
| `completed` | A merge git left in progress was finished |
| `aborted` | A merge git left in progress was ended |

`mergeCommit` names the merge commit **only** where it exists — more than one parent. A fast-forward advanced
HEAD to the source commit and made no merge commit, so the field is absent rather than filled with the source
commit.

The reading names source and destination branches, the HEAD it held before and holds now, whether a merge is
still in progress, the unsettled paths with git's own conflict classification, and the continuation operations
while one is in progress.

## 4. A conflict is an outcome, not a failure

A conflict is a legitimate Git execution result. It is delivered as `ok: true` with `succeeded: false` and
`outcome: "conflict"`, so:

- it is never classified as a malformed invocation or an invalid argument;
- argument-repair machinery is never offered for it;
- a chain may continue over it, because the receiver is a real result.

Conflict kinds come from git's own porcelain codes for an unresolved merge (`UU`, `AA`, `DD`, `AU`, `UA`,
`DU`, `UD`), mapped to `content`, `deleted-by-both`, `added-by-them`, `added-by-us`, `deleted-by-them` and
`deleted-by-us`. The classification is git's, not one worked out here.

Completion and abort are native operations with consistent naming and discovery:

- `git.merge_continue()` runs git's own completion of the merge, recording the stated message when the call
  states one. While a path is still unsettled it refuses as `git_merge_unresolved` and commits nothing.
- The `paths` a continuation names are its explicit selection of unsettled conflict paths: each named path is
  marked resolved natively in the index git itself left conflicted, and only those paths are touched - no shell
  `git add` is needed to finish the merge. `git.merge_continue({"paths":["src/example.ts"],"message":"merge
  settled"})` settles the named path and completes. A name the merge did not leave unsettled is refused as
  `git_merge_resolution_not_selected` before anything runs.
- `git.merge_abort()` ends the merge and restores the state the repository held before it. With no merge in
  progress it refuses as `git_merge_not_in_progress`.

## 5. Unrelated working-tree work is preserved

Nothing here stashes, discards, overwrites or resets unrelated work:

- Before a merge, the paths the merge would rewrite are compared against the uncommitted paths. An overlap is
  refused as `git_merge_worktree_overlap` **before anything runs**, and the recovery says the work is not
  discarded.
- A merge over unrelated uncommitted work proceeds and leaves that work untouched and unstaged.
- An abort restores the pre-merge state and leaves unrelated uncommitted work in place.

## 6. Authorization and attribution

Merge authorization reuses the existing lifecycle exactly. Three typed requests join the same vocabulary and
the same matching rules:

```typescript
GitMergeRequest        { kind: "merge";          absolute; branch }
GitMergeContinueRequest { kind: "merge_continue"; absolute }
GitMergeAbortRequest   { kind: "merge_abort";     absolute }
```

A merge is keyed by the branch it names; a continuation and an abort name no branch of their own, so their
request names the repository they act on and nothing else is guessed. A merge is never matched against a commit
request, and a grant issued for one request covers no other.

Permission follows the existing workflow presets and task restrictions through the same commit capability:

- a task restriction above the preset refuses as `git_task_restriction`;
- a preset that does not allow a commit refuses as `git_workflow_denied`;
- a preset that needs an approval asks through the existing `approve` callback, per request.

`GIT_APPROVAL_KINDS` is now one authoritative list in `chat/git-approval-store.ts`, so the store and the
production whitelist cannot drift apart as operations are added. Persistent approvals are therefore reused for
merge operations through the existing store, with no new approval mechanism and no extra prompt.

Attribution keeps git's own authorship and ancestry: a merge commit is authored by the configured identity and
carries the original parents. Paths that arrived from another branch keep the commits that introduced them — they
are not re-attributed, and they are never reported as unexplained modifications merely because they originated
in another branch.

## 7. Sparse delivery, with the whole reading retained

The defect from the runtime acceptance session: a successful `git.prepare_commit()` delivered roughly 300 index
entries, each with its own authorization basis. That came from the hierarchical expression route, which delivered
the whole reading; the typed compatibility route was already sparse.

The correction is at the common boundary in `src/extension/git/v2.ts`. Named fields stay as retained evidence
rather than being delivered:

| Result | Retained, not delivered |
|---|---|
| `git_commit_prepared` | `entries`, `basis` |
| `git_commit` | `intendedFiles`, `committedFiles`, `basis` |
| `git_push` | `basis` |

Every other field keeps the shape it always had, so a consumer reads the same result it did before — only the
inventories and the diagnostic basis are withheld. Nothing is discarded: the whole reading is kept as the
observation's raw output, which the existing recorder retains, so the index inventory, the authorization basis
and the intended file lists remain retrievable through the established evidence mechanisms.

What an ordinary preparation now delivers: the operation id, the prepared scope, the preparation outcome, the
approval state where relevant, and any actual omissions or discrepancies.

## 8. Error classification

New refusal codes, classified so the meaning survives:

| Code | Shared class | Repairable? |
|---|---|---|
| `git_merge_not_authorized` | `permission_denied` | no |
| `git_merge_branch_not_found`, `git_merge_no_branch` | `invalid_argument_type` | yes — the model can re-type the name |
| `git_merge_resolution_not_selected` | `invalid_argument_type` | yes — the model can re-type the names |
| `git_merge_in_progress`, `git_merge_not_in_progress`, `git_merge_unresolved`, `git_merge_worktree_overlap`, `git_merge_failed` | their own code | no |

`git/v2.ts` now reads its refusal mapping from `hierarchical-service` — its own implementation's codes — rather
than from the legacy service, whose mapping does not know the merge conditions. Reading the wrong mapping
reported a merge authorization refusal as `application_failed`.

A merge that git refused outright reports `git_merge_failed` with `executed: true`; a refusal that ran nothing
reports `executed: false`. States git left behind are never treated as argument faults.

## 9. Verification

Focused suite `src/test/standalone/git-merge.standalone.ts` — 19 cases, all run through the real tool
dispatcher on scratch repositories under `/tmp` with their own project home and local bare remotes only. No
development database, provider fixture or credential is touched. Every case reads the result back from git's own
state rather than from what the tool said it did.

Covered: fast-forward; explicit no-fast-forward with two parents; already-up-to-date; fast-forward-only refusal;
both policies at once; conflict detection and reporting; unsettled continuation refusal then completion with two
parents; native settlement of named unsettled paths without shell staging, and refusal of a name the merge did not leave unsettled; abort restoring the pre-merge state; continuation and abort with no merge in progress; preservation of
unrelated working-tree work; refusal where the merge would rewrite uncommitted work; authorization refusal
classified as a permission refusal with no repair machinery; native push with the remote ref corroborated by
`ls-remote`; both spellings naming the same request; a branch the repository does not hold; a merge already in
progress; and concise preparation with the whole reading retained.

Gates run on this revision: `build-tests`, `lint`, the focused suites and the full standalone suite.

## 10. Runtime acceptance

Performed through the native tool channel on the installed build, independently corroborated with git and
`ls-remote`. See the acceptance notes recorded against the conversation's TODO list. Simulation-verified harness
results are reported separately from runtime observations.