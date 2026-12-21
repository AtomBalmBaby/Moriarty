# Moriarty Mission 11.7 — Engine Configuration, Permanent Storage and Project Identity

**Mission:** the permanent configuration, storage and project identity infrastructure for a
native engine that operates independently of VS Code.
**Branch:** `feature/native-engine` (base: the Mission 11.6 accepted checkpoint).
**Status:** implemented, regression-covered, built and committed. A live-acceptance Bash
working-directory defect was investigated, corrected and regression-covered (§7). Remaining
work is operator acceptance.

This record lets a fresh chat resume the mission without re-deriving the architecture. Read
`docs/native-engine/Native_Coding_Conventions.md` for the governing conventions.

## 1. What the mission required

Establish the permanent configuration, storage and project identity infrastructure: the
default engine configuration at `~/.moriarty/engine/config.json` with command-line-over-file-
over-defaults precedence and actionable invalid-configuration rejection; the permanent engine
storage root `~/.moriarty/engine/` with `engine.db` beneath it and the preserved
`--engine-storage-root` override; projects as explicit, persistent engine-managed entities
with stable identifiers, canonical workspace roots and the project-local `.moriarty`
convention; persisted session-to-project associations; one authoritative workspace
resolution used by native filesystem and bootstrap Bash execution; a minimal operator
interface for projects; and focused regression coverage.

Explicitly out of scope: full managed Bash parity, the native evidence subsystem, native
source-editing tools, hierarchical tool-call conversion, project-aware remote capability
routing, additional specialized FlexTool widgets and unrelated legacy TypeScript repairs.

## 2. What is implemented (all committed)

### Engine configuration — `engine/src/engine_settings.h`, `engine/src/engine_settings.cpp`

The effective engine configuration is a precedence resolution over the **existing**
configuration infrastructure, not a competing system:

1. Explicit command-line arguments (`--engine-port`, `--engine-storage-root`,
   `--engine-config`, `--providers-config`).
2. The engine configuration file — explicitly named, or the permanent default
   `~/.moriarty/engine/config.json` when it exists.
3. The compiled defaults.

`resolveStartupConfiguration()` reads the file through `configuration::loadFile`, resolves the
listening address and port through the existing `transport` section
(`TcpTransportSettings::loadFromConfiguration`), the engine storage root through the existing
`database.storageRoot` key, the provider configuration location through `providers.config`,
the registered project seeds through the `projects` array, and validates
`tools.invocationPurpose`. The existing engine configuration options — including the tool
invocation purpose — continue to load through the published configuration store unchanged.

Invalid configuration is rejected with an actionable diagnostic and the engine exits with
failure: a named file that cannot be opened, a malformed document, a wrong-typed value, an
explicitly named missing file, or a project seed without a workspace. An absent default
configuration file is not a failure: the compiled defaults stand and the absence is stated.
Explicitly supplied values are never silently substituted with defaults.

### Permanent engine storage — `engine/src/production_startup.cpp`

The permanent engine storage root is `~/.moriarty/engine/`; the central engine database
`engine.db` resides beneath it through the existing scope resolution
(`resolveScopePath(storageRoot, "engine")`). The storage root is **not** the workspace root;
workspace roots belong to registered projects and are never inferred from the engine storage
directory. The `--engine-storage-root` override is preserved for development, testing and
isolated engine instances.

No automatic migration, deletion or overwriting of existing operator databases occurs. Manual
acceptance data under an earlier isolated root is retained by continuing to name that root
with `--engine-storage-root=` (see §6).

The effective locations are exposed through the existing diagnostics: the startup report
prints them, and every diagnostic record's engine identity carries `storageRoot` and
`configurationPath` when the startup established them (`engine/include/moriarty/engine/diagnostic.h`,
`engine/src/diagnostic.cpp`). The Engine diagnostics panel presents them when present.

### Project identity — `engine/include/moriarty/engine/project_registry.h`, `engine/src/project_registry.cpp`

Projects are explicit, persistent engine-managed entities:

- A stable project identifier derived deterministically from the **canonical** workspace root
  (FNV-1a over the canonicalized path, `project-<hex>`). Two separate Git worktrees have
  different canonical roots, so they are different projects even when they belong to the same
  repository. Identity never depends on the engine's working directory, listening port or any
  connected VS Code instance.
- A human-readable name.
- A canonical workspace root (`std::filesystem::weakly_canonical`; symlinks resolve).
- A project configuration location: `<workspace>/.moriarty/config.json`.
- A project database location: `<workspace>/.moriarty/project.sqlite`.

The registry is the single authority for project identity. Its persisted form is the existing
engine database through the existing per-scope database execution boundary: one additive
`projects` table (`CREATE TABLE IF NOT EXISTS`, versioned schema untouched). No second database
abstraction exists. Legacy project databases are never overwritten: the registry records the
project-local locations and leaves any existing file untouched.

`ProjectRegistrySubsystem` is an ordinary registered state machine: it observes the engine
scope's readiness locally, establishes the additive table, loads the persisted registrations,
registers the configuration-declared project seeds and observes their durable persistence,
then preloads the session-association table with a bounded retry while the session schema is
not yet established. Each subsystem owns its own lifecycle.

The native `projects` capability (`projects.list`, `projects.register`) is declared and served
through the existing universal capability contract. `projects.register` canonicalizes the
workspace, requires an existing directory, derives the identifier, admits the project into the
live collection and settles the correlated response from an independent execution once the
durable registration completes. Re-registering an already-registered workspace reports the
existing registration; nothing is duplicated or overwritten.

### Session association — `engine/src/session_capabilities.cpp`

Every newly created session may be explicitly associated with a registered project through
its persisted project scope — the existing `sessions.project_scope` column, committed with
the session. The association survives an engine restart and a browser reconnect, switching
between sessions restores the correct project, and multiple projects operate through the same
engine. A supplied `projectScope` that names no registered project is refused with an
actionable diagnostic; an association is never invented. Existing unassociated sessions
(project scope `default`) remain accessible without an invented association, and an existing
session is never silently reassigned to another project — no reassignment path exists.

The session capability feeds the workspace resolver from every `session.create`, `session.list`
and `session.get` it completes, so reconnecting a browser restores the associations without
any engine restart. `session.create`, `session.list` and `session.get` report
`projectId`, `projectName` and `workspaceRoot` when the association resolves; absence stays
absence.

### Workspace resolution — `WorkspaceResolver` (project_registry)

One authoritative mechanism obtains a session's workspace root from its project identity:
the resolver maps the session's persisted project scope through the registry to the project's
canonical workspace root. `InvocationRequest` gained a `sessionId` field provided by the
serving tool worker, so a capability knows which session an invocation originated from.

- Native filesystem: a workspace-relative path resolves against the originating session's
  project workspace when the association resolves; an absolute path is used exactly as
  supplied; `baseDirectory` remains the existing fallback for an invocation without a resolved
  association. The engine's process-wide working directory is never changed.
- Native bash: the command's working directory is the originating session's project workspace
  when the association resolves (the child `chdir`s before its exec — async-signal-safe); a
  workspace the operating system refuses ends the child with its own status. The engine's
  process-wide working directory is never changed. A command without a resolved association
  runs in the engine's working directory as before.

Existing authorization boundaries are preserved: no VS Code file-operation policy is
reproduced, and absolute paths remain distinguishable from project-relative paths.

### Minimal operator interface — `engine/web/`

- A **Projects** panel (`engine/web/js/widgets/projects.js`): lists the registered projects
  with their name, workspace root and identifier, and registers a project by its workspace
  path with an optional name.
- The **Sessions** panel offers a project selection when creating a session (registered
  projects only; creation is refused when nothing is selected or nothing is registered), and
  each session entry presents the project and workspace it is associated with, or states that
  no project is associated.
- The **Engine diagnostics** panel presents the effective storage root and configuration
  location when the records carry them.

No dashboard redesign and no unrelated widgets. The browser remains a view and controller;
local storage holds only interface preferences, never project identity.

### Configuration example — `~/.moriarty/engine/config.json`

```json
{
  "transport": { "address": "127.0.0.1", "port": 1701 },
  "database": { "storageRoot": "/home/user/.moriarty/engine" },
  "providers": { "config": "/home/user/.moriarty/moriarty-providers.json" },
  "projects": [
    { "name": "moriarty-two", "workspace": "/home/user/source/moriarty-two" },
    { "name": "moriarty-two-worktree", "workspace": "/home/user/source/moriarty-two-worktree" }
  ],
  "tools": { "invocationPurpose": true }
}
```

Every section is optional; an absent section states the documented default. The provider
configuration file at `~/.moriarty/moriarty-providers.json` continues to be supported
unchanged: it is read when it exists and no location is named otherwise.

## 3. Verification (actual results)

Build: `cmake --build engine/build` exits 0 with `-Werror`.

Focused regression coverage, `engine/tests/project_test.cpp` — eleven checks, each with its
own real exit code, every database, workspace and configuration in an isolated temporary
directory created by the test itself (the operator's real configuration and projects are
never touched):

1. `project-config-defaults` — startup using the default permanent configuration: absent
   default file reported as absence; compiled defaults stand (port 1701, loopback,
   `~/.moriarty/engine`, `~/.moriarty/moriarty-providers.json`).
2. `project-config-precedence` — configuration-file settings (port, storage root, provider
   location, project seeds) prevail over the compiled defaults; explicit command-line
   arguments prevail over the configuration file.
3. `project-config-invalid-rejection` — a malformed file, a wrong-typed value, an explicitly
   named missing file and a workspace-less project seed are each rejected with an actionable
   diagnostic naming what to correct.
4. `project-storage-isolation` — the explicit `--engine-storage-root` override is honored over
   the configured root; `engine.db` resides beneath the configured storage root.
5. `project-register-two-worktrees` — two distinct worktree directories receive distinct,
   deterministic project identifiers; both register durably; the worktree is distinguishable
   by its canonical workspace; the `.moriarty` project-local locations follow the convention.
6. `project-identity-persistence` — the project identity, name, canonical root and local
   locations persist across an engine restart (scope recreated over the same database).
7. `project-session-association-persistence` — the session-to-project association persists
   across an engine restart; the unassociated session remains accessible and unassociated;
   both sessions remain discoverable through the same engine.
8. `project-workspace-filesystem-both-projects` — workspace-relative writes from two sessions
   land in their own project workspaces; neither overwrites the other; an absolute path is
   used exactly as supplied.
9. `project-bash-working-directory` — a bootstrap Bash command executes in the originating
   session's project directory; the engine's process-wide working directory is never changed.
10. `project-no-cross-project-contamination` — alternating commands from two sessions in two
    projects each run in their own project directory; no contamination; the engine's working
    directory never changes.
11. `project-unassociated-session-access` — an unassociated session resolves to no workspace
    (the absence is reported, never invented); its relative path keeps the existing
    base-directory fallback; no workspace is inferred from the engine storage directory.

Browser-based operation without a connected VS Code instance:
`web-ws-projects-without-vscode` (`engine/tests/web_test.cpp`) — a real listening endpoint on
an isolated operating-system-assigned loopback port establishes the permanent storage under an
isolated temporary root; a WebSocket browser peer with no extension instance connected
registers a project by its workspace path and discovers it through the existing universal
capability contract.

Results on this tree:

- Engine build exit 0 (`-Werror`).
- Full native CTest: **253/253 passed, exit 0** (241 pre-existing entries unchanged in count
  and coverage, plus the eleven project checks and the browser check).
- Web tests (`npm run test:web`): **54/54 passed, exit 0**.

## 4. Known limitations

- The engine configuration is read at startup; there is no watching or automatic reload,
  consistent with the existing configuration infrastructure.
- Project databases (`<workspace>/.moriarty/project.sqlite`) are recorded as locations; their
  use belongs to later missions. No project database schema is introduced here.
- The association preload is bounded (4096 sessions, bounded retries); beyond that the
  association remains discoverable through the session capability's own observations.
- A non-loopback `transport.address` binds that address, but the browser handshake still
  validates loopback origins and hosts, so browser access remains loopback-restricted.
- Live-provider and live-agentic acceptance over a registered project is operator-level work.

## 5. Explicitly outside this mission (preserved as future work)

Full managed Bash feature parity, the native evidence subsystem, native source-editing tools,
hierarchical tool-call conversion, project-aware remote capability routing (Mission 11.8),
additional specialized FlexTool widgets, and unrelated legacy TypeScript repairs.

## 6. Exact manual acceptance instructions

```text
# Build the engine.
cmake -S engine -B engine/build
cmake --build engine/build

# Launch the production engine. The permanent locations are established automatically:
#   ~/.moriarty/engine/config.json   (read when it exists)
#   ~/.moriarty/engine/              (engine.db beneath it)
#   ~/.moriarty/moriarty-providers.json (read when it exists)
engine/build/moriarty-engine

# Observe the startup report: the effective engine configuration, engine storage root and
# provider configuration location are printed, and every diagnostic record carries them.

# Open the browser at http://localhost:1701 (no VS Code instance required):
#  1. In the Projects panel, register a project by its workspace path (optionally named).
#  2. Create a session selecting that project.
#  3. Observe the session entry presenting its project and workspace; the Engine diagnostics
#     panel presents the effective storage root and configuration location.
#  4. Submit a mission whose model creates a temporary file in the project workspace and
#     reads it back; verify the file lands in the project workspace, not the engine storage
#     directory, and the session record commits it.
#  5. Stop the engine with SIGINT or SIGTERM, restart it, and verify the project registration
#     and the session's project association are restored.

# Isolated development and testing (the override is preserved):
engine/build/moriarty-engine --engine-port=0 --engine-storage-root=<isolated-dir>

# Retaining existing manual-acceptance data: point --engine-storage-root at the earlier
# isolated root (for example the Mission 11.6 acceptance root). Nothing is migrated, deleted
# or overwritten; the existing databases are opened as they are.
```

## 7. Live acceptance defect fix — Bash working directory

Live acceptance uncovered a workspace resolution defect: in a session explicitly associated
with Moriarty Three, a native filesystem read of package.json correctly resolved to the
Moriarty Three workspace, but Bash `pwd` reported the Moriarty Two workspace, and subsequent
Git commands consequently inspected the wrong project.

### Investigation — the actual execution path and origin

The agent loop does not dispatch Bash through the capability registry.
`AgentLoop::dispatchNext()` special-cases every operation whose address begins with `bash.`
and submits it to the persistent `BashSessionWorker` (tool_workers.cpp), which ran each
command with `popen` inheriting the engine process's working directory. Mission 11.7's
workspace resolution had been wired only into `NativeBashCapability` — the separately
registered `BashExecutionWorker`, exercised by direct capability invocation — and not into
the path autonomous inference actually exercises.

The actual execution origin of the observed Bash commands was therefore the engine-native
`BashSessionWorker`'s child shell, running in the directory the engine was launched from — in
the live run, the Moriarty Two tree. No connected VS Code participant supplied the executed
Bash capability: the `bash.` dispatch short-circuits to the engine-native worker before the
registry, so Bash execution is engine-native regardless of any participant. The filesystem
read was served by the native filesystem capability through the tool worker, confirmed by its
correct resolution to Moriarty Three; whether a VS Code participant was merely connected is
not determinable from the engine side, but it did not supply the executed capabilities.

### Correction

`BashSessionWorker` now carries the session's resolved project workspace as its command's
working directory. `AgentLoop::ensureBashWorker()` resolves the session's workspace through
the `WorkspaceResolver` — passed from the native session capability — and hands it to the
worker; the worker's execution forks a child that `chdir`s to the workspace before its exec
(async-signal-safe), reads bounded output and reports the exit status truthfully. An empty
working directory — an unassociated session, or no established resolution — runs the command
in the engine's working directory exactly as before. The engine's process-wide working
directory is never changed. The full managed Bash rewrite and Mission 11.8's project-aware
remote capability routing remain untouched.

### Regression coverage

`agent-loop-bash-project-workspace` (engine/tests/agent_loop_test.cpp) runs the real
`AgentLoop` with two distinct project-associated sessions over one fixture engine, with the
engine launched from an unrelated working directory. Each session's scripted `bash_run` `pwd`
command executes in its own project's canonical workspace, the committed result carries that
workspace, there is no cross-project working-directory contamination, and the engine's
process-wide working directory never changes.

### Verification (actual)

- Engine build exit 0 (`-Werror`).
- Agent-loop suite: 20/20 passed, exit 0, including the new regression check.
- Full native CTest: 254/254 passed, exit 0.
- Web tests (`npm run test:web`): 54/54 passed, exit 0.

## 8. How to resume in a fresh chat

1. Confirm the branch: `git status` on `feature/native-engine`; the Mission 11.7 defect-fix
   commit is the head.
2. Rebuild and run the suite: `cmake -S engine -B engine/build && cmake --build engine/build -j4`
   then `ctest --test-dir engine/build` (expect 254/254), and `npm run test:web` (expect 54/54).
3. Read `docs/native-engine/Native_Coding_Conventions.md` and this record.
4. The remaining work is operator-level acceptance (§6) — not further implementation. Do not
   begin Mission 11.8 without authorization.

### Key files to know

- `engine/src/engine_settings.h` / `engine_settings.cpp` — the effective configuration resolution.
- `engine/include/moriarty/engine/project_registry.h` / `engine/src/project_registry.cpp` —
  project registry, workspace resolver, registry subsystem and the native projects capability.
- `engine/src/production_startup.cpp` — the production wiring of every subsystem.
- `engine/src/session_capabilities.cpp` — session association, validation and workspace reporting.
- `engine/src/native_capabilities.cpp` — workspace-relative filesystem resolution and bash working directory.
- `engine/src/tool_workers.cpp` / `engine/include/moriarty/engine/tool_workers.h` — the
  persistent Bash session worker carrying the session's resolved project working directory.
- `engine/src/agent_loop.cpp` — resolves the session workspace for the Bash session.
- `engine/tests/agent_loop_test.cpp` — `agent-loop-bash-project-workspace`.
- `engine/tests/project_test.cpp` — the eleven project checks.
- `engine/tests/web_test.cpp` — `web-ws-projects-without-vscode`.
- `engine/web/js/widgets/projects.js`, `sessions.js`, `diagnostics.js` — the operator interface.

### Git identity

Commits use `Moriarty <moriarty@vandebelt.org>` applied through environment variables for that
invocation only; do not modify persistent Git identity configuration. Do not force-push or
rewrite history.