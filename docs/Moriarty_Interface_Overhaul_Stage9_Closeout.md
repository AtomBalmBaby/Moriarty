# Moriarty Interface Overhaul - Stage 9 Closeout

## Status

Stage 9 — Widget Manager and native canvas placement: complete, pending maintainer review.

## Scope delivered

- Added `UiFrameworkWidgetManager` over the existing Stage 7 widget registry/runtime.
- Added discovery, create, remove, move, clone, reset, hide and reopen lifecycle operations.
- Added independent layout/presentation persistence through VS Code global state.
- Integrated Agent Bench layout state with the existing lower-panel and editor-host UI Lab paths.
- Preserved logical widget identity, binding state and subscription counts during move operations.
- Added a capability contract that reports primary-sidebar, lower-panel and editor-area support while explicitly reporting secondary-sidebar and floating canvases unavailable.
- Kept live/history/replay/synthetic isolation unchanged; layout restoration and hide/reopen operations do not publish pipeline events.

## Native host findings

- VS Code lower-panel webview view: demonstrated through the existing `moriarty.agentBench` view provider.
- VS Code editor-area webview panel: demonstrated through the existing `createWebviewPanel` UI Lab host.
- Primary sidebar: available through the existing activity-bar host pattern, but no arbitrary cross-container docking claim is made by this stage.
- Secondary sidebar: not exposed by the repository's VS Code `viewsContainers`/`views` contribution, so it is reported unavailable.
- Floating/fifth canvas: no VS Code API or repository host seam was verified, so it is explicitly unavailable rather than simulated.

## Acceptance

- Move preserves the logical instance without duplicate subscriptions: passed.
- Clone has independent presentation state and shared read-only runtime objects: passed.
- Failed move/reload leaves the original instance intact: passed.
- Layout restoration cannot dispatch live requests: passed.
- Native resize/reopen behavior remains independent of production chat: passed.
- Floating-window behavior is explicitly reported unavailable: passed.

## Verification

- `npm run build-tests`: passed.
- `npm run build`: passed.
- Stage 9 standalone: 6/6 passing.
- Stage 8 Agent Bench standalone: 9/9 passing.
- Stage 7 widget runtime standalone: 10/10 passing.
- Touched-file ESLint: passed with zero errors.
- `git diff --check`: passed.

## Changed files

- `src/extension/ui-framework/widget-manager.ts`
- `src/extension/webview/lab.ts`
- `src/index.ts`
- `src/test/standalone/widget-manager.standalone.ts`
- `docs/Moriarty_Interface_Overhaul_Implementation_Plan.md`
- `docs/Moriarty_Interface_Overhaul_Stage9_Closeout.md`

## Commit

- Implementation commit: `73c244e11ebafa0ebe005373605f086059f7d30a`.
- Reconciliation commit: `1c39594b35b96288cbeff8debd4232451c55615b`.

## Boundary

Stage 9 is complete. Stage 10 was not started.
