# Moriarty Interface Overhaul - Stage 11 Canvas Reconciliation

## Status

Stage 11's original Chat replacement mechanism is rejected and removed. The reconciliation establishes an independent Moriarty canvas and is ready for maintainer native placement review.

## Architecture delivered

- Added an independently registered Moriarty Canvas with primary-sidebar, secondary-sidebar, editor-tab and bottom-panel launch paths.
- The Canvas uses the top-level `moriarty-canvas-view` activity-bar container; it is not registered inside the existing Moriarty/Chat `twinny-sidebar-view` container.
- Retained the existing production Chat implementation and React Virtuoso transcript unchanged.
- Removed `moriarty.interface.classic`; no settings.json flag substitutes or replaces Chat.
- The canvas is a blank presentation host. Classic remains a future composition and is not the canvas implementation.
- Canvas add/remove lifecycle delegates widget creation and disposal to the existing widget manager, registry and runtime.
- Canvas placements use existing layout/presentation persistence infrastructure, while active conversation identity is read from authoritative global session state.
- Canvas lifecycle is presentation-only: moving, closing or recreating a view does not own or restart inference, provider selection or authoritative session state.
- Native commands open or relocate the canvas without settings.json changes; it coexists with the existing Chat view.


## Native placement

- Primary sidebar: `moriarty.canvas.primary` is a top-level Canvas view under `moriarty-canvas-view`, alongside the existing Moriarty container.
- Secondary sidebar: `moriarty.canvas.secondary` moves the registered primary view to VS Code's secondary sidebar.
- Editor area: `moriarty.canvas.editor` creates or reveals an independent webview panel.
- Bottom panel: `moriarty.canvas.panel` uses an independently registered panel view.

## Boundaries

- No Stage 12 Dashboard implementation.
- No provider repair or unrelated interface modernization.
- No retirement or rewrite of the original Chat interface.
## Verification

- `npm run build-tests` and `npm run build` pass.
- Focused standalone widget/Classic suites pass.
- VS Code native Canvas suite passes 2/2: all four native placements and production Chat coexistence.
- Package `moriarty-canvas-stage11.vsix` is installable for maintainer evaluation.
- Native placement was exercised through VS Code commands and manifest registration; final visual interaction remains a maintainer review.
