# Moriarty 0.1.0 — Week50 closeout and release status

Date: 2026-12-14

**Status: NOT released. Stopped before publication.**

Moriarty 0.1.0 is prepared but **not published**. Three independent release blockers remain,
two of which require a maintainer decision. No tag was created, no GitHub release was made,
the publishing workflow was not dispatched, and no Marketplace listing exists to verify.

## Repository consolidation (complete)

| Item | Value |
|---|---|
| Accepted identity migration | `af82403534e7fb38ada7d390e1ca89ef12bfb947` |
| Final legacy baseline | `45e685949fc33b8d5ae8dcd9e09991731cd9ad94` |
| Legacy tag | `legacy-4.3.18-final` |
| `week50` after integrating the migration | `af82403534e7fb38ada7d390e1ca89ef12bfb947` (fast-forward, no conflicts) |
| Gateway-removal commit | `074af1e7a38a3a1b5847df2b6b406b696dc486e9` |
| Packaging-safeguard commit | `68f003b4d18bcb958886751b36b2bc469a9ae198` |
| Working branch / HEAD | `week50` at `68f003b4`, clean tree |

`origin` (GitLab) and `github` (GitHub mirror) both hold `week50` at `af824035`.
No historical or active feature branch was deleted.

**Not done:** `main` was not advanced. `main` and both `origin/main` / `github/main` remain at
`01f6ccc8`, 202 commits behind the integrated line. `main` must be brought to the final release
revision together with the tag, so it is deliberately left unsynchronised until publication.

## Gateway server removal (complete)

Commit `074af1e7` removed 136 files:

- `src/gateway/` — the whole gateway server implementation (70 files, including the admin React UI, plugins, backups, recordings).
- `src/licensing/` — gateway-only licence, seat and entitlement verification (4 files). Nothing outside the gateway imported it.
- `packages/moriarty-server/` — the gateway npm package, `Dockerfile`, `docker-compose.yml`, `.dockerignore`.
- `deploy/helm/` — the gateway Helm chart and its deployment README.
- `.github/workflows/docker.yml` — the container image publication workflow.
- 31 test files dedicated exclusively to the removed server: the 25 `gateway-*` suites plus `gateway.test.ts`, `licensing.test.ts`, `support/sign-license.ts`, `team-plugins.test.ts`, and the four standalone gateway/backup/recording suites.

Retained compatibility surface:

- `src/protocol/` — the shared remote protocol (`client`, `types`, `handler`, `job`, `wire`). The extension imports it directly for the "Moriarty gateway" provider, team plugins page and team sharing.
- Client-side gateway connectivity and configuration, team connection and authentication, and P2P sharing (`src/p2p/`, `src/node/`) independent of the bundled server.
- `remote-protocol.test.ts`, `team-connection.test.ts`, `team-share.test.ts`, `p2p-gateway.test.ts`, `p2p-node.test.ts` and `peer-protocol.test.ts` remain as client-side compatibility tests.
- No wire protocol identifier was renamed; legacy Twinny naming is untouched.

Dependency audit: **no runtime dependency was exclusive to the server implementation**, so no
dependency was removed. Every dependency with importers has importers outside the gateway.

Documentation: `README.md` and `docs/gateway.md` record the removal and the retained
compatibility surface; `docs/gateway.md` is preserved as the historical protocol reference.
`CHANGELOG.md` carries a `0.1.0` release-notes section.

### Defect found and fixed

The first packaged VSIX still contained stale `extension/out/gateway/*.js` from the previous
build, because `npm run build` does not clean `out/`. Commit `68f003b4` makes
`npm run vscode:package` clean `out/` first and refuse any `out/gateway/` or `out/licensing/`
entry. The repackaged VSIX was verified to contain no gateway, licensing, Helm or Docker entry.

## Verification results at revision `68f003b4`

| Gate | Result |
|---|---|
| `npm run build` | exit 0 |
| `npx tsc -p . --noEmit` | exit 0 |
| `npm run lint` | **0 errors**, 1550 warnings, exit 0 |
| Standalone regression `npm run test:sqlite` | run `moriarty-2026-12-14T02-19-24-983Z-ac5fef85` at `074af1e7`: discovered 1911, **1902 passing, 0 failing**, 0 pending, 9 skipped, exit 0 |
| Packaging inspection `npm run vscode:package` | exit 0; `moriarty-0.1.0.vsix`, 549 files, 149.19 MB, sha256 `a742446f0b620c45a3592f08ae275b639c6eb4f0ad8aa5380c5459961a153c4c`; no gateway/licensing/deploy entries |
| **Full VS Code integration regression** | **NOT COMPLETED.** Run `moriarty-2026-12-14T02-21-03-297Z-18874890` ended `status=cancelled`, `phase=cancelling`, exit 143, `infrastructureErrors: ["Run cancelled by SIGTERM"]`, discovered 0. The managed execution engine terminated the run. This is an incomplete run and is **not** a pass. |
| Clean-install activation and runtime smoke test | not performed |

The 46 inherited integration failures (1,104 discovered / 1,045 passed / 46 failed / 13 pending at
`af824035`, run `moriarty-2026-12-14T00-17-48-048Z-d844458d`) are **still unresolved**. They were
not re-measured after the gateway removal, because the integration run could not complete.

## Release blockers

### 1. `v0.1.0` tag collision — requires maintainer decision

`v0.1.0` already exists as a Git tag **locally and on both `origin` and `github`**, pointing at
legacy upstream commit `514fa2e8923b702597f13d6a73c336cc1d057377` ("0.1.0", 2023-08-25).
Creating the release tag therefore requires deleting or force-moving a historical upstream tag on
two remotes, which destroys the upstream release reference. This was **not** done. Options:

- release under a distinct tag (for example `v0.1.0-moriarty`), or
- explicitly authorise re-pointing `v0.1.0` and accept the loss of the legacy tag.

### 2. Proposed API `browser` — requires maintainer decision

`package.json` sets `"enabledApiProposals": ["browser"]`, genuinely used by
`src/extension/browser/adapter.ts` for native browser tabs, screenshots and CDP sessions.

- `@vscode/vsce` refuses to publish it: `out/publish.js` throws *"Extensions using unallowed
  proposed API ... can't be published to the Marketplace"* unless `--allow-proposed-apis` or
  `--allow-all-proposed-apis` is passed. Verified identical in 3.1.1 and 4.1.1.
- Official VS Code guidance states proposed APIs *"should not be used in published extensions"*
  and that such extensions should be shared as a VSIX rather than published on the Marketplace.
- Marketplace semver pre-release tags are rejected; only `--pre-release` marking is supported, and
  pre-release and regular releases must use distinct versions.

A stable Marketplace release of 0.1.0 therefore requires either dropping the `browser` proposed
API (a feature regression in the native browser integration) or an explicit maintainer decision to
bypass vsce verification. Neither was taken.

### 3. Publisher `vandebelt` — unverified

The public gallery query `/_apis/public/gallery/extensionquery` with publisher criteria `vandebelt`
returned HTTP 200 with `extensions: []` and `TotalCount: 0`; the name lookup
`vandebelt.moriarty` returned HTTP 400. The public gallery cannot confirm or refute the publisher
identifier — only the authenticated Marketplace publisher management page can. **The task item
"verify the publisher identifier against the actual Marketplace publisher registration" is not
satisfied by available evidence.**

### 4. Integration regression gate could not complete

The managed execution engine cancelled the full VS Code integration run. The gate cannot be
established in this environment, so publication cannot proceed on the stated acceptance criteria.

## Trusted publishing configuration (complete, not executed)

`.github/workflows/publish.yml` was rewritten:

- `workflow_dispatch` only — no branch-push or tag-push publishing, so release is deliberately initiated.
- Input `releaseRevision` is checked out explicitly, and a release-identity step verifies
  `name=moriarty`, `publisher=vandebelt`, `version=0.1.0` before anything is built.
- `permissions: contents: read`, plus `id-token: write` on the publish job for OIDC.
- `vsce publish --oidc --skip-duplicate --packagePath <file>` — no Marketplace PAT anywhere;
  `--skip-duplicate` prevents a re-run from publishing the same version twice.
- Each platform target is packaged and inspected by `npm run vscode:package`, its SHA256 is
  recorded to `<vsix>.sha256`, and the publish job downloads those artifacts, re-verifies each
  checksum, and publishes exactly those bytes without rebuilding.
- Open VSX publication was removed; it is not part of this workflow.
- `@vscode/vsce` was raised from `3.1.1` (which has no `--oidc`) to `^4.1.1`, where `--oidc`
  exists and conflicts with `--pat` / `--azure-credential`. Lockfile updated.

The workflow was **not dispatched**, so no publication was attempted.

## Not performed

- Git tag `v0.1.0`; synchronisation of a release revision and tag to `origin` and `github`.
- GitHub release with notes, VSIX and checksum.
- Marketplace publication and independent listing verification.
- `week51` branch — deliberately not created, because it must originate from the completed release revision.
- No gateway npm package, container image or other independent component was published.
- No Open VSX publication.

Moriarty remains free and open source: no advertising, no paid access requirement, no telemetry
and no unrelated commercial infrastructure was introduced. MIT licensing and the upstream
copyright notice (`Copyright (c) 2023 Richard Macarthy`) and the Twinny acknowledgement are
retained, and the README attribution line was corrected to "Originally forked from Twinny".

## Recommendation

Resolve blockers 1–3 as maintainer decisions, run the full integration suite to completion outside
the managed-runner allowance, obtain explicit acceptance for any remaining integration exceptions,
then tag, synchronise, create the GitHub release and dispatch the trusted-publishing workflow.