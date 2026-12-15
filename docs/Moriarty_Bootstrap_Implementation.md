# Moriarty Bootstrap: Extension Lifecycle and One-Shot Continuation

**Revision:** 1.2 — implementation record, 2026-12-13 (live acceptance on the approval-free build)
**Scope:** The `bootstrap` hierarchical tool namespace, its configuration gate, startup continuation consumption, and installed-extension hashing
**Audience:** Moriarty implementers and maintainers

**Authority:** Bootstrap implementation record. Public hierarchy, `man()`, shared `grep()`,
parameters and response conventions are governed by
[Moriarty Hierarchical Design](Moriarty_Hierarchical_Design.md), revision 3.3.

## 1. Purpose

Bootstrap lets Moriarty install VSIX packages, reload its host editor, and automatically
resume the originating conversation after the reload — so it can build, install and test a
new version of itself without operator intervention between the steps. It also supports
installing other extensions during ordinary extension development. It is a small,
self-contained lifecycle utility: no separate database, update manager, conversation engine
or authorization subsystem was introduced.

## 2. Configuration and availability

The boolean setting `moriarty.bootstrap.enabled` (default `false`, machine scope) decides
availability:

- **Enabled:** the `bootstrap` tool joins the normal tool inventory (`workspaceTools` extras),
  the hierarchical registry (`moriartyHierarchy`), and the generated instructions, like any
  other native tool.
- **Disabled:** the host never constructs the tool, so the namespace is never registered.
  Bootstrap is absent from the model-facing inventory, discovery results and generated
  instructions, and no prompt teaches the model about unavailable Bootstrap operations.

The gate lives in `Chat.nativeBootstrapTool()` (`src/extension/chat/index.ts`), which returns
nothing when the setting is off or no runtime exists for the host; `ToolExtras.bootstrap`
(`src/extension/tools/workspace.ts`) carries the tool into the inventory only when supplied.

The availability setting belongs to the `moriarty` section, so it is read against the **root**
configuration through `bootstrapEnabled` (`src/extension/bootstrap/service.ts`) with its full
dotted key `BOOTSTRAP_ENABLED_SETTING`. It is deliberately *not* read from the extension's own
`twinny` configuration section, which `Chat`'s inherited `config` covers: resolving
`moriarty.bootstrap.enabled` there would look for `twinny.moriarty.bootstrap.enabled`, a key
that does not exist, and the tool would never be offered. A focused test pins the key against
the manifest declaration so this cannot regress.

## 3. Public contract

One public tool namespace, `bootstrap`, registered on the existing `moriartyHierarchy`
registry and dispatched with `parseChain` / `invokeChain` — the same conventions as `git`
and `browser`. Model-facing invocations are JSON-value dotted calls or the typed
`operation` compatibility form.

| Method | Parameters | Result type | Side effects | Authorization |
|---|---|---|---|---|
| `bootstrap.install` | `pathname` (required, string): the pathname of a local `.vsix` package | `bootstrap_install` | Installs through the host's native `workbench.extensions.installExtension` command, passing the VSIX as a `Uri`; that command accepts an extension id or a VSIX Uri, and `extensions.installVSIX` is not registered in the editor into the current instance's extension environment, respecting its profile and extension-directory isolation. Any valid VSIX, including one with the same version number as an installed extension. | Authorized by the availability setting; no per-operation prompt. |
| `bootstrap.enable` | `message` (optional, string): the continuation instruction; default `"We're back."` | `bootstrap_continuation` | Arms the persistent one-shot continuation of the originating conversation: conversation identity, operation identity, pending flag and message, persisted in the instance's state store. Survives host termination, reload and extension replacement. Does not initiate a reload. | Authorized by the availability setting; no per-operation prompt. |
| `bootstrap.disable` | none | `bootstrap_continuation` | Clears the pending one-shot continuation, independently of the availability setting. | Authorized by the availability setting; no per-operation prompt. |
| `bootstrap.reload` | none | `bootstrap_reload` | Invokes the host's native `workbench.action.reloadWindow` (Developer: Reload Window), scheduled after this tool's result is delivered, so the operation and its outcome are recorded first. Works whether or not a continuation is armed; the reload is an intentional interruption with the conversation available for continuation. | Authorized by the availability setting; no per-operation prompt. |
| `bootstrap.query` | none | `bootstrap_status` | Read: reports `runningHash`, `installedHash`, `matches`, `pending`, and `message` when a continuation is pending. | None. |
| `bootstrap.man()` | address scope through the hierarchy | common manual/discovery result | Returns applicable Bootstrap contracts and instructions. | None. |

**Parameter vocabulary.** The VSIX location uses the universal `pathname` concept (the
canonical full-pathname contract from `docs/Moriarty_Hierarchical_Design.md` §6 and
`src/extension/hierarchical/vocabulary.ts`): `path` denotes a directory everywhere else, so
the assignment brief's illustrative `{path: …}` maps to `pathname` here. `message` carries
the continuation instruction text.

**Separation of operations.** Installation, continuation arming and reloading are separate:
arming never reloads, installing never arms or reloads, and reloading never clears the
pending continuation — startup consumption does.

**Authorization.** The operator opt-in through `moriarty.bootstrap.enabled` is the
authorization for every Bootstrap operation. No per-operation approval prompt is introduced, so
installation, arming and reloading run unattended once the setting is on — which is what makes
self-bootstrap possible without operator intervention between the steps. The tool still
classifies `install` and `reload` as non-read-only (`readOnlyFor`): that governs answer caching
and source resolution, not operator consent.
## 4. Installation and running hashes

`src/extension/bootstrap/service.ts` implements a simple deterministic installation
identity (not cryptographic attestation):

- `hashExtensionDirectory` walks the directory recursively, sorts relative paths, and hashes
  relative path plus content with SHA-256. No timestamps, absolute paths or enumeration order
  enter the hash, so identical installed contents produce identical hashes.
- The **running hash** is computed once at activation (`src/index.ts` sets the runtime) from
  the running extension's directory and retained in memory for the host's lifetime.
- The **installed hash** is recomputed on demand from the highest-version installation
  directory for the extension identifier under the extensions root — reflecting a replacement
  the host installer places in a different directory. With no matching installation (a
  development host), the running directory is the installation.

No changes to VSIX packaging, build manifests, embedded signatures or version conventions
were required.

## 5. Startup continuation

`src/extension/bootstrap/continuation.ts` and `BaseProvider.consumeBootstrapContinuation`
(`src/extension/webview/base.ts`) integrate consumption into the existing startup lifecycle.
Once the sidebar (webview, conversation and provider infrastructure) is ready:

1. The pending record is read from the instance's persistent state and **persistently cleared**
   before any provider inference starts, so later reloads never replay the same continuation.
2. The originating conversation is restored from the existing conversation store
   (`ConversationHistory`), made active if another conversation is open.
3. The conversation is updated with the continuation message as an internal user instruction
   and resumed through the established continuation machinery
   (`Chat.completion` with `{kind: "continue"}`), preserving the original conversation,
   completed tool results, context-management state and outstanding assignment.
4. The availability setting remains enabled; only the one-shot pending flag is cleared.

Bootstrap works whether the reload came from `bootstrap.reload()` or was done manually in the
editor. The pending record lives in `context.globalState` — the existing per-instance storage
boundary — so separate editor instances (One, Two, Three and Proper) hold independent pending
state.

## 6. Modules

| Module | Role |
|---|---|
| `src/extension/bootstrap/service.ts` | Pure-Node lifecycle service: hashing, pending state, install/reload through injected host functions; the per-host runtime holder. |
| `src/extension/bootstrap/tool.ts` | The public `bootstrap` tool: hierarchical registration, envelopes, typed compatibility form. |
| `src/extension/bootstrap/continuation.ts` | One-shot startup consumption ordering and message composition. |
| `src/index.ts` | Activation: constructs the runtime with the host's `workbench.extensions.installExtension` and `workbench.action.reloadWindow`, computes the running hash. |
| `src/extension/chat/index.ts` | Availability gate, tool construction with conversation/operation identity, inventory exposure. |
| `src/extension/webview/base.ts` | Sidebar-ready consumption hook. |
| `src/extension/tools/workspace.ts` | `ToolExtras.bootstrap` inventory entry. |

## 7. Verification

`src/test/standalone/bootstrap.standalone.ts` covers registration according to the setting,
absence when the host supplies no tool, install dispatch and result reporting, same-version
install dispatch with no approval prompt, optional and default continuation messages, arming,
persistence across a replacement host, cancellation, one-shot consumption with the flag
cleared before inference, originating-conversation selection, reload scheduling after the
result, deterministic hashing, running-hash retention across content changes, reactivation
matching, and installation/reload independence.