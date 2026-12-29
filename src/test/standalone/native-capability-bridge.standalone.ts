/**
 * Focused verification for the Assignment 8 capability integration.
 *
 * The universal TypeScript tool bridge is checked against the existing hierarchical tool
 * registry: its declarations are derived from the contracts already registered there rather
 * than maintained separately, one generic dispatch serves every operation, existing
 * asynchronous execution is preserved, and structured tool failures are translated without
 * inventing a cause.
 *
 * The interoperability check spawns the actual native engine development executable in a
 * separate operating-system process and communicates with it over real TCP using this
 * module. It demonstrates native filesystem capability execution against the engine host's
 * filesystem, native origination of an invocation answered by a bridged production
 * TypeScript tool, structured failures, concurrent invocations, capability registration and
 * retirement on connection and disconnection, result correlation, diagnostic delivery over
 * TCP and graceful shutdown.
 *
 * Every filesystem operation runs against an isolated temporary directory created by this
 * test. No production conversation, evidence, managed execution state or credential is
 * involved, and no production database is touched.
 */

import assert from "node:assert/strict"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  CapabilityRegistry,
  NativeProtocolClient,
  type ProtocolFailure,
  type StreamEvent
} from "../../native-protocol"
import {
  ExtensionToolBridge,
  EXTENSION_TOOL_ORIGIN,
  translateToolFailure,
  translateToolResult
} from "../../extension/native-engine/tool-bridge"
import { MoriartyHierarchyRegistry, moriartyHierarchy, type MoriartyInventoryChange } from "../../extension/hierarchical/registry"
import { registerBashHierarchy } from "../../extension/bash/tool"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"
import { initializeProductionCapabilityProvider } from "../../extension/native-engine/capability-provider"
import { RemoteExecutionAuthorizationStore } from "../../extension/native-engine/execution-authorization"
import { DEFAULT_REMOTE_EXECUTION_AUTHORIZATION } from "../../common/native-engine-settings"
import type {
  AuthorizationSnapshot,
  ManagedCommandConfig,
  ManagedCommandScope
} from "../../common/managed-command-contract"

const scratch = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (condition: () => boolean, timeoutMs = 10000, stepMs = 20) => {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return true
    await settle(stepMs)
  }

  return condition()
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

const locateRoot = (): string => {
  let directory = __dirname

  for (let depth = 0; depth < 8; ++depth) {
    if (fs.existsSync(path.join(directory, "engine", "protocol", "fixtures", "golden-vectors.json")))
      return directory

    directory = path.dirname(directory)
  }

  return process.cwd()
}

const enginePath = path.join(locateRoot(), "engine", "build", "moriarty-engine")

/** Reserve a port by binding it briefly, so the engine is not started against a taken port. */
const reserveFreePort = async (): Promise<number> => {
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

// ---------------------------------------------------------------------------
// Bridge derivation over the existing registry
// ---------------------------------------------------------------------------

const exampleRegistry = (): MoriartyHierarchyRegistry => {
  const registry = new MoriartyHierarchyRegistry()

  registry.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })

  registry.registerNamespace({
    name: "example",
    purpose: "Verification namespace over the existing registry.",
    manual: "example.run(command) runs one command.",
    methods: [
      {
        name: "run",
        purpose: "Run one command in a session.",
        resultType: "example_run",
        parameters: [
          { name: "command", optional: false, type: "string", positional: true },
          { name: "sessionId", optional: true, type: "string" },
          { name: "limit", optional: true, type: "integer", default: 10 }
        ],
        manual: "example.run(\"ls\")"
      },
      {
        name: "status",
        purpose: "Report one execution's status.",
        resultType: "example_status",
        parameters: [{ name: "executionId", optional: false, type: "string" }],
        manual: "example.status(\"exec-id\")"
      }
    ],
    resources: [
      {
        name: "output",
        parent: "example",
        purpose: "Retained output of one session.",
        selector: { segment: "output", parameter: "sessionId", type: "string" },
        methods: [
          {
            name: "read",
            purpose: "Read retained output.",
            resultType: "example_output",
            parameters: [{ name: "sessionId", optional: false, type: "string" }, { name: "limit", optional: true, type: "integer", default: 5000 }],
            manual: "example(sessionId).output.read(5000)"
          }
        ],
        manual: "Session-wide retained output."
      }
    ]
  })

  return registry
}

test("the bridge derives capability declarations from the existing registry", () => {
  const registry = exampleRegistry()
  const bridge = new ExtensionToolBridge(registry)

  const declarations = bridge.declarations()

  assert.equal(declarations.length, 1, "one capability per hierarchical namespace is derived")

  const declaration = declarations[0]

  assert.equal(declaration.namespace, "example", "the hierarchical namespace identity is preserved")
  assert.equal(declaration.description, "Verification namespace over the existing registry.", "the description comes from the registered purpose")
  assert.equal(declaration.origin, EXTENSION_TOOL_ORIGIN, "the hosting location is discoverable and is reporting information only")

  assert.equal(declaration.operations.length, 2, "the registered methods become operations")

  const run = declaration.operations.find((operation) => operation.name === "run")
  assert.ok(run !== undefined, "the run operation is declared")

  const command = run!.parameters.find((parameter) => parameter.name === "command")
  assert.equal(command?.required, true, "a non-optional parameter is declared required")
  assert.equal(command?.type, "string", "the parameter schema comes from the registered contract")

  const limit = run!.parameters.find((parameter) => parameter.name === "limit")
  assert.equal(limit?.hasDefault, true, "a registered default is exposed rather than dropped")
  assert.equal(limit?.defaultValue, 10, "the registered default value is preserved exactly")

  assert.equal(declaration.resources.length, 1, "the registered resource is described")
  assert.equal(declaration.resources[0].selectorParameter, "sessionId", "the resource's receiver discriminator is exposed")
  assert.equal(declaration.resources[0].operations[0].receiverDependent, true, "a resource operation is receiver-dependent")

  // Nothing is hand-maintained: a newly registered method appears without touching the bridge.
  registry.registerMethod("example", {
    name: "extra",
    purpose: "Registered later.",
    resultType: "example_extra",
    parameters: [],
    manual: "example.extra()"
  }, async () => ({ ok: true, resultType: "example_extra", result: {} }))

  assert.equal(bridge.declarations()[0].operations.length, 3, "a newly registered method becomes available without manual synchronization")
})

/**
 * A fresh registry instance whose contracts and handlers are registered together, so a
 * dispatch test never collides with another test's registration.
 */
const dispatchRegistry = (handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>>): MoriartyHierarchyRegistry => {
  const registry = new MoriartyHierarchyRegistry()

  registry.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })

  registry.registerNamespace({
    name: "example",
    purpose: "Verification namespace over the existing registry.",
    manual: "example.run(command) runs one command.",
    methods: [
      {
        name: "run",
        purpose: "Run one command in a session.",
        resultType: "example_run",
        parameters: [
          { name: "command", optional: false, type: "string" },
          { name: "sessionId", optional: true, type: "string" },
          { name: "limit", optional: true, type: "integer", default: 10 }
        ],
        manual: "example.run(\"ls\")"
      }
    ],
    resources: [
      {
        name: "output",
        parent: "example",
        purpose: "Retained output of one session.",
        selector: { segment: "output", parameter: "sessionId", type: "string" },
        methods: [
          {
            name: "read",
            purpose: "Read retained output.",
            resultType: "example_output",
            parameters: [{ name: "sessionId", optional: false, type: "string" }, { name: "limit", optional: true, type: "integer", default: 5000 }],
            manual: "example(sessionId).output.read(5000)"
          }
        ],
        manual: "Session-wide retained output."
      }
    ]
  }, handlers)

  return registry
}

test("one generic dispatch translates a canonical invocation into the existing registry", async () => {
  const seen: Array<{ invocation: Record<string, unknown> }> = []

  const registry = dispatchRegistry({
    run: async (args) => {
      seen.push({ invocation: { ...args } })
      return { ok: true, resultType: "example_run", result: { command: args.command } }
    }
  })

  const bridge = new ExtensionToolBridge(registry)
  const target = new CapabilityRegistry()

  assert.equal(bridge.register(target), 1, "the capability registers through the universal contract")
  assert.equal(bridge.capabilityCount(), 1, "one namespace is registered")

  const result = await target.invoke({ operation: "example.run", receiver: "", arguments: { command: "ls -l" }, id: "verifier:1" })

  assert.equal(result.failure?.code ?? "NONE", "NONE", "the invocation is accepted")
  assert.equal(result.outcome.succeeded, true, "the tool answered successfully")
  assert.equal(result.outcome.resultType, "example_run", "the registered result contract is reported")
  assert.equal(seen.length, 1, "the existing handler was reached exactly once")
  assert.equal(seen[0].invocation.command, "ls -l", "the canonical arguments reach the existing tool unchanged")

  // A hierarchical resource operation resolves through the same generic dispatch, and its
  // receiver discriminates the receiver instance through the registered selector parameter.
  registry.registerReceiverHandler("example", "output.read", async (args) => ({
    ok: true,
    resultType: "example_output",
    result: { sessionId: args.sessionId }
  }))

  const reconnected = new CapabilityRegistry()
  bridge.register(reconnected)

  const resourceResult = await reconnected.invoke({
    operation: "example.output.read",
    receiver: "session-7",
    arguments: { sessionId: "session-7", limit: 100 },
    id: "verifier:2"
  })

  assert.equal(resourceResult.failure?.code ?? "NONE", "NONE", "the hierarchical resource operation is accepted")
  assert.equal((resourceResult.outcome.result as Record<string, unknown>).sessionId, "session-7", "the receiver reaches the addressed instance")

  // Retiring the namespaces retires the registrations, so a stale capability is never
  // answerable afterwards.
  assert.equal(bridge.retire(reconnected), 1, "the registrations are retired")
  assert.equal(reconnected.capabilityCount(), 0, "no capability remains registered")

  const afterRetirement = await reconnected.invoke({ operation: "example.run", receiver: "", arguments: { command: "ls" }, id: "verifier:3" })
  assert.equal(afterRetirement.failure?.code, "UNKNOWN_OPERATION", "a retired capability is not resolvable")
})

test("existing asynchronous capabilities keep their own progression", async () => {
  const releases: Array<(value: unknown) => void> = []

  const registry = dispatchRegistry({
    run: async () => new Promise<unknown>((resolve) => {
      releases.push(resolve)
    })
  })

  const bridge = new ExtensionToolBridge(registry)
  const target = new CapabilityRegistry()
  bridge.register(target)

  const first = target.invoke({ operation: "example.run", receiver: "", arguments: { command: "first" }, id: "verifier:1" })
  const second = target.invoke({ operation: "example.run", receiver: "", arguments: { command: "second" }, id: "verifier:2" })

  // Both invocations are outstanding at once; neither blocks the other.
  assert.equal(releases.length, 2, "both asynchronous invocations reached their handler concurrently")

  for (const release of releases)
    release({ ok: true, resultType: "example_run", result: { command: "released" } })

  const answers = await Promise.all([first, second])

  assert.equal(answers.length, 2, "both invocations were answered")
  assert.equal(answers[0].failure?.code ?? "NONE", "NONE", "the first invocation succeeded")
  assert.equal(answers[1].failure?.code ?? "NONE", "NONE", "the second invocation succeeded")
})

test("structured tool failures are translated without inventing a cause", () => {
  const policy = translateToolFailure({ code: "POLICY_REFUSAL", message: "sleep is prohibited", recovery: "use bash.wait()", retryable: true, executed: false })

  assert.equal(policy.code, "INTERNAL", "an unmappable tool code is reported as an internal condition rather than invented as something else")
  assert.ok(policy.message.includes("POLICY_REFUSAL"), "the tool's own code is preserved in the message")
  assert.ok(policy.message.includes("sleep is prohibited"), "the cause is preserved")
  assert.ok(policy.message.includes("use bash.wait()"), "the recovery is preserved")
  assert.equal(policy.retryable, true, "retryability is carried as the tool reported it")
  assert.equal(policy.executed, false, "the tool states that nothing was executed")

  const unknown = translateToolFailure({ code: "UNKNOWN_METHOD", message: "Unknown method example.nope", retryable: false })
  assert.equal(unknown.code, "UNKNOWN_OPERATION", "an unknown method maps onto the protocol's unknown operation")

  const missing = translateToolFailure({ code: "MISSING_ARGUMENT", message: "bash.run needs command", retryable: true })
  assert.equal(missing.code, "INVALID_ARGUMENT", "a missing argument maps onto the protocol's invalid argument")

  const invalid = translateToolFailure({ code: "INVALID_ARGUMENT", message: "bad", retryable: true, executed: true })
  assert.equal(invalid.executed, true, "an executed failure keeps that fact")

  const thrown = translateToolFailure(new Error("the handler threw"))
  assert.equal(thrown.code, "INTERNAL", "a thrown capability error is reported as an internal condition")
  assert.ok(thrown.message.includes("the handler threw"), "the thrown cause is preserved")
})

test("a tool result envelope and a plain value are both carried unchanged", () => {
  const enveloped = translateToolResult({ ok: true, resultType: "example_run", result: { command: "ls" } })

  assert.equal(enveloped.succeeded, true, "an envelope reporting success succeeds")
  assert.equal(enveloped.resultType, "example_run", "the declared result type is reported")
  assert.deepEqual(enveloped.result, { command: "ls" }, "the result is carried unchanged, not re-wrapped")

  const plain = translateToolResult(["first", "second"])
  assert.equal(plain.succeeded, true, "a plain value succeeds")
  assert.deepEqual(plain.result, ["first", "second"], "a plain value is carried unchanged")

  const failed = translateToolResult({ ok: false, error: { code: "POLICY_REFUSAL", message: "refused", executed: false } })
  assert.equal(failed.succeeded, false, "an envelope reporting failure fails")
  assert.equal(failed.error?.executed, false, "the failure states that nothing was executed")
})

// ---------------------------------------------------------------------------
// End-to-end integration against the actual native engine
// ---------------------------------------------------------------------------

test("the extension and the actual native engine integrate capabilities over TCP", async () => {
  assert.ok(fs.existsSync(enginePath), "the native engine development executable is built")

  const port = await reserveFreePort()
  const storageRoot = scratch("moriarty-capability-bridge-")

  const output: string[] = []

  const engine: ChildProcess = spawn(
    enginePath,
    ["--capability-demo", `--capability-port=${port}`, `--capability-storage-root=${storageRoot}`, "--demo-duration-ms=60000"],
    { stdio: ["ignore", "pipe", "pipe"], shell: false }
  )

  engine.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")))
  engine.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")))

  let engineExited = false
  let engineExitCode: number | null = null

  engine.on("exit", (code) => {
    engineExited = true
    engineExitCode = code
  })

  // The existing production Bash hierarchy, registered with a real managed execution engine
  // and an isolated scope. Its tools become available to the engine through the bridge.
  const workspace = scratch("moriarty-bridge-workspace-")

  const config: ManagedCommandConfig = {
    defaultSessionMode: "single",
    experimentalConcurrency: true,
    maxSessionsPerProject: 4,
    maxSessionsPerConversation: 4,
    maxConcurrentSessions: 4,
    maxConcurrentExecutionsPerProject: 8,
    maxForegroundExecutionsPerSession: 1,
    maxOutputCaptureBytesPerExecution: 1024 * 1024,
    maxOutputPreviewChars: 4000,
    executionTimeoutMs: 5000,
    toolCallWaitMs: 0,
    hostWaitTimeoutMs: 1000,
    mutationConcurrency: "serialize_mutating",
    nativeToolPreference: "recommend",
    terminalPresentation: "none",
    recovery: "host_restart_lost",
    platformTarget: "linux",
    synchronousWait: { allowanceMs: 0, enforce: false },
    pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
  }

  const scope: ManagedCommandScope = {
    projectId: "bridge-project",
    conversationId: "bridge-conversation",
    ownerId: "bridge-owner",
    securityContextId: "bridge-security",
    workspaceRoots: [workspace]
  }

  const authorization: AuthorizationSnapshot = {
    ticketId: "bridge-ticket",
    scope,
    mode: "allow",
    workspaceRoots: [workspace],
    grantedAt: new Date().toISOString()
  }

  registerBashHierarchy({
    engine: new ManagedExecutionEngine({ config }),
    config,
    scope: () => scope,
    authorization: () => authorization
  })

  const bridge = new ExtensionToolBridge(productionRegistry())

  const registry = new CapabilityRegistry()
  bridge.register(registry)

  const client = new NativeProtocolClient({ host: "127.0.0.1", port, participant: "bridge-extension" }, registry)

  const streamEvents: StreamEvent[] = []
  client.on("stream", (event: StreamEvent) => streamEvents.push(event))

  try {
    client.connect()

    const connected = await until(() => client.isConnected(), 15000)

    assert.equal(connected, true,
      `the client connected to the engine on port ${port} (state=${client.connectionState()} error=[${client.status().lastError}] exitCode=${engineExitCode}): ${output.join("").trim()}`)
    assert.equal(engineExited, false, "the engine process is running")

    assert.equal(await until(() => client.peerParticipantId().length > 0, 8000), true, "the engine announced its participant")

    // The bridged inventory is registered before establishment, so the participant declares
    // it when it announces itself.
    assert.ok(bridge.capabilityCount() > 0, "the existing extension tool inventory is registered through the universal contract")

    // Discovery of native capabilities by the extension.
    const discovery = await client.discover()

    assert.equal(discovery.succeeded, true, "the engine answered the discovery request")

    const namespaces = discovery.declarations.map((declaration) => declaration.namespace)

    assert.ok(namespaces.includes("filesystem"), "the native filesystem capability is discovered")

    const filesystem = discovery.declarations.find((declaration) => declaration.namespace === "filesystem")

    assert.ok(filesystem !== undefined, "the native capability declaration is present")
    assert.equal(filesystem!.origin, "native-engine-c++", "the native hosting location is discoverable")
    assert.ok(filesystem!.origin !== EXTENSION_TOOL_ORIGIN, "native and extension hosting are distinguished")

    assert.ok(
      filesystem!.operations.every((operation) => operation.name.length > 0 && operation.description.length > 0),
      "every native operation carries its description"
    )

    assert.ok(
      filesystem!.operations.some((operation) => operation.name === "read" && operation.streamed),
      "the native read operation declares incremental publication"
    )

    // The bridged inventory is discoverable by the engine as well.
    assert.ok(namespaces.includes("bash"), "the bridged production tool namespace is discoverable")

    // Native filesystem capability execution against the engine host's filesystem.
    const write = await invokeWithin(client, "filesystem.write", { path: "greeting.txt", content: "héllo 漢字\nwritten through the bridge" })

    assert.equal(write.succeeded, true, "the native write succeeded")
    assert.equal(write.resultType, "filesystem_write", "the native result type is reported")

    assert.ok(fs.existsSync(path.join(storageRoot, "greeting.txt")), "the file really exists on the engine host's filesystem")
    assert.equal(fs.readFileSync(path.join(storageRoot, "greeting.txt"), "utf8"), "héllo 漢字\nwritten through the bridge",
      "the content is preserved exactly through the protocol")

    const read = await invokeWithin(client, "filesystem.read", { path: "greeting.txt" })

    assert.equal(read.succeeded, true, "the native read succeeded")

    const readResult = read.result as Record<string, unknown>

    assert.equal(readResult.text, "héllo 漢字\nwritten through the bridge", "the read returns the actual file content")
    assert.equal(readResult.complete, true, "the read reports completion")

    // Incremental publication reached this participant through the protocol.
    const increments = streamEvents.filter((event) => event.phase === "chunk" && typeof event.content === "object"
      && (event.content as Record<string, unknown>).text !== undefined)

    assert.ok(increments.length >= 1, "the incremental read published increments to this participant")

    const terminal = streamEvents.some((event) => ["end", "fail"].includes(event.phase))
    assert.equal(terminal, true, "the published stream settled terminally")

    // Stat and list report real operating-system results.
    const stat = await invokeWithin(client, "filesystem.stat", { path: "greeting.txt" })

    assert.equal(stat.succeeded, true, "the native stat succeeded")
    assert.equal((stat.result as Record<string, unknown>).isRegular, true, "a written file is reported as a regular file")

    const listing = await invokeWithin(client, "filesystem.list", { path: "." })

    assert.equal(listing.succeeded, true, "the native listing succeeded")
    const listingResult = listing.result as Record<string, unknown>

    assert.ok(Number(listingResult.count) >= 1, "the listing reports at least the real file")

    // Structured failure: a nonexistent file is reported as such, not accommodated.
    const missing = await invokeWithin(client, "filesystem.read", { path: "never-created.txt" })

    assert.equal(missing.succeeded, false, "reading a missing file does not report success")
    assert.equal(missing.error?.code, "NOT_FOUND", "the nonexistent condition is reported as NOT_FOUND")
    assert.equal(missing.error?.executed, false, "nothing was executed, and that is stated")

    const missingDelete = await invokeWithin(client, "filesystem.delete", { path: "never-created.txt" })

    assert.equal(missingDelete.succeeded, false, "deleting a nonexistent file does not report success")
    assert.equal(missingDelete.error?.code, "NOT_FOUND", "the nonexistent deletion is reported as such")

    // Deletion of a real temporary file.
    await invokeWithin(client, "filesystem.write", { path: "doomed.txt", content: "to be deleted" })

    const deleted = await invokeWithin(client, "filesystem.delete", { path: "doomed.txt" })

    assert.equal(deleted.succeeded, true, "the deletion of a real file succeeded")
    assert.equal(fs.existsSync(path.join(storageRoot, "doomed.txt")), false, "the file is actually gone")

    // An unknown operation is refused explicitly.
    const unknown = await invokeWithin(client, "filesystem.not.there", {})

    assert.equal(unknown.succeeded, false, "an unknown operation is refused")
    assert.equal(unknown.error?.code, "UNKNOWN_OPERATION", "the unknown condition is reported")

    // Multiple concurrent invocations, with answers that need not arrive in order.
    const concurrent = await Promise.all([
      invokeWithin(client, "filesystem.write", { path: "a.txt", content: "a" }),
      invokeWithin(client, "filesystem.write", { path: "b.txt", content: "b" }),
      invokeWithin(client, "filesystem.read", { path: "greeting.txt" })
    ])

    assert.equal(concurrent[0].succeeded, true, "the first concurrent write succeeded")
    assert.equal(concurrent[1].succeeded, true, "the second concurrent write succeeded")
    assert.equal(concurrent[2].succeeded, true, "the concurrent read succeeded")
    assert.equal((concurrent[2].result as Record<string, unknown>).text, "héllo 漢字\nwritten through the bridge",
      "each answer correlates to its own request and carries its own result")

    // Native origination of an invocation on the extension connection, answered by a
    // bridged production TypeScript tool. The engine routes it to this participant, and the
    // existing tool implementation never learns which invocation language started it.
    const bridged = await invokeWithin(client, "bash.sessions", {})

    assert.equal(bridged.succeeded, true, "the engine routed the invocation to the extension participant")

    // Live native diagnostics delivered to this participant through the protocol.
    const subscription = await invokeWithin(client, "diagnostics.subscribe", {})

    assert.equal(subscription.succeeded, true, "the diagnostic subscription was established")

    assert.equal(await until(() => streamEvents.some((event) => {
      const content = event.content as Record<string, unknown> | null
      return content !== null && content.type === "moriarty-diagnostic"
    }), 10000), true, "actual native diagnostic records reached the extension over TCP")

    const record = streamEvents
      .map((event) => event.content)
      .find((content) => content !== undefined && content !== null && typeof content === "object"
        && (content as Record<string, unknown>).type === "moriarty-diagnostic") as Record<string, unknown>

    assert.equal((record.engine as Record<string, unknown>).id, "moriarty-native-engine", "the diagnostic record carries the engine identity")
    assert.equal((record.engine as Record<string, unknown>).syntheticWorkload, false, "real capability activity is not labelled synthetic")

    // Disconnecting does not terminate the engine, and the bridged registrations retire with
    // the connection so obsolete capabilities are never reintroduced.
    client.dispose()

    assert.equal(await until(() => client.connectionState() === "disconnected", 8000), true, "the client disconnected")
    assert.equal(engineExited, false, "the independently running engine continued operating after disconnection")

    const reconnecting = new NativeProtocolClient({ host: "127.0.0.1", port, participant: "bridge-reconnected" }, new CapabilityRegistry())

    try {
      reconnecting.connect()

      assert.equal(await until(() => reconnecting.isConnected(), 15000), true, "the client reconnected to the same engine")

      const afterReconnect = await invokeWithin(reconnecting, "filesystem.stat", { path: "greeting.txt" })

      assert.equal(afterReconnect.succeeded, true, "the engine serves a reconnecting participant")

      const rediscovery = await reconnecting.discover()

      assert.equal(rediscovery.succeeded, true, "the engine answers a reconnecting discovery request")
    } finally {
      reconnecting.dispose()
    }
  } finally {
    client.dispose()

    engine.kill("SIGTERM")

    await until(() => engineExited, 30000)

    assert.equal(engineExited, true,
      `the engine shut down cleanly (exitCode=${engineExitCode}): ${output.join("").trim()}`)

    fs.rmSync(storageRoot, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

/**
 * The production hierarchical registry instance.
 *
 * The bridged inventory is derived from the registry the existing tools are registered
 * into, so no second catalog exists and no manual synchronization is required.
 */
const productionRegistry = (): MoriartyHierarchyRegistry => moriartyHierarchy

/**
 * Mission 11.8 completion: registration accounts for inventory changes in both
 * directions through the authoritative registry's own events — growth, removal
 * and contract change — rather than a periodic re-sync, and capability
 * declarations are established independently of the legacy chat lifecycle.
 */
test("Mission 11.8 completion: inventory changes are accounted in both directions", () => {
  const hierarchy = new MoriartyHierarchyRegistry()
  const bridge = new ExtensionToolBridge(hierarchy)
  const target = new CapabilityRegistry()

  // The inventory at connection is empty: nothing is registered.
  const initial = bridge.sync(target)
  assert.equal(initial.added.length, 0, "an empty inventory registers nothing")
  assert.equal(initial.removed.length, 0, "nothing is retired from an empty inventory")
  assert.equal(target.capabilityCount(), 0, "no capability is registered from an empty inventory")

  // The inventory grows after the connection, and the registry announces the
  // change as it happens: event-driven registration, not periodic polling.
  const events: MoriartyInventoryChange[] = []
  const unsubscribe = bridge.subscribeInventoryChange((change) => events.push(change))

  hierarchy.registerNamespace({
    name: "lazydemo",
    purpose: "SYNTHETIC verification namespace added after the connection.",
    manual: "lazydemo.ping() returns a synthetic acknowledgement.",
    methods: [
      {
        name: "ping",
        purpose: "Return a synthetic acknowledgement.",
        parameters: [],
        resultType: "lazy_ping",
        manual: "lazydemo.ping()"
      }
    ]
  })

  assert.equal(events.length, 1, "the registry announces the addition as it happens")
  assert.deepEqual(events[0].added, ["lazydemo"], "the announced change is the added namespace")

  const grown = bridge.sync(target)
  assert.deepEqual(grown.added, ["lazydemo"], "the namespace added after the connection is registered")
  assert.equal(grown.removed.length, 0, "nothing is retired while the inventory holds it")
  assert.equal(target.capabilityCount(), 1, "the lazily added capability is registered")

  const catalog = target.catalog()
  assert.equal(catalog[0].namespace, "lazydemo", "the registered capability is the namespace added after the connection")
  assert.equal(catalog[0].participantRequired, true, "a bridged capability explicitly requires a project-bound participant")
  assert.equal(catalog[0].origin, EXTENSION_TOOL_ORIGIN, "the hosting location of the added capability is reportable")

  // A contract change is accounted, not merely growth.
  hierarchy.registerMethod("lazydemo", {
    name: "pong",
    purpose: "Return a synthetic reply.",
    parameters: [],
    resultType: "lazy_pong",
    manual: "lazydemo.pong()"
  }, async () => ({ ok: true, resultType: "lazy_pong", result: {} }))

  const changed = bridge.sync(target)
  assert.deepEqual(changed.changed, ["lazydemo"], "the contract change is accounted")
  assert.equal(target.catalog()[0].operations.length, 2, "the changed declaration carries the new operation")

  // A removed capability is retired, never left answerable.
  assert.equal(hierarchy.unregisterNamespace("lazydemo"), true, "the namespace is removed from the authoritative inventory")

  const removed = bridge.sync(target)
  assert.deepEqual(removed.removed, ["lazydemo"], "the removed capability is retired")
  assert.equal(target.capabilityCount(), 0, "no capability remains registered")

  const afterRemoval = target.findOperation("lazydemo.ping")
  assert.equal(afterRemoval, null, "a retired capability is not resolvable")

  unsubscribe()
})

/**
 * Mission 11.8 completion: a declared capability initializes its implementation
 * lazily upon invocation. The declaration is available when the participant
 * connects; the implementation binds when the capability is first invoked — the
 * legacy chat lifecycle never has to build a toolset first. A declared capability
 * with no initializer reports its own absence rather than guessing.
 */
test("Mission 11.8 completion: a declared capability initializes its implementation lazily upon invocation", async () => {
  const contract = () => ({
    name: "lazybind",
    purpose: "SYNTHETIC verification namespace declared without an implementation.",
    manual: "lazybind.ping() returns a synthetic acknowledgement.",
    methods: [
      {
        name: "ping",
        purpose: "Return a synthetic acknowledgement.",
        parameters: [],
        resultType: "lazy_ping",
        manual: "lazybind.ping()"
      }
    ]
  })

  const hierarchy = new MoriartyHierarchyRegistry()
  hierarchy.registerNamespace(contract())

  let bound = 0
  hierarchy.registerImplementationInitializer("lazybind", async () => {
    bound += 1
    hierarchy.registerNamespace(contract(), {
      ping: async () => ({ ok: true, resultType: "lazy_ping", result: { pong: true } })
    })
  })

  // Declared but not bound: the invocation initializes the implementation once.
  const first = await hierarchy.invoke({ expression: "lazybind.ping()", namespace: "lazybind", method: "ping", arguments: {} })
  assert.equal(bound, 1, "the implementation initialized upon the first invocation")
  assert.deepEqual(first, { ok: true, resultType: "lazy_ping", result: { pong: true } }, "the lazily bound implementation answers the invocation")

  // The binding happens once; a second invocation reuses it.
  await hierarchy.invoke({ expression: "lazybind.ping()", namespace: "lazybind", method: "ping", arguments: {} })
  assert.equal(bound, 1, "the implementation is not re-initialized on a later invocation")

  // A declared capability with no initializer reports its own absence.
  const bare = new MoriartyHierarchyRegistry()
  bare.registerNamespace(contract())

  await assert.rejects(
    () => bare.invoke({ expression: "lazybind.ping()", namespace: "lazybind", method: "ping", arguments: {} }),
    /implementation is not bound/
  )

  const chained = await bare.invokeChain({ invocations: [{ expression: "lazybind.ping()", namespace: "lazybind", method: "ping", arguments: {} }], composition: [] })
  assert.equal((chained as { ok?: boolean }).ok, false, "the chain reports the absence instead of guessing")
})

/**
 * Mission 11.8 completion: production capability-provider initialization.
 *
 * The production extension activation path declares the capability inventory
 * independently of the legacy chat lifecycle: no legacy chat toolset is built,
 * no chat session is opened, initialized or submitted anywhere in this test,
 * and yet the connected participant's declarations reach the actual native
 * engine over real TCP. The engine's own diagnostic records report the
 * connected participant with its registered namespaces and workspace
 * association, and a bridged capability initializes its implementation lazily
 * upon invocation. Every filesystem effect runs inside isolated temporary
 * directories; the operator's real configuration and databases are untouched.
 */
test("Mission 11.8 completion: production capability-provider initialization reaches the engine without a legacy chat session", async () => {
  assert.ok(fs.existsSync(enginePath), "the native engine development executable is built")

  const port = await reserveFreePort()
  const storageRoot = scratch("moriarty-provider-production-")
  const workspace = scratch("moriarty-provider-workspace-")

  // The workspace is a real repository, so a lazily initialized Git reading
  // reports an actual result rather than an absence.
  const initialized = spawnSync("git", ["init"], { cwd: workspace, encoding: "utf8" })
  assert.equal(initialized.status, 0, "the isolated workspace can be initialized as a repository")

  const output: string[] = []

  const engine: ChildProcess = spawn(
    enginePath,
    ["--engine", `--engine-port=${port}`, `--engine-storage-root=${storageRoot}`],
    { stdio: ["ignore", "pipe", "pipe"], shell: false }
  )

  engine.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")))
  engine.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")))

  let engineExited = false
  let engineExitCode: number | null = null

  engine.on("exit", (code) => {
    engineExited = true
    engineExitCode = code
  })

  // Production capability-provider initialization: the declarations are
  // established on the one authoritative inventory without the legacy chat
  // lifecycle ever building a toolset.
  const hierarchy = new MoriartyHierarchyRegistry()
  const declared = initializeProductionCapabilityProvider({
    workspaceRoot: workspace,
    participant: "bridge-production-extension",
    // Week52 Assignment 5 (D8): the configured authorization policy. The default
    // authorizes nothing, so no ticket is invented for the bridged binding.
    executionAuthorization: new RemoteExecutionAuthorizationStore({
      policy: () => DEFAULT_REMOTE_EXECUTION_AUTHORIZATION,
      workspaceRoot: workspace,
      participant: "bridge-production-extension"
    })
  }, hierarchy)

  assert.ok(declared.includes("bash"), "the bash capability is declared independently of the legacy chat lifecycle")
  assert.ok(declared.includes("git"), "the git capability is declared when a workspace root exists")

  // The declarations are available before any connection: the inventory carries
  // them at the point the participant connects, with no legacy chat session
  // initialized anywhere in this test.
  const namespaces = hierarchy.getNamespaces().map((namespace) => namespace.name)
  assert.ok(namespaces.includes("bash") && namespaces.includes("git"),
    "the declared namespaces are present in the authoritative inventory before connection")

  const bridge = new ExtensionToolBridge(hierarchy)
  const registry = new CapabilityRegistry()
  bridge.register(registry)
  assert.ok(registry.capabilityCount() >= 2, "the declarations are registered through the universal contract")

  const client = new NativeProtocolClient({
    host: "127.0.0.1",
    port,
    participant: "bridge-production-extension",
    workspaceRoot: workspace
  }, registry)

  const streamEvents: StreamEvent[] = []
  client.on("stream", (event: StreamEvent) => streamEvents.push(event))

  try
  {
    client.connect()

    const connected = await until(() => client.isConnected(), 15000)
    assert.equal(connected, true,
      `the client connected to the production engine on port ${port} (state=${client.connectionState()} error=[${client.status().lastError}] exitCode=${engineExitCode}): ${output.join("").trim()}`)
    assert.equal(engineExited, false, "the engine process is running")

    // The participant's diagnostic subscription.
    const subscription = await invokeWithin(client, "diagnostics.subscribe", {})
    assert.equal(subscription.succeeded, true, "the diagnostic subscription was established")

    // The engine's own diagnostic records report the connected participant with
    // its registered namespaces and workspace association. A record published
    // before the participant registered does not carry it, so the wait runs
    // until a record actually reports the participant.
    assert.equal(await until(() => streamEvents.some((event) => {
      const content = event.content as Record<string, unknown> | null
      if (content === null || content.type !== "moriarty-diagnostic") return false
      const participants = Array.isArray(content.participants) ? content.participants : []
      return participants.some((entry) => typeof entry === "object" && entry !== null
        && (entry as Record<string, unknown>).participant === "bridge-production-extension")
    }), 20000), true,
      `the engine reported the connected participant in its diagnostic records (client error=[${client.status().lastError}] engine output: ${output.join("").trim()})`)

    const records = streamEvents
      .map((event) => event.content)
      .filter((content) => content !== undefined && content !== null && typeof content === "object"
        && (content as Record<string, unknown>).type === "moriarty-diagnostic") as Array<Record<string, unknown>>

    const participantRecord = records
      .map((record) => (Array.isArray(record.participants) ? record.participants : []))
      .flat()
      .find((entry) => typeof entry === "object" && entry !== null
        && (entry as Record<string, unknown>).participant === "bridge-production-extension") as Record<string, unknown> | undefined

    assert.ok(participantRecord !== undefined, "the engine reports the connected participant in its diagnostic records")
    const participantNamespaces = Array.isArray(participantRecord.namespaces) ? participantRecord.namespaces as string[] : []
    assert.ok(participantNamespaces.includes("bash"), "the registered bash namespace is reported by the engine")
    assert.ok(participantNamespaces.includes("git"), "the registered git namespace is reported by the engine")
    assert.equal(typeof participantRecord.workspaceRoot, "string", "the workspace association is reported")
    assert.ok(String(participantRecord.workspaceRoot).length > 0, "the declared workspace is reported, never absence")

    // Lazy initialization upon invocation: the bridged Bash capability answers
    // through the chat-independent managed execution engine, initialized when
    // the invocation arrived — not by the legacy chat lifecycle.
    const bridged = await invokeWithin(client, "bash.sessions", {})
    assert.equal(bridged.succeeded, true, "the engine routed the invocation to the participant and its implementation initialized lazily")

    // A lazily initialized Git reading reports the actual isolated repository.
    const gitStatus = await invokeWithin(client, "git.status", {})
    assert.equal(gitStatus.succeeded, true, "the lazily initialized Git reading succeeded against the isolated repository")
  }
  finally
  {
    client.dispose()

    engine.kill("SIGTERM")

    await until(() => engineExited, 30000)

    assert.equal(engineExited, true,
      `the engine shut down cleanly (exitCode=${engineExitCode}): ${output.join("").trim()}`)

    fs.rmSync(storageRoot, { recursive: true, force: true })
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
