# Moriarty 0.1.0 — Week50 closeout and release status

Date: 2026-12-14

**Status: NOT released. Stopped before publication.

Moriarty 0.1.0 is prepared in two distribution variants but **not published**. The tag collision and the
proposed-API blocker are resolved by the distribution amendment; remaining blockers are the Marketplace
package size, the unverified publisher identifier and the integration gate. No tag was created, no
GitHub release was made, the publishing workflow was not dispatched, and no Marketplace listing exists
to verify.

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

### Defects found and fixed

The first packaged VSIX still contained stale `extension/out/gateway/*.js` from the previous build,
because `npm run build` does not clean `out/`. Commit `68f003b4` makes `npm run vscode:package` clean
`out/` first and refuse any `out/gateway/` or `out/licensing/` entry.

**Correction to an earlier claim.** Commit `68f003b4` also added a `forbiddenData` entry without the
required comma, so `scripts/package-vscode.mjs` stopped parsing — `node --check` fails with
`SyntaxError: Unexpected token '{'` at line 55. The packaging gate therefore could not run at all, and
the earlier "packaging inspection exit 0" was **incorrect**: it was never re-verified after that edit.
The script has been rewritten, parses cleanly, and both distribution variants were packaged and
inspected successfully.

## Distribution amendment (complete)

Two variants are produced from one source revision, carrying the same extension identity and version:

| Variant | Package | `enabledApiProposals` | Distribution |
|---|---|---|---|
| Marketplace-compatible | `moriarty-0.1.0.vsix` | absent | Marketplace and GitHub Releases |
| Full | `moriarty-0.1.0-full.vsix` | `["browser"]` | GitHub Releases only |

`scripts/package-vscode.mjs` renders the packaged manifest in place for the duration of each packaging
step and restores `package.json` byte-for-byte afterwards, verified against the original bytes
(`git status` confirms `package.json` is untouched). `vscode:prepublish` is removed from the rendered
manifest so packaging never re-enters the build; the only remaining manifest difference between the two
variants is `enabledApiProposals`.

Packaging now asserts the distribution contract per variant: identity, publisher and version match the
source manifest; the Marketplace variant enables **no** proposed API; the full variant enables exactly
the source manifest's proposals. `.vscodeignore` additionally excludes `*.sha256` so checksum sidecars
never ship inside a VSIX.

The full variant is the default for local development packaging (`npm run vscode:package` produces
both). README documents both variants, the copyable agent prompt that asks Moriarty to install the full
distribution through its own Bootstrap lifecycle tool and the editor's native installer, and the reverse
transition back to the Marketplace-compatible distribution.

## Verification results at revision `68f003b4`

| Gate | Result |
|---|---|
| `npm run build` | exit 0 |
| `npx tsc -p . --noEmit` | exit 0 |
| `npm run lint` | **0 errors**, 1550 warnings, exit 0 |
| Standalone regression `npm run test:sqlite` | run `moriarty-2026-12-14T02-19-24-983Z-ac5fef85` at `074af1e7`: discovered 1911, **1902 passing, 0 failing**, 0 pending, 9 skipped, exit 0 |
| Packaging inspection `npm run vscode:package` | exit 0. Both variants packaged, inspected and checksummed: `moriarty-0.1.0.vsix` (Marketplace, proposed API absent) 156,436,529 bytes, sha256 `2721dd17bbcccb9ca8d3fe5f87032f479d009675155064eeec450aff72278df7`; `moriarty-0.1.0-full.vsix` (full, proposed API `["browser"]`) 156,437,444 bytes, sha256 `76dae3bd3da33d514ed92d06b8ebc8995d334d94d595a8f468a0700d921ba9fd`. 549 files each; no gateway/licensing/deploy entries in either. |
| **Full VS Code integration regression** | **NOT COMPLETED.** Run `moriarty-2026-12-14T02-21-03-297Z-18874890` ended `status=cancelled`, `phase=cancelling`, exit 143, `infrastructureErrors: ["Run cancelled by SIGTERM"]`, discovered 0. The managed execution engine terminated the run. This is an incomplete run and is **not** a pass. |
| Clean-install activation and runtime smoke test | not performed |

The 46 inherited integration failures (1,104 discovered / 1,045 passed / 46 failed / 13 pending at
`af824035`, run `moriarty-2026-12-14T00-17-48-048Z-d844458d`) are **still unresolved**. They were
not re-measured after the gateway removal, because the integration run could not complete.

## Release blockers

### 1. `v0.1.0` tag collision — resolved by the distribution amendment

`v0.1.0` already exists as a Git tag locally and on both `origin` and `github`, pointing at legacy
upstream commit `514fa2e8923b702597f13d6a73c336cc1d057377` ("0.1.0", 2023-08-25). Re-pointing it would
destroy the upstream release reference, so it was not done. The amendment's release-tag scheme
`moriarty-v<version>` avoids the collision entirely: no `moriarty-v*` tag exists, so `moriarty-v0.1.0`
is unclaimed and every inherited upstream tag is preserved.

### 2. Proposed API `browser` — resolved by the distribution amendment

The Marketplace-compatible variant is packaged with `enabledApiProposals` removed, so it satisfies
Marketplace validation as built and is published with no `--allow-proposed-apis` or `--no-verify`
bypass. The full variant keeps the proposal and is distributed only through GitHub Releases, which is
what official guidance recommends for proposed-API extensions.

Runtime capability detection already enforces the amendment's requirement. `hostHasBrowserCapability`
(`src/extension/browser/host-vscode.ts`) probes `window.browserTabs` / `openBrowserTab` and the live LM
tool surface; when nothing is exposed, `nativeBrowserTool()` in `src/extension/chat/index.ts` returns
`undefined`, so the browser tool is never registered and no browser capability is advertised to the model.

### 3. Marketplace package size — requires maintainer decision

The documented Marketplace limit is 100 MB (raised from 20 MB in VS Code 1.11); no higher limit is
documented. Both packaged variants are 149 MB. `models/` contributes 85 MB (`reranker.onnx`,
`spm.model`), genuinely loaded by `src/extension/embeddings/reranker.ts`, and the reranker already
degrades to retrieval order when the model is absent. Fitting under the limit therefore means either
shipping without the reranker models or confirming a higher current limit. Neither was decided
unilaterally, because dropping the models is a capability regression.

### 4. Publisher `vandebelt` — unverified

The public gallery query `/_apis/public/gallery/extensionquery` with publisher criteria `vandebelt`
returned HTTP 200 with `extensions: []` and `TotalCount: 0`; the name lookup `vandebelt.moriarty`
returned HTTP 400. The public gallery cannot confirm or refute the publisher identifier — only the
authenticated Marketplace publisher management page can. The task item "verify the publisher identifier
against the actual Marketplace publisher registration" is not satisfied by available evidence.

### 5. Integration regression gate could not complete

The managed execution engine cancelled the full VS Code integration run (SIGTERM, exit 143). The gate
cannot be established in this environment, so publication cannot proceed on the stated acceptance
criteria.

## Trusted publishing configuration (complete, not executed)

`.github/workflows/publish.yml` was rewritten for the two-variant distribution:

- `workflow_dispatch` only — no branch-push or tag-push publishing, so release is deliberately initiated.
- Input `releaseRevision` is checked out with full tag depth; a step verifies both the release identity (`name=moriarty`, `publisher=vandebelt`, `version=0.1.0`) and that tag `moriarty-v<version>` points at exactly that revision.
- `permissions: contents: read`, plus `id-token: write` on the publish job for OIDC.
- `npm run vscode:package` builds and inspects **both** variants from that one revision and writes each `<vsix>.sha256` sidecar; the build job reports both checksums.
- The publish job downloads the already-built artifacts, re-verifies the checksum, then refuses to publish if the packaged manifest enables any proposed API, and publishes only `moriarty-<version>.vsix` — never the `-full` variant.
- `vsce publish --oidc --skip-duplicate --packagePath <file>`: no Marketplace PAT, no proposed-API bypass, and `--skip-duplicate` prevents a re-run from publishing the same version twice.
- Open VSX publication remains absent; it is not part of this workflow.
- `@vscode/vsce` is `^4.1.1`, where `--oidc` exists (3.1.1 had no `--oidc`). The per-platform build matrix was removed: the Marketplace artifact is platform-independent and built once.

The workflow was **not dispatched**, so no publication was attempted.

## Not performed

- Git tag `moriarty-v0.1.0`; synchronisation of a release revision and tag to `origin` and `github`.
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