# Moriarty Hierarchical Git Implementation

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
| `git.query()` | `pattern?` | hierarchical discovery |
| `git.grep()` | `pattern` | hierarchical discovery |
| `git.man()` | `address?` | hierarchical manual |

Examples:

```javascript
git.status()
git.inspect({"paths":["src/a.ts"]})
git.prepare_commit({"paths":["src/a.ts","src/b.ts"],"message":"Update files"})
git.commit({"operationId":"operation-id"})
git.grep("commit")
git.man()
```

## Parameter contracts

- `path`/`paths`: repository-relative paths. `paths` is always an array of strings and never implies the whole tree.
- `pattern`: a case-insensitive contract-search or result-search expression.
- `operationId`: identifier from `prepare_commit`; it is not a permission token.
- `repository`: repository name or path where explicitly applicable.
- `message`, `branch`, `remote`, and `commitSha`: native JSON strings.
- `args`: structured string array for legacy-compatible read-only subcommands only.

Unknown fields are not silently discarded. Mutations require registered methods and independent authorization.

## Universal operations

At the Git namespace, `query` discovers contracts, `grep` searches names/manual text, and `man` returns the registered contract manual. `.grep()` may follow a result chain when the result exposes searchable text. Method descriptor inspection never executes the method.

## JSON and sparse results

All deliveries use native JSON objects and arrays. Successful commits return the committed SHA and actual committed file inventory, not unrelated index entries. Prepared commits return only the selected files and transaction reference needed for follow-up. Raw observations remain retained for evidence and retrieval.

## Commit reliability

The V2 implementation:

- accepts structured string arrays as read-only command arguments;
- rejects unauthorized subcommands rather than converting arrays into shell text;
- removes stale `MERGE_HEAD`, `MERGE_MSG`, and `MERGE_MODE` state after a successful merge commit;
- reports the commit inventory returned and verified by the transaction instead of falsely marking successful files as omitted;
- preserves the original implementation and behavior when the setting is disabled.

## Evidence and attribution

Rule 0 is evaluated before secondary ownership: if the disk content hash matches a recorded successful Moriarty post-mutation hash, attribution to Moriarty is established regardless of host, session, operation or host-liveness changes. Missing or mismatched hashes require further evidence analysis and never establish external ownership.

Historical edit records are retained. Obsolete ownership claims are reconciled from disk/editor evidence; live operation identity is kept separate from host liveness and historical evidence retention.
