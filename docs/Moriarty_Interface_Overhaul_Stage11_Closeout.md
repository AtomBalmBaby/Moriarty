# Moriarty Interface Overhaul - Stage 11 Canvas Reconciliation

## Status

Stage 11's original Chat replacement mechanism is rejected and removed. The reconciliation establishes an independent Moriarty canvas and supports simultaneous, location-specific native Canvas hosts.

## Architecture delivered

- Added independently registered Moriarty Canvas hosts for primary-sidebar, secondary-sidebar, editor-area and lower-panel placement.
- Added `moriarty.interface.canvas.locations` with `["primary-sidebar"]` as the default and live configuration updates.
- All Canvas locations share one widget manager, journal, runtime and authoritative Moriarty backend; each host filters its widgets by a stable location identity.
- The Canvas uses the top-level `moriarty-canvas-view` activity-bar container and an independent panel view; it is not registered inside the existing Moriarty/Chat `twinny-sidebar-view` container.
- Retained the existing production Chat implementation and React Virtuoso transcript unchanged.
- Removed `moriarty.interface.classic`; no settings.json flag substitutes or replaces Chat.
- The canvas is a blank presentation host. Classic remains a future composition and is not the canvas implementation.
- Canvas add/remove lifecycle delegates widget creation and disposal to the existing widget manager, registry and runtime.
- Canvas placements use existing layout/presentation persistence infrastructure, while active conversation identity is read from authoritative global session state.
- Canvas lifecycle is presentation-only: recreating or hiding a view does not own or restart inference, provider selection or authoritative session state.


## Native placement

- Primary sidebar: `moriarty.canvas.primary` is a top-level Canvas view under `moriarty-canvas-view`.
- Secondary sidebar: `moriarty.canvas.secondary` is a separate registered view that can coexist with the primary Canvas and Chat sidebar surfaces.
- Editor area: `moriarty.canvas.editor` creates or reveals an independent editor webview panel.
- Bottom panel: `moriarty.canvas.panel` uses an independently registered panel view.
- Empty configuration disables all Canvas hosts; arbitrary combinations and all four locations can be enabled simultaneously.

## Boundaries

- No Stage 12 Dashboard implementation.
- No provider repair or unrelated interface modernization.
- No retirement or rewrite of the original Chat interface.
## Verification

- `npm run build-tests` and `npm run build` pass.
- VS Code native Canvas suite passes: simultaneous hosts, live configuration, and production Chat coexistence.
- Widget layouts are filtered and persisted by Canvas location; view recreation restores presentation state without backend recreation.
- Package `moriarty-multi-canvas.vsix` is installable for maintainer evaluation.
- Native placement is exercised through VS Code commands, manifest registration and the integration harness; final visual interaction remains a maintainer review.
