# P0: synchronous evidence-database execution stalls — findings and correction

Branch: `fix/evidence-eviction-stall`, from `origin/week51` at `e2a24f2a`. No release published.
Two's databases and worktree were not modified, migrated, vacuumed, reset or deleted; only read copies were taken.

## 1. The exact statement and every path that reaches it

The statement GDB recovered is the eviction candidate selection in
`ProjectEvidenceStore.evictForRoom`, `src/extension/todos/evidence-store.ts`. Its complete text was:

```sql
SELECT b.id, b.stored_bytes,
 (SELECT COUNT(*) AS n
 FROM evidence_favourites AS f
 JOIN evidence_outcomes AS o ON o.observation_id = f.observation_id
 WHERE o.project_id = b.project_id
 AND (o.stdout_blob_id = b.id OR o.stderr_blob_id = b.id OR o.terminal_blob_id = b.id OR o.payload_blob_id = b.id)) AS preferred
FROM evidence_blobs AS b
WHERE b.project_id = ? AND b.evicted_at IS NULL AND b.storage_kind = 'inline'
ORDER BY preferred, b.created_at, b.id LIMIT 1
```

Execution paths to it:

- `ProjectEvidenceStore.record` → `SqliteFile.write` → `recordInTransaction` → `storeMeasurement`, called once per
  captured stream → `projectRoom` → `evictForRoom` when the room is short.
- Reached from `TodoRepository`'s observation recording (`repository.ts`, `evidenceStore.recordInTransaction`) — the
  path ordinary tool results take, which is why a completed grep operation triggers it.
- Reached from `storeEvidenceWriter.settle` → `store.record`, used by `CommandEvidenceAdapter.finalize` and
  `recordRefusal` — the path every command execution takes.

So the statement runs on the ordinary tool-record path, once per recorded stream, and once per blob the eviction
pass frees. It is not a maintenance job: it is inline in the write.

## 2. Why it runs during ordinary activity

Two's project has no `evidence.storage` section, so the documented defaults apply: `maxProjectBytes = 64,000,000`,
`enabled = true`. Measured against the production database the project already holds **63,999,859** bytes, leaving
**141 bytes** of room. Any tool result larger than that therefore enters the eviction branch, and every recorded
result does. The stall is not occasional maintenance; it is on the hot path of every recorded tool result.

## 3. Frequency, complexity and query plan

Measured against a transactionally consistent copy of `/home/stark/source/moriarty-two/.moriarty/project.sqlite`
(342,163,456 bytes, committed WAL replayed):

| table | cardinality |
| --- | --- |
| `todo_tool_observations` | 20,549 |
| `evidence_outcomes` | 20,549 |
| `evidence_blobs` | 16,378 |
| non-evicted inline candidates | 15,866 |
| `evidence_favourites` | 0 |
| `evidence_chunks` | 19,263 |
| `evidence_lines` | 625,116 |

`EXPLAIN QUERY PLAN` of the statement as written:

```
SEARCH b USING INDEX sqlite_autoindex_evidence_blobs_2 (project_id=?)
CORRELATED SCALAR SUBQUERY 1
  SCAN o
  SEARCH f USING COVERING INDEX sqlite_autoindex_evidence_favourites_1 (observation_id=?)
USE TEMP B-TREE FOR ORDER BY
```

Three separate costs compound:

1. `ORDER BY preferred` sorts on a computed column, so the correlated subquery is evaluated for **every** candidate
   row before `LIMIT 1` can apply — 15,866 candidates, not one.
2. Each evaluation does `SCAN o` over all 20,549 outcomes: about 326 million row visits per selection, dominated by
   `memcmp` on 36-byte identifiers. This is exactly the profile Two exhibited (`sqlite3VdbeExec` 82.84% self,
   `memcmp` 31.99%, `memmove` 10.87%, `btreeParseCellPtr` 4.21%).
3. The eviction loop re-runs the whole selection once per freed blob, and each freed blob also runs
   `SELECT * FROM evidence_outcomes WHERE ? IN (...)`, another full scan (28.45 ms measured).

Measured duration of one selection: **44,689 ms**. A 20,000-byte result needs 19,859 bytes freed, which is **35
selections** — roughly 26 minutes of synchronous SQLite work inside the extension host, plus 35 owner scans.

Missing indexes: `evidence_outcomes` has no index on any of the four blob columns, so both the owner lookup and any
blob-to-record reference count are full table scans.

## 4. Is the work necessary at that point?

Eviction at write time is necessary. Deferring it to a background pass would let a write exceed the documented
project cap and would report retention the store cannot prove, so scheduling it off the synchronous path was
considered and rejected: it trades a retention guarantee for latency.

What was unnecessary was the *amount* of work and its repetition:

- a per-row count re-evaluated for every candidate row, when the project holds no favourites at all;
- the whole selection re-run for every blob the pass frees;
- a full outcome scan per freed blob;
- reading every candidate row when the pass needs a handful.

## 5. The correction

`evictForRoom` now reads what it needs and no more:

- **Preference counts once per pass.** One query joins the project's favourites to their outcomes and counts, in
  JavaScript, how many favourited records name each blob — counted once per record however many streams point at it.
  Cost is proportional to the favourites the project holds (4.36 ms with zero favourites at production scale).
- **Bounded candidate pages.** `EVICTION_CANDIDATES` seeks past the last candidate the pass has scanned
  (`created_at > ? OR (created_at = ? AND id > ?)`) and takes at most 64 rows, so SQLite answers from the existing
  `evidence_blobs_project` index instead of sorting and counting the whole project. Measured 0.44 ms for the first
  page and about 0.26 ms per further page.
- **Retention order preserved exactly.** Candidates are taken in age order; a candidate with a preference is set
  aside and reached only when the age-ordered candidates cannot cover the cap, then sorted by preference count and
  age. That is the same sequence `ORDER BY preferred, created_at, b.id` produced.
- **One read of the records that name the blobs**, built lazily and reused for every blob the pass frees, replacing
  a full scan per freed blob. A record still names a blob through its first stream in order, as before.

Nothing was weakened: no blob row is deleted, inline bytes are only emptied with `evicted_at` stamped, every
referencing record still gets an `eviction` gap event and `storage_complete = 0`, `despitePreference` is still
reported when the cap had to reach past a preference, and the favourite row itself survives. No schema change was
made; no v21 inventory, index count or `user_version` was touched.

## 6. Production reproduction and before/after

Copies were taken from Two's database with its committed WAL. The original was never opened for writing.

**Before** (statement as written, production data): one selection **44,689 ms**; 35 selections for a 20,000-byte
result; 35 owner scans at 28.45 ms each.

**After** (the real `ProjectEvidenceStore.record` against an equivalent production copy, default policy):

| round | duration | records evicted | held afterwards | reported retention |
| --- | --- | --- | --- | --- |
| 1 (cold) | 498.02 ms | 35 | 63,999,879 | complete |
| 2 | 47.82 ms | 16 | 63,979,180 | complete |
| 3 | 24.69 ms | 0 | 63,979,180 | complete |

The cap is still enforced and the eviction still happens; the same 35 records that the old statement would have
taken are taken, in the same order, in well under a second. A record that needs no room costs 24.69 ms.

**Equivalence at production scale:** the replaced statement's first selection returns `21b0bd48-6ee8-41ea-84d6-c941013a1597`;
the corrected candidate ordering returns the same identifier as its head, and agrees with the join formulation on its
first five candidates. A 500,000-byte pass produced the identical eviction sequence under both (339 candidates,
502,197 bytes freed).

## 7. Tests

Focused regression suite, `src/test/standalone/evidence-eviction.standalone.ts` (2 tests, exit code 0):

- a capped write takes the same records in the same order the replaced statement produced, across page bounds, with
  the preferred record reached last and reported as reached past;
- bytes shared by two records are accounted to both, and neither is silently dropped.

The reference is the replaced statement itself, executed against a checkpointed snapshot of the same state, so the
comparison is between two implementations of one rule rather than against a hand-written expectation.

Other suites, all exit code 0: `evidence-favourites` 14, `evidence-access` 19, `evidence-consolidation` 15,
`evidence-validity` 14, `evidence-query-tool` 6, `command-evidence` 20, `managed-command-evidence` 18,
`todos-sqlite` 47, `context-management-p0` 14.

Full standalone suite, with the correction: 1,983 passing, 9 failing, 9 skipped (2,001 executed), exit code 1.
Full standalone suite on the unmodified `origin/week51` source: **the same 1,983 passing and the same 9 failing**,
with an identical failure list. The nine failures are pre-existing and unrelated to evidence eviction:

- a folder's instructions outlast the output they came with when the context is short
- edit_file plans against the open buffer and hands the change to the sink
- create_file creates and replaces untracked and existing files inside the workspace
- a refused command records an attempt with executed false and no exit code
- what .gitignore and the team rules keep from the agent stay kept on both paths
- force is refused, and no destructive operation is offered by native git
- git tools respect workspace boundaries
- missing and forbidden documents return structured errors
- git keeps to the team's rules too: no diff, show or listing of a blocked path

`npx tsc -p . --noEmit` and `npx eslint` on the changed files are clean.

## 8. Follow-ups not taken here

- Indexes on the four `evidence_outcomes` blob columns would make any blob-to-record lookup indexed, but they change
  the frozen index inventory and need an additive schema step. The correction does not depend on them.
- `projectRoom` sums `stored_bytes` over the project on every write (about 14 ms measured at production scale). It is
  a full scan because no index covers the sum; it is not the stall, and maintaining a counter would risk drift
  against concurrent writers.