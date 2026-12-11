# Moriarty Interface Overhaul - Stage 7 Closeout

Status: complete, pending maintainer review

Implementation commit: `bbcf4f707949989dbf6e16b38c0c0dc14a03d37b`

## Scope

Stage 7 establishes foundational widget instances and generic representations on top of the completed pipeline, SQLite journal, reactive subscriptions and minimum widget registry. It does not replace or retire the production interface.

## Implementation

- Added `UiFrameworkWidgetRuntime` with mount, unmount, reattach, clone and dispose lifecycle operations.
- Added independent follow, inspect and pin bindings plus stable hot-preview commit/cancel behavior.
- Added Widget One chronological and hierarchical projections over retained journal data without changing chronological storage.
- Added generic inspector fallback for unknown categories and malformed payloads.
- Added Flex category-to-widget resolution with Widget One fallback.
- Added payload-stage separation for raw, decoded, normalized, effective and delivered values.
- Added provider capability metadata for protocol families and headless/visual lifecycle separation.
- Added duplicate type/instance registration rejection to the existing widget registry.
- Repaired the journal `events()` query and reactive revision restoration syntax used by runtime projections and subscriptions.

## Acceptance

| Gate | Result |
|---|---|
| New category retained, queried and inspected | passed |
| Widget One grouping preserves chronological storage | passed |
| Independent follow, inspect and pin bindings | passed |
| Hot preview commit and Escape cancel behavior | passed |
| Closing, cloning and recreating do not duplicate subscriptions | passed |
| Slow or absent widgets do not affect journal ingestion | passed |
| Provider capability/headless and visual-cloning foundations | passed |

## Verification

- `npm run build-tests`: passed.
- `npm run build`: passed.
- Stage 7 standalone: 10 passing, 0 failing.
- Touched-file ESLint: 0 errors; existing brace/import-style warnings remain.

## Unresolved limitations

- DOM growth, browser heap, layout and renderer frame measurements remain unavailable.
- Visual canvases, native placement and final webview presentation remain outside Stage 7.
- Provider implementations are capability metadata and headless foundations, not a closed provider catalogue.
