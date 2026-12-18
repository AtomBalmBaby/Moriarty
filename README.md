# Moriarty

Moriarty is an independent, MIT-licensed AI software engineering assistant for Visual Studio Code and VSCodium. Originally forked from Twinny, it has evolved into a project focused on reliable agent execution, developer control and working with models of your choice.

Moriarty is actively under development. Run inference locally, on your own network or through a hosted provider. The project aims to make capable AI-assisted development accessible without requiring a particular commercial inference service.

[Getting started](#getting-started) · [Capabilities](#capabilities) · [Providers](docs/providers.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Distribution variants

Moriarty ships two distribution variants for every official release, built from the same source revision and carrying the same extension identity and version.

| Variant | Package | Proposed API | Distribution |
| --- | --- | --- | --- |
| Marketplace-compatible | `moriarty-<version>.vsix` | none | Visual Studio Marketplace and GitHub Releases |
| Full | `moriarty-<version>-full.vsix` | `browser` | GitHub Releases |

The full variant declares VS Code's `browser` proposed API for the native integrated browser. Proposed APIs are unstable, and the Marketplace does not accept extensions that enable them, so only the Marketplace-compatible variant is published there. The Marketplace variant needs no proposed-API authorization and no validation bypass: Moriarty probes the browser capability at runtime, and where the host exposes none it does not offer the browser tool and never advertises browser capabilities to the model.

## Getting started

Build Moriarty from this repository. The extension declares `engines.vscode` `^1.95.0`; use a VS Code or VSCodium release 1.95.0 or newer.

```sh
git clone https://github.com/AtomBalmBaby/Moriarty.git
cd Moriarty
npm ci
npm run vscode:package
```

This produces both variants, each with a matching `<file>.sha256` sidecar. The full variant is the default distribution for local development:

```sh
code --install-extension moriarty-0.1.0-full.vsix
# Or, for VSCodium:
codium --install-extension moriarty-0.1.0-full.vsix
```

Install the Marketplace-compatible variant the same way, using `moriarty-0.1.0.vsix`. Both can also be installed through **Extensions: Install from VSIX...**

Open the extension's sidebar, configure a provider and model, and start a conversation. Local OpenAI-compatible model servers and other supported providers can be configured in the provider settings. Hosted services may require credentials, accounts or usage fees.

Moriarty still retains some inherited extension IDs, command names, settings and storage paths for compatibility. A source-built installation may share the upstream extension's identity; use a separate editor profile if you need to keep the two installations isolated.

### Ask Moriarty to install the full distribution

The running extension can install the full distribution itself, through its own Bootstrap extension-lifecycle tool and the editor's native installer. Paste this into a Moriarty chat:

```text
Install the Moriarty full distribution on this machine.

1. Report the running Moriarty version and the editor and installation profile in use.
2. Retrieve the full VSIX equivalent to the running version from the official GitHub release of AtomBalmBaby/moriarty, and verify its SHA256 checksum against the published sidecar.
3. Verify that the VSIX carries the same extension identity and the same version as the running installation.
4. Ask me to authorize the installation and any runtime configuration change before performing either.
5. Install it through the editor's native installer using the Bootstrap extension-lifecycle tool. Do not implement or use a dedicated downloader, updater or jailbreak tool.
6. Update this editor's argv.json to enable the proposed browser API, preserving every existing entry.
7. Prevent automatic Marketplace updates from replacing the full distribution, using supported editor controls.
8. Persist this conversation before restarting or reloading the window.
9. After the reload, verify the resulting installation and that the native browser capability is genuinely available.

Do not override administrator policies or editor security restrictions, and do not discard existing settings, credentials, conversations or project data.
```

### Returning to the Marketplace-compatible distribution

Ask Moriarty to reverse it in the same way: uninstall the full distribution, reinstall `moriarty-<version>.vsix`, remove only the proposed-API entry that the full installation added to `argv.json` while keeping every other entry, and restore automatic updates. Because the browser capability is detected at runtime, the Marketplace-compatible variant simply runs without it and offers no browser tool.

## Capabilities

- **Agent-assisted development.** Agents can inspect a project, search and edit files, execute commands and use registered tools under workspace and approval policies. Choose the default agent or a registered custom profile; see [custom agent profiles](CUSTOM_AGENT_PROFILES.md).
- **Task management.** Native TODO records let agents organize work and record progress and supporting evidence across multi-step tasks.
- **Managed command execution.** Run commands in managed sessions, retrieve output and exit status, and continue other work while background commands execute.
- **Git integration.** Native repository inspection and mutation tools support reviewable Git workflows, including commit and push policies.
- **Native source editing.** `read_file` returns complete numbered lines and a self-describing fingerprint of the full editor buffer, including unsaved changes. xxHash64 is the default; xxHash3-128 and SHA-256 are configurable. `edit_lines` verifies that fingerprint before replacing, inserting or deleting 1-based line ranges in one undoable transaction, validating stale fingerprints and overlapping edits before applying changes. All coordinates refer to the original snapshot; a terminal newline is not an extra source line. Insert before line 1 (or after line 0) in an empty document, or before `total_lines + 1` / after `total_lines` at EOF. Line edits retain line endings. Edits apply to the editor's current buffer, so the user's unsaved changes in the file are kept. The editor setting `moriarty.chatToolsEditorVisibility` chooses where the edited document is shown, and does not change saving. `background` (the default) edits a document already open in an editor in place, without taking focus; otherwise it shows the document as a preview tab without taking focus. `visible` shows the document in a persistent tab and gives it focus. Both modes check diagnostics, because the TypeScript service reports them only for documents in an editor. By default (`save: true`) the complete document is saved and read back from disk, so a verified successful result means the change is on disk; save failures and inconclusive or partial verification are reported separately. `save: false`, used only when the task asks for it, is allowed only in `visible` mode; it leaves the edit unsaved for review and is reported as a successful edit with `persisted: false`. In `background` mode it is refused. Undo works in the editor as usual. Review mode and protected files require chat approval. The exact-text `edit_file` tool is retired from the agent's tools; `edit_lines` is the only native editing tool, and saved profiles that name `edit_file` are given `edit_lines`.
- **Workspace intelligence and retained evidence.** A persistent, project-scoped SQLite index supports incremental file discovery and search, with retained tool observations and source fingerprints. See [evidence storage configuration](docs/evidence-storage-config.md).
- **Chat and code assistance.** Conversations, code completion, inline edits, code review, commit-message assistance and configurable prompt templates.
- **Tool integration.** Native tools and Model Context Protocol (MCP) integrations, including Streamable HTTP and stdio.
- **Inference visibility and operation notifications.** Monitor inference and operation progress; configure [operation notifications](docs/operation-notifications.md) for events requiring attention.
- **Native engine.** An independently buildable native C++ engine that operates without an inference provider, exposing capabilities and live engine diagnostics over a universal communication protocol, observable through the native engine dashboard widget. See [native engine extension integration](docs/native-engine/Engine_Extension_Integration.md).

Features continue to evolve. Development plans and design documents describe intended work as well as implemented functionality; they are not a guarantee that every proposed feature is available in a given build.

## Model servers and providers

Moriarty supports multiple provider configurations. Use a local model for one task and a hosted model for another.

| Deployment | Examples |
| --- | --- |
| Local inference | Ollama, LM Studio, llama.cpp and compatible servers such as Strata |
| Hosted inference | Supported commercial APIs and OpenAI-compatible endpoints |
| Shared inference | A compatible gateway or configured remote model server |

See [provider configuration and request tracing](docs/providers.md) and [reasoning interruption configuration](docs/reasoning-interruption-config.md).

Moriarty no longer bundles a gateway server implementation. The `moriarty-server` package, its container and Helm deployment definitions and its gateway build and publication workflows have been removed from this repository. Moriarty stays compatible with existing Twinny-compatible gateway deployments and with configured remote model servers: client-side gateway connectivity and configuration, team connection and authentication, the shared remote protocol under `src/protocol`, and P2P sharing are all retained. Upstream commercial plans are not Moriarty offerings.

## Development

## Development provider bootstrap

For local Extension Development Host debugging, Moriarty can auto-load a provider fixture from a JSON export that matches the normal `moriarty-providers.json` format. Set `MORIARTY_DEV_PROVIDERS_FILE` to a file such as `.vscode/moriarty-debug-providers.json`, and either launch the extension with `MORIARTY_DEV_PROVIDERS_OVERRIDE=1` for a persistent F5 default or set `MORIARTY_LIVE=1`/`MORIARTY_DEV_PROVIDERS_OVERRIDE=1` for automated live-model tests. The provider file is only consumed in VS Code Development/Test mode; production builds ignore it entirely.

`MORIARTY_DEV_PROVIDERS_FILE` is read before provider discovery and inference begin, and the active chat provider is set from the configured file if no manual provider selection is already active or override mode is requested. Missing files, invalid JSON, and unreachable servers are logged as development bootstrap warnings so the extension still loads and the providers UI can be used to fix the setup.

## Test infrastructure

Run the full standalone suite with `npm run test:sqlite`. Run the full VS Code suite with `npm test` or `npm run test:vscode`.

```bash
npm run test:list
npm run test:sqlite -- --file=test-harness.standalone.ts
npm test -- --file=provider-bootstrap.test.ts --grep='Development provider bootstrap'
npm run test:status --
npm run test:status -- --status=<run-id>
npm run test:cancel --
```

The latest result for the current worktree is returned by `npm run test:status --`; it never reruns tests. Use `--status=<run-id>` to retrieve a retained specific execution. Status JSON includes the run identifier, overall status, counts, exit code, duration, absolute report and manifest paths, and failed-test assertions. Completed runs are retained under the configured report root.

Ordinary runs isolate disposable scratch data and use a deterministic provider fixture. `MORIARTY_TEST_SCRATCH_ROOT` changes the scratch root and `MORIARTY_TEST_REPORT_ROOT` changes retained reports. Scratch for the current worktree is replaced before every new execution; reports are preserved. Live runs require `MORIARTY_LIVE=1` and `MORIARTY_DEV_PROVIDERS_FILE` explicitly. See [Moriarty test infrastructure design](docs/Moriarty_Test_Infrastructure_Design.md).

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/extension` | Extension host, agent execution, tools, indexing, evidence and provider integration |
| `src/webview` | React user interface |
| `src/protocol` | Gateway and peer communication protocols |
| `engine` | Independently buildable native C++ engine subproject: state machines, diagnostics, SQLite, TCP transport, universal capability protocol and the production engine startup |
| `docs` | User guides, architecture and implementation plans |

## Contributing

Issues and contributions are welcome in the [Moriarty repository](https://github.com/AtomBalmBaby/Moriarty). See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup and [CHANGELOG.md](CHANGELOG.md) for the development history.

## Support Moriarty

Moriarty is free, open-source software. No subscriptions, no advertisements, no artificially restricted features.

Development, however, consumes rather substantial quantities of electricity, hardware, inference tokens and coffee.

Contributions are welcome in many forms:

- Financial donations and sponsorships.
- GPUs, RAM and other development hardware.
- Gift cards for hardware and development services.
- Inference credits and API tokens.
- Code, testing, documentation and bug reports.

Hardware manufacturers and inference providers interested in supporting open-source AI development are particularly welcome.

Donations support development, not access to exclusive features. Moriarty is free and intends to stay that way.

**Free as in lunch. Help keep the kitchen running.**

## License

Moriarty is distributed under the MIT license. See [LICENSE](LICENSE). Existing copyright and license notices remain applicable to their respective code and are retained.

## Acknowledgements

Moriarty began as a fork of [Twinny](https://github.com/twinnydotdev/twinny), originally created by Richard Macarthy. We thank Richard and the Twinny contributors for the work that provided the foundation for this project. Moriarty is independently developed and maintained, with its own direction and implementation priorities.
