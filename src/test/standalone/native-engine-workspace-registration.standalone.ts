/**
 * Week52 Assignment 3 live-acceptance regression.
 *
 * The live acceptance failed because the loaded extension predated the
 * workspace-registration production path: the installed bundle contained no
 * native engine host, so it never connected to Alice and never transmitted the
 * projects capability. This focused regression verifies the production path is
 * invoked through the existing connection lifecycle — a connected
 * NativeEngineHost with a declared workspace root establishes the workspace
 * project association through the engine's projects capability, and retains the
 * authoritative identifier the engine returned.
 *
 * The fixture below is a synthetic verification endpoint speaking the protocol
 * framing; it is not an engine and no Alice is modified. The host runs in
 * external mode, so no engine process is spawned and nothing is terminated.
 */

import assert from "node:assert/strict"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  FrameDecoder,
  FrameEncoder,
  type Message,
  NativeProtocolClient,
  decodeMessage,
  encodeMessage
} from "../../native-protocol"
import { NativeEngineDiagnosticHost } from "../../extension/native-engine/native-engine-host"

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

/**
 * A synthetic endpoint answering the projects capability. It reports an
 * existing registration for an already-registered workspace and registers a new
 * one otherwise, mirroring the engine's idempotent registration. It is a
 * verification fixture only.
 */
const startProjectsFixture = (projects: Map<string, { id: string; name: string; workspaceRoot: string }>) =>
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

          const decoded = decodeMessage(outcome.frame.payload)
          if (decoded.message === null) continue
          if (decoded.message.kind !== "invoke") continue

          for (const reply of respond(decoded.message, projects))
          {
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

const respond = (
  message: Message,
  projects: Map<string, { id: string; name: string; workspaceRoot: string }>
): Message[] =>
{
  const id = message.id ?? ""

  if (message.operation === "projects.list")
    return [{
      kind: "result",
      id,
      hasSettlement: true,
      succeeded: true,
      resultType: "projects_list",
      content: { projects: [...projects.values()], count: projects.size }
    }]

  if (message.operation === "projects.register")
  {
    const content = message.content
    const workspace = typeof content === "object" && content !== null
      ? (content as Record<string, unknown>).workspace
      : undefined

    if (typeof workspace !== "string" || workspace.length === 0)
      return [{
        kind: "result", id, hasSettlement: true, succeeded: false,
        error: { code: "INVALID_ARGUMENT", message: "a project registration requires a \"workspace\" string", retryable: false, executed: false }
      }]

    const canonical = path.resolve(workspace)
    const projectId = `project-${canonical}`

    const existing = projects.get(projectId)

    if (existing !== undefined)
      return [{
        kind: "result", id, hasSettlement: true, succeeded: true,
        resultType: "project_registered",
        content: { ...existing, alreadyExisted: true, persisted: true }
      }]

    const project = { id: projectId, name: path.basename(canonical), workspaceRoot: canonical }
    projects.set(projectId, project)

    return [{
      kind: "result", id, hasSettlement: true, succeeded: true,
      resultType: "project_registered",
      content: { ...project, alreadyExisted: false, persisted: true }
    }]
  }

  // The fixture answers only the projects capability; other invocations receive
  // an honest unknown-operation refusal. The host tolerates them.
  return [{
    kind: "result", id, hasSettlement: true, succeeded: false,
    error: { code: "UNKNOWN_OPERATION", message: `the fixture does not provide ${message.operation}`, retryable: false, executed: false }
  }]
}

test("Assignment 3 live acceptance: the connection lifecycle establishes the workspace project association", async () =>
{
  const workspace = scratch("moriarty-live-acceptance-workspace-")
  const projects = new Map<string, { id: string; name: string; workspaceRoot: string }>()

  const fixture = await startProjectsFixture(projects)

  // External mode: the host only connects, never spawns or terminates an engine.
  const host = new NativeEngineDiagnosticHost({
    host: "127.0.0.1",
    port: fixture.port,
    manageProcess: false,
    workspaceRoot: workspace
  })

  try
  {
    assert.equal(host.connect(), true, "the host connected to the external endpoint")

    assert.equal(await until(() => host.connected(), 10000), true,
      `the host established the connection (state=${host.lifecycleState()} error=[${host.operational().lastError}]`)

    // The production path is invoked through the connection lifecycle: the
    // workspace project association is established and the authoritative
    // identifier the engine returned is retained.
    assert.equal(await until(() => {
      const association = host.workspaceAssociation()
      return association.state === "registered" || association.state === "resolved"
    }, 10000), true,
      `the workspace project association was established (state=${host.workspaceAssociation().state} failure=${host.workspaceAssociation().failure?.message ?? "none"})`)

    const association = host.workspaceAssociation()

    assert.equal(association.projectId, `project-${path.resolve(workspace)}`,
      "the authoritative project identifier is the one the engine returned")
    assert.equal(association.workspaceRoot, workspace, "the association is for the declared workspace")
    assert.equal(projects.size, 1, "exactly one project was registered in the engine")
  } finally {
    host.dispose()
    await fixture.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test("Assignment 3 live acceptance: reconnection restores the association without a duplicate project", async () =>
{
  const workspace = scratch("moriarty-live-reconnect-workspace-")
  const projects = new Map<string, { id: string; name: string; workspaceRoot: string }>()

  const fixture = await startProjectsFixture(projects)

  const host = new NativeEngineDiagnosticHost({
    host: "127.0.0.1",
    port: fixture.port,
    manageProcess: false,
    workspaceRoot: workspace
  })

  try
  {
    host.connect()
    assert.equal(await until(() => host.connected(), 10000), true, "the first connection established")

    assert.equal(await until(() => host.workspaceAssociation().state === "registered", 10000), true,
      "the first connection registered the project")

    const established = host.workspaceAssociation()

    // Disconnect and reconnect through the existing lifecycle. The engine's
    // registration is idempotent, so the reconnection resolves the existing
    // project instead of duplicating it.
    host.disconnect()
    assert.equal(await until(() => !host.connected(), 8000), true, "the connection was released")

    host.connect()
    assert.equal(await until(() => host.connected(), 10000), true, "the reconnection established")

    assert.equal(await until(() => {
      const association = host.workspaceAssociation()
      return association.state === "registered" || association.state === "resolved"
    }, 10000), true, "the reconnection re-established the association")

    const restored = host.workspaceAssociation()

    assert.equal(restored.projectId, established.projectId, "the authoritative identifier is the same project")
    assert.equal(projects.size, 1, "no duplicate project was created")
  } finally {
    host.dispose()
    await fixture.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})