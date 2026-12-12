# Moriarty Interface Overhaul - Stage 11 Closeout

## Status

Stage 11 - Classic composition: implemented, browser visual acceptance unresolved.

## Scope delivered

- Added a separate framework-composed React Classic chat entry selected by `moriarty.interface.classic`.
- Retained `Chat` as the existing production fallback with React Virtuoso unchanged and independently selectable.
- Added ordinary-document-flow Classic rendering without React Virtuoso in the new presentation.
- Added one outer viewport authority for following, manual scroll suspension and return-to-latest behavior.
- Added Classic conversation, composer, live-status and TODO widget registrations.
- Added bounded incremental journal composition and Widget Manager placement integration.
- Added a Stage 11 setting and explicit production-chat fallback control.

## Verification

- `npm run build`: passed.
- `npm run build-tests`: passed.
- Stage 11 standalone: 6/6 passing.
- Existing production Chat and React Virtuoso dependencies remain unchanged.

## Browser and visual gates

Actual browser DOM count, browser heap, layout/long tasks, frame latency, token-to-frame latency, subscriber delivery latency and intermediate-frame scroll geometry remain unavailable in this environment. `/home/stark/source/moriarty-inference` was not present, and no browser executable was available for the repository browser/CDP fixture.

These values are unresolved, not estimated. The corresponding visual acceptance gate remains open.

## Limitations

- Classic currently composes the existing message, reasoning, tool and live-operation presentation components, but it is not yet a full migration of every legacy composer feature.
- Attachments, prompt compiler, steering, provider/agent controls and change review remain integration boundaries for follow-up implementation rather than competing systems.
- No Stage 12 Dashboard work was started.
- Existing production Chat remains available indefinitely.
