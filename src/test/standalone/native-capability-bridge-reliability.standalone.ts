/**
 * Week52 Assignment 5: focused wire-level regression verification for the three remaining
 * capability bridge defects.
 *
 * Every check runs over real TCP with the actual protocol codec. Cancellation checks run
 * between two production `NativeProtocolClient` instances joined by a byte relay, so the
 * serving side is the production participant code rather than a re-implementation of it.
 * Registration checks run against a peer that answers a registration with the outcome the
 * native implementation reports.
 *
 * The defects covered:
 *
 *   D7 — a registration refusal must reach the client with its actual reason instead of
 *        arriving as an unrecognized response, connection establishment must stay distinct
 *        from capability registration, and a rejected capability must never be reported as
 *        available.
 *   D8 — engine-originated Bash execution is governed by the explicitly configured
 *        persistent authorization policy rather than a blanket refusal. Capability
 *        availability stays distinct from execution authorization, the refusal is reported
 *        before execution, and no authorization ticket is fabricated.
 *   D9 — cancellation propagates through the bridge into the execution handler through the
 *        existing cancellation mechanism, targets only the intended invocation, and never
 *        claims an execution stopped before its outcome is established.
 *
 * Every hierarchy used here is a fresh synthetic instance registered for this file only. No
 * production conversation, evidence, managed execution state or credential is involved, and
 * no live concurrent-session testing is conducted. Existing legacy Moriarty execution is
 * checked to remain unaffected.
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
  type CapabilityDeclaration,
  type CapabilityRegistration,
  type Message,
  type ProtocolFailure
} from "../../native-protocol"

import { ExtensionToolBridge } from "../../extension/native-engine/tool-bridge"
import { MoriartyHierarchyRegistry } from "../../extension/hierarchical/registry"
import {
  RemoteExecutionAuthorizationStore,
  type AuthorizationMemento
} from "../../extension/native-engine/execution-authorization"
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

const frameOf = (encoder: FrameEncoder, message: Message): Buffer => {
  const encoded = encodeMessage(message)
  assert.equal(encoded.failure.code, "NONE", "the message serializes")
  const framed = encoder.encode(encoded.payload ?? "")
  assert.equal(framed.failure.code, "NONE", "the message frames")
  return framed.frame ?? Buffer.alloc(0)
}

// ---------------------------------------------------------------------------
// A peer that answers a capability registration with a real outcome
// ---------------------------------------------------------------------------

interface RegistrationPeer {
  port: number
  registrations: Message[]
  close(): Promise<void>
}

const startRegistrationPeer = async (
  refusal: ProtocolFailure | null,
  onRegister?: (message: Message) => void
): Promise<RegistrationPeer> => {
  const encoder = new FrameEncoder()
  const registrations: Message[] = []
  const sockets: net.Socket[] = []

  const server = net.createServer((socket) => {
    sockets.push(socket)
    const decoder = new FrameDecoder()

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
          socket.write(frameOf(encoder, { kind: "hello", participant: "registration-peer" }))
          continue
        }

        if (message.kind === "register") {
          registrations.push(message)
          onRegister?.(message)

          // The native implementation answers a registration with its outcome: a rejection
          // carries the reason that actually occurred, and acceptance states so.
          socket.write(frameOf(encoder, refusal !== null
            ? { kind: "result", id: message.id ?? "", hasSettlement: true, succeeded: false, error: refusal }
            : { kind: "result", id: message.id ?? "", hasSettlement: true, succeeded: true, resultType: "moriarty_registration" }))
        }
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))

  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0

  return {
    port,
    registrations,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

// ---------------------------------------------------------------------------
// A byte relay joining two production protocol clients over real TCP
// ---------------------------------------------------------------------------

interface WireRelay {
  port: number
  close(): Promise<void>
}

const startRelay = async (): Promise<WireRelay> => {
  const sockets: net.Socket[] = []

  const server = net.createServer((socket) => {
    sockets.push(socket)
    // Framing is preserved exactly: the relay carries bytes, so no codec is reimplemented.
    socket.on("data", (chunk: Buffer) => {
      for (const other of sockets)
        if (other !== socket && !other.destroyed) other.write(chunk)
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))

  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0

  return {
    port,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

const connectClient = async (
  relay: WireRelay,
  participant: string,
  registry: CapabilityRegistry = new CapabilityRegistry()
): Promise<NativeProtocolClient> => {
  const client = new NativeProtocolClient({ host: "127.0.0.1", port: relay.port, participant }, registry)

  client.connect()

  const deadline = Date.now() + 10000
  while (!client.isConnected() && Date.now() < deadline) await settle()

  assert.equal(client.isConnected(), true,
    `the participant connected over the relay (state=${client.connectionState()} error=[${client.status().lastError}])`)

  return client
}

interface RawEndpoint {
  frames: Message[]
  send(message: Message): void
  sendBatch(messages: Message[]): void
  close(): void
}

/** A raw protocol endpoint, used where two frames must arrive in one read batch. */
const rawConnect = async (relay: WireRelay): Promise<RawEndpoint> => {
  const decoder = new FrameDecoder()
  const encoder = new FrameEncoder()
  const frames: Message[] = []

  const socket = net.connect({ host: "127.0.0.1", port: relay.port })

  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve)
    socket.once("error", reject)
  })

  socket.on("data", (chunk: Buffer) => {
    decoder.feed(chunk)

    while (!decoder.framingLost()) {
      const outcome = decoder.takeFrame()
      if (outcome.status !== "complete") return

      const decoded = decodeMessage(outcome.frame.payload)
      if (decoded.failure.code !== "NONE" || decoded.message === null) continue

      frames.push(decoded.message)
    }
  })

  return {
    frames,
    send: (message) => socket.write(frameOf(encoder, message)),
    sendBatch: (messages) => socket.write(Buffer.concat(messages.map((message) => frameOf(encoder, message)))),
    close: () => socket.destroy()
  }
}

/** The result frames addressed to one correlation identity. */
const resultsFor = (endpoint: RawEndpoint, id: string): Message[] =>
  endpoint.frames.filter((message) => message.kind === "result" && message.id === id)

// ---------------------------------------------------------------------------
// A synthetic capability declaration used by the registration checks
// ---------------------------------------------------------------------------

const syntheticDeclaration = (namespace: string): CapabilityDeclaration => ({
  namespace,
  description: "SYNTHETIC verification capability for the Assignment 5 checks.",
  origin: "typescript-extension-host",
  participantRequired: true,
  operations: [
    {
      name: "echo",
      description: "Echo one text unchanged.",
      resultType: "synthetic_echo",
      parameters: [{ name: "text", type: "string", description: "One text.", required: true }],
      streamed: false,
      receiverDependent: false
    }
  ],
  resources: []
})

// ---------------------------------------------------------------------------
// D7 — registration outcomes are observable and a rejection is never available
// ---------------------------------------------------------------------------

test("Assignment 5 (D7): an accepted capability registration is observed and correlated", async () => {
  const registry = new CapabilityRegistry()
  assert.equal(registry.register(syntheticDeclaration("demo"), {
    declaration: () => syntheticDeclaration("demo"),
    invoke: async (request) => ({ succeeded: true, resultType: "synthetic_echo", result: { text: request.arguments.text } })
  }), null, "the capability registers locally")

  const peer = await startRegistrationPeer(null)

  try {
    const client = await connectClient(peer, "d7-originator", registry)

    assert.equal(await until(() => client.capabilityRegistration()?.state === "accepted"), true,
      "the registration outcome is observed rather than left unknown")

    const registration = client.capabilityRegistration()

    assert.equal(registration?.state, "accepted", "the registration is reported as accepted")
    assert.equal(registration?.declaredCount, 1, "the announcement declared its inventory")
    assert.equal(registration?.failure, null, "an accepted registration reports no failure")

    // The announcement carries a correlation identity, so the outcome is correlated to it.
    assert.equal(peer.registrations.length, 1, "exactly one registration was announced")
    assert.equal(peer.registrations[0]?.id, registration?.id,
      "the registration outcome correlates to the announcement that produced it")
    assert.ok(peer.registrations[0]?.id?.startsWith("d7-originator:"),
      "the correlation identity is allocated by the announcing participant")

    // Connection establishment and capability registration are distinct facts.
    assert.equal(client.connectionState(), "connected", "the connection is established")
    assert.equal(client.status().registrationState, "accepted", "registration state is reported distinctly")
    assert.equal(client.status().registeredCapabilityCount, 1, "the registered capability is reported as available")
    assert.equal(client.status().rejectedRegistrationCount, 0, "no registration was rejected")
    assert.equal(client.status().unrecognizedResponseCount, 0,
      "the registration outcome is not counted as an unrecognized response")

    client.dispose()
  } finally {
    await peer.close()
  }
})

test("Assignment 5 (D7): a rejected registration reports its actual reason", async () => {
  const registry = new CapabilityRegistry()
  registry.register(syntheticDeclaration("demo"), {
    declaration: () => syntheticDeclaration("demo"),
    invoke: async () => ({ succeeded: true, resultType: "synthetic_echo", result: null })
  })

  const refusal: ProtocolFailure = {
    code: "CAPACITY_EXHAUSTED",
    message: "the capability registration maximum of 0 is exhausted",
    retryable: false,
    executed: false
  }

  const peer = await startRegistrationPeer(refusal)

  try {
    const client = await connectClient(peer, "d7-rejected", registry)

    assert.equal(await until(() => client.capabilityRegistration()?.state === "rejected"), true,
      "the rejection is observed")

    const registration = client.capabilityRegistration()

    assert.equal(registration?.state, "rejected", "the registration is reported as rejected")
    assert.equal(registration?.failure?.code, "CAPACITY_EXHAUSTED", "the rejection carries its own code")
    assert.equal(registration?.failure?.message, refusal.message,
      "the rejection reports the reason that actually occurred rather than a substitute")

    // A rejected capability is never reported as available.
    assert.equal(client.status().registeredCapabilityCount, 0,
      "a rejected registration is not reported as available capabilities")
    assert.equal(client.status().rejectedRegistrationCount, 1, "the rejection is counted")
    assert.equal(client.status().unrecognizedResponseCount, 0,
      "the rejection is correlated instead of arriving unrecognized")

    // The connection is still established: establishment says nothing about registration.
    assert.equal(client.connectionState(), "connected", "connection establishment is unaffected by the rejection")
    assert.equal(client.status().registrationState, "rejected",
      "registration state stays distinct from the connection state")

    client.dispose()
  } finally {
    await peer.close()
  }
})

test("Assignment 5 (D7): an empty inventory is not announced as a registration", async () => {
  const peer = await startRegistrationPeer(null)

  try {
    const client = await connectClient(peer, "d7-empty", new CapabilityRegistry())

    const announced = client.announceCapabilities()

    assert.notEqual(announced, null, "a registration without declarations is refused locally")
    assert.equal(announced?.code, "INVALID_MESSAGE", "the refusal names the contract fault")
    assert.equal(client.capabilityRegistration()?.state, "not-announced", "nothing is reported as announced")
    assert.equal(client.status().registeredCapabilityCount, 0, "no capability is reported as available")

    await settle(50)
    assert.equal(peer.registrations.length, 0, "nothing was transmitted as a registration")

    client.dispose()
  } finally {
    await peer.close()
  }
})

// ---------------------------------------------------------------------------
// D8 — explicitly configured persistent authorization, refusal before execution
// ---------------------------------------------------------------------------

const authorizationScope = (workspaceRoot: string, participant: string) => ({
  projectId: "synthetic",
  conversationId: participant,
  ownerId: participant,
  securityContextId: participant,
  workspaceRoots: [workspaceRoot]
})

const syntheticMemento = (): AuthorizationMemento & { values: Map<string, unknown> } => {
  const values = new Map<string, unknown>()

  return {
    values,
    get: <T>(key: string): T | undefined => values.get(key) as T | undefined,
    update: async (key: string, value: unknown): Promise<void> => { values.set(key, value) }
  }
}

test("Assignment 5 (D8): an authorized engine-originated execution runs under a recorded ticket", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()

  const executed: string[] = []

  hierarchy.registerNamespace({
    name: "bash",
    purpose: "SYNTHETIC verification bash namespace for authorized execution.",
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
      executed.push(String(args.command))
      return { ok: true, resultType: "bash_execution", result: { command: String(args.command) } }
    }
  })

  const memento = syntheticMemento()
  const authorization = new RemoteExecutionAuthorizationStore({
    policy: () => "allow",
    workspaceRoot: "/synthetic/workspace",
    participant: "d8-originator",
    memento
  })

  const registry = new CapabilityRegistry()
  new ExtensionToolBridge(hierarchy, { authorizationGate: (request) => authorization.gate(request) }).register(registry)

  // A serving participant over real TCP carries the bridged inventory; the originating
  // participant originates the invocation. Both are production protocol clients.
  const relay = await startRelay()
  const serving = await connectClient(relay, "d8-serving", registry)
  const originator = await connectClient(relay, "d8-originator")

  try {
    const settled = await originator.invoke("bash.run", { command: "echo hi" })

    assert.equal(settled.succeeded, true, "the authorized engine-originated execution runs")
    assert.deepEqual(executed, ["echo hi"], "the execution handler ran exactly once")

    // The ticket names a recorded grant rather than an invented identity, and it persists.
    const state = authorization.state()
    assert.equal(state.policy, "allow", "the configured policy is reported as configured")
    assert.equal(state.authorized, true, "the configured policy authorizes execution")
    assert.ok(state.ticketId !== null && state.ticketId.length > 0, "a recorded ticket exists")

    const snapshot = authorization.snapshot(authorizationScope("/synthetic/workspace", "d8-originator"))
    assert.equal(snapshot?.ticketId, state.ticketId, "the execution ticket is the recorded grant identity")
    assert.equal(snapshot?.mode, "allow", "the snapshot reflects the authorized policy")
    assert.equal(snapshot?.grantedAt, state.grantedAt, "the grant time is the recorded one")

    const persisted = memento.values.get("moriartyRemoteExecutionAuthorization")
    assert.ok(persisted !== undefined, "the authorization is persisted rather than reconstructed")
    assert.equal((persisted as { grantId: string }).grantId, state.ticketId,
      "the persisted grant carries the same ticket identity")

    // A second invocation reuses the recorded grant instead of inventing another ticket.
    await originator.invoke("bash.run", { command: "echo again" })
    assert.equal(authorization.state().ticketId, state.ticketId,
      "the persistent policy reuses the recorded grant")
    assert.equal(executed.length, 2, "both authorized executions ran")

    originator.dispose()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

test("Assignment 5 (D8): an unauthorized engine-originated execution is refused before execution", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()

  let executed = 0

  hierarchy.registerNamespace({
    name: "bash",
    purpose: "SYNTHETIC verification bash namespace for unauthorized execution.",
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

  const authorization = new RemoteExecutionAuthorizationStore({
    policy: () => DEFAULT_REMOTE_EXECUTION_AUTHORIZATION,
    workspaceRoot: "/synthetic/workspace",
    participant: "d8-refused"
  })

  const registry = new CapabilityRegistry()

  // An unguarded namespace, so availability outside the authorized set is unaffected.
  hierarchy.registerNamespace({
    name: "demo",
    purpose: "SYNTHETIC verification namespace outside the authorized set.",
    manual: "demo.echo(text) echoes one text.",
    methods: [
      {
        name: "echo",
        purpose: "Echo one text unchanged.",
        resultType: "demo_echo",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "demo.echo(\"hi\")"
      }
    ]
  }, {
    echo: async (args) => ({ ok: true, resultType: "demo_echo", result: { text: args.text } })
  })

  new ExtensionToolBridge(hierarchy, { authorizationGate: (request) => authorization.gate(request) }).register(registry)

  const relay = await startRelay()
  const serving = await connectClient(relay, "d8-refused-serving", registry)
  const originator = await connectClient(relay, "d8-refused")

  try {
    const refused = await originator.invoke("bash.run", { command: "echo hi" })

    assert.equal(refused.succeeded, false, "the unauthorized invocation does not report success")
    assert.equal(refused.error?.code, "UNAUTHORIZED", "the refusal is reported as an authorization refusal")
    assert.equal(refused.error?.executed, false, "the refusal states that nothing was executed")
    assert.ok(refused.error?.message.includes("\"refuse\""), "the refusal names the configured policy")
    assert.equal(executed, 0, "the execution handler never ran")

    // Capability availability is distinct from execution authorization: the namespace stays
    // declared and answerable while its execution is unauthorized.
    assert.ok(registry.hasOperation("bash.run"), "the capability stays available regardless of authorization")
    assert.equal(authorization.state().authorized, false, "the default policy authorizes nothing")
    assert.equal(authorization.snapshot(authorizationScope("/synthetic/workspace", "d8-refused")), null,
      "no authorization ticket is fabricated to fill the absence")

    // A namespace outside the authorized set keeps its own dispatch.
    const other = await originator.invoke("demo.echo", { text: "hi" })
    assert.equal(other.succeeded, true, "an unguarded namespace keeps its own dispatch")

    originator.dispose()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

test("Assignment 5 (D8): the authorization policy is read as configured and never weakened", async () => {
  let configured = DEFAULT_REMOTE_EXECUTION_AUTHORIZATION
  const memento = syntheticMemento()

  const authorization = new RemoteExecutionAuthorizationStore({
    policy: () => configured,
    workspaceRoot: "/synthetic/workspace",
    participant: "d8-policy",
    memento
  })

  assert.equal(authorization.grant(), null, "the default policy records no grant")

  const refusal = authorization.gate({ operation: "bash.run", receiver: "", arguments: {}, id: "d8-policy:1" })

  assert.notEqual(refusal, null, "the gate refuses an engine-originated execution by default")
  assert.equal(refusal?.code, "UNAUTHORIZED", "the refusal is an authorization refusal")
  assert.equal(refusal?.executed, false, "the refusal states that nothing was executed")

  // A namespace outside the authorized set is not governed by this policy.
  assert.equal(authorization.gate({ operation: "demo.echo", receiver: "", arguments: {}, id: "d8-policy:2" }), null,
    "an unguarded namespace is dispatched as before")

  // A persisted value that is not an actual grant is reported as absent, not treated as one.
  memento.values.set("moriartyRemoteExecutionAuthorization", { grantId: "", policy: "allow" })
  const reopened = new RemoteExecutionAuthorizationStore({
    policy: () => "allow",
    workspaceRoot: "/synthetic/workspace",
    participant: "d8-policy",
    memento
  })
  assert.ok(reopened.grant() !== null, "a configured policy records its own grant")
  assert.notEqual(reopened.state().ticketId, "", "the recorded ticket is a real identity")

  configured = "allow"
  assert.equal(authorization.state().authorized, true, "the configured policy takes effect when read")
  assert.equal(authorization.state().policy, "allow", "the configured policy is reported as configured")

  configured = DEFAULT_REMOTE_EXECUTION_AUTHORIZATION
  assert.equal(authorization.state().authorized, false, "revoking the policy stops authorizing execution")
})

// ---------------------------------------------------------------------------
// D9 — cancellation propagates into the execution and settles truthfully
// ---------------------------------------------------------------------------

interface CancellableFixture {
  hierarchy: MoriartyHierarchyRegistry
  entered: number
  aborted: boolean
  release: () => void
}

/**
 * A synthetic capability that honours the cancellation carried into its invocation context,
 * reporting the outcome its execution actually produced.
 */
const cancellableFixture = (): CancellableFixture => {
  const hierarchy = new MoriartyHierarchyRegistry()
  const fixture: CancellableFixture = {
    hierarchy,
    entered: 0,
    aborted: false,
    release: () => undefined
  }

  const releases: Array<() => void> = []

  hierarchy.registerNamespace({
    name: "cancel",
    purpose: "SYNTHETIC verification namespace for cancellation propagation.",
    manual: "cancel.hold(text) holds until cancelled or released.",
    methods: [
      {
        name: "hold",
        purpose: "Hold one invocation until cancelled or released.",
        resultType: "cancel_hold",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "cancel.hold(\"work\")"
      }
    ]
  }, {
    hold: async (args, context) => {
      fixture.entered += 1

      const signal = context?.signal

      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve()
          return
        }
        const done = () => resolve()
        signal?.addEventListener("abort", done, { once: true })
        releases.push(done)
      })

      // The outcome actually produced is reported: nothing here claims an execution stopped
      // on the strength of a request alone.
      if (signal?.aborted === true) {
        fixture.aborted = true
        return {
          ok: false,
          error: {
            code: "CANCELLED",
            message: "the execution was cancelled after it was dispatched",
            executed: true
          }
        }
      }

      return { ok: true, resultType: "cancel_hold", result: { text: args.text } }
    }
  })

  fixture.release = () => {
    for (const done of releases.splice(0, releases.length)) done()
  }

  return fixture
}

const cancellableRegistry = (fixture: CancellableFixture): CapabilityRegistry => {
  const registry = new CapabilityRegistry()
  new ExtensionToolBridge(fixture.hierarchy).register(registry)
  return registry
}

test("Assignment 5 (D9): cancellation arriving with the request is honoured before dispatch", async () => {
  const fixture = cancellableFixture()
  const relay = await startRelay()

  const serving = await connectClient(relay, "d9-server", cancellableRegistry(fixture))

  const id = "d9-before-dispatch:1"

  try {
    const raw = await rawConnect(relay)

    // Both frames arrive in one read batch, so the cancellation is honoured before the
    // dispatch opportunity runs.
    raw.sendBatch([
      { kind: "hello", participant: "d9-originator" },
      { kind: "invoke", id, participant: "d9-originator", operation: "cancel.hold", content: { text: "work" } },
      { kind: "cancel", id, participant: "d9-originator" }
    ])

    assert.equal(await until(() => resultsFor(raw, id).length === 1), true,
      "the invocation settles over the wire")

    const settlement = resultsFor(raw, id)[0]

    assert.equal(settlement.succeeded, false, "the cancelled invocation does not report success")
    assert.equal(settlement.error?.code, "CANCELLED", "the cancellation is reported as such")
    assert.equal(settlement.error?.executed, false, "the settlement states that nothing was executed")
    assert.equal(fixture.entered, 0, "the execution handler was never dispatched")
    assert.equal(fixture.aborted, false, "no execution observed cancellation after dispatch")

    assert.equal(serving.status().cancelledBeforeDispatchCount, 1, "the cancellation is accounted before dispatch")
    assert.equal(serving.status().servingInvocationCount, 0, "the invocation is retired after settlement")
    assert.equal(resultsFor(raw, id).length, 1, "exactly one terminal settlement was sent")

    raw.close()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

test("Assignment 5 (D9): cancellation during execution propagates and settles truthfully", async () => {
  const fixture = cancellableFixture()
  const relay = await startRelay()

  const serving = await connectClient(relay, "d9-running-server", cancellableRegistry(fixture))
  const originator = await connectClient(relay, "d9-running-originator")

  try {
    const tracked = originator.invokeTracked("cancel.hold", { text: "work" })

    assert.equal(await until(() => fixture.entered === 1), true,
      "the execution handler was reached through the bridge")

    originator.cancel(tracked.id)

    assert.equal(await until(() => fixture.aborted === true), true,
      "cancellation propagated through the bridge into the execution handler")

    const settlement = await tracked.outcome

    assert.equal(settlement.succeeded, false, "the cancelled execution does not report success")
    assert.equal(settlement.error?.code, "CANCELLED", "the execution reports its own cancellation")
    assert.equal(settlement.error?.executed, true,
      "the settlement reports what the execution actually produced rather than inventing an outcome")

    assert.equal(originator.status().unmatchedSettlementCount, 0, "the settlement correlates to its request")
    assert.equal(serving.status().servingInvocationCount, 0, "the invocation is retired after settlement")

    originator.dispose()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

test("Assignment 5 (D9): cancellation targets only the intended invocation", async () => {
  const fixture = cancellableFixture()
  const relay = await startRelay()

  const serving = await connectClient(relay, "d9-scoped-server", cancellableRegistry(fixture))
  const originator = await connectClient(relay, "d9-scoped-originator")

  try {
    const cancelled = originator.invokeTracked("cancel.hold", { text: "cancelled" })
    const surviving = originator.invokeTracked("cancel.hold", { text: "surviving" })

    assert.equal(await until(() => fixture.entered === 2), true, "both invocations were dispatched")

    originator.cancel(cancelled.id)

    assert.equal(await until(() => fixture.aborted === true), true, "the intended execution observed cancellation")

    // The other invocation is untouched by the cancellation.
    fixture.release()

    const first = await cancelled.outcome
    const second = await surviving.outcome

    assert.equal(first.succeeded, false, "the cancelled invocation reports its own cancellation")
    assert.equal(first.error?.code, "CANCELLED", "the cancellation is reported as such")
    assert.equal(second.succeeded, true, "the other invocation completed unchanged")
    assert.deepEqual(second.result, { text: "surviving" }, "the other invocation carried its own result")

    assert.equal(serving.status().cancelledServedCount, 1, "exactly one cancellation was requested")
    assert.equal(serving.status().cancelledBeforeDispatchCount, 0,
      "the cancellation arrived during execution, not before dispatch")

    originator.dispose()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

test("Assignment 5 (D9): cancellation of an already settled invocation is not answerable", async () => {
  const fixture = cancellableFixture()
  const relay = await startRelay()

  const serving = await connectClient(relay, "d9-settled-server", cancellableRegistry(fixture))

  const id = "d9-settled:1"

  try {
    const raw = await rawConnect(relay)

    raw.sendBatch([
      { kind: "hello", participant: "d9-settled-originator" },
      { kind: "invoke", id, participant: "d9-settled-originator", operation: "cancel.hold", content: { text: "work" } }
    ])

    assert.equal(await until(() => fixture.entered === 1), true, "the execution handler was reached")

    // The execution completes on its own; nothing is cancelled.
    fixture.release()

    assert.equal(await until(() => resultsFor(raw, id).length === 1), true, "the invocation settles")

    const before = resultsFor(raw, id).length
    assert.equal(before, 1, "exactly one terminal settlement exists")

    // A cancellation for an identity already settled must not produce a second settlement.
    raw.send({ kind: "cancel", id, participant: "d9-settled-originator" })

    await settle(200)

    assert.equal(resultsFor(raw, id).length, 1, "no second settlement was sent for the settled invocation")
    assert.equal(serving.status().cancelledSettledCount, 1, "the cancellation for a settled identity is counted")
    assert.equal(serving.status().cancelledServedCount, 0, "no execution was cancelled")

    raw.close()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

test("Assignment 5 (D9): correlation and terminal settlement stay exact", async () => {
  const fixture = cancellableFixture()
  const relay = await startRelay()

  const serving = await connectClient(relay, "d9-correlated-server", cancellableRegistry(fixture))
  const originator = await connectClient(relay, "d9-correlated-originator")

  try {
    const tracked = originator.invokeTracked("cancel.hold", { text: "correlated" })

    assert.ok(tracked.id.startsWith("d9-correlated-originator:"),
      "the correlation identity is allocated by the originating participant")

    assert.equal(await until(() => fixture.entered === 1), true, "the execution handler was reached")

    fixture.release()

    const settlement = await tracked.outcome

    assert.equal(settlement.succeeded, true, "the invocation settled successfully")
    assert.equal(settlement.resultType, "cancel_hold", "the declared result type is reported")
    assert.deepEqual(settlement.result, { text: "correlated" }, "the result is carried unchanged")

    assert.equal(serving.status().servedInvocationCount, 1, "exactly one invocation was served")
    assert.equal(serving.status().servingInvocationCount, 0, "the identity is retired after settlement")
    assert.equal(serving.status().unmatchedSettlementCount, 0, "no settlement was misattributed")
    assert.equal(originator.status().unrecognizedResponseCount, 0, "the response was recognized")

    originator.dispose()
    serving.dispose()
  } finally {
    await relay.close()
  }
})

// ---------------------------------------------------------------------------
// Existing legacy Moriarty execution remains unaffected
// ---------------------------------------------------------------------------

test("Assignment 5: existing legacy execution is unaffected by the bridge changes", async () => {
  const hierarchy = new MoriartyHierarchyRegistry()

  let executed = 0

  // A handler declaring only its arguments, exactly as every existing implementation does.
  hierarchy.registerNamespace({
    name: "legacy",
    purpose: "SYNTHETIC verification namespace for unchanged legacy execution.",
    manual: "legacy.run(text) runs unchanged.",
    methods: [
      {
        name: "run",
        purpose: "Run one legacy invocation.",
        resultType: "legacy_run",
        parameters: [{ name: "text", optional: false, type: "string" }],
        manual: "legacy.run(\"hi\")"
      }
    ]
  }, {
    run: async (args) => {
      executed += 1
      return { ok: true, resultType: "legacy_run", result: { text: args.text } }
    }
  })

  // The legacy path invokes through the hierarchy directly, with no context and no gate.
  const direct = await hierarchy.invoke({
    expression: "legacy.run(\"hi\")",
    namespace: "legacy",
    method: "run",
    arguments: { text: "hi" },
    address: ["legacy"]
  })

  assert.equal(executed, 1, "the legacy handler ran exactly once")
  assert.deepEqual(direct, { ok: true, resultType: "legacy_run", result: { text: "hi" } },
    "the legacy envelope is unchanged")

  const chained = await hierarchy.invokeChain({ invocations: [{
    expression: "legacy.run(\"chain\")",
    namespace: "legacy",
    method: "run",
    arguments: { text: "chain" },
    address: ["legacy"]
  }], composition: [] })

  assert.equal(executed, 2, "the chained legacy invocation ran")
  assert.deepEqual(chained, { ok: true, resultType: "legacy_run", result: { text: "chain" } },
    "the chained legacy envelope is unchanged")

  // Bridged dispatch of the same handler also stays unchanged when no cancellation exists.
  const bridge = new ExtensionToolBridge(hierarchy)
  const registry = new CapabilityRegistry()
  bridge.register(registry)

  const bridged = await registry.invoke({
    operation: "legacy.run",
    receiver: "",
    arguments: { text: "bridged" },
    id: "legacy-bridged:1"
  })

  assert.equal(bridged.failure, null, "the bridged invocation is accepted")
  assert.equal(bridged.outcome.succeeded, true, "the bridged invocation succeeded")
  assert.equal(executed, 3, "the bridged dispatch reached the same handler exactly once")
  assert.equal(bridge.refusedRegistrationCount(), 0, "no registration was refused")
})