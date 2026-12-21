/**
 * The Canvas webview stylesheet, kept as an exported constant so the layout
 * contract is verifiable without a live VS Code host: the settings popup is
 * absolutely positioned, so opening it never reflows the canvas, and every
 * colour comes from an existing VS Code theme variable.
 */
export const MORIARTY_CANVAS_STYLES = `
    html, body, #moriarty-canvas { width: 100%; height: 100%; margin: 0; }
    .moriarty-canvas { height: 100%; display: flex; flex-direction: column; background: var(--vscode-editor-background); color: var(--vscode-editor-foreground); }
    .moriarty-canvas-controls { display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--vscode-panel-border); }

    .moriarty-canvas-menu-root { position: relative; display: flex; }
    .moriarty-canvas-menu-gear { display: inline-flex; align-items: center; justify-content: center; color: var(--vscode-foreground); background: transparent; border: 0; border-radius: 4px; padding: 4px 6px; cursor: pointer; opacity: 0.6; }
    .moriarty-canvas-menu-gear:hover, .moriarty-canvas-menu-gear[aria-expanded="true"] { opacity: 1; background: var(--vscode-editorWidget-background); }
    .moriarty-canvas-menu-gear:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }

    .moriarty-canvas-menu {
      --moriarty-menu-indent: 12px;
      position: absolute; top: calc(100% + 4px); right: 0; z-index: 30;
      width: max-content; min-width: 200px;
      max-width: min(280px, calc(100vw - 24px));
      max-height: min(60vh, calc(100vh - 56px));
      overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain;
      margin: 0; padding: 4px 0; list-style: none;
      background: var(--vscode-editorWidget-background);
      border: 1px solid var(--vscode-panel-border);
      box-shadow: 0 2px 8px var(--vscode-widget-shadow);
    }
    .moriarty-canvas-menu-group { margin: 0; padding: 0; list-style: none; }
    .moriarty-canvas-menu-item { margin: 0; }
    .moriarty-canvas-menu-row {
      display: flex; align-items: center; gap: 6px; width: 100%;
      background: transparent; border: 0; font: inherit; color: inherit;
      text-align: left; cursor: pointer;
      padding: 4px 8px; padding-inline-start: 8px; white-space: nowrap;
    }
    .moriarty-canvas-menu-row:hover:not([disabled]) { background: var(--vscode-list-hoverBackground); }
    .moriarty-canvas-menu-row:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
    .moriarty-canvas-menu-row[disabled] { opacity: 0.45; cursor: default; }
    .moriarty-canvas-menu-depth-1 { padding-inline-start: calc(8px + var(--moriarty-menu-indent) * 1); }
    .moriarty-canvas-menu-depth-2 { padding-inline-start: calc(8px + var(--moriarty-menu-indent) * 2); }
    .moriarty-canvas-menu-depth-3 { padding-inline-start: calc(8px + var(--moriarty-menu-indent) * 3); }
    .moriarty-canvas-menu-chevron { width: 14px; flex: none; display: inline-flex; justify-content: center; opacity: 0.7; }
    .moriarty-canvas-menu-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .moriarty-canvas-menu-category {
      padding: 4px 8px; padding-inline-start: calc(8px + var(--moriarty-menu-indent) * 1);
      font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em;
      color: var(--vscode-descriptionForeground);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .moriarty-canvas-menu-separator { height: 1px; margin: 4px 8px; background: var(--vscode-panel-border); }

    .moriarty-canvas-grid { flex: 1; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; align-content: start; padding: 12px; overflow: auto; }
    .moriarty-canvas-empty { grid-column: 1 / -1; min-height: 180px; display: grid; place-items: center; border: 1px dashed var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
    .moriarty-canvas-widget { min-height: 120px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editorWidget-background); padding: 12px; container-type: inline-size; display: flex; flex-direction: column; }
    .moriarty-canvas-widget-placeholder { flex: 1; display: flex; flex-direction: column; gap: 6px; }
    .moriarty-canvas-widget-remove { align-self: flex-end; margin-top: auto; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 0; padding: 4px 8px; cursor: pointer; }
    .moriarty-clock { flex: 1; display: flex; align-items: center; justify-content: center; min-height: 0; overflow: hidden; }
    .moriarty-clock-time { font-variant-numeric: tabular-nums; font-weight: 600; font-size: clamp(1.25rem, 22cqi, 3rem); letter-spacing: 0.02em; }
    .moriarty-native-engine { flex: 1; display: flex; flex-direction: column; gap: 8px; min-height: 0; overflow: auto; font-size: 12px; }
    .moriarty-native-engine-header { display: flex; align-items: baseline; gap: 8px; }
    .moriarty-native-engine-title { font-weight: 600; }
    .moriarty-native-engine-badge { font-size: 10px; letter-spacing: 0.06em; padding: 1px 6px; border: 1px solid var(--vscode-panel-border); border-radius: 3px; color: var(--vscode-descriptionForeground); }
    .moriarty-native-engine-status { font-weight: 600; }
    .moriarty-native-engine[data-connection="connected"] .moriarty-native-engine-status { color: var(--vscode-charts-green); }
    .moriarty-native-engine[data-connection="disconnected"] .moriarty-native-engine-status,
    .moriarty-native-engine[data-connection="spawn-failed"] .moriarty-native-engine-status { color: var(--vscode-errorForeground); }
    .moriarty-native-engine-stale { opacity: 0.6; }
    .moriarty-native-engine-stale-note { color: var(--vscode-descriptionForeground); font-style: italic; }
    .moriarty-native-engine-note { color: var(--vscode-descriptionForeground); }
    .moriarty-native-engine-overview { display: flex; flex-wrap: wrap; gap: 12px; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
    .moriarty-native-engine-list-title { font-weight: 600; }
    .moriarty-native-engine-table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
    .moriarty-native-engine-table th { text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--vscode-descriptionForeground); border-bottom: 1px solid var(--vscode-panel-border); padding: 2px 6px; }
    .moriarty-native-engine-table td { padding: 3px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
    .moriarty-native-engine-state-initializing { color: var(--vscode-charts-yellow); }
    .moriarty-native-engine-state-error { color: var(--vscode-errorForeground); font-weight: 600; }
    .moriarty-native-engine-state-shutdown { color: var(--vscode-charts-purple); }
    .moriarty-native-engine-state-finished { color: var(--vscode-charts-green); }
    .moriarty-native-engine-controls { display: flex; gap: 6px; flex-wrap: wrap; }
    .moriarty-native-engine-controls button { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 0; padding: 3px 8px; cursor: pointer; border-radius: 3px; }
    .moriarty-native-engine-error { color: var(--vscode-errorForeground); }
    .moriarty-context-section { display: flex; flex-direction: column; gap: 8px; }
    .moriarty-context-charts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: start; }
    .moriarty-context-chart { min-width: 0; text-align: center; }
    .moriarty-context-chart-title { font-weight: 600; margin-bottom: 2px; }
    .moriarty-context-chart svg { width: 100%; max-width: 220px; aspect-ratio: 1; overflow: visible; }
    .moriarty-context-value { fill: var(--vscode-editorForeground); font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums; }
    .moriarty-context-total { fill: var(--vscode-descriptionForeground); font-size: 10px; font-variant-numeric: tabular-nums; }
    .moriarty-context-percent { fill: var(--vscode-editorForeground); font-size: 11px; font-weight: 600; }
    .moriarty-context-promote { fill: #ffb86c; font-size: 12px; font-weight: 700; letter-spacing: 0.04em; }
    .moriarty-context-candidate-centre { cursor: pointer; outline: none; }
    .moriarty-context-candidate-centre[aria-disabled="true"] { cursor: not-allowed; opacity: 0.6; }
    .moriarty-context-candidate-centre:focus text { filter: brightness(1.25); }
    .moriarty-context-progress { transition: stroke-dasharray 16ms linear; }
    .moriarty-context-reduction { font-weight: 600; text-align: center; font-variant-numeric: tabular-nums; }
    @container (max-width: 380px) { .moriarty-context-charts { grid-template-columns: 1fr; } }

    @container (max-width: 380px) { .moriarty-native-engine-narrow-hide { display: none; } }
`