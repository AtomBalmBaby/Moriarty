/**
 * Focused verification for Week52 Assignment 3: client workspace registration.
 *
 * The workspace project association is checked over a synthetic protocol
 * fixture that speaks the existing framing and message contract: registration
 * through the existing `projects` capability, reconnection restore without
 * duplicate projects, workspace-change association, and truthful failure
 * reporting. The fixture is a verification fixture, not an engine or a
 * capability implementation; Alice itself is not modified and no live engine
 * or concurrent-session testing is conducted here.
 *
 * The capability-safety check verifies that engine-originated bridged Bash is
 * refused without executing until appropriate operator authorization handling
 * exists, while an ungated bridge keeps serving exactly as before.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  CapabilityRegistry,
  decodeMessage,
  encodeMessage,
  FrameDecoder,
  FrameEncoder,
  NativeProtocolClient,
  type Message,
  type ProtocolFailureCode
} from "../../native-protocol"
import {
  WorkspaceProjectRegistrar,
  type WorkspaceAssociation
} from "../../extension/native-engine/workspace-registration"
import { ExtensionToolBridge } from "../../extension/native-engine/tool-bridge"
import {
  EXECUTION_AUTHORIZED_NAMESPACES,
  RemoteExecutionAuthorizationStore
} from "../../extension/native-engine/execution-authorization"
import { DEFAULT_REMOTE_EXECUTION_AUTHORIZATION } from "../../common/native-engine-settings"
import { MoriartyHierarchyRegistry } from "../../extension/hierarchical/registry"

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (condition: () => boolean, timeoutMs = 10000, stepMs = 20) => {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) return true
    await settle(stepMs)
  }

  return condition()
}

const scratch = (prefix: string): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

// ---------------------------------------------------------------------------
// The synthetic projects fixture
// ---------------------------------------------------------------------------

interface FixtureProject {
  id: string
  name: string
  workspaceRoot: string
}

interface FixtureState {
  projects: Map<string, FixtureProject>
  listCalls: number
  registerCalls: number
}

interface FixtureOptions {
  /** Resolve symlinks when canonicalizing, as the engine does. */
  canonicalize?: boolean
  /** Return a registration result without an identifier. */
  omitId?: boolean
  /** The fixture provides no projects capability at all. */
  noProjectsCapability?: boolean
}

const projectValue = (project: FixtureProject, alreadyExisted: boolean): Record<string, unknown> => ({
  id: project.id,
  name: project.name,
  workspaceRoot: project.workspaceRoot,
  alreadyExisted,
  persisted: true
})

/**
 * A synthetic endpoint speaking the protocol framing. It answers the
 * `projects.list` and `projects.register` invocations with the engine's own
 * semantics: a deterministic identifier from the canonical workspace root and
 * an idempotent registration that reports the existing project instead of
 * duplicating it. It is a verification fixture only.
 */
const startProjectsFixture = (state: FixtureState, options: FixtureOptions = {}) =>
  new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) =>
  {
    const encoder = new FrameEncoder()

    const server = net.createServer((socket) =>
    {
      const decoder = new FrameDecoder()
      socket.on("error", () => {})

      socket.on("data", (chunk: Buffer) =>
      {
        decoder.feed(chunk)

        for (;;)
        {
          const outcome = decoder.takeFrame()
          if (outcome.status === "need-more") return
          if (outcome.status === "rejected") return

          const decoded = decodeMessage(outcome.frame.payload).message
          if (decoded === null) continue

          for (const reply of respond(decoded, state, options))
          {
            // encodeMessage translates the settlement fact into the wire's `ok`
            // field, so the client recognizes the settlement instead of
            // rejecting the result as unsettled.
            const encoded = encodeMessage(reply)
            if (encoded.payload === null) continue

            const framed = encoder.encode(encoded.payload)
            if (framed.frame !== null) socket.write(framed.frame)
          }
        }
      })
    })

    server.on("error", reject)

    server.listen(0, "127.0.0.1", () =>
    {
      const address = server.address()
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })


const respond = (message: Message, state: FixtureState, options: FixtureOptions): Message[] =>
{
  if (message.kind !== "invoke") return []

  const id = message.id ?? ""

  const failure = (code: ProtocolFailureCode, text: string): Message => ({
    kind: "result",
    id,
    hasSettlement: true,
    succeeded: false,
    error: { code, message: text, retryable: false, executed: false }
  })

  if (options.noProjectsCapability)
    return [failure("UNKNOWN_OPERATION", `the fixture does not provide ${message.operation}`)]

  if (message.operation === "projects.list")
  {
    state.listCalls += 1

    return [{
      kind: "result",
      id,
      hasSettlement: true,
      succeeded: true,
      resultType: "projects_list",
      content: {
        projects: [...state.projects.values()],
        count: state.projects.size
      }
    }]
  }

  if (message.operation === "projects.register")
  {
    state.registerCalls += 1

    const content = message.content
    const workspace = typeof content === "object" && content !== null
      ? (content as Record<string, unknown>).workspace
      : undefined

    if (typeof workspace !== "string" || workspace.length === 0)
      return [failure("INVALID_ARGUMENT", "a project registration requires a \"workspace\" string")]

    const canonical = options.canonicalize
      ? fs.realpathSync(path.resolve(workspace))
      : path.resolve(workspace)

    const projectId = `project-${canonical}`

    const existing = state.projects.get(projectId)

    if (existing !== undefined)
      return [{
        kind: "result",
        id,
        hasSettlement: true,
        succeeded: true,
        resultType: "project_registered",
        content: projectValue(existing, true)
      }]

    const project: FixtureProject = {
      id: projectId,
      name: path.basename(canonical),
      workspaceRoot: canonical
    }

    state.projects.set(projectId, project)

    return [{
      kind: "result",
      id,
      hasSettlement: true,
      succeeded: true,
      resultType: "project_registered",
      content: options.omitId ? { name: project.name, alreadyExisted: false, persisted: true } : projectValue(project, false)
    }]
  }

  return [failure("UNKNOWN_OPERATION", `the fixture does not provide ${message.operation}`)]
}

// ---------------------------------------------------------------------------
// The client-side helper
// ---------------------------------------------------------------------------

const connectClient = async (port: number, participant: string, workspaceRoot: string): Promise<NativeProtocolClient> =>
{
  const client = new NativeProtocolClient({ host: "127.0.0.1", port, participant, workspaceRoot })

  client.connect()

  assert.equal(await until(() => client.isConnected(), 10000), true,
    `the client connected to the fixture (state=${client.connectionState()} error=[${client.status().lastError}]`)

  return client
}

const associate = async (client: NativeProtocolClient, workspaceRoot: string): Promise<WorkspaceAssociation> =>
{
  const registrar = new WorkspaceProjectRegistrar()
  registrar.attach(client)
  registrar.setWorkspaceRoot(workspaceRoot)

  return registrar.register()
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test("Assignment 3: registration retains the authoritative project identifier the engine returned", async () =>
{
  const workspace = scratch("moriarty-registration-workspace-")
  const state: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }

  const fixture = await startProjectsFixture(state)

  try
  {
    const client = await connectClient(fixture.port, "registration-extension", workspace)

    try
    {
      const association = await associate(client, workspace)

      assert.equal(association.state, "registered", "an unregistered workspace is registered through the existing capability")
      assert.equal(association.projectId, `project-${path.resolve(workspace)}`,
        "the authoritative identifier is the one the engine returned, retained unchanged")
      assert.equal(association.projectName, path.basename(workspace), "the project name is the engine's")
      assert.equal(association.alreadyExisted, false, "a new registration is not reported as an existing one")
      assert.equal(association.attemptCount, 1, "the attempt is counted, not inferred")
      assert.ok(association.lastAttemptAtMs > 0, "the attempt time is recorded")
      assert.equal(association.failure, undefined, "a successful registration reports no failure")

      assert.equal(state.projects.size, 1, "exactly one project exists in the engine registry")
      assert.equal(state.registerCalls, 1, "the listing found no match, so registration ran once")
    } finally {
      client.dispose()
    }
  } finally {
    await fixture.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Reconnection and duplicate prevention
// ---------------------------------------------------------------------------

test("Assignment 3: reconnection restores the association without creating duplicate projects", async () =>
{
  const workspace = scratch("moriarty-reconnect-workspace-")
  const state: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }

  const fixture = await startProjectsFixture(state)

  try
  {
    // First participant establishes the association.
    const first = await connectClient(fixture.port, "reconnect-extension-first", workspace)

    const established = await associate(first, workspace)

    assert.equal(established.state, "registered", "the first connection registers the project")

    first.dispose()

    // A reconnecting participant resolves the existing project: the engine's
    // registry persists, and the listing matches, so nothing is registered again.
    const second = await connectClient(fixture.port, "reconnect-extension-second", workspace)

    try
    {
      const restored = await associate(second, workspace)

      assert.equal(restored.state, "resolved", "the reconnection resolves the existing project")
      assert.equal(restored.projectId, established.projectId, "the authoritative identifier is the same project")
      assert.equal(restored.alreadyExisted, true, "the resolved project is reported as existing")
      assert.equal(state.projects.size, 1, "no duplicate project was created")
      assert.equal(state.registerCalls, 1, "the listing matched, so registration was not run again")
    } finally {
      second.dispose()
    }
  } finally {
    await fixture.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("Assignment 3: a canonicalization mismatch is deduplicated by the idempotent registration", async () =>
{
  const real = scratch("moriarty-canonical-workspace-")
  // A symlink reaches the same directory differently. The engine canonicalizes
  // it; the client cannot see the canonical form, so the listing may not match.
  const link = path.join(os.tmpdir(), `moriarty-canonical-link-${process.pid}`)

  fs.symlinkSync(real, link)

  const state: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }

  const fixture = await startProjectsFixture(state, { canonicalize: true })

  try
  {
    // The first participant registers the real directory directly.
    const first = await connectClient(fixture.port, "canonical-extension-first", real)

    const established = await associate(first, real)

    assert.equal(established.state, "registered", "the real workspace is registered")

    first.dispose()

    // A second participant declares the symlink reaching the same directory
    // differently. The listing reports the canonical root, which textually
    // differs from the declared symlink path, so registration runs and the
    // engine reports the existing registration instead of duplicating it.
    const client = await connectClient(fixture.port, "canonical-extension-second", link)

    try
    {
      const association = await associate(client, link)

      assert.equal(association.state, "resolved", "the existing registration is reported, not duplicated")
      assert.equal(association.projectId, established.projectId, "the canonical workspace is the same project")
      assert.equal(association.alreadyExisted, true, "the engine states the project already existed")
      assert.equal(state.projects.size, 1, "the canonical workspace is one project")
      assert.equal(state.registerCalls, 2, "registration ran once per participant; the second reported the existing project")
    } finally {
      client.dispose()
    }
  } finally {
    await fixture.close()
    fs.rmSync(link, { force: true })
    fs.rmSync(real, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Workspace association changes
// ---------------------------------------------------------------------------

test("Assignment 3: a workspace change associates the new workspace and retires the previous association", async () =>
{
  const firstWorkspace = scratch("moriarty-change-first-")
  const secondWorkspace = scratch("moriarty-change-second-")
  const state: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }

  const fixture = await startProjectsFixture(state)

  try
  {
    const client = await connectClient(fixture.port, "change-extension", firstWorkspace)

    const registrar = new WorkspaceProjectRegistrar()
    registrar.attach(client)
    registrar.setWorkspaceRoot(firstWorkspace)

    try
    {
      const established = await registrar.register()

      assert.equal(established.state, "registered", "the first workspace is associated")

      // The workspace change retires the association rather than reusing it for
      // another workspace; the previous project stays in the engine untouched.
      registrar.setWorkspaceRoot(secondWorkspace)

      const retired = registrar.associationSnapshot()

      assert.equal(retired.state, "idle", "the previous association is retired, not reused")
      assert.equal(retired.projectId, "", "no identifier is carried into another workspace")

      const associated = await registrar.register()

      assert.equal(associated.state, "registered", "the new workspace is associated through the same lifecycle")
      assert.equal(associated.projectId, `project-${path.resolve(secondWorkspace)}`,
        "the new association retains its own authoritative identifier")
      assert.notEqual(associated.projectId, established.projectId, "the two workspaces are different projects")
      assert.equal(state.projects.size, 2, "both projects exist; neither was overwritten")

      // The declared root on the connection is the current one: hello and
      // registration announce it through the existing lifecycle.
      assert.equal(client.status().lastError, "", "no connection error arose from the workspace change")
    } finally {
      client.dispose()
    }
  } finally {
    await fixture.close()
    fs.rmSync(firstWorkspace, { recursive: true, force: true })
    fs.rmSync(secondWorkspace, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Truthful failure handling
// ---------------------------------------------------------------------------

test("Assignment 3: an unestablished connection and an undeclared workspace fail truthfully", async () =>
{
  const workspace = scratch("moriarty-failure-workspace-")
  const state: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }

  const fixture = await startProjectsFixture(state)

  try
  {
    // No connection: nothing about the association is inferred from its absence.
    const unconnected = new NativeProtocolClient({ host: "127.0.0.1", port: fixture.port, participant: "failure-unconnected", workspaceRoot: workspace })

    const unconnectedRegistrar = new WorkspaceProjectRegistrar()
    unconnectedRegistrar.attach(unconnected)
    unconnectedRegistrar.setWorkspaceRoot(workspace)

    const unconnectedAssociation = await unconnectedRegistrar.register()

    assert.equal(unconnectedAssociation.state, "failed", "an unestablished connection does not establish an association")
    assert.equal(unconnectedAssociation.failure?.code, "PARTICIPANT_GONE", "the cause is reported as such")
    assert.equal(unconnectedAssociation.failure?.executed, false, "nothing was executed, and that is stated")
    assert.equal(unconnectedAssociation.projectId, "", "no identifier is invented")

    // No declared workspace: the absence stays absence, never resolved into one.
    const client = await connectClient(fixture.port, "failure-no-workspace", "")

    try
    {
      const association = await associate(client, "")

      assert.equal(association.state, "failed", "an undeclared workspace has no association")
      assert.equal(association.failure?.code, "INVALID_ARGUMENT", "the undeclared condition is reported")
      assert.equal(association.projectId, "", "no identifier is invented")
      assert.equal(state.projects.size, 0, "no project was registered for the absence")
    } finally {
      client.dispose()
    }
  } finally {
    await fixture.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("Assignment 3: an engine refusal and an identifier-less result are reported, not accommodated", async () =>
{
  const workspace = scratch("moriarty-refusal-workspace-")

  // The fixture provides no projects capability: the refusal is reported with
  // the engine's own code and the executed fact retained.
  const absentState: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }
  const absent = await startProjectsFixture(absentState, { noProjectsCapability: true })

  try
  {
    const client = await connectClient(absent.port, "refusal-extension", workspace)

    try
    {
      const association = await associate(client, workspace)

      assert.equal(association.state, "failed", "a refused listing is not accommodated")
      assert.equal(association.failure?.code, "UNKNOWN_OPERATION", "the engine's own code is preserved")
      assert.equal(association.failure?.executed, false, "the refusal states that nothing was executed")
      assert.equal(association.projectId, "", "no identifier is invented from a refusal")
      assert.equal(absentState.registerCalls, 0, "nothing was registered on a refused listing")
    } finally {
      client.dispose()
    }
  } finally {
    await absent.close()
  }

  // A successful registration without an authoritative identifier is reported
  // truthfully rather than accommodated with an invented one.
  const omitState: FixtureState = { projects: new Map(), listCalls: 0, registerCalls: 0 }
  const omitting = await startProjectsFixture(omitState, { omitId: true })

  try
  {
    const client = await connectClient(omitting.port, "identifier-extension", workspace)

    try
    {
      const association = await associate(client, workspace)

      assert.equal(association.state, "failed", "a result without an identifier is not a success")
      assert.match(association.failure?.message ?? "", /no authoritative project identifier/,
        "the missing identifier is reported as such")
      assert.equal(association.projectId, "", "no identifier is invented")
    } finally {
      client.dispose()
    }
  } finally {
    await omitting.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Capability safety (Week52 Assignment 2 path)
// ---------------------------------------------------------------------------

test("Assignment 3: engine-originated bridged Bash is refused without executing until authorization handling exists", async () =>
{
  const hierarchy = new MoriartyHierarchyRegistry()

  let executed = 0

  hierarchy.registerNamespace({
    name: "bash",
    purpose: "Verification bash namespace over the existing registry.",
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
    run: async (args: Record<string, unknown>) =>
    {
      executed += 1
      return { ok: true, resultType: "bash_execution", result: { command: String(args.command) } }
    }
  })

  // The configured authorization policy refuses the engine-originated invocation before
  // dispatch: nothing executes, and the refusal states that nothing ran.
  const authorization = new RemoteExecutionAuthorizationStore({
    policy: () => DEFAULT_REMOTE_EXECUTION_AUTHORIZATION,
    workspaceRoot: "/synthetic/workspace",
    participant: "gate-originator"
  })
  const gated = new ExtensionToolBridge(hierarchy, { authorizationGate: (request) => authorization.gate(request) })
  const gatedTarget = new CapabilityRegistry()
  gated.register(gatedTarget)

  const refused = await gatedTarget.invoke({
    operation: "bash.run",
    receiver: "",
    arguments: { command: "echo hi" },
    id: "gate-refused-1"
  })

  assert.equal(refused.failure?.code, "UNAUTHORIZED", "the refusal is reported as an authorization refusal")
  assert.equal(refused.failure?.executed, false, "the refusal states that nothing was executed")
  assert.equal(refused.outcome.succeeded, false, "a refused invocation does not report success")
  assert.equal(executed, 0, "the underlying tool never ran")

  // The ungated bridge keeps serving exactly as before: the legacy behavior is
  // preserved and the gate is an added safety, not a repair of the hierarchy.
  const ungated = new ExtensionToolBridge(hierarchy)
  const ungatedTarget = new CapabilityRegistry()
  ungated.register(ungatedTarget)

  const served = await ungatedTarget.invoke({
    operation: "bash.run",
    receiver: "",
    arguments: { command: "echo hi" },
    id: "gate-served-1"
  })

  assert.equal(served.failure, null, "the ungated invocation is dispatched as before")
  assert.equal(served.outcome.succeeded, true, "the ungated invocation succeeds")
  assert.equal(executed, 1, "the ungated invocation reached the tool exactly once")

  // The configured policy guards the documented namespace and leaves every other
  // namespace to its own dispatch.
  assert.deepEqual([...EXECUTION_AUTHORIZED_NAMESPACES], ["bash"], "the guarded namespace is the bridged Bash one")
  assert.equal(authorization.gate({ operation: "git.status", receiver: "", arguments: {}, id: "gate-git-1" }), null,
    "an ungated namespace passes through the gate")
})