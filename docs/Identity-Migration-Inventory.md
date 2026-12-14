# Moriarty Official-Identity Migration Inventory

Purpose: precise, non-destructive inventory supporting an **external** migration script for already-installed
development instances. Moriarty itself contains **no** automatic installation or data-migration mechanism;
the maintainer performs the migration with this document.

Migration performed on branch `identity-migration` from the integrated `week50` baseline; the branch subsequently merged
`origin/week50` at `45e68594` (tag `legacy-4.3.18-final`), integrating the completed interface overhaul (canvas widgets,
UI framework pipeline, session journal, agent bench reconstruction) under the migrated identity.

## 1. Identity summary

| Field | Old | New |
|---|---|---|
| Package name | `twinny` | `moriarty` |
| Display name | `Moriarty - AI Code Completion and Chat` | `Moriarty` |
| Version | `4.3.18` | `0.1.0` |
| Publisher | `rjmacarthy` | `vandebelt` |
| Extension identifier | `rjmacarthy.twinny` | `vandebelt.moriarty` |
| Repository | `https://github.com/twinnydotdev/twinny` | `https://github.com/AtomBalmBaby/moriarty` |
| Marketplace item | `rjmacarthy.Twinny` | `vandebelt.moriarty` (not yet published) |
| CLI bin | `twinny-node` | `moriarty-node` |
| Gateway server package | `twinny-server` (`packages/twinny-server`) | `moriarty-server` (`packages/moriarty-server`) |
| Helm chart | `twinny-server` (`deploy/helm/twinny-server`) | `moriarty-server` (`deploy/helm/moriarty-server`) |
| VSIX filename | `moriarty-copilot*.vsix` (historical) | `moriarty-0.1.0.vsix` (`scripts/package-vscode.mjs` derives it from package name + version) |

Publisher verified against registered project information: git remotes are
`ssh://git@git.vandebelt.org:2224/AtomBalmBaby/moriarty.git` (origin) and
`https://github.com/AtomBalmBaby/Moriarty.git` (github) — owner `AtomBalmBaby`, publisher host `vandebelt`.

## 2. Extension identifier and activation references

- `src/protocol/types.ts`: `MORIARTY_EXTENSION_ID = "vandebelt.moriarty"` (was `TWINNY_EXTENSION_ID = "rjmacarthy.twinny"`).
- URI handler links: `vscode://rjmacarthy.twinny/join?...` and `vscode://rjmacarthy.twinny/team?...` are now
  `vscode://vandebelt.moriarty/join?...` / `vscode://vandebelt.moriarty/team?...` (gateway invite links must be
  regenerated after migration; previously issued links stop working).
- `@ext:rjmacarthy.twinny` context reference → `@ext:vandebelt.moriarty` (`src/common/constants/misc.ts`).
- Tests that resolved `vscode.extensions.getExtension("rjmacarthy.twinny")` now resolve `"vandebelt.moriarty"`.
- Bootstrap identity detection (`src/extension/bootstrap/service.ts`): the installed-extension directory is
  `<extensionsRoot>/<extensionId>-<version>`; the running extension's id now comes from the migrated manifest,
  so old installs under `rjmacarthy.twinny-*` are no longer recognised as the current installation. This is the
  intended separation; do **not** run Bootstrap to transition between identities.

## 3. Configuration keys (VS Code settings)

Rule: every setting key `twinny.<subkey>` becomes `moriarty.<subkey>` (same subkey, same type/default).
Already-`moriarty.*` keys are unchanged: `moriarty.playground.autoload`, `moriarty.debug.playground.import`,
`moriarty.debug.context.stats`, `moriarty.browser.coordinateScaleFactor`,
`moriarty.repetition.minFuzzyOccurrences`, `moriarty.hierarchicalToolsEnabled`, `moriarty.bootstrap.enabled`.
- Interface-overhaul settings are new and were introduced already under the `moriarty` prefix — no migration action:
`moriarty.interface.canvas.locations`, `moriarty.playground.position`, `moriarty.sessionJournal.directory`.

Old `twinny.*` keys migrated (prefix rewrite `twinny.` → `moriarty.`):
enabled, enabledLanguages, locale, autoSuggestEnabled,
operationNotifications.{enabled, executable, args, events, desktopMode, desktopEvents},
contentHash.algorithm,
indexing.{enabled, auto, include, exclude, maxFileSize},
debug.{workspaceindex, webview, agent, memoryPayloads, memoryPayloadIntervalMs, memoryPayloadTrace, prompts,
promptContinuity, thinking, toolcalls, nativeEditing, transport, repetition, traceDirectory, traceRetentionDays,
traceMaxBytes, unredacted},
repetition.{enabled, maxWindowChars, minRepeatedUnits, minCodeLikeRepeatedUnits,
minToolArgumentRepeatedUnits, minWordRepetitions, minRepeatedChars, maxRecoveryAttempts, fuzzyEnabled,
discourseEnabled, compressionEnabled, sensitivity, minDiscourseOccurrences, automaticRecoveryEnabled,
recoveryInstruction, recoveryReasoningBudgetTokens, recoveryTemperature, recoveryPresencePenalty},
contextLength, debounceWait, temperature, multilineCompletionsEnabled, maxLines, fileContextEnabled,
recentEditsEnabled, lspContextEnabled, completionCacheEnabled, numPredictFim, enableSubsequentCompletions,
embeddingIgnoredGlobs, embeddingUpdateOnSave, ollamaHostname, ollamaApiPort, p2pPort, teamShareSlots,
keepAlive, warmUpModel, ollamaUseTls, secretShield, enableLogging, chatSuggestions,
agents, agents.startupSelection,
experimentalAbe{Enabled, Profile, AcceptedProfiles, Providers, Diagnostics},
toolInstructions, toolInstructionsProjectOverridesEnabled,
chatTools, chatBaseInstructionsMode, chatBaseInstructionsFile,
promptCompiler.{enabled, provider, model, maxTurns, trace, baseInstructionsMode, baseInstructionsFile},
toolTrace.fullRequests,
chatToolsAdaptiveExposureEnabled, chatToolsReconciliationMaxIterations,
chatToolsReconciliationMaxNoProgressTurns, chatToolsRegressionErrorSpike, chatToolsRegressionCumulativeErrors,
chatToolsCheckpointsEnabled, chatToolsCheckpointStorageBytes, chatToolsEdits, chatToolsFirstDeletionAutoAllow,
chatToolsAllowedPaths, projectHome, chatToolsEditorVisibility, chatToolsCommands, chatToolsMcpServers,
mcpNeverAskAgain,
chatContextFallback, chatContextWindow, chatContextAutoPruning, chatContextMaxUtilization,
chatContextPruneStrategy, chatContextCompactionTarget, chatContextHysteresisPoints,
chatContextEstimationMarginPercent,
chatToolsMaxSteps, chatToolsMaxNoProgressSteps, chatInferenceMaxDurationSeconds,
chatInferenceNoProgressSeconds, chatInferenceMaxOutputTokens, reasoningMaxHeight,
prefillProgressFillColor, prefillProgressFillOpacity, chatToolsMaxReadLines,
chatToolsAllowFullFileReadsBeyondMaxReadLines, chatToolsMaxResultChars, chatToolsCommandsRunIn,
chatToolsGitWorkflow, chatToolsGitPlainCommit, chatToolsGitDestination, chatToolsGitRestrictions,
githubToken, providerStorageLocation, reviewMaxDiffChars.

Deprecated keys (`chatToolsIntentCompiler*`, `intentBaseInstructions*`, `agents.defaultSelection`) keep their
new-prefix form for consistency; they are ignored at runtime anyway.

Migration action: in each `settings.json` (user, and machine-scoped overrides), copy each `twinny.*` value to
the matching `moriarty.*` key. Resource-scoped settings (`twinny.agents`, `*.experimentalAbe*`,
`*.toolInstructions*`, edited via UI per-resource) live in workspace state and are covered by §6.

## 4. Command, event, view and context identifiers (manifest and runtime)

- Commands: `twinny.<name>` → `moriarty.<name>` for every command id (activation events, menus, keybindings,
  command palette entries). Examples: `twinny.edit` → `moriarty.edit`, `twinny.settings` → `moriarty.settings`,
  `twinny.sidebar.focus` → `moriarty.sidebar.focus`, `twinny.showLogs` → `moriarty.showLogs`.
- Views: `twinny.sidebar` → `moriarty.sidebar`; activity-bar container `twinny-sidebar-view` →
  `moriarty-sidebar-view`. Icons now `assets/moriarty.svg` / `assets/moriarty.png`.
- Context keys (`when`-clause and `setContext`): `twinnyConversationHistory` → `moriartyConversationHistory`,
  `twinnyGeneratingText` → `moriartyGeneratingText`, `twinnyInlineEditPending` → `moriartyInlineEditPending`,
  `twinnyManageProviders` → `moriartyManageProviders`, `twinnyManageTemplates` → `moriartyManageTemplates`,
  `twinnyMaxChunkSize`, `twinnyMinChunkSize`, `twinnyOverlapSize`, `twinnyRelevantCodeSnippets`,
  `twinnyRerankThreshold`, `twinnyWorkspaceAutoContext`, `twinnyReviewTab`, `twinnyEmbeddingsTab` (all with the
  `moriarty` prefix). Runtime-only; nothing persisted.
- Webview protocol event names: `twinny-*` → `moriarty-*` (both sides share the constants; no persisted state).
  The historical typo `twinnt-get-locale` is now `moriarty-get-locale`.
- Interface-overhaul identifiers (new in `legacy-4.3.18-final`; introduced upstream already under the `moriarty` name,
  so nothing to rename): commands `moriarty.canvas.primary/secondary/editor/panel`; webview views
  `moriarty.canvas.primary/secondary/panel` and `moriarty.agentBench`; context keys `moriarty.canvas.*Enabled`;
  protocol events `moriarty-ui-framework-*` (snapshot, metrics, benchmark, request, event) and the
  `moriarty-ui-lab-*` synthetic scenario/fixture/position/presentation events. All are registration or channel
  names; none are persisted under an old identity.
- **User keybindings**: any user `keybindings.json` entry referencing a `twinny.*` command silently stops
  working; the external script should rewrite those command ids to `moriarty.*`.
- Terminal context groups `twinny@1`/`twinny@2` → `moriarty@1`/`moriarty@2`; the tools terminal name
  "twinny tools" → "moriarty tools".

## 5. Storage keys (extension state)

Global-state keys (`src/common/constants/storage.ts`), old → new (same subkey):

| Old key | New key |
|---|---|
| `twinny.active-conversation` | `moriarty.active-conversation` |
| `twinny.active-chat-provider` | `moriarty.active-chat-provider` |
| `twinny.active-intent-provider` | `moriarty.active-intent-provider` |
| `twinny.active-embeddings-provider` | `moriarty.active-embeddings-provider` |
| `twinny.active-fim-provider` | `moriarty.active-fim-provider` |
| `twinny.conversations` | `moriarty.conversations` |
| `twinny.inference-providers` | `moriarty.inference-providers` |
| `twinny.deleted-inference-providers` | `moriarty.deleted-inference-providers` |
| `twinny.p2p.devices` | `moriarty.p2p.devices` |
| `twinny.p2p.host-enabled` | `moriarty.p2p.host-enabled` |
| `twinny.p2p.trusted-peers` | `moriarty.p2p.trusted-peers` |
| `twinny.teamShare` | `moriarty.teamShare` |
| `twinny.teamPluginsSeen` | `moriarty.teamPluginsSeen` |
| `twinny.teamNudge` | `moriarty.teamNudge` |
| `twinny.selectedModel` | `moriarty.selectedModel` |

Unprefixed global-state keys stay identical: `agentMode`, `autoRunCommands`, `alwaysRunCommands`,
`alwaysRunMcpTools`.

Workspace-state keys stay identical (stored under the new extension-id directory, §6): `autoScroll`,
`chatMessage`, `contextItems`, `downloadCancelled`, `selectedTemplates`, `selection`,
`showEmbeddingOptions`, `showProviders`, `reviewOwner`, `reviewRepo`, `embeddingsUpdatedAt`.

Extension-setting keys (unchanged names): `apiProvider`, `apiProviderFim`, `chatModelName`, `fimModelName`.

Interface framework layout state: global-state key `moriarty.uiLab.layout` holds widget layouts and per-widget
presentation state for the agent-bench/UI-Lab canvases. It was introduced by the interface overhaul already under
the `moriarty` name; there is no `twinny.*` predecessor. If a development instance already ran the legacy
`4.3.18` final build, the row exists in the old state DB as extension `rjmacarthy.twinny` with subkey
`moriarty.uiLab.layout` and must be recreated under `vandebelt.moriarty` with the subkey unchanged (§6).

## 6. Storage directories and VS Code state databases

- **Global storage directory**: `<userData>/User/globalStorage/rjmacarthy.twinny/` →
  `<userData>/User/globalStorage/vandebelt.moriarty/`. Copy the whole directory tree, renaming the
  provider file `twinny-providers.json` → `moriarty-providers.json` inside it. Contents include
  `workspace-index.sqlite` (plus its legacy-database handling in `src/index.ts`), the `agents/` directory,
  the diagnostic trace directory (when `debug.traceDirectory` is empty), UI-Lab replay store, safe-edit
  checkpoints, the P2P host directory, and — new in the interface overhaul — the `session-journal/` directory of
  per-work-session `session-<id>.sqlite` databases (location adjustable via `moriarty.sessionJournal.directory`).
- **Workspace storage directories**: `<userData>/User/workspaceStorage/<workspaceHash>/rjmacarthy.twinny/` →
  `.../vandebelt.moriarty/` for every workspace hash that has one. Keys unchanged (§5).
- **State databases**: in `state.vscdb` (global) and per-workspace `state.vscdb`, every `ItemTable` row whose
  key begins with `rjmacarthy.twinny` must be recreated under `vandebelt.moriarty` (keep the remainder of the
  key, but apply the §5 key renames: `rjmacarthy.twinny` + `twinny.conversations` →
  `vandebelt.moriarty` + `moriarty.conversations`). Resource-scoped setting overrides edited through the UI
  Rows whose subkey was already `moriarty.*` under the legacy build (interface-overhaul state such as
  `moriarty.uiLab.layout`, and webview view state for the new `moriarty.agentBench` / `moriarty.canvas.*` views)
  keep their subkey unchanged while the extension-id prefix moves.
  are also stored there and follow the §3 prefix rule.
- **Secret storage**: VS Code secret storage is per extension id. Copy secrets
  `twinny.p2p.identity-seed` and `twinny.p2p.host-seed` from the old extension's secret store into the new
  one under `moriarty.p2p.identity-seed` / `moriarty.p2p.host-seed`. Losing the identity seed changes P2P
  device pairing; losing the host seed changes this machine's shared-Ollama identity.

## 7. Provider configuration and credential storage

- `moriarty.providerStorageLocation` = `globalState`: provider configurations live in the state DB under
  `moriarty.inference-providers` / `moriarty.deleted-inference-providers` (copy per §6; API keys inside the
  provider JSON travel with it).
- `= file`: `<globalStorage>/twinny-providers.json` → `<globalStorage>/moriarty-providers.json`.
- Developer provider files (launch configuration):
  - `~/.twinny/twinny-providers.json` → `~/.moriarty/moriarty-providers.json`
  - repo-local `.vscode-test/twinny-providers.json` → `.vscode-test/moriarty-providers.json` (untracked local file)
  - tracked test fixture already renamed in-repo: `src/test/twinny-providers.json` → `src/test/moriarty-providers.json`
  - `.vscode/moriarty-debug-providers.json` (renamed in-repo from `.vscode/twinny-debug-providers.json`)
  - `.vscode/launch.json` now sets `MORIARTY_DEV_PROVIDERS_FILE=/home/stark/.moriarty/moriarty-providers.json`
    and `MORIARTY_DEV_PROVIDERS_OVERRIDE=1`; the file must exist at the new path after migration or the
    launch configurations fail to load providers.
- `moriarty.githubToken` (was `twinny.githubToken`) carries the GitHub token; migrate with §3.

## 8. Project-home database and workspace data directories

- Project database: `<projectHome>/.twinny/project.sqlite` → `<projectHome>/.moriarty/project.sqlite`
  (TODO list, evidence store, observation records; schema version 21 unchanged). Move the whole
  `.twinny/` directory to `.moriarty/` in every project home.
- Project config: `<projectHome>/.twinny/config.json` → `<projectHome>/.moriarty/config.json`.
- Project tool overrides: `<projectHome>/.twinny/tool-instructions.json` and
  `<projectHome>/.twinny/tool-descriptions.json` → `.moriarty/` equivalents.
- `.gitignore` entries: the extension now writes and recognises `.moriarty/` (git-ignore entry `.moriarty/`,
  equivalents `.moriarty`, `/.moriarty`, `/.moriarty/`). Existing repos still carry `.twinny/` entries —
  harmless leftovers; the external script may clean them up optionally.
- **Database-internal identifiers**: no extension-id string is embedded inside `project.sqlite` rows
  (TODO item ids, evidence ids and observation ids are internal UUIDs; the extension id appears nowhere in
  the schema). Conversation history lives in global state (§5/§6), not in the project DB. Therefore the only
  database-internal migration requirement is the directory move; no row rewrites are needed.

## 9. User home directory (`~/.twinny` → `~/.moriarty`)

Move the whole directory (or per-file):

- `templates/` — custom chat templates (`src/index.ts` reads `~/.moriarty/templates`).
- `node/identity.json`, `node/trusted-peers.json` — P2P/node identity (`src/node/config.ts`).
- `license-signing/private.pem` — licensing trust root (default path in `src/licensing/trusted-keys.ts`).
- `server/` — gateway data: `keys.json`, `usage/`, recordings (`docs/gateway.md` documents these paths).
- `twinny-providers.json` → `moriarty-providers.json` (rename inside).

## 10. Gateway server (`twinny-server` → `moriarty-server`)

- Package directory `packages/twinny-server` → `packages/moriarty-server`; CLI binary `twinny-server` →
  `moriarty-server`; quickstart command `npx twinny-server quickstart` → `npx moriarty-server quickstart`.
  The npm package is **not yet published** under the new name (publishing deferred — outstanding item).
- Docker image: `ghcr.io/twinnydotdev/twinny-server` → `ghcr.io/atombalbbaby/moriarty-server`
  (workflow publishes to `ghcr.io/${{ github.repository_owner }}/moriarty-server`).
- Helm chart directory `deploy/helm/twinny-server` → `deploy/helm/moriarty-server`; chart name `moriarty-server`.
- Gateway config file name: `twinny.gateway.json` → `moriarty.gateway.json` (examples renamed to
  `docs/moriarty.gateway.example.json`, `docs/moriarty.config.example.json`). Any deployed
  `/data/twinny.gateway.json` must be renamed alongside the chart bump.
- Gateway environment variables: `TWINNY_HOST` → `MORIARTY_HOST`, `TWINNY_PORT` → `MORIARTY_PORT`,
  `TWINNY_BACKUP_PASSPHRASE` → `MORIARTY_BACKUP_PASSPHRASE`, `TWINNY_ASCII` → `MORIARTY_ASCII`.
- Prometheus metric names: `twinny_requests_total`, `twinny_request_duration_seconds`, `twinny_tokens_total`,
  `twinny_chunks_total`, `twinny_active_requests`, `twinny_queued_requests`, `twinny_backend_up`,
  `twinny_backend_check_seconds`, `twinny_auth_rejected_total`, `twinny_keys_active`, `twinny_seats`,
  `twinny_plugin_events_total`, `twinny_info`, `twinny_uptime_seconds` → all with the `moriarty_` prefix.
  External dashboards/alerts keyed on the old names must be updated; metric history is not migratable.

## 11. Environment variables, launch arguments and installation commands

All `TWINNY_*` environment variables become `MORIARTY_*` (same suffix):

- Harness/test: `TWINNY_TEST_WORKERS`, `TWINNY_TEST_TIMEOUT_MS`, `TWINNY_TEST_SCRATCH_ROOT`,
  `TWINNY_TEST_REPORT_ROOT`, `TWINNY_TEST_RUN_ID`, `TWINNY_TEST_LOCKED`, `TWINNY_TEST_PARENT_RUN`,
  `TWINNY_TEST_MODE`, `TWINNY_TEST_GREP`, `TWINNY_TEST_FILES`, `TWINNY_TEST_RESULTS_FILE`,
  `TWINNY_TEST_DATABASE_DIR`, `TWINNY_TEST_GLOBAL_STORAGE_DIR`, `TWINNY_TEST_LOG_DIR`,
  `TWINNY_TEST_PROVIDER_DIR`, `TWINNY_TEST_EXTENSION_DIR`, `TWINNY_TEST_DETERMINISTIC`,
  `TWINNY_TEST_WORKSPACE_DIR`, `TWINNY_TEST_USER_DATA_DIR`, `TWINNY_TEST_NODE`, `TWINNY_TEST_OK`,
  `TWINNY_STAGE`, `TWINNY_BROWSER`, `TWINNY_RENDER_PORT`, `TWINNY_RENDER_DEBUG`.
- Live inference: `TWINNY_LIVE`, `TWINNY_LIVE_MODEL` → `MORIARTY_LIVE`, `MORIARTY_LIVE_MODEL`; provider
  override: `TWINNY_DEV_PROVIDERS_FILE`, `TWINNY_DEV_PROVIDERS_OVERRIDE` → `MORIARTY_DEV_PROVIDERS_FILE`,
  `MORIARTY_DEV_PROVIDERS_OVERRIDE`. Any maintainer scripts, CI snippets or shell profiles using the old
  names must be updated.
- Gateway: see §10.
- Build-time placeholders `__TWINNY_BUILD_REVISION__`, `__TWINNY_PACKAGE_VERSION__`, `__TWINNY_SERVER_VERSION__`,
  `__TWINNY_ADMIN_JS__`, `__TWINNY_ADMIN_CSS__` → `__MORIARTY_*__` (internal; code and `scripts/build.mjs`
  renamed together).
- Launch arguments themselves (`--extensionDevelopmentPath`, `--user-data-dir`, `--extensions-dir`,
  `--extensionTestsPath`) are unchanged; only the env names and the provider file path changed.
- Installation command: `code --install-extension <repo>/moriarty-0.1.0.vsix` (old instances were installed
  from the historical `moriarty-copilot*.vsix` files under identity `rjmacarthy.twinny`). Uninstall the old
  extension first if a clean slate is wanted; otherwise the old install simply coexists until removed.
- Marketplace link `itemName=rjmacarthy.Twinny` → `itemName=vandebelt.moriarty` once published (deferred).

## 12. Intentionally retained legacy identifiers (and why)

| Retained | Where | Reason |
|---|---|---|
| `twinny_todo_list/create/update/get/evidence/lookup`, `twinny_evidence_lookup`, `twinny_runtime_inventory`, `twinny_active_intent_task` tool names | `src/extension/tools/*`, `src/common/tool-activity.ts`, bundled tool instructions, tests | Stable model-facing tool contract; the host's native TODO/evidence integration and live conversations reference these names. Renaming would change agent behaviour beyond identity. |
| `twinny_p2p` error type string | `src/extension/p2p/gateway.ts` | Internal protocol string with no identity semantics; kept to avoid churn. |
| `twinny-tool-steps` channel name accepted by `measureRecording` | `src/extension/ui-framework/resource-monitor.ts` | The retained 34 MB Agent Bench recording was made under the previous identity; the measurement accepts the legacy channel name so historical artifacts stay analysable. Live emission uses `moriarty-tool-steps` only. |
| `https://twinny.dev/...`, `https://docs.twinny.dev/...` URLs | `URL_TEAMS`, `URL_TEAM_TRIAL`, provider docs links, helm `home` | Upstream website remains the live documentation/team portal; Moriarty has no domain of its own yet. |
| MIT `LICENSE` and upstream copyright notices | `LICENSE` | Required attribution; untouched. |
| README acknowledgements naming Twinny / Richard Macarthy; `package.json` `author: rjmacarthy` | `README.md`, `README.pt-BR.md`, `README.zh-CN.md`, `package.json` | Upstream attribution is explicitly preserved. |
| Historical documents: `CHANGELOG.md`, implementation plans/progress/acceptance matrices/failure registers/design docs/specs/manifesto, `docs/bug-reports/*`, `docs/Moriarty_Bootstrap_Implementation.md`, `docs/tool-instruction-consolidation-report.md`, root task artifacts (`INTENT.md`, `bug-report.md`, `COPILOT_HAIKU_TASK.md`, `Copilot_Twinny_Custom_Agents_Prompt.md`), `moriarty-agent-bench-recording.json`, `benchmark-results/*` | repo | Records of work performed under the previous identity; rewriting history would falsify the record. |
| Legacy `.twinny/` gitignore entries in user repositories | user workspaces | Harmless; optional cleanup by the external script. |

## 13. Migration script checklist (non-destructive order)

1. Install the new VSIX (`moriarty-0.1.0.vsix`) alongside the old extension; do not use Bootstrap.
2. Copy `globalStorage/rjmacarthy.twinny/` → `globalStorage/vandebelt.moriarty/` (rename provider file inside;
   the copy carries the interface-overhaul `session-journal/` database directory when present).
3. Copy each `workspaceStorage/<hash>/rjmacarthy.twinny/` → `.../vandebelt.moriarty/`.
4. In global and per-workspace `state.vscdb`, recreate `ItemTable` rows under `vandebelt.moriarty` with the
   §5 key renames.
5. Copy secret-storage entries (§6).
6. Rewrite `settings.json` prefixes `twinny.` → `moriarty.` (§3) and user `keybindings.json` command ids (§4).
7. Move `~/.twinny` → `~/.moriarty` (rename `twinny-providers.json` inside); update
   `MORIARTY_DEV_PROVIDERS_FILE` consumers.
8. Per project home: move `.twinny/` → `.moriarty/`; optionally clean legacy gitignore entries.
9. Update harness scripts/CI env names (§11) and gateway deployments (§10).
10. Verify: extension activates as `vandebelt.moriarty`, providers load, conversations and TODO list intact.
    Keep the old installation and old data until verification passes; remove only after acceptance.