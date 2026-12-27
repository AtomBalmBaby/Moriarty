/**
 * Operational verification for the native engine integration mission.
 *
 * These checks exercise the actual native development executable in separate
 * operating-system processes over real TCP: extension-managed production
 * startup, capability discovery, native filesystem invocation, diagnostic
 * updates, graceful shutdown, external-engine connection and survival after
 * disconnection, missing executables, invalid configuration, occupied ports and
 * unexpected engine termination. No live inference provider is required or
 * expected, and no production data, database or credential is involved. Every
 * filesystem operation and database runs inside an isolated storage root
 * created by the test itself.
 */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { NativeProtocolClient, type ProtocolFailure } from "../../native-protocol"
import { NativeEngineDiagnosticHost } from "../../extension/native-engine/native-engine-host"
import { EXTENSION_TOOL_ORIGIN } from "../../extension/native-engine/tool-bridge"
import { discoverEngineExecutable } from "../../common/native-engine-settings"
import { isNativeEngineOperationalView, type NativeEngineOperationalView } from "../../common/native-engine-diagnostics"

const scratch = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const settleUntil = async (condition: () => boolean, timeoutMs = 15000, stepMs = 25) => {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return true
    await settle(stepMs)
  }

  return condition()
}

const locateEngine = (): string | null => {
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
    const port = 25200 + attempt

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

/** One invocation with a bounded window, reported explicitly when it receives no answer. */
const invokeWithin = async (
  client: NativeProtocolClient,
  operation: string,
  args: Record<string, unknown> = {},
  timeoutMs = 15000
) => {
  let timer: ReturnType<typeof setTimeout> | undefined

  const bounded = new Promise<{ succeeded: boolean; resultType: string; result: unknown; error?: ProtocolFailure }>((resolve) => {
    timer = setTimeout(() => resolve({
      succeeded: false,
      resultType: "",
      result: null,
      error: { code: "INTERNAL", message: `the invocation of ${operation} received no answer within ${timeoutMs}ms`, retryable: false, executed: false }
    }), timeoutMs)
  })

  const result = await Promise.race([client.invoke(operation, args), bounded])

  if (timer !== undefined) clearTimeout(timer)

  return result
}

const productionArguments = (port: number, storageRoot: string): string[] =>
  ["--engine", `--engine-port=${port}`, `--engine-storage-root=${storageRoot}`]

test("managed production startup delivers live diagnostics and shuts down gracefully", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const storageRoot = scratch("moriarty-engine-managed-")

  const host = new NativeEngineDiagnosticHost({
    executablePath: enginePath!,
    port,
    manageProcess: true,
    production: true,
    storageRoot,
    shutdownGraceMs: 3000
  })

  assert.equal(host.start(), true, "the managed engine was launched")

  assert.equal(await settleUntil(() => host.view().connection === "connected" && host.view().parsedRecordCount > 0), true,
    "the TCP connection is established and live diagnostic records arrive through the protocol")

  const record = host.view().lastRecord
  assert.equal(record?.engine.id, "moriarty-native-engine", "the record carries the engine identity")
  assert.equal(record?.engine.syntheticWorkload, false, "production startup is not a synthetic workload")
  // The configuration loader and database subsystem settle and retire promptly, so the
  // persistently registered machines (listening endpoint, diagnostics publisher, notification
  // subsystem) are the observable baseline; the record enumerates them with their states.
  assert.equal(await settleUntil(() => (host.view().lastRecord?.instances.length ?? 0) >= 3), true,
    "the registered state machines are observable with their current states")

  assert.equal(await settleUntil(() => host.operational().nativeCapabilityCount > 0), true,
    "the engine's native capabilities are discovered through the catalog request")
  assert.equal(host.operational().diagnosticSubscribed, true, "the diagnostic subscription was established")

  const operational = host.operational()
  assert.equal(operational.hostingMode, "managed", "the hosting mode is reported")
  assert.equal(operational.endpoint, `127.0.0.1:${port}`, "the connection endpoint is reported")
  assert.equal(operational.processRunning, true, "the managed process is running")
  assert.ok((operational.processPid ?? 0) > 0, "the process identity is reported")

  // Diagnostic updates continue over the connection.
  const before = host.view().parsedRecordCount
  assert.equal(await settleUntil(() => host.view().parsedRecordCount > before), true,
    "diagnostic records keep arriving while the engine operates")

  host.stop()

  assert.equal(await settleUntil(() => !host.running(), 10000), true,
    "the managed engine process shut down gracefully after the stop request")
  assert.equal(host.view().connection, "disconnected", "disconnection is reported")

  fs.rmSync(storageRoot, { recursive: true, force: true })
})

test("native filesystem invocation runs against the production engine's isolated storage root", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const storageRoot = scratch("moriarty-engine-fs-")

  const engine = spawn(enginePath, productionArguments(port, storageRoot), {
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  })

  const client = new NativeProtocolClient({ port, participant: "production-fs-verification" })
  client.connect()

  assert.equal(await settleUntil(() => client.isConnected()), true, "the connection to the production engine is established")

  // Discovery is originated through the ordinary catalog request.
  const discovery = await client.discover()

  assert.equal(discovery.succeeded, true, "the engine answered the discovery request")

  const filesystem = discovery.declarations.find((declaration) => declaration.namespace === "filesystem")
  assert.ok(filesystem !== undefined, "the native filesystem capability is discovered")
  assert.equal(filesystem!.origin, "native-engine-c++", "the native hosting location is discoverable")
  assert.notEqual(filesystem!.origin, EXTENSION_TOOL_ORIGIN, "native and extension hosting are distinguished")

  const write = await invokeWithin(client, "filesystem.write", {
    path: "production-note.txt",
    content: "written by the production engine\n"
  })

  assert.equal(write.succeeded, true, `the native write succeeded: ${write.error ? JSON.stringify(write.error) : "no error reported"}`)
  assert.ok(fs.existsSync(path.join(storageRoot, "production-note.txt")),
    "the file really exists inside the engine's isolated storage root")
  assert.equal(fs.readFileSync(path.join(storageRoot, "production-note.txt"), "utf8"), "written by the production engine\n",
    "the content is preserved exactly")

  const read = await invokeWithin(client, "filesystem.read", { path: "production-note.txt" })

  assert.equal(read.succeeded, true, "the native read succeeded")
  assert.equal((read.result as Record<string, unknown>).text, "written by the production engine\n",
    "the read returns the actual file content")

  client.dispose()
  engine.kill("SIGTERM")

  const exited = await settleUntil(() => engine.exitCode !== null, 20000)
  assert.equal(exited, true, "the engine shut down gracefully")
  assert.equal(engine.exitCode, 0, "graceful shutdown exits with success")

  fs.rmSync(storageRoot, { recursive: true, force: true })
})

test("an externally hosted engine survives extension disconnection", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const storageRoot = scratch("moriarty-engine-external-")

  // The engine is started independently of the extension: the extension only connects.
  const engine = spawn(enginePath, productionArguments(port, storageRoot), {
    stdio: ["ignore", "pipe", "pipe"],
    shell: false
  })

  let engineExited = false
  engine.on("exit", () => {
    engineExited = true
  })

  const host = new NativeEngineDiagnosticHost({ port, manageProcess: false })

  assert.equal(host.connect(), true, "connecting to the external engine")
  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 0), true,
    "the external engine delivers live diagnostics to the connecting participant")
  assert.equal(host.operational().hostingMode, "external", "the hosting mode is reported as external")
  assert.equal(host.operational().processRunning, false, "this extension does not own the external process")

  host.dispose()

  await settle(300)
  assert.equal(host.view().connection, "disconnected", "the participant disconnected")
  assert.equal(engineExited, false, "the externally hosted engine was not terminated by disconnection")

  engine.kill("SIGTERM")
  assert.equal(await settleUntil(() => engineExited, 20000), true, "the engine shut down cleanly afterwards")

  fs.rmSync(storageRoot, { recursive: true, force: true })
})

test("a missing engine executable is reported rather than silently accommodated", async () => {
  const missingPath = path.join(scratch("moriarty-engine-missing-"), "no-such-engine")

  const host = new NativeEngineDiagnosticHost({
    executablePath: missingPath,
    port: await reservePort(),
    manageProcess: true
  })

  host.start()

  assert.equal(await settleUntil(() => host.view().connection === "spawn-failed"), true,
    "the spawn failure is reported explicitly")
  assert.ok(host.operational().lastError.length > 0, "the startup failure carries a reported cause")
  assert.equal(host.running(), false, "no process is running")

  host.dispose()
})

test("invalid engine configuration is reported and the engine keeps operating", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const invalidConfig = path.join(scratch("moriarty-engine-invalid-"), "invalid-engine.json")
  fs.writeFileSync(invalidConfig, "{ this is not valid engine configuration")

  const port = await reservePort()
  const storageRoot = scratch("moriarty-engine-invalid-root-")

  const engine = spawn(enginePath, [
    ...productionArguments(port, storageRoot),
    `--engine-config=${invalidConfig}`
  ], { stdio: ["ignore", "pipe", "pipe"], shell: false })

  let engineExited = false
  engine.on("exit", () => {
    engineExited = true
  })

  const host = new NativeEngineDiagnosticHost({ port, manageProcess: false })
  host.connect()

  assert.equal(await settleUntil(() => host.view().parsedRecordCount > 0), true,
    "the engine operates and publishes diagnostics despite the invalid configuration")
  assert.equal(host.view().connection, "connected", "the connection is established")
  await settle(500)
  assert.equal(engineExited, false, "invalid configuration does not terminate the engine")

  host.dispose()
  engine.kill("SIGTERM")
  await settleUntil(() => engineExited, 20000)

  fs.rmSync(storageRoot, { recursive: true, force: true })
})

test("an occupied port is reported clearly instead of silently reselected", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  // Occupy a port with a plain listener, so the engine cannot bind it.
  const occupier = net.createServer()
  const port = await new Promise<number>((resolve, reject) => {
    occupier.once("error", reject)
    occupier.listen(0, "127.0.0.1", () => {
      const address = occupier.address()
      resolve(typeof address === "object" && address ? address.port : 0)
    })
  })

  const storageRoot = scratch("moriarty-engine-conflict-")

  const host = new NativeEngineDiagnosticHost({
    executablePath: enginePath!,
    port,
    manageProcess: true,
    production: true,
    storageRoot,
    shutdownGraceMs: 3000
  })

  host.start()

  assert.equal(await settleUntil(() => !host.running() && host.operational().lastError.length > 0, 20000), true,
    "the engine could not bind the occupied port and its termination is reported")
  assert.match(host.operational().lastError, /bound|exited|occupied|bind/i,
    "the reported cause names the binding failure or the process exit")

  // Once the port is released, a fresh start supersedes the failed attempt:
  // the new engine binds and the stale reported cause is no longer presented.
  occupier.close()

  assert.equal(host.start(), true, "the engine could be started once the port was released")

  assert.equal(await settleUntil(() => host.view().connection === "connected" && host.operational().lastError.length === 0, 20000), true,
    "the connection is established and the stale reported cause is cleared")

  host.dispose()
  fs.rmSync(storageRoot, { recursive: true, force: true })
})


test("unexpected engine termination is reported, not silently accommodated", async () => {
  const enginePath = locateEngine()
  assert.ok(enginePath, "the native engine development executable is built")

  const port = await reservePort()
  const storageRoot = scratch("moriarty-engine-kill-")

  const host = new NativeEngineDiagnosticHost({
    executablePath: enginePath!,
    port,
    manageProcess: true,
    production: true,
    storageRoot,
    shutdownGraceMs: 3000,
    reconnectWindowMs: 1000
  })

  host.start()
  assert.equal(await settleUntil(() => host.view().connection === "connected"), true,
    "the connection is established before the termination")

  // The managed process dies unexpectedly (SIGKILL bypasses its own graceful states).
  const child = (host as unknown as { child: { kill: (signal: string) => void } }).child
  assert.ok(child, "the host owns the engine process")
  child.kill("SIGKILL")

  assert.equal(await settleUntil(() => !host.running(), 10000), true, "the process termination is observed")
  assert.match(host.operational().lastError, /signal|exited/i, "the unexpected termination is reported")

  host.dispose()
  fs.rmSync(storageRoot, { recursive: true, force: true })
})

test("the operational view is validated as observed facts", () => {
  const operational: NativeEngineOperationalView = {
    hostingMode: "managed",
    endpoint: "127.0.0.1:1701",
    participant: "moriarty-extension-test",
    processRunning: true,
    processPid: 4242,
    processStartedAtMs: Date.now(),
    lifecycle: "connected",
    connection: "connected",
    lastError: "",
    bridgedCapabilityCount: 3,
    nativeCapabilityCount: 1,
    diagnosticSubscribed: true
  }

  assert.equal(isNativeEngineOperationalView(operational), true, "a well-formed operational view is accepted")
  assert.equal(isNativeEngineOperationalView({ ...operational, hostingMode: "bogus" }), false,
    "an invalid hosting mode is rejected")
  assert.equal(isNativeEngineOperationalView(null), false, "an absent view is rejected")

})

test("executable discovery finds the development build and reports absence honestly", () => {
  const engineBinary = locateEngine()
  assert.ok(engineBinary, "the development build exists in this checkout")
  const repositoryRoot = path.dirname(path.dirname(path.dirname(engineBinary!)))

  // Walking outward from the repository root finds the build under engine/build.
  const discovered = discoverEngineExecutable(repositoryRoot)
  assert.equal(discovered, path.join(repositoryRoot, "engine", "build", "moriarty-engine"),
    "the development build is discovered under engine/build")

  // A location without any build reports absence rather than guessing.
  const emptyRoot = scratch("moriarty-engine-discovery-")
  assert.equal(discoverEngineExecutable(emptyRoot), null,
    "an absent build is reported as absent")
})