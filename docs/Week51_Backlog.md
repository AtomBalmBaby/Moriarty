# week51 backlog

## Release blocker: Marketplace rejected the 0.1.0 icon
The trusted publishing dispatch ran and reached the Marketplace, which refused it:
``The extension icon is too similar to an existing icon. Please use a more distinct
icon and resubmit.``
Everything else in the publication path worked: OIDC trusted publishing authenticated,
the Marketplace-compatible package was the only one offered, and it declares no proposed
API. The rejection is a branding decision about `assets/icon.png` that has not been made,
so it needs a maintainer decision before 0.1.0 can be published. The GitHub release,
both distribution variants and their checksums are already published under the tag
`moriarty-v0.1.0`; re-running the workflow after an icon change publishes the same version.
Recorded during the Moriarty 0.1.0 release so that nothing found on week50 is lost, and nothing
unrelated to the release is changed on week50.

## Genuine defects found with evidence

1. `moriarty.agents.startupSelection` cannot be persisted.
   It is a dotted key under the object-typed `moriarty.agents` setting. `configuration.update` at
   either the workspace or the global target is dropped by the editor: the settings file is never
   written and the value stays at its registered default. Observed directly — `.vscode/settings.json`
   was unchanged after the update, and `inspect()` reported no stored value.
   The product's own persistence path (`writeAgentsSetting`) exists to keep this key beside the
   agents object, but it writes the same dotted key, so it inherits the same gap.
   Candidate repairs: move the key outside the `agents` namespace, or hold the choice inside the
   agents object. Either changes the published settings schema, so it is not a week50 change.

2. Dead readers with no producers in the acceptance subsystem.
   `listAcceptedEvidence`, `checkDelivery`, `observationShows`, `readPlanOutline` and the
   `todo_accepted_evidence` table are read by live code, but nothing in production writes an
4. One acceptance test still fails, and it is recorded rather than papered over.
   `Read-file acceptance, production controller / a longer command that shares a planned command's
   first 500 characters does not satisfy it` asserts that a `run_command` observation is recorded.
   No observation is recorded for a several-hundred-character command, while the same fixture
   records short commands. Either the tool loop drops a long tool invocation or the observation
   is not attached to a list revision for it. Establishing which needs its own investigation.
   accepted fact. The write path went with the provider-side planner. Either the readers are
   retired or the verification producer is rebuilt; that is an architectural decision, not a
   release fix.

3. `TeamConnection.leave` does not implement its documented fallback.
   The method's own contract says each job falls back to any remaining provider, but the code only
   clears an active provider when it belongs to the team. Nothing reassigns the job.

## Architectural improvements deliberately not made on week50

- `reconcileIntentTurn` continues with a constant progress string, so the host blocks on
  no-progress after a bounded number of continuations even while real work is happening.
- `runTurn`-style fixtures depend on scripted reply sequences matching the exact number of
  requests the controller makes. A stable seam for driving one turn would remove that coupling.
- The team connection never displaces an active personal provider, while its consent gate is worded
  as replacement. Decide which the product means and make the gate and the assignment agree.

## Release-time notes

- Both distribution variants are built from the same revision: `moriarty-0.1.0.vsix`
  (Marketplace-compatible) and `moriarty-0.1.0-full.vsix`. Only the Marketplace-compatible
  variant is published, through trusted publishing under publisher `vandebelt`.
- The bundled reranker is retained for 0.1.0. Its experimental removal is separate work.
- Inherited upstream tags are preserved alongside `moriarty-v0.1.0`.