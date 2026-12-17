/**
 * Focused verification for the Assignment 3 native engine diagnostics
 * integration: the presentation-independent record contract and parser, the
 * interim transport host, the widget registration and rendering, connection
 * and stale-data presentation, and widget removal without interrupting native
 * execution.
 *
 * The executable fixtures below are synthetic test fixtures that emit framed
 * diagnostic lines; they are not capability implementations and are labelled
 * as such. Live native engine integration evidence is gathered separately.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { JSDOM } from "jsdom"

import {
  NATIVE_DIAGNOSTIC_LINE_PREFIX,
  NativeDiagnosticStreamParser,
  NativeEngineDiagnosticModel,
  type NativeDiagnosticRecord,
  type NativeEngineConnection,
  type NativeEngineDiagnosticView
} from "../../common/native-engine-diagnostics"
import { NativeEngineDiagnosticHost } from "../../extension/native-engine/native-engine-host"
import { UiFrameworkPipeline } from "../../extension/ui-framework/pipeline"
import { WidgetZeroSessionJournal } from "../../extension/ui-framework/session-journal"
import { UiFrameworkWidgetManager } from "../../extension/ui-framework/widget-manager"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import { UiFrameworkWidgetRuntime } from "../../extension/ui-framework/widget-runtime"
import { widgetRendererFor } from "../../webview/widget-renderers"
import {
  NativeEngineDiagnosticsWidget,
  describeNativeConnection,
  formatNativeElapsed,
  isNativeEngineDiagnosticView,
  nativeStateCategory
} from "../../webview/widgets/native-engine-diagnostics"
import { CanvasWidgetBoundary } from "../../webview/canvas-widget-boundary"
import { acquireVsCodeApiOnce } from "../../webview/vscode-api"

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-native-diag-"))
const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

function fixture(name: string) {
  const root = scratch()
  const pipeline = new UiFrameworkPipeline(name)
  const journal = new WidgetZeroSessionJournal(pipeline, { databaseDirectory: root, workSessionId: name, flushIntervalMs: 1 })
  const registry = new UiFrameworkWidgetRegistry()
  const runtime = new UiFrameworkWidgetRuntime(journal, registry)
  return { root, pipeline, journal, registry, runtime }
}

function cleanup(root: string, journal: WidgetZeroSessionJournal) {
  journal.close()
  fs.rmSync(root, { recursive: true, force: true })
}

const sampleRecord = (sequence: number): NativeDiagnosticRecord => ({
  type: "moriarty-diagnostic",
  version: 1,
  sequence,
  engine: { id: "fixture-engine", build: "fixture", pid: 0, uptimeMs: sequence * 10, syntheticWorkload: true },
  counts: { registered: 2, active: 2, retired: 1 },
  instances: [
    { id: 7, implementation: "worker", state: 258, stateName: "worker:WAIT", elapsedMs: 1200, finished: false },
    { id: 9, implementation: "worker", state: 2, stateName: "system:ERROR", elapsedMs: 300, finished: false }
  ],
  transitions: [],
  transitionHistory: { recorded: 0, dropped: 0 }
})

const sampleView = (connection: NativeEngineConnection, record: NativeDiagnosticRecord | null): NativeEngineDiagnosticView => ({
  connection,
  lastRecord: record,
  receivedAtMs: Date.now(),
  disconnectedAtMs: connection === "disconnected" ? Date.now() : 0,
  parsedRecordCount: record ? 1 : 0,
  malformedRecordCount: 0,
  oversizedLineCount: 0,
  recentOutput: []
})

/** Synthetic fixture emitter: one valid record, one ordinary line, one malformed record. */
const oneShotEmitterScript = `
const record = {
  type: "moriarty-diagnostic",
  version: 1,
  sequence: 1,
  engine: { id: "fixture-engine", build: "fixture", pid: 0, uptimeMs: 10, syntheticWorkload: true },
  counts: { registered: 2, active: 2, retired: 1 },
  instances: [
    { id: 7, implementation: "worker", state: 258, stateName: "worker:WAIT", elapsedMs: 1200, finished: false },
    { id: 9, implementation: "worker", state: 2, stateName: "system:ERROR", elapsedMs: 300, finished: false }
  ],
  transitions: [],
  transitionHistory: { recorded: 0, dropped: 0 }
};
console.log("ordinary synthetic output line");
console.log("MORIARTY-DIAG " + JSON.stringify(record));
console.log("MORIARTY-DIAG {malformed");
`

/** Synthetic fixture emitter: sustained records at a fixed interval. */
const continuousEmitterScript = `
let sequence = 0;
const emit = () => {
  sequence += 1;
  const record = {
    type: "moriarty-diagnostic",
    version: 1,
    sequence,
    engine: { id: "fixture-engine", build: "fixture", pid: 0, uptimeMs: sequence * 25, syntheticWorkload: true },
    counts: { registered: 1, active: 1, retired: 0 },
    instances: [
      { id: 7, implementation: "worker", state: 258, stateName: "worker:WAIT", elapsedMs: sequence * 25, finished: false }
    ],
    transitions: [],
    transitionHistory: { recorded: 0, dropped: 0 }
  };
  console.log("MORIARTY-DIAG " + JSON.stringify(record));
};
emit();
const timer = setInterval(emit, 25);
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
`

const startDom = async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  })
  const { window } = dom
  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true })
  for (const name of Object.getOwnPropertyNames(window)) {
    if (!(name in globalThis)) {
      Object.defineProperty(globalThis, name, { value: Reflect.get(window, name), configurable: true, writable: true })
    }
  }
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  return { window, createElement, createRoot }
}

test("the native engine diagnostics widget type is registered through the existing widget registry", () => {
  const type = new UiFrameworkWidgetRegistry().type("native-engine-diagnostics")
  assert.ok(type, "the diagnostics widget type should be registered")
  assert.equal(type.title, "Native Engine Diagnostics")
  assert.equal(type.category, "Diagnostics")
  assert.equal(type.kind, "custom")
  assert.equal(type.readOnly, true)
})

test("widget discovery exposes the diagnostics type for the canvas widget selection menu", () => {
  const { root, journal, registry, runtime } = fixture("native-diag-discovery")
  const manager = new UiFrameworkWidgetManager(runtime, registry, {}, { read: () => [], write: () => undefined })
  const types = manager.discovery().types
  const diagnostics = types.find((type) => type.id === "native-engine-diagnostics")
  assert.ok(diagnostics, "discovered types should include the diagnostics id")
  assert.equal(diagnostics.title, "Native Engine Diagnostics")
  assert.equal(diagnostics.category, "Diagnostics")
  cleanup(root, journal)
})

test("widget renderers dispatch the diagnostics type id and leave other types to the placeholder", () => {
  assert.ok(widgetRendererFor("native-engine-diagnostics"), "the diagnostics type should have a canvas renderer")
  assert.equal(widgetRendererFor("widget-one"), undefined)
  assert.equal(widgetRendererFor("unregistered"), undefined)
})

test("the stream parser consumes incrementally and handles malformed and incomplete records", () => {
    const parser = new NativeDiagnosticStreamParser({ maxRecentOutput: 2 })
  const framed = NATIVE_DIAGNOSTIC_LINE_PREFIX + JSON.stringify(sampleRecord(1))

  // The record is fragmented across three feeds; it is consumed only once complete.
  parser.feed(framed.slice(0, 10))
  parser.feed(framed.slice(10, 30))
  assert.equal(parser.view().parsedRecordCount, 0, "an incomplete record is not consumed")

  parser.feed(framed.slice(30) + "\n")
  assert.equal(parser.view().parsedRecordCount, 1, "the completed record is consumed incrementally")
  assert.equal(parser.view().lastRecord?.sequence, 1)

  parser.feed(NATIVE_DIAGNOSTIC_LINE_PREFIX + "{not json\n")
  assert.equal(parser.view().malformedRecordCount, 1, "malformed JSON is counted, not thrown")

  parser.feed(NATIVE_DIAGNOSTIC_LINE_PREFIX + JSON.stringify({ hello: true }) + "\n")
  assert.equal(parser.view().malformedRecordCount, 2, "a record without the diagnostic type is malformed")

  parser.feed("line one\nline two\nline three\n")
  assert.deepEqual(parser.view().recentOutput, ["line two", "line three"], "ordinary output is retained as a bounded tail")

  // A separately bounded parser verifies oversized incomplete-line handling.
  const strictParser = new NativeDiagnosticStreamParser({ maxPartialLineBytes: 64 })
  strictParser.feed("x".repeat(100))
  assert.equal(strictParser.view().oversizedLineCount, 1, "an oversized incomplete line is discarded and counted")
  assert.equal(strictParser.view().recentOutput.length, 0, "the discarded partial accumulates nothing")
  assert.equal(parser.view().recentOutput.length, 2, "diagnostic buffering never accumulates without bound")
})

test("the diagnostic model notifies subscribers and releases subscriptions", () => {
  const model = new NativeEngineDiagnosticModel()
  const seen: NativeEngineDiagnosticView[] = []
  const release = model.subscribe((view) => seen.push(view))

  model.feed(NATIVE_DIAGNOSTIC_LINE_PREFIX + JSON.stringify(sampleRecord(5)) + "\n")
  assert.equal(seen.length, 1)
  assert.equal(seen[0].lastRecord?.sequence, 5)
  assert.equal(seen[0].connection, "not-started")

  model.setConnection("connected")
  assert.equal(seen[1].connection, "connected")

  model.setConnection("disconnected")
  assert.ok(seen[2].disconnectedAtMs > 0, "disconnection is timestamped")

  release()
  model.feed(NATIVE_DIAGNOSTIC_LINE_PREFIX + JSON.stringify(sampleRecord(6)) + "\n")
  assert.equal(seen.length, 3, "a released subscription receives nothing further")
})

test("elapsed and state presentation helpers classify common system states", () => {
  assert.equal(formatNativeElapsed(850), "850 ms")
  assert.equal(formatNativeElapsed(12400), "12.4 s")
  assert.equal(formatNativeElapsed(65_000), "1 m 5 s")

  assert.equal(nativeStateCategory("system:INITIALIZING"), "initializing")
  assert.equal(nativeStateCategory("system:REINITIALIZING"), "initializing")
  assert.equal(nativeStateCategory("system:ERROR"), "error")
  assert.equal(nativeStateCategory("system:SHUTDOWN"), "shutdown")
  assert.equal(nativeStateCategory("system:FINISHED"), "finished")
  assert.equal(nativeStateCategory("worker:WAIT"), "operational")
  assert.equal(nativeStateCategory("subsystem:OPERATIONAL"), "operational")

  assert.equal(describeNativeConnection(sampleView("connected", sampleRecord(1))), "Connected")
  assert.equal(describeNativeConnection(sampleView("disconnected", sampleRecord(1))), "Disconnected — data is stale")
  assert.equal(describeNativeConnection(sampleView("disconnected", null)), "Disconnected")
  assert.equal(describeNativeConnection(sampleView("spawn-failed", null)), "Engine could not be started")
  assert.equal(describeNativeConnection(sampleView("not-started", null)), "Engine not started")
})

/**
 * The host consumes native diagnostic records delivered over TCP through the universal
 * communication protocol, and feeds them into the existing diagnostic model unchanged.
 *
 * The engine is the actual native development executable in a separate operating-system
 * process. These checks are not mock sockets and not language-local fixtures: the records
 * are genuine native state machine observations carried by the protocol.
 */
const locateEngine = (): string | null => {
  // The harness compiles and runs from an isolated scratch directory while its working
  // directory is the repository root, so both are considered. Nothing is guessed: the
  // executable is either found or the check reports that it is not built.
  for (const base of [process.cwd(), __dirname]) {
    let directory = base

    for (let depth = 0; depth < 8; ++depth) {
      const candidate = path.join(directory, "engine", "build", "moriarty-engine")
      if (fs.existsSync(candidate)) return candidate

      directory = path.dirname(directory)
    }
  }

  return null
}

/** Reserve a port by binding it briefly, so the engine is not started against a taken port. */
const reservePort = async (): Promise<number> => {
  for (let attempt = 0; attempt < 20; ++attempt) {
    const port = 24800 + attempt

    const available = await new Promise<boolean>((resolve) => {
      const probe = net.createServer()

      probe.once("error", () => resolve(false))
      probe.once("listening", () => {
        probe.close(() => resolve(true))
      })

      probe.listen(port, "127.0.0.1")
    })

    if (available) return port
  }

  throw new Error("no free loopback port could be reserved")
}

const settleUntil = async (condition: () => boolean, timeoutMs = 8000, stepMs = 25) => {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return true
    await settle(stepMs)
  }

  return condition()
}

test("the host consumes native diagnostic records delivered over TCP through the protocol", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const host = new NativeEngineDiagnosticHost({ executablePath: enginePath!, port, manageProcess: true })

  assert.equal(host.start(), true)

  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 0, 15000), true,
    "native diagnostic records were delivered over TCP through the protocol")

  const view = host.view()
  assert.equal(view.connection, "connected", "the TCP connection is established")
  assert.equal(view.lastRecord?.engine.id, "moriarty-native-engine", "the record carries the engine identity")
  assert.equal(view.lastRecord?.engine.syntheticWorkload, true, "the synthetic workload identity is preserved")
  assert.ok(Array.isArray(view.lastRecord?.instances), "the record carries instance observations")
  assert.equal(view.malformedRecordCount, 0, "no malformed record was delivered")

  host.dispose()

  await settle(200)
  assert.equal(host.view().connection, "disconnected", "disconnection is reported")
  assert.ok(host.view().lastRecord, "the last record is retained as stale data after disconnection")
})

test("diagnostic consumption continues with no widget consumer present", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const host = new NativeEngineDiagnosticHost({ executablePath: enginePath!, port, manageProcess: true })

  assert.equal(host.start(), true)

  // No subscriber is registered on the model at all, yet records are still consumed.
  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 1, 15000), true,
    "records are consumed incrementally without any widget consumer")

  host.dispose()
})

test("removing the diagnostic widget does not interrupt the running engine", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const host = new NativeEngineDiagnosticHost({ executablePath: enginePath!, port, manageProcess: true })

  assert.equal(host.start(), true)

  const { root, journal, registry, runtime } = fixture("native-diag-removal")
  const manager = new UiFrameworkWidgetManager(runtime, registry, {}, { read: () => [], write: () => undefined })
  manager.create("native-diag-1", "native-engine-diagnostics", "lower-panel")

  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 0, 15000), true,
    "the widget instance coexists with the running engine")

  const before = host.view().parsedRecordCount

  assert.equal(manager.remove("native-diag-1"), true)
  assert.throws(() => runtime.state("native-diag-1"), /not mounted/)

  assert.equal(await settleUntil(() => host.view().parsedRecordCount > before, 15000), true,
    "diagnostic consumption continues without the widget")
  assert.ok(host.running(), "the engine keeps running after the widget is removed")

  host.dispose()
  cleanup(root, journal)
})

test("disconnecting from an independently managed engine does not terminate it", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()

  // The engine is started by this test, not by the host, so the host does not own it.
  const engine = spawn(enginePath, ["--protocol-demo", `--protocol-port=${port}`, "--demo-duration-ms=20000"], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  })

  let engineExited = false
  engine.on("exit", () => {
    engineExited = true
  })

  const host = new NativeEngineDiagnosticHost({ port, manageProcess: false })

  assert.equal(host.connect(), true)

  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 0, 15000), true,
    "an independently running engine delivers records to a connecting participant")

  host.dispose()

  await settle(300)
  assert.equal(host.view().connection, "disconnected", "the participant disconnected")
  assert.equal(engineExited, false, "the independently running engine was not terminated")

  engine.kill("SIGTERM")
  await settleUntil(() => engineExited, 20000)
  assert.equal(engineExited, true, "the engine shut down cleanly")
})

test("the diagnostics widget renders the overview, multiple same-implementation instances, stale and empty states", async () => {
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  const dispatch = (view: NativeEngineDiagnosticView) =>
    window.dispatchEvent(new window.MessageEvent("message", { data: { type: "moriarty-native-engine-state", data: view } }))

  root.render(createElement(NativeEngineDiagnosticsWidget, { instanceId: "native-diag-1" }))
  await settle()

  const awaiting = container.querySelector('[data-role="engine-overview"]')
  assert.equal(awaiting, null, "no overview is rendered before any data arrives")
  assert.ok(container.textContent?.includes("Awaiting engine diagnostics"), "the widget awaits engine data")

  dispatch(sampleView("connected", sampleRecord(3)))
  await settle()

  const engineRoot = container.querySelector(".moriarty-native-engine")
  assert.ok(engineRoot, "the widget root renders")
  assert.equal(engineRoot?.getAttribute("data-connection"), "connected")
  assert.equal(container.querySelector('[data-role="connection-status"]')?.textContent, "Connected")
  assert.ok(container.querySelector('[data-role="synthetic-badge"]'), "the synthetic workload badge distinguishes the demonstration")
  assert.ok(container.querySelector('[data-role="uptime"]'), "the engine uptime is displayed")
  assert.equal(container.querySelector('[data-role="registered-count"]')?.textContent, "Registered 2")
  assert.equal(container.querySelector('[data-role="active-count"]')?.textContent, "Active 2")
  assert.equal(container.querySelector('[data-role="retired-count"]')?.textContent, "Retired 1")

  const rows = container.querySelectorAll("[data-instance-ref]")
  assert.equal(rows.length, 2, "multiple instances of the same implementation remain individually identifiable")
  assert.equal(rows[0]?.getAttribute("data-instance-ref"), "7")
  assert.equal(rows[1]?.getAttribute("data-instance-ref"), "9")

  const states = Array.from(container.querySelectorAll('[data-role="instance-state"]')).map((cell) => cell.textContent)
  assert.deepEqual(states, ["worker:WAIT", "system:ERROR"])
  assert.ok(container.querySelector(".moriarty-native-engine-state-error"), "the error state is visually distinguished")
  assert.ok(container.textContent?.includes("1.2 s"), "elapsed state time is presented")

  // Disconnection with retained data is presented as stale, not as empty.
  dispatch(sampleView("disconnected", sampleRecord(3)))
  await settle()
  assert.equal(engineRoot?.getAttribute("data-connection"), "disconnected")
  assert.ok(container.querySelector('[data-role="stale-note"]'), "previously observed data is visibly identified as stale")
  assert.ok(container.querySelector(".moriarty-native-engine-stale"), "stale data is visually distinguished")
  assert.equal(container.querySelector('[data-role="connection-status"]')?.textContent, "Disconnected — data is stale")

  // An empty active collection while connected is distinct from disconnection.
  const emptyRecord = { ...sampleRecord(4), instances: [] }
  dispatch(sampleView("connected", emptyRecord))
  await settle()
  assert.ok(container.querySelector('[data-role="empty-collection"]'), "an empty active collection renders its own notice")
  assert.equal(container.querySelector('[data-role="empty-collection"]')?.textContent, "No active instances.")
  assert.equal(container.querySelector('[data-role="stale-note"]'), null, "connected emptiness is not presented as stale")

  // Disconnection before any record is distinct from an empty collection.
  dispatch(sampleView("disconnected", null))
  await settle()
  assert.ok(container.querySelector('[data-role="no-records"]'), "disconnection without records renders its own notice")

  root.unmount()
  await settle()
  window.close()
})

test("canvas and multiple diagnostics widgets share a one-shot VS Code API and removal keeps siblings subscribed", async () => {
  const { window, createElement, createRoot } = await startDom()
  const { useEffect } = await import("react")
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  const messages: unknown[] = []
  let acquisitionCount = 0
  ;(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => {
    acquisitionCount += 1
    if (acquisitionCount > 1) throw new Error("acquireVsCodeApi may only be called once")
    return { postMessage: (message: unknown) => messages.push(message) }
  }

  const CanvasHarness = ({ instanceIds }: { instanceIds: string[] }) => {
    useEffect(() => {
      acquireVsCodeApiOnce()?.postMessage({ type: "moriarty-canvas-ready" })
    }, [])
    return createElement("main", null,
      ...instanceIds.map((instanceId) =>
        createElement(CanvasWidgetBoundary, { key: instanceId, instanceId },
          createElement(NativeEngineDiagnosticsWidget, { instanceId })
        )
      )
    )
  }

  root.render(createElement(CanvasHarness, { instanceIds: ["diag-a", "diag-b"] }))
  await settle()

  assert.equal(acquisitionCount, 1, "canvas and both diagnostics widgets acquire the VS Code API only once")
  assert.equal(container.querySelectorAll('[data-instance-id^="diag-"]').length, 2)
  const watches = messages.filter((message) =>
    !!message && typeof message === "object" && (message as { type?: string }).type === "moriarty-native-engine-watch"
  )
  assert.equal(watches.length, 2, "both diagnostics widgets establish independent subscriptions")

  root.render(createElement(CanvasHarness, { instanceIds: ["diag-b"] }))
  await settle()

  assert.equal(container.querySelectorAll('[data-instance-id^="diag-"]').length, 1)
  assert.equal(container.querySelector('[data-instance-id="diag-a"]'), null)
  assert.ok(container.querySelector('[data-instance-id="diag-b"]'), "removing one widget leaves the sibling mounted")
  const unwatches = messages.filter((message) =>
    !!message && typeof message === "object" && (message as { type?: string }).type === "moriarty-native-engine-unwatch"
  )
  assert.equal(unwatches.length, 1)
  assert.equal((unwatches[0] as { instanceId?: string }).instanceId, "diag-a")

  root.unmount()
  await settle()
  window.close()
})



test("malformed diagnostic views and partial records are rejected instead of reaching React rendering", () => {
  assert.equal(isNativeEngineDiagnosticView({ connection: "connected", lastRecord: {} }), false)
  assert.equal(isNativeEngineDiagnosticView(sampleView("connected", sampleRecord(1))), true)


  const malformed = {
    ...sampleRecord(2),
    instances: [{ id: 1, implementation: "worker", elapsedMs: 1 }]
  }
  const parser = new NativeDiagnosticStreamParser()
  parser.feed(NATIVE_DIAGNOSTIC_LINE_PREFIX + JSON.stringify(malformed) + "\n")
  assert.equal(parser.view().lastRecord, null)
  assert.equal(parser.view().malformedRecordCount, 1)
})

test("a failed canvas widget stays isolated and leaves removal/recovery available", async () => {
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  const ThrowingWidget = () => {
    throw new Error("intentional rendering failure")
  }

  root.render(createElement("main", null,
    createElement(CanvasWidgetBoundary, { instanceId: "broken-widget" }, createElement(ThrowingWidget)),
    createElement("div", { "data-role": "canvas-sibling" }, "Canvas remains usable")
  ))
  await settle()

  assert.ok(container.querySelector('[data-instance-id="broken-widget"]'), "the failed widget renders a contained fallback")
  assert.ok(container.querySelector('[data-role="canvas-sibling"]'), "a sibling remains usable outside the failed widget")
  assert.ok(container.textContent?.includes("Widget could not be rendered."))
  assert.ok(container.textContent?.includes("Canvas remains usable") === true)

  root.unmount()
  await settle()
  window.close()
})