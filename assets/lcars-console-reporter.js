'use strict';
/*
 * LCARS console interaction reporter.
 *
 * Purpose: give deterministic, measured CSS-viewport coordinates for the LCARS controls, and record
 * real pointer events so a failed click is attributable to targeting (wrong coordinate) or delivery
 * (event never reached the control), instead of being estimated from a screenshot.
 *
 * This file is NOT wired automatically. Add it to the LCARS dev console by one of:
 *   - pasting it into the page source (a <script> block), or
 *   - evaluating it in DevTools (console paste) for a quick session-only run.
 * Nothing here calls a DOM handler directly; every recorded event comes from a real dispatched
 * pointer event, so a passing run is genuine browser input rather than simulated success.
 *
 * Selectors below are best-effort guesses from observed screenshots. Confirm which match and adjust
 * SELECTORS; controls that don't match are simply omitted from the report.
 */
(() => {
  const TRACE = [];
  const MAX_TRACE = 40;
  const two = (n) => Number(n).toFixed(2);

  // Best-effort selectors for the controls seen on the LCARS dev console. Adjust to the real DOM.
  const SELECTORS = [
    '[data-target]',            // preferred: tag targets with data-target="..." yourself
    '#test-light', '.test-light', '[data-control="test-light"]',
    '#selector-prev', '#selector-next',
    '[data-control="selector-prev"]', '[data-control="selector-next"]',
    'button', '[role="button"]', 'custom-element',
  ];

  const nodeDesc = (n) => {
    if (!n) return 'null';
    if (n === document) return '#document';
    if (n === window) return '#window';
    const el = n;
    if (el.tagName) return el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.getAttribute && el.getAttribute('data-target') ? '[' + el.getAttribute('data-target') + ']' : '');
    return String(n.nodeName || n);
  };
  const composedDesc = (e) => (e.composedPath ? e.composedPath().map(nodeDesc) : ['unavailable']);
  const pos = (e) => `${two(e.clientX)}, ${two(e.clientY)}`;

  function record(kind, e) {
    TRACE.unshift({ kind, coordinate: pos(e), target: nodeDesc(e.target), composed: composedDesc(e), isTrusted: e.isTrusted });
    TRACE.splice(MAX_TRACE);
    paint();
  }

  function centerOf(el) {
    const r = el.getBoundingClientRect();
    return {
      x: Number((r.x + r.width / 2).toFixed(2)),
      y: Number((r.y + r.height / 2).toFixed(2)),
      w: Number(r.width.toFixed(2)),
      h: Number(r.height.toFixed(2)),
      inViewport: r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
    };
  }

  // Tag controls with data-target so the reporter and the clicker agree on names.
  function tagControls() {
    const seen = new Set();
    for (const sel of SELECTORS) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (seen.has(el)) continue;
        seen.add(el);
        const label = el.id || el.getAttribute('data-target') || (el.textContent || '').trim().slice(0, 24) || el.tagName.toLowerCase();
        if (!el.dataset.target) el.dataset.target = label;
      }
    }
  }

  // Attach recorders to every tagged control so events crossing shadow boundaries keep composed paths.
  function attach() {
    tagControls();
    document.querySelectorAll('[data-target]').forEach((el) => {
      if (el.__lcarsReported) return;
      el.__lcarsReported = true;
      el.addEventListener('pointerdown', (e) => record('pointerdown', e));
      el.addEventListener('pointerup', (e) => record('pointerup', e));
      el.addEventListener('click', (e) => record('click', e));
    });
    paint();
  }

  function paint() {
    const pre = document.getElementById('lcars-trace');
    if (pre) pre.textContent = TRACE.length ? TRACE.map((t) => `${t.kind} ${t.coordinate} target=${t.target} isTrusted=${t.isTrusted} path=[${t.composed.join(' > ')}]`).join('\n') : '—';
  }

  function report() {
    const controls = [...document.querySelectorAll('[data-target]')].map((el) => {
      const c = centerOf(el);
      return { target: el.dataset.target, id: el.id || null, ...c, label: (el.textContent || '').trim().slice(0, 24) };
    });
    return {
      viewport: { width: innerWidth, height: innerHeight, dpr: Number(devicePixelRatio.toFixed(4)) },
      visibility: document.visibilityState,
      focus: document.hasFocus(),
      controls,
      trace: TRACE.slice(0, MAX_TRACE),
    };
  }

  window.__lcars = {
    ready: true,
    version: 1,
    targets: () => [...document.querySelectorAll('[data-target]')].map((el) => { const c = centerOf(el); return { target: el.dataset.target, x: c.x, y: c.y, width: c.w, height: c.h, inViewport: c.inViewport }; }),
    report,
    rescan: () => { attach(); return report(); },
    reset: () => { TRACE.length = 0; paint(); },
  };

  attach();
  // Re-measure when layout changes so centers stay current as the page repaints entity state.
  window.addEventListener('resize', () => setTimeout(() => window.__lcars.rescan(), 200));
  setInterval(() => window.__lcars.rescan(), 1000);
})();