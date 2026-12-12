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

## Post-acceptance update: first functional widget

The maintainer visually accepted the simultaneous multi-canvas implementation. Independent widget membership and dynamic configuration-driven visibility were verified; manual relocation of the secondary sidebar canvas is acceptable.

- Removed the redundant internal Canvas heading and location label from the canvas webview; the native VS Code container already identifies the canvas. Widget-management controls (widget-type picker, Add and Remove) remain.
- Added the first functional widget: a digital clock registered as the `clock` widget type through the existing widget registry, displaying local 24-hour HH:mm:ss time and updating once per second.
- The canvas host remains agnostic about the widgets it hosts: it forwards opaque widget type ids to the widget manager and renders through a presentation-side renderer map (`src/webview/widget-renderers.tsx`). No clock-specific logic lives in the canvas host.
- Clock instances are independent within and across canvases. Each instance owns its timer and clears it on removal or disposal; removing one clock releases its resources without affecting other instances.
- Clock rendering adapts to available widget dimensions through container-query sizing and follows the active VS Code theme through theme variables.
- Completely blank canvases remain supported: an empty or fully hidden layout still presents the blank-canvas state.
- Architectural clarification: Agent Bench is a composition of individual reusable widgets, not a single monolithic widget. Classic, Dashboard and Agent Bench are arrangements of widgets hosted by the common canvas architecture. Their composition development has not started.

## Verification: post-acceptance widget update

- `npm run build-tests`, `npm run lint` and `npm run build` pass (exit 0).
- Standalone clock suite passes: 5 tests covering 24-hour HH:mm:ss formatting, registry registration, renderer dispatch, four-canvas instance independence, removal releasing only the removed instance, recreation, layout persistence and restoration, and jsdom rendering with per-second live updates, multiple independent instances and timer release on removal and disposal.
- Full standalone suite passes: 1740 passing, 0 failing, 9 skipped, exit 0.
- VS Code Canvas integration suite passes: 3 passing (simultaneous placements, Chat coexistence, live configuration), exit 0.
- A pre-existing stale Stage 6 registry count assertion was corrected to assert the read-only foundation types without a brittle exact count; it had failed on HEAD before this change (expected 2, actual 8).
- A fresh VSIX was packaged for maintainer evaluation; final visual interaction remains a maintainer review.

## Post-acceptance update: canvas settings gear menu

- The widget-type dropdown and Add button were replaced by a gear icon button (the VS Code `settings-gear` cogwheel codicon) anchoring a compact hierarchical popup menu.
- Menu structure: "Add widget" expands to widget leaves grouped under registry-declared categories (Core, Diagnostics, Classic, Utilities); "Layout" carries placeholder Import/Export entries. Category names come from widget registry metadata (`category` on type registrations) and are never hardcoded into the canvas.
- Each entry is a full-width row; branches carry directional chevrons (right collapsed, down expanded); child entries share consistent indentation steps; labels never wrap horizontally (ellipsis truncation).
- The popup is absolutely positioned below the gear and clamped to the webview boundaries (max-width/max-height with scroll), so opening it never alters the canvas layout.
- Outside clicks and Escape dismiss the menu; selecting a widget leaf reports its type id upward and dismisses the menu. The canvas host stays agnostic about what it hosts.
- A prior defect was fixed: discovery previously returned bare id strings, rendering empty dropdown options; it now returns {id, title, category} pairs, and the provider validates selections against discovered ids.
- The menu is rendered from a declarative entry model (`CanvasMenu`): branches, group headers and leaves are data, so future canvas configuration functions extend the menu with model entries rather than markup, keeping the implementation reusable.
- The gear uses the `settings-gear` codicon, the actual cogwheel in the bundled codicon font; the previously shipped `codicon-settings` glyph renders as adjustment sliders in that font.
