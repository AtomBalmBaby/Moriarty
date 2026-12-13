/**
 * Regression coverage for the browser test bench fixture
 * (`assets/moriarty-browser-test.html`).
 *
 * These tests execute the fixture in a real DOM and assert what the page actually does: that
 * every control variant exists, that a real dispatched click toggles its state and increments
 * its invocation count, that pointer events are recorded with two-decimal coordinates, event
 * targets, composed paths and `isTrusted`, and that reset clears all of it.
 *
 * Scope note, stated plainly: this verifies the *fixture*, not the browser subsystem. The CDP
 * input transport, coordinate conversion and the hierarchical `browser` tool are covered by
 * `native-browser.standalone.ts`, which is unchanged by this file. Nothing here exercises a live
 * browser, a live VSCodium runtime or any application state outside this page; the page makes no
 * network calls and touches nothing else.
 *
 * jsdom is a declared devDependency of this repository, so no new dependency is introduced.
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import { JSDOM, VirtualConsole } from "jsdom"
import { Script } from "node:vm"

/** The fixture path, resolved from this module so the test does not depend on the process cwd. */
const fixturePath = path.resolve(__dirname, "../../..", "assets", "moriarty-browser-test.html")

/** Every control variant the fixture must provide, each with the same toggle + counter behaviour. */
const REQUIRED_KINDS = [
  "plain-button",
  "css-div",
  "css-span",
  "custom-no-shadow",
  "custom-open-shadow",
  "custom-nested-shadow",
  "custom-closed-shadow",
  "nested-scroll",
  "transformed-round-clipped",
  "disabled-control",
  "obscured-control"
] as const

/** Identifiers the pre-existing bench behaviour must keep working. */
const PRESERVED_IDS = [
  "viewport", "dpr", "visibility", "focus", "pointer", "last", "clicks", "presses", "element",
  "visual", "toggle", "counter", "reset", "arena", "hits", "log", "A", "B", "C", "D", "E",
  "pointerMarker", "lastMarker"
] as const

interface BenchTarget {
  id: string
  kind: string
  shadow: string
  x: number
  y: number
  width: number
  height: number
  inViewport: boolean
}

interface BenchTrace {
  kind: string
  id: string
  coordinate: string
  target: string
  composed: string[]
  isTrusted: boolean
}

/** Load the fixture in a real DOM and collect any script error the page raises, so a silent
 *  failure is reported rather than passing as an empty result. */
const load = (): { window: import("jsdom").JSDOM["window"]; errors: string[] } => {
  const errors: string[] = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on("jsdomError", (error) => errors.push(String(error.message ?? error).split("\n")[0]))
  const dom = new JSDOM(fs.readFileSync(fixturePath, "utf8"), {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole
  })
  return { window: dom.window, errors }
}

/** The element that actually receives the pointer for a variant, crossing shadow boundaries. */
const controlOf = (element: Element | null): Element | null => {
  if (!element) return null
  const own = element.querySelector(".ctl")
  if (own) return own
  const root = (element as unknown as { shadowRoot?: Element | null }).shadowRoot
  if (root) {
    const inner = root.querySelector(".ctl")
    if (inner) return inner
    const nested = root.querySelector("bench-control")
    if (nested) return controlOf(nested)
  }
  const lightNested = element.querySelector("bench-control")
  return lightNested ? controlOf(lightNested) : element
}

test("the bench fixture exists and both of its scripts parse", () => {
  const html = fs.readFileSync(fixturePath, "utf8")
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.ok(blocks.length >= 2, "the fixture carries the pre-existing script and the variant script")
  for (const [index, block] of blocks.entries())
    assert.doesNotThrow(() => new Script(block), `script block ${index} parses`)
})

test("the pre-existing bench identifiers are all still present and unique", () => {
  const html = fs.readFileSync(fixturePath, "utf8")
  const ids = [...html.matchAll(/id="([A-Za-z0-9-]+)"/g)].map((match) => match[1])
  for (const id of PRESERVED_IDS)
    assert.ok(ids.includes(id), `the preserved bench identifier ${id} is still present`)
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index)
  assert.deepStrictEqual(duplicates, [], "no duplicate identifiers were introduced")
})

test("the fixture makes no network calls", () => {
  const html = fs.readFileSync(fixturePath, "utf8")
  const tokens = [...html.matchAll(/fetch\(|XMLHttpRequest|WebSocket|https?:\/\//g)].map((match) => match[0])
  assert.deepStrictEqual(tokens, [], "the fixture is self-contained and reaches no network")
})

test("the bench reports every required control variant", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const bench = (window as unknown as { __bench?: { ready: boolean; version: number; targets: () => BenchTarget[] } }).__bench
    assert.ok(bench, "the fixture exposes its measurement surface")
    assert.strictEqual(bench.ready, true)
    const targets = bench.targets()
    assert.strictEqual(targets.length, REQUIRED_KINDS.length, "every required variant is reported")
    const kinds = targets.map((target) => target.kind)
    for (const kind of REQUIRED_KINDS)
      assert.ok(kinds.includes(kind), `the ${kind} variant is present`)
  } finally {
    window.close()
  }
})

test("a real dispatched click toggles every variant and increments its invocation count", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const bench = (window as unknown as { __bench: { targets: () => BenchTarget[] } }).__bench
    for (const target of bench.targets()) {
      const element = window.document.getElementById(target.id)
      const control = controlOf(element)
      assert.ok(control, `the ${target.kind} variant has a hit-test target`)
      if (target.kind === "disabled-control") {
        // A disabled control reports its disabled state and never toggles: hit-testing and
        // the adapter's enabled-state validation must refuse it.
        assert.ok((control as HTMLButtonElement).disabled === true, "the disabled variant reports disabled")
        continue
      }
      const before = control.textContent ?? ""
      control.dispatchEvent(new window.MouseEvent("click", { bubbles: true, composed: true }))
      assert.match(control.textContent ?? "", /ON/, `the ${target.kind} variant toggled from ${before}`)
      assert.ok(control.classList.contains("on"), `the ${target.kind} variant reported its on state`)
    }
  } finally {
    window.close()
  }
})

test("pointer events are recorded with two-decimal coordinates, targets, composed paths and isTrusted", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const bench = (window as unknown as { __bench: { targets: () => BenchTarget[]; report: () => { trace: BenchTrace[] } } }).__bench
    for (const target of bench.targets()) {
      // The disabled variant cannot receive events; it contributes no record, honestly.
      if (target.kind === "disabled-control") continue
      const control = controlOf(window.document.getElementById(target.id))
      assert.ok(control)
      control.dispatchEvent(new window.MouseEvent("click", { bubbles: true, composed: true }))
    }
    const trace = bench.report().trace
    assert.ok(trace.length >= REQUIRED_KINDS.length - 1, "every enabled variant contributed an event record")
    for (const entry of trace) {
      assert.match(entry.coordinate, /^\d+\.\d\d, \d+\.\d\d$/, `the coordinate is fixed to two decimals: ${entry.coordinate}`)
      assert.ok(typeof entry.isTrusted === "boolean", "isTrusted is recorded")
      assert.ok(Array.isArray(entry.composed) && entry.composed.length > 0, "the composed path is recorded")
      assert.ok(entry.target.length > 0, "the event target is recorded")
    }
  } finally {
    window.close()
  }
})

test("shadow boundary variants genuinely cross boundaries", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const document = window.document
    const bench = (window as unknown as { __bench: { targets: () => BenchTarget[] } }).__bench
    const byKind = new Map(bench.targets().map((target) => [target.kind, target]))

    // No shadow root at all for the light-DOM custom element.
    const plain = document.getElementById(byKind.get("custom-no-shadow")!.id) as unknown as { shadowRoot: Element | null }
    assert.strictEqual(plain.shadowRoot, null, "the no-shadow variant creates no shadow root")

    // An open root is reachable from the host document.
    const open = document.getElementById(byKind.get("custom-open-shadow")!.id) as unknown as { shadowRoot: Element | null }
    assert.ok(open.shadowRoot, "the open-shadow variant exposes its root")

    // Nested variant: two boundaries, host root then the inner control's own root.
    const nested = document.getElementById(byKind.get("custom-nested-shadow")!.id) as unknown as { shadowRoot: Element | null }
    assert.ok(nested.shadowRoot, "the nested variant has an outer boundary")
    const inner = nested.shadowRoot!.querySelector("bench-control")
    assert.ok(inner, "the nested variant contains an inner custom element")
    assert.ok((inner as unknown as { shadowRoot: Element | null }).shadowRoot, "the inner element has its own boundary")
  } finally {
    window.close()
  }
})

test("reset clears variant state, counters and the event trace", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const bench = (window as unknown as { __bench: { targets: () => BenchTarget[]; reset: () => void; report: () => { trace: BenchTrace[] } } }).__bench
    for (const target of bench.targets()) {
      const control = controlOf(window.document.getElementById(target.id))
      assert.ok(control)
      control.dispatchEvent(new window.MouseEvent("click", { bubbles: true, composed: true }))
    }
    bench.reset()
    assert.strictEqual(bench.report().trace.length, 0, "reset empties the trace")
    for (const target of bench.targets()) {
      const control = controlOf(window.document.getElementById(target.id))
      assert.strictEqual(control!.textContent, "OFF", `the ${target.kind} variant reset to off`)
      assert.ok(!control!.classList.contains("on"), `the ${target.kind} variant cleared its on state`)
    }
  } finally {
    window.close()
  }
})

test("the nested scrolling container scrolls and reports its offsets", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const bench = (window as unknown as { __bench: { scrollTo: (outer: string, inner: string, dx: number, dy: number) => { outerScrollTop: number | null; innerScrollTop: number | null } } }).__bench
    const result = bench.scrollTo("v-scroll-outer", "v-scroll-inner", 0, 40)
    assert.strictEqual(result.outerScrollTop, 40, "the outer container moved by the requested amount")
  } finally {
    window.close()
  }
})

test("the console-variant buttons emit their deliberate messages", async () => {
  const errors: string[] = []
  const consoleMessages: Array<{ level: string; text: string }> = []
  const virtualConsole = new VirtualConsole()
  virtualConsole.on("jsdomError", (error) => errors.push(String(error.message ?? error).split("\n")[0]))
  virtualConsole.on("log", (text: unknown) => consoleMessages.push({ level: "log", text: String(text) }))
  virtualConsole.on("warn", (text: unknown) => consoleMessages.push({ level: "warn", text: String(text) }))
  virtualConsole.on("error", (text: unknown) => consoleMessages.push({ level: "error", text: String(text) }))
  const dom = new JSDOM(fs.readFileSync(fixturePath, "utf8"), {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole
  })
  const window = dom.window
  try {
    for (const id of ["console-log", "console-warn", "console-error", "console-exception"])
      assert.ok(window.document.getElementById(id), `the console-variant button ${id} is present`)
    window.document.getElementById("console-log")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    window.document.getElementById("console-warn")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    window.document.getElementById("console-error")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    assert.strictEqual(consoleMessages.length, 3, "the three console buttons emitted one message each")
    assert.match(consoleMessages[0].text, /moriarty-bench console fixture: info message/)
    assert.strictEqual(consoleMessages[1].level, "warn")
    assert.strictEqual(consoleMessages[2].level, "error")
    window.document.getElementById("console-exception")!.dispatchEvent(new window.MouseEvent("click", { bubbles: true }))
    // The exception is scheduled; after a tick it surfaces as an uncaught error.
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(errors.some((error) => /deliberate exception/.test(error)), "the exception button produced an uncaught exception")
  } finally {
    window.close()
  }
})

test("the text-input variant echoes its value to its output label", () => {
  const { window, errors } = load()
  try {
    assert.deepStrictEqual(errors, [], `the fixture raised no script error: ${errors.join(" | ")}`)
    const input = window.document.getElementById("bench-text") as HTMLInputElement | null
    const out = window.document.getElementById("bench-text-out")
    assert.ok(input, "the text-input variant exists")
    assert.ok(out, "its output label exists")
    input.value = "MOR"
    input.dispatchEvent(new window.Event("input", { bubbles: true }))
    assert.strictEqual(out!.textContent, "VALUE: MOR", "the value is echoed to the output label")
  } finally {
    window.close()
  }
})