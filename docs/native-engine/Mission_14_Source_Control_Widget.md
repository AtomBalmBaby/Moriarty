# Mission 14 - Native Source Control widget

## Implementation

The native engine dashboard includes a read-only Source Control panel for the selected session.

- Session project association is resolved by `WorkspaceResolver`; repository identity is never inferred from the launch directory or an IDE participant.
- `git.status` runs Git from the authoritative project workspace and uses `git status --porcelain=v1 -z --branch`, `git rev-parse --show-toplevel`, and `git rev-parse --short=7 HEAD`.
- The result separates staged and unstaged entries and reports branch, detached HEAD, abbreviated HEAD, changed count, project name, repository root, worktree root, clean state, and compact file metadata.
- `GitChangeWatcher` observes registered project worktrees at a 5000-entry bounded snapshot cadence and broadcasts coalesced `git.changed` notifications. It does not create Git processes.
- The browser panel follows session selection and browser reconnection, subscribes to `git.changed`, and provides manual refresh. It has no browser polling.

## Verification

Run:

- `cmake --build engine/build`
- `ctest --test-dir engine/build --output-on-failure`
- `npm run test:web`

The implementation was rebuilt and both native and web suites were exercised. The final native suite exit count is recorded after the last build/run.

## Limitations

- The watcher is snapshot-based rather than OS filesystem-event based, so notification latency is bounded by its state-machine cadence.
- The watcher snapshot excludes `.moriarty` and `.git` metadata internals and is capped at 5000 visited entries.
- Notification delivery remains bounded and may coalesce or drop indications under pressure; the next reconnection or manual refresh reconciles authoritative Git state.
- No staged/unstaged mutation, diff, branch graph, commit, push, pull, merge, or file editing UI is included.
