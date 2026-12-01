import * as assert from "assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"

import type { AuthorizationSnapshot, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { managedTerminalCommands } from "../../extension/chat/tool-sinks"
import { CompletedDelivery, sqliteHostEventStore } from "../../extension/command/completion-delivery"
import { CommandEvidenceAdapter } from "../../extension/command/evidence-adapter"
import { memoryEvidenceWriter } from "../../extension/command/evidence-writer"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"
import { SqliteFile } from "../../extension/todos/sqlite"

suite("managed-command VS Code integration", () => {
  test("managed-command launch reuse and exact output", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-vscode-"))
    const scope: ManagedCommandScope = {
      projectId: "project-vscode",
      conversationId: "conversation-vscode",
      ownerId: "owner-vscode",
      securityContextId: "security-vscode",
      workspaceRoots: [cwd]
    }
    const authorization: AuthorizationSnapshot = {
      ticketId: "ticket-vscode",
      scope,
      mode: "allow",
      workspaceRoots: [cwd],
      grantedAt: new Date().toISOString()
    }
    const config: ManagedCommandConfig = {
      defaultSessionMode: "single",
      experimentalConcurrency: false,
      maxSessionsPerProject: 1,
      maxSessionsPerConversation: 1,
      maxConcurrentSessions: 1,
      maxConcurrentExecutionsPerProject: 2,
      maxForegroundExecutionsPerSession: 1,
      maxOutputCaptureBytesPerExecution: 1024 * 1024,
      maxOutputPreviewChars: 4000,
      executionTimeoutMs: 3000,
      toolCallWaitMs: 1500,
      hostWaitTimeoutMs: 1000,
      mutationConcurrency: "serialize_mutating",
      nativeToolPreference: "off",
      terminalPresentation: "none",
      recovery: "host_restart_lost",
      platformTarget: "linux"
    }
    const engine = new ManagedExecutionEngine({ config })
    try {
      const first = await engine.start({
        invocationId: "inv-vscode-1" as never,
        scope,
        command: "export MI_VSCODE=kept; printf first",
        mode: "foreground",
        toolCallWaitMs: 1500,
        executionTimeoutMs: 3000,
        authorization
      })
      const second = await engine.start({
        invocationId: "inv-vscode-2" as never,
        scope,
        sessionId: first.sessionId,
        command: "printf '%s' \"$MI_VSCODE\"",
        mode: "foreground",
        toolCallWaitMs: 1500,
        executionTimeoutMs: 3000,
        authorization
      })
      assert.equal(second.state, "exited")
      assert.equal(second.sessionId, first.sessionId)
      const page = await engine.readOutput(second.executionId)
      const text = Buffer.concat(page.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => Buffer.from(chunk.bytes))).toString()
      assert.equal(text, "kept")
      assert.ok(vscode.workspace)
    } finally {
      for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("managed-command production sink persists evidence and host delivery", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-vscode-production-"))
    const scope: ManagedCommandScope = {
      projectId: "project-vscode-production",
      conversationId: "conversation-vscode-production",
      ownerId: "owner-vscode-production",
      securityContextId: "security-vscode-production",
      workspaceRoots: [cwd]
    }
    const authorization: AuthorizationSnapshot = {
      ticketId: "ticket-vscode-production",
      scope,
      mode: "allow",
      workspaceRoots: [cwd],
      grantedAt: new Date().toISOString()
    }
    const config: ManagedCommandConfig = {
      defaultSessionMode: "single",
      experimentalConcurrency: false,
      maxSessionsPerProject: 1,
      maxSessionsPerConversation: 1,
      maxConcurrentSessions: 1,
      maxConcurrentExecutionsPerProject: 2,
      maxForegroundExecutionsPerSession: 1,
      maxOutputCaptureBytesPerExecution: 1024 * 1024,
      maxOutputPreviewChars: 4000,
      executionTimeoutMs: 3000,
      toolCallWaitMs: 20,
      hostWaitTimeoutMs: 20,
      mutationConcurrency: "serialize_mutating",
      nativeToolPreference: "off",
      terminalPresentation: "none",
      recovery: "host_restart_lost",
      platformTarget: "linux"
    }
    const engine = new ManagedExecutionEngine({ config })
    const sqlite = new SqliteFile(path.join(cwd, "host-events.sqlite"))
    const hostStore = sqliteHostEventStore(sqlite)
    const evidenceWriter = memoryEvidenceWriter()
    const evidence = new CommandEvidenceAdapter({
      writer: evidenceWriter,
      storeScope: () => ({ projectId: scope.projectId }),
      toolName: "run_command"
    })
    const delivery = new CompletedDelivery({
      store: hostStore,
      evidenceFinalized: async (executionId) => {
        const record = await evidence.retrieve(executionId as never)
        return { finalized: !!record?.observationId, reason: record?.reason }
      }
    })
    await delivery.lifecycle(scope, "active")
    const sink = managedTerminalCommands(
      () => "allow",
      async () => engine,
      async () => config,
      () => scope,
      () => authorization,
      async () => true,
      { evidence: () => evidence, hostDelivery: () => delivery }
    )
    try {
      const background = await sink.run("printf background-start", undefined, { mode: "background" })
      assert.equal(background.ran, true)
      assert.equal(typeof background.executionId, "string")
      await engine.wait({
        invocationId: "inv-vscode-wait" as never,
        scope,
        executionIds: [background.executionId as never],
        condition: "one",
        hostWaitTimeoutMs: 1000
      })
      const other = await sink.run("printf other-work")
      assert.equal(other.output.includes("other-work"), true)
      const inputs = await delivery.offerAtStepBoundary(scope, "operation-vscode")
      assert.equal(inputs.length >= 1, true)
      const hostIds = inputs.filter((input) => input.kind === "host_event").map((input) => input.kind === "host_event" ? input.eventId : "")
      await delivery.markDelivered(scope, hostIds as never, "operation-vscode")
      const reopenedSqlite = new SqliteFile(path.join(cwd, "host-events.sqlite"))
      const reopenedStore = sqliteHostEventStore(reopenedSqlite)
      const reopenedDelivery = new CompletedDelivery({ store: reopenedStore })
      await reopenedDelivery.lifecycle(scope, "active")
      const replayed = await reopenedDelivery.replay(scope)
      assert.equal(replayed.length >= 1, true, `replayed host events: ${JSON.stringify(replayed)}`)
      reopenedSqlite.close()
      await delivery.acknowledge(scope, hostIds as never)
      await delivery.lifecycle(scope, "paused")
      assert.equal((await delivery.offerAtStepBoundary(scope, "paused-operation")).length, 0)
      await delivery.lifecycle(scope, "stopped")
      assert.equal((await delivery.offerAtStepBoundary(scope, "stopped-operation")).length, 0)
    } finally {
      await delivery.lifecycle(scope, "closed")
      sqlite.close()
      for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
