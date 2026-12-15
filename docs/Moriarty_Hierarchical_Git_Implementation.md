# Moriarty Hierarchical Git Implementation

> **Document role:** Historical implementation record. It describes the recorded baseline and
> implementation, not a current public-interface specification. Current normative authority:
> [Moriarty Hierarchical Design](Moriarty_Hierarchical_Design.md) and
> [Moriarty Git Integration Design](Moriarty_Git_Integration_Design.md).

## Configuration

The opt-in setting is `moriarty.hierarchicalToolsEnabled`.

- Type: boolean
- Default: `false`
- Scope: machine

When disabled, Moriarty exposes the original Git implementation under the existing `git` interface. When enabled, Moriarty exposes the registered hierarchical Git implementation under the same public `git` identity. No `git_v2` or implementation-version identity is model-visible.

## Registered hierarchy

Root namespace: `git`

| Method | Parameters | Result |
|---|---|---|
| `git.status()` | `repository?` | `git_status` |
| `git.inspect()` | `paths?` | `git_inspect` |
| `git.prepare_commit()` | `paths`, `message?` | `git_commit_prepared` |
| `git.commit()` | `operationId` | `git_commit` |
| `git.push()` | `operationId?`, `remote?`, `branch?`, `commitSha?` | `git_push` |
| `git.create_branch()` | `branch` | `git_branch_created` |
| `git.switch_branch()` | `branch` | `git_branch_switched` |
| repository data `grep` | `regex` or `literal` as established in the common vocabulary | resource search result |
| `git.man()` | `address?` | hierarchical manual |

Examples:

```javascript
git.status()
git.inspect({"paths":["src/a.ts"]})
git.prepare_commit({"paths":["src/a.ts","src/b.ts"],"message":"Update files"})
git.commit({"operationId":"operation-id"})
git.man()
```

## Parameter contracts

- Universal vocabulary (design §6, registered centrally in `src/extension/hierarchical/vocabulary.ts`): `path` denotes a directory; `name` denotes the leaf name; `pathname` is the distinct canonical contract for a full pathname; `paths` is the canonical collection of pathnames, always a native JSON array of strings and never an encoded or positional representation; `pattern` denotes a search expression with explicit matching modes. No Git-specific reinterpretation of these universal concepts exists, and alias spellings are not advertised.
- `operationId`: identifier from `prepare_commit`; it is not a permission token.
- `repository`: repository name or path where explicitly applicable.
- `message`, `branch`, `remote`, and `commitSha`: native JSON strings.
- `args`: structured string array for legacy-compatible read-only subcommands only.

Unknown fields are not silently discarded. Mutations require registered methods and independent authorization.

## Universal operations

Discovery is exclusively provided by `man()`. Repository-owned text uses resource-addressed
`grep()` only and never searches manuals or hierarchy names. The exact repository resource
addresses and search parameter schema are migration decisions owned by the Git implementation
plan and the common framework vocabulary, not established by this historical record.

## JSON and sparse results

All deliveries use native JSON objects and arrays. Successful commits return the committed SHA and actual committed file inventory, not unrelated index entries. Prepared commits return only the selected files and transaction reference needed for follow-up. Raw observations remain retained for evidence and retrieval.

## Commit reliability

The hierarchical implementation (`src/extension/git/hierarchical-service.ts`, isolated from the original `src/extension/git/service.ts`):

- accepts structured string arrays as read-only command arguments;
- rejects unauthorized subcommands rather than converting arrays into shell text;
- removes stale `MERGE_HEAD`, `MERGE_MSG`, and `MERGE_MODE` state after a successful merge commit;
- reports the commit inventory returned and verified by the transaction instead of falsely marking successful files as omitted;
- preserves the original implementation and behavior when the setting is disabled: the original `src/extension/git/service.ts` is restored to its pre-hierarchical behaviour, and changes to the hierarchical implementation cannot alter original Git behaviour when the setting is disabled;
- reconciles obsolete commit-intent claims internally from host evidence (Rule 0 and terminal states) instead of leaving authorized Moriarty work unable to commit indefinitely;
- protects genuinely concurrent claims: a claim that committed, is running, or belongs to a live conversation is never reconciled;
- preserves historical records: reconciliation names its basis and never deletes a record, replays a mutation, or requires replacement transactions.

## Evidence and attribution

Rule 0 is evaluated before secondary ownership: if the disk content hash matches a recorded successful Moriarty post-mutation hash, attribution to Moriarty is established regardless of host, session, operation or host-liveness changes. Missing or mismatched hashes require further evidence analysis and never establish external ownership.

Historical edit records are retained. Obsolete ownership claims are reconciled from disk/editor evidence; live operation identity is kept separate from host liveness and historical evidence retention.
Obsolete commit-intent claims are reconciled internally from Rule 0 and terminal-state evidence (`src/extension/git/intent-reconciliation.ts`); genuinely concurrent claims remain protected, and records are preserved as history rather than deleted.
