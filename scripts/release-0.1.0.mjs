/**
 * One-shot release helper for Moriarty 0.1.0. Creates the GitHub release for the
 * accepted tag, attaches both distribution variants and their checksums, then
 * dispatches the configured trusted publishing workflow for that revision.
 *
 * The credential is read from the git credential store and never printed.
 */
import { readFileSync } from "node:fs"

const token = (() => {
  const line = readFileSync("/home/stark/.git-credentials", "utf8")
    .split("\n")
    .find((entry) => entry.includes("github.com"))
  if (!line) throw new Error("No GitHub credential is available.")
  return line.split("@")[0].split(":").pop()
})()

const repository = "AtomBalmBaby/Moriarty"
const tag = "moriarty-v0.1.0"
const headers = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "User-Agent": "moriarty-release"
}

// Asset uploads go to the upload host, not the API host.
const api = async (path, init) => {
  const response = await fetch(`https://api.github.com${path}`, { ...init, headers })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${response.status}: ${JSON.stringify(body)}`)
  return body
}

const upload = async (url, init) => {
  const response = await fetch(url, init)
  if (!response.ok) throw new Error(`POST ${url} -> ${response.status}: ${await response.text()}`)
  return response.json()
}
const probe = await api(`/repos/${repository}`)
console.log(`repository ${probe.full_name} private=${probe.private}`)

const notes = [
  "Moriarty 0.1.0 — the first official release.",
  "",
  "Two distribution variants, built from the same verified revision " +
    "(tag `moriarty-v0.1.0`):",
  "",
  "- `moriarty-0.1.0.vsix` — Marketplace-compatible. No proposed API is enabled, so it",
  "  satisfies Marketplace publication validation as built. This is the only variant",
  "  published to the Marketplace, through trusted publishing under publisher `vandebelt`.",
  "- `moriarty-0.1.0-full.vsix` — complete. Declares VS Code's `browser` proposed API",
  "  for the native integrated browser. Never published to the Marketplace; this is the",
  "  default variant for local development.",
  "",
  "Each variant has a `.sha256` sidecar beside it. Verify before installing:",
  "`sha256sum -c moriarty-0.1.0.vsix.sha256`.",
  "",
  "MIT licensed, with upstream attribution preserved. External gateway compatibility and",
  "P2P functionality are intact. No advertising, commercial promotion, paid gating or",
  "telemetry.",
  "",
  "Verification at this revision: standalone suite 1902 passing, 0 failing, exit 0;",
  "integration suite 831 discovered, 817 passing, 13 pending, exit 1 with one recorded",
  "failure (see docs/Week51_Backlog.md); TypeScript check and build exit 0; lint clean."
].join("\n")

let release
try {
  release = await api(`/repos/${repository}/releases/tags/${tag}`)
  console.log(`release already exists: ${release.html_url}`)
} catch (error) {
  release = await api(`/repos/${repository}/releases`, {
    method: "POST",
    body: JSON.stringify({
      tag_name: tag,
      name: "Moriarty 0.1.0",
      body: notes,
      draft: false,
      prerelease: false
    })
  })
  console.log(`release created: ${release.html_url}`)
}

const assets = [
  "moriarty-0.1.0.vsix",
  "moriarty-0.1.0.vsix.sha256",
  "moriarty-0.1.0-full.vsix",
  "moriarty-0.1.0-full.vsix.sha256"
]
const existing = new Map((release.assets ?? []).map((asset) => [asset.name, asset]))
for (const name of assets) {
  if (existing.has(name)) {
    console.log(`asset already attached: ${name}`)
    continue
  }
  const url = String(release.upload_url).replace(/\{\?name,label\}/, "") + `?name=${encodeURIComponent(name)}`
  const created = await upload(url, {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/octet-stream"
    },
    body: readFileSync(`/home/stark/source/moriarty-two/${name}`)
  })
  console.log(`asset uploaded: ${created.name} (${created.size} bytes)`)
}

const dispatched = await api(`/repos/${repository}/actions/workflows/publish.yml/dispatches`, {
  method: "POST",
  body: JSON.stringify({ ref: tag, inputs: { releaseRevision: tag } })
})
console.log(`trusted publishing dispatched for ${tag} (status ${dispatched.status ?? 204})`)