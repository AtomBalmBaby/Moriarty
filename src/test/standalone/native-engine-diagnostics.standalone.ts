/**
 * Focused verification for the native engine diagnostics integration: the
 * presentation-independent record contract and parser, the interim transport
 * host, TCP delivery through the universal protocol, and consumption that
 * continues without any interface consumer.
 *
 * The canvas dashboard widgets that used to render these records were removed
 * with the canvas widget framework; Alice's served interface now hosts the
 * interface instead. The engine, its transport and its diagnostic model are
 * unchanged by that replacement.
 *
 * The executable fixtures below are the actual native development engine and
 * are labelled as such. Live native engine integration evidence is gathered
 * separately.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  NATIVE_DIAGNOSTIC_LINE_PREFIX,
  NativeDiagnosticStreamParser,
  NativeEngineDiagnosticModel,
  isNativeEngineDiagnosticView,
  type NativeDiagnosticRecord,
  type NativeEngineConnection,
  type NativeEngineDiagnosticView
} from "../../common/native-engine-diagnostics"
import { NativeEngineDiagnosticHost } from "../../extension/native-engine/native-engine-host"

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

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

test("diagnostic consumption continues with no interface consumer present", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const host = new NativeEngineDiagnosticHost({ executablePath: enginePath!, port, manageProcess: true })

  assert.equal(host.start(), true)

  // No subscriber is registered on the model at all, yet records are still consumed.
  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 1, 15000), true,
    "records are consumed incrementally without any interface consumer")

  host.dispose()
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

test("malformed diagnostic views and partial records are rejected instead of reaching presentation", () => {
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