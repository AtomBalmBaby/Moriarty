import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
let parseAbeDocument
try {
  ;({ parseAbeDocument } = require(path.join(process.cwd(), "out-test", "extension", "tools", "abe.js")))
} catch {
  parseAbeDocument = undefined
}

const profiles = [
  "square", "angle", "corner", "guillemet",
  "jrs-square", "jrs-angle", "jrs-corner", "jrs-guillemet",
  "abe-single-angle", "abe-white-curly", "abe-white-paren", "abe-image",
  "abe-binding", "abe-black-tortoise", "abe-lenticular", "abe-cjk-square",
  "abe-ceiling", "abe-floor", "abe-white-tortoise", "abe-flat-paren"
]
const pairs = {
  square: ["⟦", "⟧"], angle: ["⟪", "⟫"], corner: ["「", "」"], guillemet: ["«", "»"],
  "jrs-square": ["⟦", "⟧"], "jrs-angle": ["⟪", "⟫"], "jrs-corner": ["「", "」"], "jrs-guillemet": ["«", "»"],
  "abe-single-angle": ["⟨", "⟩"], "abe-white-curly": ["⦃", "⦄"], "abe-white-paren": ["⦅", "⦆"], "abe-image": ["⦇", "⦈"],
  "abe-binding": ["⦉", "⦊"], "abe-black-tortoise": ["⦗", "⦘"], "abe-lenticular": ["【", "】"], "abe-cjk-square": ["〚", "〛"],
  "abe-ceiling": ["⌈", "⌉"], "abe-floor": ["⌊", "⌋"], "abe-white-tortoise": ["⟬", "⟭"], "abe-flat-paren": ["⟮", "⟯"]
}
const args = process.argv.slice(2)
const option = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : fallback
}
const schedule = option("--schedule", "round-robin")
const runs = Math.max(1, Number(option("--runs", "20")))
const requestedProfile = option("--profile", "square")
const selectedProfiles = requestedProfile === "all" ? profiles : profiles.includes(requestedProfile) ? [requestedProfile] : ["square"]

const fixtures = [
  { name: "long-line replace", oldText: "const line = \"alpha \\\\ beta\"; // " + "x".repeat(220), newText: "const line = \"gamma \\\\ delta\";\n" },
  { name: "regular-expression", oldText: "/^src\\/([A-Za-z0-9_\\-.]+)$/gm", newText: "/^lib\\/([A-Za-z0-9_\\-.]+)$/gim" },
  { name: "typescript-source", oldText: 'export interface Box<T> { value: T | null }', newText: 'export interface Box<T> {\n  readonly value: T | null\n}\n' },
  { name: "cpp-source", oldText: '#include <regex>\nstd::regex r(R"(\\d+)");\n', newText: '#include <regex>\nstd::regex r(R"(a.*b)");\n' },
  { name: "multiline-create", oldText: "", newText: '  "quotes": "héllo 雪",\n  "backslash": "C:\\\\tmp\\\\file",\n  "json": {"ok":true}\n' },
  { name: "shell-command", oldText: "sed -n '1,20p' \"a file.ts\"", newText: "python3 - <<'PY'\nprint(\"ok\")\nPY\n" },
  { name: "mixed-values", oldText: "ordinary {\"nested\":true}", newText: "⟦literal {braces} and \"quotes\"\n⟧" }
]

const encode = (value, profile) => {
  for (const candidate of profile === "json" ? [] : [profile]) {
    const [open, close] = pairs[candidate]
    if (!value.includes(close)) return open + value + close
  }
  return JSON.stringify(value)
}

const modes = ["json", ...selectedProfiles]
const sequence = schedule === "consecutive"
  ? modes.flatMap((mode) => Array.from({ length: runs }, () => mode))
  : Array.from({ length: runs * modes.length }, (_, index) => modes[index % modes.length])

const root = mkdtempSync(path.join(tmpdir(), "moriarty-abe-benchmark-"))
const runResults = []
try {
  for (let run = 0; run < sequence.length; run++) {
    const mode = sequence[run]
    const fixture = fixtures[(schedule === "consecutive" ? run % modes.length : run) % fixtures.length]
    const payload = fixture.newText
    const started = performance.now()
    const oldText = mode === "json" ? JSON.stringify(fixture.oldText) : encode(fixture.oldText, mode)
    const newText = mode === "json" ? JSON.stringify(fixture.newText) : encode(fixture.newText, mode)
    const mixedOrdinary = JSON.stringify(`{"fixture":"${fixture.name}"}`)
    const argumentsText = `{"path":"benchmark.ts","old_text":${oldText},"new_text":${newText},"mixed_ordinary":${mixedOrdinary}}`
    const elapsedMs = performance.now() - started
    let parsed
    let parseOutcome = "pass"
    try {
      if (mode === "json") parsed = JSON.parse(argumentsText)
      else if (parseAbeDocument) {
        const policy = { enabled: true, preferred: mode, accepted: [mode] }
        const result = parseAbeDocument(argumentsText, policy)
        if ("error" in result) throw new Error(result.error)
        parsed = result.value
      } else parsed = undefined
    } catch (error) {
      parseOutcome = "malformed"
      parsed = undefined
    }
    const exact = !!parsed
      && parsed.old_text === fixture.oldText
      && parsed.new_text === fixture.newText
    runResults.push({
      run: run + 1,
      schedule,
      fixture: fixture.name,
      mode,
      profile: mode === "json" ? "json" : mode,
      argumentSize: argumentsText.length,
      elapsedMs,
      parseOutcome,
      exact,
      reasoningTokens: null,
      completionTokens: null,
      retryCount: 0,
      dispatchOutcome: "not-live",
      validationOutcome: "fixture-only",
      fileOutcome: "not-dispatched"
    })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-")
const reportRoot = process.env.MORIARTY_TEST_REPORT_ROOT
  ? path.join(process.env.MORIARTY_TEST_REPORT_ROOT, "abe-benchmark", stamp)
  : path.join(process.cwd(), "benchmark-results", "abe", stamp)
mkdirSync(reportRoot, { recursive: true })
const report = {
  schemaVersion: 1,
  benchmark: "preliminary-abe-native-tool-call",
  date: new Date().toISOString(),
  schedule,
  repetitions: runs,
  modes,
  fixtures: fixtures.map((fixture) => fixture.name),
  runs: runResults
}
writeFileSync(path.join(reportRoot, "run.json"), JSON.stringify(report, null, 2) + "\n")
writeFileSync(path.join(reportRoot, "results.jsonl"), runResults.map((entry) => JSON.stringify(entry)).join("\n") + "\n")
console.log(JSON.stringify({ reportRoot, pass: runResults.every((entry) => entry.exact), runs: runResults.length }))
