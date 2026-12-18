# Moriarty Native Engine — Extension Integration and Operational Use

**Authority:** `docs/Moriarty_0.2.0_Native_Engine_Specification.md`
**Engine build and test:** `docs/native-engine/Native_Build_and_Test.md`
**Coding conventions:** `docs/native-engine/Native_Coding_Conventions.md`

This document describes how the native engine operates as an observable component of the
Moriarty extension: configuration, executable discovery, building and installing the engine,
launching it, and observing it in the operational dashboard. No inference provider is required
or expected for any of this.

## 1. Configuration

All settings live in the `moriarty.nativeEngine.*` namespace and are registered through the
normal VS Code configuration contribution in `package.json`. The extension reads them through
one authority (`src/extension/native-engine/engine-settings.ts` over
`src/common/native-engine-settings.ts`), so no second place interprets these settings.

| Setting | Type | Default | Meaning |
|---|---|---|---|
| `moriarty.nativeEngine.enabled` | boolean | `false` | Master enable/disable. The feature is opt-in during development: when false the extension neither launches nor connects to a native engine. |
| `moriarty.nativeEngine.autoStart` | boolean | `false` | At activation, launch the managed engine subprocess or connect to the configured external engine when enabled. When false, the engine is started or connected only through the dashboard controls or commands. |
| `moriarty.nativeEngine.manageEngine` | boolean | `true` | Hosting mode. `true`: the extension owns the engine subprocess (managed). `false`: the extension only connects to an independently running engine (external); disconnecting never terminates it. |
| `moriarty.nativeEngine.host` | string | `127.0.0.1` | Connection endpoint hostname. Loopback by default; binding to another interface is a deliberate choice. |
| `moriarty.nativeEngine.port` | number | `1701` | Connection endpoint port. This is Moriarty's documented default native listening port. |
| `moriarty.nativeEngine.executablePath` | string | `""` | Engine executable path. When empty, the development build is discovered (see §2). |
| `moriarty.nativeEngine.configFile` | string | `""` | Engine configuration file passed to the engine's production startup through the existing configuration loader (`--engine-config=`). When empty the engine uses defined defaults. |
| `moriarty.nativeEngine.exposeExtensionTools` | boolean | `true` | Expose the existing Moriarty tool inventory to the engine through the universal capability bridge. Declarations are derived from the existing hierarchical tool registry; no second catalog is maintained. |

## 2. Executable discovery

When `executablePath` names a path, that path is used as-is; a path that does not exist is
reported as a startup failure rather than silently accommodated.

When it is empty, discovery walks outward from the extension installation looking for
`engine/build/moriarty-engine`:

- In a development checkout, the extension installation is the repository root, so the
  development build under `engine/build/` is found.
- In an installation without the engine subproject, the build is absent and the dashboard
  reports that no engine executable is configured or discoverable.

Discovery deliberately does not consider the working directory, so one extension instance
never resolves another worktree's build by accident.

## 3. Building the engine

The native engine is an independently buildable C++ subproject. It does not require the
TypeScript extension build or VS Code. Requirements: CMake 3.16+, a C++20 compiler, and the
system SQLite C library found through pkg-config.

```text
cmake -S engine -B engine/build
cmake --build engine/build
```

The executable is `engine/build/moriarty-engine`. Native artifacts stay inside `engine/build/`
and are git-ignored; they are disjoint from the extension's `out/`, `.test-build/`, `moriarty/`
and any `.vsix` path.

## 4. Installation

For development use, run the extension from this repository (the F5 / extension development
flow); discovery then finds the build above automatically. For an installed VSIX, the engine
subproject is not packaged with the extension, so either set
`moriarty.nativeEngine.executablePath` to an engine build you have produced, or build the
engine alongside the installation. The extension never downloads, fetches or fabricates an
engine executable.

## 5. Launching the engine

### Managed mode (`manageEngine: true`)

With `enabled: true` and `autoStart: true`, the extension launches the engine at activation
using the production startup:

```text
moriarty-engine --engine --engine-port=<configured port> --engine-storage-root=<isolated root under this extension instance's global storage> [--engine-config=<configured file>]
```

The storage root is created under the extension instance's own global storage, so database
scopes and native filesystem capability operations are isolated per instance.

On extension deactivation the owned process receives a graceful shutdown request through its
own stop semantics (SIGTERM, which the engine settles through its own states). A bounded
fallback applies only to a child that does not respond within the grace window. The extension
never force-kills an immediately responsive child.

### External mode (`manageEngine: false`)

The extension only connects to the configured endpoint. Launch the engine yourself:

```text
engine/build/moriarty-engine --engine --engine-port=1701
```

Disconnecting from the engine, closing a dashboard, or closing VS Code never terminates an
externally hosted engine. The extension does not own its process.

### Commands

- `Moriarty: Start Native Engine` (`moriarty.nativeEngine.start`)
- `Moriarty: Stop Native Engine` (`moriarty.nativeEngine.stop`)
- `Moriarty: Restart Native Engine` (`moriarty.nativeEngine.restart`)
- `Moriarty: Connect to Native Engine` (`moriarty.nativeEngine.connect`)
- `Moriarty: Disconnect from Native Engine` (`moriarty.nativeEngine.disconnect`)

The demonstration commands (`moriarty.nativeEngine.demo.start` / `demo.stop`) remain available
and run the labelled synthetic protocol demonstration; they are distinct from the production
startup.

## 6. Observing the engine

Add the **Native Engine** widget to any canvas (sidebar, editor area or bottom panel) through
the canvas widget selection menu. The widget displays real operational data only:

- Hosting mode (managed or external) and the connection endpoint.
- Engine/process/connection status, including the managed process identity when one is owned.
- Uptime, registered state machines and their current states, live from the engine's diagnostic
  records delivered over the protocol.
- Native and extension-hosted capability counts, discovered through the protocol catalog.
- Reported startup, termination, binding and connection errors.
- Start, stop, restart controls in managed mode; connect and disconnect controls in external
  mode; and a Settings control that opens the corresponding configuration.

Removing the widget removes only its subscription. The engine lifetime belongs to the extension
host, so removing or closing a dashboard never terminates the engine. Synthetic demonstration
data is labelled and is never presented as live operational data.

## 7. Multiple instances, port conflicts and reconnection

- Each extension instance registers a unique protocol participant identity, so several Moriarty
  worktrees and extension instances never collide on the engine's participant routing.
- A managed instance only ever terminates the subprocess it spawned itself.
- If the configured port is occupied by another instance's engine, the new engine reports the
  binding failure explicitly on standard error, exits with failure, and the dashboard shows the
  reported cause. Ports are never silently reselected.
- A connection that is lost after establishment is re-attempted within a bounded reconnection
  window and then reported explicitly; it is not silently retried forever. No additional engine
  process is launched because an endpoint is temporarily unavailable.
- Configuration changes are handled at runtime: disabling stops the integration, and enabling
  with automatic startup starts or connects when nothing is running.

## 8. Verification

Operational verification lives in `src/test/standalone/native-engine-production.standalone.ts`
and exercises the actual native executable in separate operating-system processes over real
TCP: managed production startup, capability discovery, native filesystem invocation against
the isolated storage root, diagnostic updates, graceful shutdown, external-engine survival
after disconnection, missing executables, invalid configuration, occupied ports and unexpected
engine termination. The pre-existing coverage
(`native-engine-diagnostics.standalone.ts`, `native-capability-bridge.standalone.ts`,
`native-protocol.standalone.ts`) and the native CTest suite are unchanged.

Run them with the repository harness:

```text
npm run test:sqlite -- --file=native-engine-production.standalone.ts
ctest --test-dir engine/build --output-on-failure
```