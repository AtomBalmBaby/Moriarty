/**
 * Week52 Assignment 4: focused wire-level regression verification for the
 * hierarchical capability bridge repair.
 *
 * Every check here runs over real TCP with the actual protocol codec: an
 * originating NativeProtocolClient serializes an invoke frame, a serving peer
 * decodes it, validates it and serves it through the existing universal
 * capability registry, and the correlated result travels back as a frame. A
 * local registry invocation alone is not treated as sufficient verification.
 *
 * The defects covered, as established during Assignment 2:
 *
 *   D1 — the client must transmit its receiver under hasReceiver so the codec
 *        carries it and an absent receiver stays absent.
 *   D2 — selectors declared on ancestor resources reach the execution handler
 *        instead of being lost at the leaf.
 *   D3 — resources with identical leaf names under different ancestors keep
 *        distinct operation addresses instead of collapsing together.
 *   D4 — the advertised argument contract accepts the discriminator arguments
 *        its execution handlers actually read (Bash sessionId/executionId and
 *        Git push commitSha among them).
 *
 * the protocol layer. Engine-originated Bash execution is governed by the explicitly
 * configured authorization policy (Week52 Assignment 5, D8) rather than a blanket refusal,
, " * and the default policy is re-checked over the wire here.
 * is preserved and re-checked over the wire.
 *
 * Every hierarchy used here is a fresh synthetic instance registered for this
 * file only. No production conversation, evidence, managed execution state or
 * credential is involved, and no live concurrent-session testing is conducted.
 */

import assert from "node:assert/strict"
import net from "node:net"
import { test } from "node:test"

import {
  CapabilityRegistry,
  FrameDecoder,
  FrameEncoder,
  NativeProtocolClient,
  decodeMessage,
  encodeMessage,
  validateMessage,
  type Message,
  type InvocationRequest,
  type ProtocolFailure
} from "../../native-protocol"
import { ExtensionToolBridge } from "../../extension/native-engine/tool-bridge"
import { MoriartyHierarchyRegistry } from "../../extension/hierarchical/registry"
import { declareGitCapabilities, gitNamespaceContract } from "../../extension/git/v2"
import { RemoteExecutionAuthorizationStore } from "../../extension/native-engine/execution-authorization"
import { DEFAULT_REMOTE_EXECUTION_AUTHORIZATION } from "../../common/native-engine-settings"

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
/** Waits a bounded window for a condition to hold and reports it explicitly. */
const until = async (condition: () => boolean, timeoutMs = 10000, stepMs = 20): Promise<boolean> => {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return true
    await settle(stepMs)
  }
  return condition()
}


// ---------------------------------------------------------------------------
// A serving peer over real TCP, using the same codec and registry the
// production participant uses.
// ---------------------------------------------------------------------------

interface WirePeer {
  port: number
  receivedInvokes: Message[]
  close(): Promise<void>
}

const sendFrame = (socket: net.Socket, encoder: FrameEncoder, message: Message): void => {
  const encoded = encodeMessage(message)
  if (encoded.failure.code !== "NONE" || encoded.payload === null) return
  const framed = encoder.encode(encoded.payload)
  if (framed.failure.code !== "NONE" || framed.frame === null) return
  socket.write(framed.frame)
}

const serve = async (registry: CapabilityRegistry, socket: net.Socket, message: Message): Promise<void> => {
  const id = message.id ?? ""

  const result = await registry.invoke({
    operation: message.operation ?? "",
    receiver: message.receiver ?? "",
    arguments: (typeof message.content === "object" && message.content !== null
      ? message.content
      : {}) as Record<string, unknown>,
    id
  })

  sendFrame(socket, new FrameEncoder(), {
    kind: "result",
    id,
    hasSettlement: true,
    succeeded: result.outcome.succeeded,
    resultType: result.outcome.resultType,
    content: result.outcome.result,
    ...(result.failure !== null ? { error: result.failure } : {})
  })
}

const startPeer = async (registry: CapabilityRegistry): Promise<WirePeer> => {
  const decoder = new FrameDecoder()
  const encoder = new FrameEncoder()
  const receivedInvokes: Message[] = []
  const sockets: net.Socket[] = []

  const server = net.createServer((socket) => {
    sockets.push(socket)

    socket.on("data", (chunk: Buffer) => {
      decoder.feed(chunk)

      while (!decoder.framingLost()) {
        const outcome = decoder.takeFrame()
        if (outcome.status === "need-more") return
        if (outcome.status === "rejected") {
          socket.destroy()
          return
        }

        const decoded = decodeMessage(outcome.frame.payload)
        if (decoded.failure.code !== "NONE" || decoded.message === null) continue

        const message = decoded.message
        if (validateMessage(message).code !== "NONE") continue

        if (message.kind === "hello") {
          sendFrame(socket, encoder, { kind: "hello", participant: "wire-peer" })
          continue
        }

        if (message.kind === "invoke") {
          receivedInvokes.push(message)
          void serve(registry, socket, message)
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))

  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0

  return {
    port,
    receivedInvokes,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

const connectClient = async (peer: WirePeer, participant: string): Promise<NativeProtocolClient> => {
  const client = new NativeProtocolClient({ host: "127.0.0.1", port: peer.port, participant }, new CapabilityRegistry())

  client.connect()

  const deadline = Date.now() + 10000
  while (!client.isConnected() && Date.now() < deadline) await settle()

  assert.equal(client.isConnected(), true,
    `the originating client connected to the serving peer (state=${client.connectionState()} error=[${client.status().lastError}])`)

  return client
}

const registerBridge = (hierarchy: MoriartyHierarchyRegistry, gate?: (request: InvocationRequest) => ProtocolFailure | null): CapabilityRegistry => {
  const bridge = gate === undefined ? new ExtensionToolBridge(hierarchy) : new ExtensionToolBridge(hierarchy, { authorizationGate: gate })
  const registry = new CapabilityRegistry()
  bridge.register(registry)
  return registry
}

// ---------------------------------------------------------------------------
// D1 — explicit receivers survive serialization and transmission
// ---------------------------------------------------------------------------

test("Assignment 4 (D1): an explicit receiver survives serialization and transmission", async () => {
  // Codec level: a transmitted receiver is carried under hasReceiver, and an
  // absent receiver stays absent rather than being invented.
  const transmitted = encodeMessage({
    kind: "invoke",
    id: "codec:1",
    participant: "originator",
    operation: "demo.session.read",
    hasReceiver: true,
    receiver: "session-7"
  })

  assert.equal(transmitted.failure.code, "NONE", "the message serializes")
  assert.ok(transmitted.payload!.includes("\"receiver\":\"session-7\""), "the receiver is carried on the wire")

  const roundTripped = decodeMessage(transmitted.payload!)
  assert.equal(roundTripped.failure.code, "NONE", "the payload decodes")
  assert.equal(roundTripped.message?.hasReceiver, true, "a transmitted receiver is reported as present")
  assert.equal(roundTripped.message?.receiver, "session-7", "the receiver value survives exactly")

  const absent = encodeMessage({ kind: "invoke", id: "codec:2", participant: "originator", operation: "demo.echo" })
  assert.ok(!absent.payload!.includes("receiver"), "an absent receiver stays absent on the wire")

  // Wire level: the client transmits its receiver and the serving handler sees it.
  const hierarchy = new MoriartyHierarchyRegistry()
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })

  const seen: Array<Record<string, unknown>> = []

  hierarchy.registerNamespace({
    name: "demo",
    purpose: "SYNTHETIC verification namespace for the wire regression checks.",
    manual: "demo.echo(text) echoes one text.",
    methods: [
      {
        name: "echo",
        purpose: "Echo one text unchanged.",
        resultType: "demo_echo",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "demo.echo(\"hi\")"
      }
    ],
    resources: [
      {
        name: "session",
        parent: "demo",
        purpose: "One session's retained output.",
        selector: { segment: "session", parameter: "sessionId", type: "string" },
        methods: [
          {
            name: "read",
            purpose: "Read one session's retained output.",
            resultType: "demo_output",
            parameters: [{ name: "limit", optional: true, type: "integer", default: 100 }],
            manual: "demo(sessionId).session.read(100)"
          }
        ],
        manual: "Session-retained output."
      }
    ]
  }, {
    echo: async (args) => ({ ok: true, resultType: "demo_echo", result: { text: args.text } })
  })

  hierarchy.registerReceiverHandler("demo", "session.read", async (args) => {
    seen.push({ ...args })
    return { ok: true, resultType: "demo_output", result: { sessionId: args.sessionId } }
  })

  const peer = await startPeer(registerBridge(hierarchy))

  try {
    const client = await connectClient(peer, "d1-originator")

    const settlement = await client.invoke("demo.session.read", {}, "session-7")

    assert.equal(settlement.succeeded, true, "the receiver-dependent invocation succeeded over the wire")
    assert.equal(settlement.resultType, "demo_output", "the structured result type is preserved")
    assert.equal((settlement.result as Record<string, unknown>).sessionId, "session-7",
      "the transmitted receiver reached the execution handler through the resource selector")

    const received = peer.receivedInvokes[0]
    assert.equal(received?.hasReceiver, true, "the wire message reports a transmitted receiver")
    assert.equal(received?.receiver, "session-7", "the receiver value crossed the wire exactly")

    // An invocation without a receiver is not given one: absence stays absence.
    const withoutReceiver = await client.invoke("demo.echo", { text: "hi" })
    assert.equal(withoutReceiver.succeeded, true, "a non-receiver-dependent invocation needs no receiver")
    assert.equal(peer.receivedInvokes[1]?.hasReceiver, undefined, "an absent receiver stays absent on the wire")

    client.dispose()
  } finally {
    await peer.close()
  }
})

// ---------------------------------------------------------------------------
// D2 — ancestor selectors reach the appropriate execution handler
// ---------------------------------------------------------------------------

test("Assignment 4 (D2): an ancestor selector reaches the execution handler", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })
  hierarchy.registerParameter({ name: "executionId", type: "string", description: "An execution identity." })

  const seen: Array<Record<string, unknown>> = []

  // trace.exec declares the executionId selector; trace.exec.stdout inherits it.
  hierarchy.registerNamespace({
    name: "trace",
    purpose: "SYNTHETIC verification namespace with an inherited selector.",
    manual: "trace.exec(execId).stdout.read() reads one execution's stdout.",
    selectors: [{ segment: "trace", parameter: "sessionId", type: "string" }],
    methods: [],
    resources: [
      {
        name: "exec",
        parent: "trace",
        purpose: "One execution.",
        selector: { segment: "exec", parameter: "executionId", type: "string" },
        methods: [],
        manual: "trace.exec(execId) selects one execution."
      },
      {
        name: "stdout",
        parent: "trace.exec",
        purpose: "Standard output of one execution.",
        methods: [
          {
            name: "read",
            purpose: "Read one execution's stdout.",
            resultType: "trace_output",
            parameters: [{ name: "limit", optional: true, type: "integer", default: 100 }],
            manual: "trace.exec(execId).stdout.read(100)"
          }
        ],
        manual: "Independent stdout cursor."
      }
    ]
  })

  hierarchy.registerReceiverHandler("trace", "exec.stdout.read", async (args) => {
    seen.push({ ...args })
    return { ok: true, resultType: "trace_output", result: { executionId: args.executionId } }
  })

  // The derived declaration inherits the ancestor selector instead of losing it.
  const declarations = new ExtensionToolBridge(hierarchy).declarations()
  const stdoutResource = declarations[0].resources.find((entry) => entry.name === "exec.stdout")

  assert.ok(stdoutResource !== undefined, "the resource identity carries the complete ancestor chain")
  assert.equal(stdoutResource!.selectorParameter, "executionId",
    "the selector declared on the ancestor resource is inherited rather than lost")
  assert.equal(stdoutResource!.operations[0].receiverDependent, true,
    "the operation is receiver-dependent because a discriminator exists")

  const peer = await startPeer(registerBridge(hierarchy))

  try {
    const client = await connectClient(peer, "d2-originator")

    const settlement = await client.invoke("trace.exec.stdout.read", {}, "exec-9")

    assert.equal(settlement.succeeded, true, "the inherited-selector invocation succeeded over the wire")
    assert.equal(seen.length, 1, "the execution handler was reached exactly once")
    assert.equal(seen[0].executionId, "exec-9",
      "the receiver crossed the wire and filled the ancestor resource's selector parameter")
    assert.equal((settlement.result as Record<string, unknown>).executionId, "exec-9",
      "the handler answered with the discriminated identity")

    client.dispose()
  } finally {
    await peer.close()
  }
})

// ---------------------------------------------------------------------------
// D3 — identically named resources under different ancestors remain distinct
// ---------------------------------------------------------------------------

test("Assignment 4 (D3): identical leaf names under different ancestors stay distinct", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })
  hierarchy.registerParameter({ name: "executionId", type: "string", description: "An execution identity." })

  const sessionSeen: Array<Record<string, unknown>> = []
  const executionSeen: Array<Record<string, unknown>> = []

  // Two resources both named "output", under different ancestors.
  hierarchy.registerNamespace({
    name: "store",
    purpose: "SYNTHETIC verification namespace with identically named resources.",
    manual: "store.output.read() and store.exec(execId).output.read() are distinct.",
    selectors: [{ segment: "store", parameter: "sessionId", type: "string" }],
    methods: [],
    resources: [
      {
        name: "output",
        parent: "store",
        purpose: "Session-wide retained output.",
        methods: [
          {
            name: "read",
            purpose: "Read session-wide retained output.",
            resultType: "store_output",
            parameters: [{ name: "limit", optional: true, type: "integer", default: 100 }],
            manual: "store(sessionId).output.read(100)"
          }
        ],
        manual: "Session-wide view."
      },
      {
        name: "exec",
        parent: "store",
        purpose: "One execution.",
        selector: { segment: "exec", parameter: "executionId", type: "string" },
        methods: [],
        manual: "store.exec(execId) selects one execution."
      },
      {
        name: "output",
        parent: "store.exec",
        purpose: "One execution's retained output.",
        methods: [
          {
            name: "read",
            purpose: "Read one execution's retained output.",
            resultType: "store_output",
            parameters: [{ name: "limit", optional: true, type: "integer", default: 100 }],
            manual: "store.exec(execId).output.read(100)"
          }
        ],
        manual: "Execution-scoped view."
      }
    ]
  })

  hierarchy.registerReceiverHandler("store", "output.read", async (args) => {
    sessionSeen.push({ ...args })
    return { ok: true, resultType: "store_output", result: { scope: "session", sessionId: args.sessionId } }
  })
  hierarchy.registerReceiverHandler("store", "exec.output.read", async (args) => {
    executionSeen.push({ ...args })
    return { ok: true, resultType: "store_output", result: { scope: "execution", executionId: args.executionId } }
  })

  // The declaration keeps both resource identities distinct.
  const declarations = new ExtensionToolBridge(hierarchy).declarations()
  const names = declarations[0].resources.map((entry) => entry.name)

  assert.ok(names.includes("output"), "the session-wide resource keeps its identity")
  assert.ok(names.includes("exec.output"), "the execution-scoped resource carries the ancestor chain")
  assert.equal(names.filter((entry) => entry === "output").length, 1,
    "the two resources do not collapse into one flattened identity")

  const peer = await startPeer(registerBridge(hierarchy))

  try {
    const client = await connectClient(peer, "d3-originator")

    const sessionRead = await client.invoke("store.output.read", {}, "session-1")
    assert.equal(sessionRead.succeeded, true, "the session-wide read succeeded")
    assert.equal((sessionRead.result as Record<string, unknown>).scope, "session",
      "the session-wide address reached the session-wide handler")
    assert.equal(sessionSeen[0].sessionId, "session-1", "the session discriminator reached its handler")

    const executionRead = await client.invoke("store.exec.output.read", {}, "exec-2")
    assert.equal(executionRead.succeeded, true,
      "the execution-scoped variant is reachable instead of collapsing onto the session-wide address")
    assert.equal((executionRead.result as Record<string, unknown>).scope, "execution",
      "the execution-scoped address reached its own handler")
    assert.equal(executionSeen[0].executionId, "exec-2", "the execution discriminator reached its handler")

    assert.equal(sessionSeen.length, 1, "each identically named resource was reached exactly once")
    assert.equal(executionSeen.length, 1, "each identically named resource was reached exactly once")

    client.dispose()
  } finally {
    await peer.close()
  }
})

// ---------------------------------------------------------------------------
// D4 — required discriminator arguments are accepted and validated
// ---------------------------------------------------------------------------

test("Assignment 4 (D4): discriminator arguments are accepted and validated over the wire", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })
  hierarchy.registerParameter({ name: "executionId", type: "string", description: "An execution identity." })

  const seen: Array<Record<string, unknown>> = []

  hierarchy.registerNamespace({
    name: "trace",
    purpose: "SYNTHETIC verification namespace for discriminator arguments.",
    manual: "trace.exec(execId).stdout.read() reads one execution's stdout.",
    selectors: [{ segment: "trace", parameter: "sessionId", type: "string" }],
    methods: [],
    resources: [
      {
        name: "exec",
        parent: "trace",
        purpose: "One execution.",
        selector: { segment: "exec", parameter: "executionId", type: "string" },
        methods: [],
        manual: "trace.exec(execId) selects one execution."
      },
      {
        name: "stdout",
        parent: "trace.exec",
        purpose: "Standard output of one execution.",
        methods: [
          {
            name: "read",
            purpose: "Read one execution's stdout.",
            resultType: "trace_output",
            parameters: [{ name: "limit", optional: true, type: "integer", default: 100 }],
            manual: "trace.exec(execId).stdout.read(100)"
          }
        ],
        manual: "Independent stdout cursor."
      }
    ]
  })

  hierarchy.registerReceiverHandler("trace", "exec.stdout.read", async (args) => {
    seen.push({ ...args })
    return { ok: true, resultType: "trace_output", result: { executionId: args.executionId, limit: args.limit } }
  })

  // The advertised contract accepts the discriminator arguments its handler reads.
  const declarations = new ExtensionToolBridge(hierarchy).declarations()
  const readOperation = declarations[0].resources.find((entry) => entry.name === "exec.stdout")!.operations[0]
  const parameterNames = readOperation.parameters.map((parameter) => parameter.name)

  assert.ok(parameterNames.includes("executionId"), "the ancestor selector argument is advertised")
  assert.ok(parameterNames.includes("sessionId"), "the namespace selector argument is advertised")
  assert.equal(readOperation.parameters.find((parameter) => parameter.name === "executionId")!.required, false,
    "the discriminator argument is advertised as optional so the receiver alone remains valid")

  const peer = await startPeer(registerBridge(hierarchy))

  try {
    const client = await connectClient(peer, "d4-originator")

    // The engine-style invocation: the discriminator argument is carried in the
    // content and the receiver discriminates the instance.
    const settled = await client.invoke("trace.exec.stdout.read", { executionId: "exec-9", limit: 10 }, "exec-9")

    assert.equal(settled.succeeded, true, "the discriminator argument was accepted instead of refused as unknown")
    assert.equal(seen.length, 1, "the handler was reached exactly once")
    assert.equal(seen[0].executionId, "exec-9", "the discriminator argument reached the handler")
    assert.equal(seen[0].limit, 10, "the ordinary argument reached the handler unchanged")
    assert.equal((settled.result as Record<string, unknown>).limit, 10, "the structured result is preserved")

    // A discriminator argument of the wrong type is refused truthfully.
    const wrongType = await client.invoke("trace.exec.stdout.read", { executionId: 7, limit: 10 }, "exec-9")
    assert.equal(wrongType.succeeded, false, "a wrongly typed discriminator argument is refused")
    assert.equal(wrongType.error?.code, "INVALID_ARGUMENT", "the refusal names the argument fault")
    assert.equal(wrongType.error?.executed, false, "the refusal states that nothing was executed")
    assert.equal(seen.length, 1, "the refused invocation never reached the handler")

    client.dispose()
  } finally {
    await peer.close()
  }

  // The Git push discriminator: the production contract now advertises the
  // arguments its execution handler actually reads.
  const gitHierarchy = new MoriartyHierarchyRegistry()
  declareGitCapabilities(gitHierarchy)

  const gitSeen: Array<Record<string, unknown>> = []

  gitHierarchy.registerNamespace(gitNamespaceContract(), {
    push: async (args) => {
      gitSeen.push({ ...args })
      return { ok: true, resultType: "git_push", result: { commitSha: args.commitSha ?? null } }
    }
  })

  const gitPeer = await startPeer(registerBridge(gitHierarchy))

  try {
    const gitClient = await connectClient(gitPeer, "d4-git-originator")

    const pushed = await gitClient.invoke("git.push", { operationId: "op-1", commitSha: "abc123" })

    assert.equal(pushed.succeeded, true, "git.push with commitSha is accepted over the wire")
    assert.equal(gitSeen.length, 1, "the push handler was reached exactly once")
    assert.equal(gitSeen[0].commitSha, "abc123", "the commit discriminator argument reached the handler")
    assert.equal((pushed.result as Record<string, unknown>).commitSha, "abc123", "the structured result is preserved")

    const refused = await gitClient.invoke("git.push", { commitSha: "abc123", bogus: 1 })
    assert.equal(refused.succeeded, false, "an unregistered argument is still refused")
    assert.equal(refused.error?.code, "INVALID_ARGUMENT", "the refusal names the argument fault")
    assert.equal(gitSeen.length, 1, "the refused invocation never reached the handler")

    gitClient.dispose()
  } finally {
    await gitPeer.close()
  }
})

// ---------------------------------------------------------------------------
// Refusals are truthful: invalid arguments and missing receivers
// ---------------------------------------------------------------------------

test("Assignment 4: invalid arguments and missing receivers are refused truthfully", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "A session identity." })

  let executed = 0

  hierarchy.registerNamespace({
    name: "demo",
    purpose: "SYNTHETIC verification namespace for refusal checks.",
    manual: "demo.session.read(sessionId) reads retained output.",
    methods: [
      {
        name: "echo",
        purpose: "Echo one text unchanged.",
        resultType: "demo_echo",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "demo.echo(\"hi\")"
      }
    ],
    resources: [
      {
        name: "session",
        parent: "demo",
        purpose: "One session's retained output.",
        selector: { segment: "session", parameter: "sessionId", type: "string" },
        methods: [
          {
            name: "read",
            purpose: "Read one session's retained output.",
            resultType: "demo_output",
            parameters: [{ name: "limit", optional: true, type: "integer", default: 100 }],
            manual: "demo(sessionId).session.read(100)"
          }
        ],
        manual: "Session-retained output."
      }
    ]
  }, {
    echo: async (args) => ({ ok: true, resultType: "demo_echo", result: { text: args.text } })
  })

  hierarchy.registerReceiverHandler("demo", "session.read", async (args) => {
    executed += 1
    return { ok: true, resultType: "demo_output", result: { sessionId: args.sessionId } }
  })

  const peer = await startPeer(registerBridge(hierarchy))

  try {
    const client = await connectClient(peer, "refusal-originator")

    // A receiver-dependent operation without its receiver is refused, and the
    // refusal states that nothing was executed.
    const missingReceiver = await client.invoke("demo.session.read", {})

    assert.equal(missingReceiver.succeeded, false, "a missing receiver does not report success")
    assert.equal(missingReceiver.error?.code, "INVALID_ARGUMENT", "the refusal names the receiver fault")
    assert.ok(missingReceiver.error?.message.includes("requires a receiver"),
      "the refusal states what is missing")
    assert.equal(missingReceiver.error?.executed, false, "the refusal states that nothing was executed")
    assert.equal(executed, 0, "the handler never ran")

    // A missing required argument is refused.
    const missingArgument = await client.invoke("demo.echo", {})
    assert.equal(missingArgument.succeeded, false, "a missing required argument is refused")
    assert.equal(missingArgument.error?.code, "INVALID_ARGUMENT", "the refusal names the argument fault")

    // A wrongly typed argument is refused rather than coerced.
    const wrongType = await client.invoke("demo.echo", { text: 5 })
    assert.equal(wrongType.succeeded, false, "a wrongly typed argument is refused")
    assert.equal(wrongType.error?.code, "INVALID_ARGUMENT", "the refusal names the argument fault")

    // An unknown operation is refused explicitly.
    const unknown = await client.invoke("demo.not.there", {})
    assert.equal(unknown.succeeded, false, "an unknown operation is refused")
    assert.equal(unknown.error?.code, "UNKNOWN_OPERATION", "the unknown condition is reported")

    assert.equal(executed, 0, "no refused invocation ever reached the handler")

    client.dispose()
  } finally {
    await peer.close()
  }
})

// ---------------------------------------------------------------------------
// Existing non-hierarchical capability invocations remain functional
// ---------------------------------------------------------------------------

test("Assignment 4: existing non-hierarchical capability invocations remain functional", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()

  const releases: Array<(value: unknown) => void> = []

  hierarchy.registerNamespace({
    name: "plain",
    purpose: "SYNTHETIC verification namespace for ordinary invocations.",
    manual: "plain.echo(text) and plain.later(text) remain functional.",
    methods: [
      {
        name: "echo",
        purpose: "Echo one text unchanged.",
        resultType: "plain_echo",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "plain.echo(\"hi\")"
      },
      {
        name: "later",
        purpose: "Answer asynchronously.",
        resultType: "plain_later",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "plain.later(\"hi\")"
      },
      {
        name: "refuse",
        purpose: "Refuse one invocation.",
        resultType: "plain_refusal",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "plain.refuse(\"hi\")"
      }
    ]
  }, {
    echo: async (args) => ({ ok: true, resultType: "plain_echo", result: { text: args.text } }),
    later: async () => new Promise<unknown>((resolve) => {
      releases.push(resolve)
    }),
    refuse: async () => ({ ok: false, error: { code: "POLICY_REFUSAL", message: "the operation is refused", executed: false } })
  })

  const peer = await startPeer(registerBridge(hierarchy))

  try {
    const client = await connectClient(peer, "plain-originator")

    // An ordinary invocation keeps its structured result exactly.
    const echoed = await client.invoke("plain.echo", { text: "héllo 漢字" })

    assert.equal(echoed.succeeded, true, "the ordinary invocation succeeded")
    assert.equal(echoed.resultType, "plain_echo", "the declared result type is reported")
    assert.deepEqual(echoed.result, { text: "héllo 漢字" }, "the structured result is carried unchanged")

    // Correlation identities are allocated by the originating participant and
    // the settlement correlates to the request that produced it.
    const tracked = client.invokeTracked("plain.echo", { text: "correlated" })
    assert.ok(tracked.id.startsWith("plain-originator:"), "the correlation identity is allocated by the originator")

    const correlated = await tracked.outcome
    assert.equal(correlated.succeeded, true, "the tracked invocation settled successfully")
    assert.deepEqual(correlated.result, { text: "correlated" }, "the settlement carries its own result")

    // An existing asynchronous capability keeps its own progression.
    const pending = client.invokeTracked("plain.later", { text: "async" })
    // Delivery over the wire takes a moment, so the arrival is awaited within a
    // bounded window rather than assumed to be immediate.
    assert.equal(await until(() => releases.length === 1), true, "the asynchronous handler was reached through the wire")
    releases[0]({ ok: true, resultType: "plain_later", result: { text: "async" } })

    const settled = await pending.outcome
    assert.equal(settled.succeeded, true, "the asynchronous invocation settled through the same correlated contract")
    assert.equal(settled.resultType, "plain_later", "the asynchronous result type is reported")

    // A structured tool failure is translated without inventing a cause.
    const refused = await client.invoke("plain.refuse", { text: "no" })
    assert.equal(refused.succeeded, false, "the refusal does not report success")
    assert.ok(refused.error?.message.includes("POLICY_REFUSAL"), "the tool's own code is preserved in the message")
    assert.equal(refused.error?.executed, false, "the refusal states that nothing was executed")

    client.dispose()
  } finally {
    await peer.close()
  }
})

// ---------------------------------------------------------------------------
// Engine-originated Bash execution is governed by the configured policy (D8)
// ---------------------------------------------------------------------------

test("Assignment 5 (D8): the default authorization policy refuses engine-originated Bash before execution", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()

  let executed = 0

  hierarchy.registerNamespace({
    name: "bash",
    purpose: "SYNTHETIC verification bash namespace for the authorization gate.",
    manual: "bash.run(command) runs one command.",
    methods: [
      {
        name: "run",
        purpose: "Run one command.",
        resultType: "bash_execution",
        parameters: [{ name: "command", optional: false, type: "string" }],
        manual: "bash.run(\"echo hi\")"
      }
    ]
  }, {
    run: async (args) => {
      executed += 1
      return { ok: true, resultType: "bash_execution", result: { command: String(args.command) } }
    }
  })

  // The configured default authorizes nothing, so no grant is recorded and no ticket is
  // invented to fill the absence.
  const authorization = new RemoteExecutionAuthorizationStore({
    policy: () => DEFAULT_REMOTE_EXECUTION_AUTHORIZATION,
    workspaceRoot: "/synthetic/workspace",
    participant: "gate-originator"
  })

  const registry = registerBridge(hierarchy, (request) => authorization.gate(request))
  const peer = await startPeer(registry)

  try {
    const client = await connectClient(peer, "gate-originator")

    const refused = await client.invoke("bash.run", { command: "echo hi" })

    assert.equal(refused.succeeded, false, "the engine-originated Bash invocation is refused")
    assert.equal(refused.error?.code, "UNAUTHORIZED", "the refusal is reported as an authorization refusal")
    assert.equal(refused.error?.executed, false, "the refusal states that nothing was executed")
    assert.ok(refused.error?.message.includes("\"refuse\""), "the refusal names the configured policy")
    assert.equal(executed, 0, "the underlying tool never ran")

    // Capability availability is distinct from execution authorization: the namespace stays
    // declared and answerable through the serving registry whether or not its execution is
    // authorized.
    assert.ok(registry.catalog().some((entry) => entry.namespace === "bash"),
      "the namespace stays declared regardless of authorization")

    assert.equal(authorization.state().authorized, false, "no grant is recorded under the default policy")
    assert.equal(authorization.snapshot({
      projectId: "synthetic",
      conversationId: "gate-originator",
      ownerId: "gate-originator",
      securityContextId: "gate-originator",
      workspaceRoots: ["/synthetic/workspace"]
    }), null, "no authorization ticket is fabricated to fill the absence")

    client.dispose()
  } finally {
    await peer.close()
  }
})