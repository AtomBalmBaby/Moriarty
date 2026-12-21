# Moriarty Mission 11.7 — Handoff

**Mission:** Engine configuration, permanent storage and project identity.
**Branch:** `feature/native-engine` (base: the Mission 11.6 accepted checkpoint).
**Status:** implemented and verified at the engine, protocol and browser level; committed. A
live-acceptance Bash working-directory defect was corrected and regression-covered (§3).
Remaining work is operator-level live acceptance.

This handoff lets a fresh chat resume Mission 11.7 without re-deriving the architecture. Read
`docs/native-engine/Mission_11.7_Engine_Configuration_Storage_Project_Identity.md` for the full
implementation record and `docs/native-engine/Native_Coding_Conventions.md` for the governing
conventions.

## 1. What the mission established

- **Engine configuration:** the effective configuration at startup is resolved with
  explicit command-line arguments > the engine configuration file (`~/.moriarty/engine/config.json`
  when it exists) > compiled defaults, through the existing configuration infrastructure
  (`engine/src/engine_settings.{h,cpp}`). Invalid configuration is rejected with an actionable
  diagnostic; explicitly supplied values are never silently substituted. The existing
  provider configuration at `~/.moriarty/moriarty-providers.json` continues to be supported.
- **Permanent storage:** the engine storage root defaults to `~/.moriarty/engine/`; `engine.db`
  resides beneath it. `--engine-storage-root` is preserved for isolated development and
  testing. Nothing migrates, deletes or overwrites existing operator databases. The effective
  locations are exposed through the startup report and every diagnostic record's engine
  identity (`storageRoot`, `configurationPath`).
- **Project identity:** projects are persistent engine-managed entities registered through the
  new native `projects` capability (`projects.list`, `projects.register`). Each has a stable
  identifier derived from its canonical workspace root, a name, the canonical root, and the
  project-local `.moriarty/config.json` and `.moriarty/project.sqlite` locations. Separate
  worktrees are distinguishable. Persistence is one additive `projects` table in the engine
  database on the existing execution boundary (`engine/src/project_registry.cpp`).
- **Session association:** new sessions associate with a registered project through the
  existing persisted `project_scope`; the association survives restarts and reconnects.
  Unassociated sessions remain accessible; existing sessions are never reassigned.
- **Workspace resolution:** `WorkspaceResolver` is the one authoritative mechanism; native
  filesystem and bootstrap Bash execution resolve through the originating session's project
  association (`InvocationRequest.sessionId`, provided by the tool worker). Absolute paths
  remain exactly as supplied; the engine's working directory is never changed.
- **Operator interface:** a Projects panel (view/register), a project selection when creating
  a session, per-session project and workspace presentation, and effective storage/config
  locations in the Engine diagnostics panel.

## 2. Verification results (actual)

- Engine build exit 0 with `-Werror`.
- Full native CTest: **254/254 passed, exit 0** (241 pre-existing entries unchanged, plus
  eleven `engine_project_test` checks, `web-ws-projects-without-vscode` and
  `agent-loop-bash-project-workspace`).
- Web tests (`npm run test:web`): **54/54 passed, exit 0**.
- All Mission 11.7 tests use isolated temporary directories and databases; the operator's
  real configuration, projects and databases are never touched.

## 3. Live-acceptance defect fix — Bash working directory

Live acceptance uncovered a workspace-resolution defect: in a session associated with
Moriarty Three, a filesystem read resolved correctly, but Bash `pwd` reported the Moriarty
Two workspace. Investigation established the actual execution origin: the agent loop
dispatches every `bash.` operation to the persistent `BashSessionWorker` (engine-native),
which ran commands with `popen` in the engine's launch directory — Mission 11.7's workspace
resolution had been wired only into the directly-invoked `NativeBashCapability`, not into
the autonomous-inference path. No connected VS Code participant supplied the executed Bash
capability.

Correction: `BashSessionWorker` now carries the session's resolved project workspace;
`AgentLoop::ensureBashWorker()` resolves it through the `WorkspaceResolver` and the worker's
child `chdir`s to it before exec (async-signal-safe). The engine's process-wide working
directory is never changed. Regression: `agent-loop-bash-project-workspace` — real AgentLoop,
two project-associated sessions, engine launched from an unrelated working directory.
Verified: build exit 0, agent-loop suite 20/20, full CTest 254/254, web 54/54.

## 4. Remaining work — operator acceptance

Live acceptance with a real provider: launch `engine/build/moriarty-engine` (no arguments),
open the browser at the engine's endpoint with no VS Code instance, register a project by its
workspace path, create a session selecting the project, submit a mission whose model creates
a temporary file in the project workspace and reads it back, verify the filesystem effect and
the committed session records, restart the engine and verify the project registration and the
session association are restored. Exact instructions are in §6 of the mission record.

## 5. Out of scope (preserved as future work)

Full managed Bash parity, the native evidence subsystem, native source-editing tools,
hierarchical tool-call conversion, project-aware remote capability routing (Mission 11.8),
additional specialized FlexTool widgets, and unrelated legacy TypeScript repairs.

## 6. How to resume in a fresh chat

1. Confirm the branch: `git status` on `feature/native-engine`; the Mission 11.7 defect-fix
   commit is the head.
2. Rebuild and run the suite: `cmake -S engine -B engine/build && cmake --build engine/build -j4`
   then `ctest --test-dir engine/build` (expect 254/254), and `npm run test:web` (expect 54/54).
3. Read the mission record and the coding conventions.
4. The remaining work is operator-level acceptance — not further implementation. Do not begin
   Mission 11.8 without authorization.

### Git identity

Commits use `Moriarty <moriarty@vandebelt.org>` applied through environment variables for that
invocation only; do not modify persistent Git identity configuration. Do not force-push or
rewrite history.