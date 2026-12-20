# Moriarty Mission 11.4 — FlexTool Widget Infrastructure

**Mission:** a general-purpose widget host named FlexTool that displays the contents
of the selected item in WAS — Conversation History.
**Branch:** `feature/native-engine` (base: `c2bd930a`, the branch head before this mission).
**Status:** implemented, regression-covered, built and committed. Remaining work is
operator-level live browser acceptance.

This record lets a fresh chat resume Mission 11.4 without re-deriving the architecture.
Read `docs/native-engine/Native_Coding_Conventions.md` for the governing conventions and
`docs/native-engine/Mission_11.2_Web_Interface.md` for the browser interface baseline.

## 1. What the mission required

Introduce FlexTool as a canvas widget inside the canvas, hosting interchangeable
information-presentation widgets selected according to the type of information being
inspected. Make historical entries selectable, provide one default content widget that
presents complete contents for every record kind, and establish an architecture in which
specialized widgets are added by registration rather than by changing the host.

Explicitly out of scope: specialized tool widgets, compact history entries, hover previews,
NOW redesign, inference/context/agentic-loop changes, and any second history store.

## 2. What is implemented (all committed)

### Content-widget registry — `engine/web/js/widgets/flextool-registry.js` (new)

The reusable resolution mechanism. It holds registered specifications in registration
order, matches a record against each specification's own predicate, and reports the
canonical identity a record resolves under. A universal fallback covers every record no
specialized widget claims; absence of a fallback is reported as absence, never invented.

It also owns the single definition of a record's stable identity — `recordIdentity()` —
its record identity when it has one, otherwise its sequence position. The history entries
and the presentation host both use it, so a selection never keys on a differently derived
identity.

The registry knows nothing about any particular tool. Adding a specialized presentation is
registration; it is never a new branch in a host.

Common interfaces documented at the top of the file:

- specification: `{ id, title, appliesTo(record), create() }`
- instance: `{ id, title, mount(container), update(record), dispose() }`

### Default content widget — `engine/web/js/widgets/content-default.js` (new)

The universal presentation. It shows the record's own identity facts, the complete committed
content with line breaks and whitespace intact, and the committed payload in readable form —
a structured payload pretty-printed, an unparsable payload shown exactly as committed.
Nothing is truncated, summarized or rewritten. Content is rendered as data through text
nodes only, so no element is ever produced from committed text and selection/copying stay
reliable. It works for every record kind the engine commits and for any kind added later,
because it reads the record as it is.

### FlexTool host — `engine/web/js/widgets/flextool.js` (new)

An independent persistent frontend state machine whose lifecycle is expressed by its state
alone: `IDLE` when nothing is presented, `PRESENTING` when one committed record is.

- It resolves the record through the registry, creates the instance, mounts it into a stable
  host container, updates it, and disposes it on retirement.
- One independent instance per hosted widget. A different widget retires the current instance
  and mounts the new one; the same widget keeps its instance, so an unrelated refresh never
  recreates it.
- Selection is interface state `{ sessionId, recordKey }` held by the host. A selection
  belongs to the session it was made in: a different session resolves it rather than
  carrying it across sessions. A record that is no longer committed presents nothing, but
  the operator's pin is not silently erased by a transient absence.
- It reads committed records from `app.state.history`. It is not an information authority
  and holds no history of its own.

### WAS selection — `engine/web/js/widgets/conversation.js` (changed)

- Each rendered entry is clickable and carries its stable record identity
  (`data-record-key`). Clicking pins that identity for presentation.
- A drag that selects text is ordinary text selection: when a selection is active the click
  leaves the pinned choice alone.
- The pinned entry is visually distinguishable through a `selected` class computed from the
  host's pinned key, so the visual state and the presentation never diverge.
- Incremental reconciliation, chronological ordering, autoscroll and the record-text
  presentation are unchanged. Nothing was truncated or redesigned.
- A history load now announces the change to FlexTool as well, so the presented contents
  follow committed history.

### Canvas registration — `engine/web/index.html`, `engine/web/js/app.js`, `engine/web/css/style.css`

- A `flextool` panel section joins the canvas, so the existing `setupCanvas()` positions it
  and binds dragging and resizing to it exactly as for every other panel, and `saveLayout()`
  persists its placement.
- `DEFAULT_LAYOUT` gains a `flextool` position; an operator's stored layout without the entry
  falls back to the default, which the existing loader already does per panel.
- `app.widgets.flextool` is registered in the existing widget collection, so it is mounted and
  refreshed by the same consolidated `requestAnimationFrame` render path.
- Script tags for the three new modules, with cache-busting versions, and stylesheet bump.
- Styles for the pinned entry and for the FlexTool label, record head, record text and
  payload block (`white-space: pre-wrap`, so long content scrolls inside the panel body).

## 3. Verification (actual)

- **Focused regression coverage:** `npm run test:web` (`node --test engine/web/tests/*_test.mjs`)
  — 8 tests, 8 passed, 0 failed, exit 0. The checks drive the real widget scripts through a
  purpose-built DOM shim (`engine/web/tests/dom-shim.mjs`), not a reimplementation:
  registry resolution by canonical operation identity with universal fallback; complete
  rendering for all nine committed record kinds including an unparsable payload and markup-like
  content rendered as data; click selection with visual state on both entries; an unrelated
  committed change updating the same instance without recreating it; a different widget retiring
  and remounting; session change resolving the pinned record; idle state when a record is no
  longer committed; preserved text selection; and a record without an identity keyed by its
  sequence position.
- **Syntax:** `node --check` exit 0 for `flextool-registry.js`, `content-default.js`,
  `flextool.js`, `conversation.js` and `app.js`.
- **Build:** `cmake --build engine/build` exit 0, every target built. No C++ changed; the
  engine serves the new assets from the web root unchanged.
- **Native CTest:** not rerun — no native source changed, and the build confirms the existing
  targets. Live browser acceptance is operator work.

## 4. Limitations and operator acceptance

- **Live browser acceptance is pending.** The panel's independent placement, dragging,
  resizing and layout persistence, and the presentation of every record type in a real browser
  are verified by construction and by the shim-driven checks, not in a live browser.
- **Hover previews and specialized widgets are deferred.** The architecture permits them:
  register a specification whose predicate claims a canonical operation identity, and the host
  mounts it without any host change. Transient hover previews are a later interface addition
  and must not replace the pinned selection.
- **No specialized renderer exists yet,** so every record kind is presented by the default
  widget. That is the mission's stated scope.

### Exact operator instructions for live acceptance

```text
# Build and start the engine as usual.
cmake --build engine/build
engine/build/moriarty-engine --engine-port=1701 \
  --providers-config=<path-to-existing-moriarty-provider-configuration> \
  --engine-storage-root=<isolated-storage-root>

# Run the focused frontend regression coverage.
npm run test:web

# Open the browser at http://localhost:1701, select a session, and:
#   1. click a history entry — FlexTool shows its complete contents;
#   2. click a tool invocation and a tool result — their payloads appear in readable form;
#   3. select text inside an entry — selection works and the pin does not move;
#   4. drag and resize the FlexTool panel, then reload — placement persists;
#   5. switch sessions — the pinned record resolves and nothing stale is presented.
```

## 5. Architectural boundaries preserved

- WAS remains the authoritative historical source; FlexTool reads committed records only.
- Selection is interface state in the browser; there is no additional conversation database
  or history store.
- Inference, context management, the agentic loop and the universal communication protocol
  are untouched.
- NOW is not redesigned.
- FlexTool holds no tool-specific execution or presentation logic.

## 6. How to resume in a fresh chat

1. Confirm the branch and base: `git status` on `feature/native-engine`; Mission 11.3 at `c2bd930a`.
2. Run `npm run test:web` (expect 20/20) and `cmake --build engine/build`.
3. Read this record and `docs/native-engine/Native_Coding_Conventions.md`.
4. The remaining work is operator-level live acceptance (§4), not further implementation.

### Key files

- `engine/web/js/widgets/flextool-registry.js` — resolution, canonical identity, stable record identity.
- `engine/web/js/widgets/content-subject.js` — the normalized subject for committed and evolving information.
- `engine/web/js/widgets/content-default.js` — the universal default presentation.
- `engine/web/js/widgets/content-host.js` — the single hosting state machine shared by FlexTool and NOW.
- `engine/web/js/widgets/flextool.js` — FlexTool's host and its pinned selection.
- `engine/web/js/widgets/current_activity.js` — NOW's host and its current-activity selection.
- `engine/web/js/widgets/conversation.js` — selectable WAS entries.
- `engine/web/tests/flex_tool_test.mjs`, `engine/web/tests/content_host_test.mjs`,
  `engine/web/tests/provider_choice_test.mjs`, `engine/web/tests/dom-shim.mjs` — focused coverage.

### Follow-up: shared hosting with NOW

NOW presents its information through the same registry and the same hosting interface as
FlexTool, so there is one hosting implementation and no separate live or historical version
of a widget:

- `content-subject.js` normalizes a committed WAS record and an evolving NOW activity item
  into one subject shape (`key`, `kind`, `provenance`, `operation`, `functionName`, `text`,
  `payload`, `facts`, `recordedAt`). No raw source is exposed, so a widget cannot drift into
  depending on one source's record shape.
- `content-host.js` is the single hosting state machine (`IDLE`/`PRESENTING`). Each host owns
  its own widget instance and drives it through `mount`/`update`/`dispose`; the renderer knows
  nothing about its hosting location.
- NOW reports no canonical operation identity for its tool calls, so its subject reports the
  function name and leaves the operation empty rather than inventing one.
- Responsibility stays separated: NOW selects the current activity it presents (the request
  still in progress, else the last tracked request); FlexTool presents the operator-selected
  committed record.
- **Behaviour change to note:** the NOW panel previously listed every tracked request inline.
  It now presents one subject through the hosted widget and states in its head how many
  requests are tracked, so information that is not presented is disclosed rather than hidden.

### Git identity

Commits use `Moriarty <moriarty@vandebelt.org>` applied through environment variables for that
invocation only; do not modify persistent Git identity configuration. Do not force-push or
rewrite history.