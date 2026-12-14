import * as assert from "assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"

import { ACTIVE_CHAT_PROVIDER_STORAGE_KEY } from "../../common/constants"
import type { AuthorizationSnapshot, EngineExecutionRecord, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import type { MoriartyProvider } from "../../common/types"
import { Chat } from "../../extension/chat/index"
import { managedTerminalCommands } from "../../extension/chat/tool-sinks"
import { CompletedDelivery, sqliteHostEventStore } from "../../extension/command/completion-delivery"
import { CommandEvidenceAdapter } from "../../extension/command/evidence-adapter"
import { memoryEvidenceWriter } from "../../extension/command/evidence-writer"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"
import { GenerationTracker } from "../../extension/generations"
import { type ChatRequest, type InferenceProvider,providerRegistry } from "../../extension/inference"
import { ExtensionBridge } from "../../extension/messaging/bridge"
import { PROJECT_FINGERPRINT, TodoRepository } from "../../extension/todos/repository"
import { SqliteFile } from "../../extension/todos/sqlite"

suite("managed-command VS Code integration", function () 
{
  this.timeout(30000)
  test("production Chat native tools background wait and completion continuation", async () => 
{
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-vscode-chat-"))
    class ChatIn extends Chat 
{
      protected workspaceRoot() 
{
 return cwd 
}
    }

    let turn = 0
    let executionId = ""
    let subsequentRequestSawHostEvent = false
    let subsequentRequestText = ""
    let waitRequested = false
    class MockProvider implements InferenceProvider 
{
      readonly id = "managed-chat-mock"
      capabilities() 
{
 return ["chat" as const] 
}
      async *chat(request: ChatRequest) 
{
        turn += 1
        if (turn === 1) 
{
          yield { content: "```tool\n" + JSON.stringify({
            name: "run_command",
            arguments: { command: "printf other-work; printf completed-to-stderr >&2", mode: "background" }
          }) + "\n```" }
          return
        }
        if (turn === 2) 
{
          const text = request.messages.map((message) => `${message.role}:${message.content ?? ""}`).join("\n")
          const match = text.match(/executionId["']?\s*[:=]\s*["']?([A-Za-z0-9_-]+)/)
          const fallback = text.match(/execution-[A-Za-z0-9_-]+/)
          executionId = match?.[1] ?? fallback?.[0] ?? ""
          assert.notEqual(executionId, "", `the background tool result supplied no execution ID in:\n${text.slice(-3000)}`)
          waitRequested = true
          yield { content: "```tool\n" + JSON.stringify({
            name: "run_command_wait",
            arguments: { execution_ids: [executionId], condition: "one" }
          }) + "\n```" }
          return
        }
        const text = request.messages.map((message) => `${message.role}:${message.content ?? ""}`).join("\n")
        subsequentRequestText = text
        // The host presents its own completion events under this prefix; any later turn may carry one.
        subsequentRequestSawHostEvent = subsequentRequestSawHostEvent ||
          (text.includes("managed_host_event") &&
            text.includes(executionId) &&
            text.includes("ended as"))
        yield { content: "Managed command completion processed." }
      }
    }

    const mock = new MockProvider()
    const providerId = "managed-chat-mock"
    providerRegistry.register(providerId, { id: providerId, create: () => mock })
    const provider: MoriartyProvider = {
      id: providerId,
      label: "Managed chat mock",
      modelName: "managed-chat-mock",
      provider: providerId,
      type: "chat"
    }
    const stored: Record<string, unknown> = { [ACTIVE_CHAT_PROVIDER_STORAGE_KEY]: provider }
    const context = {
      extensionUri: vscode.Uri.file(path.resolve(__dirname, "../../..")),
      globalStorageUri: vscode.Uri.file(path.join(cwd, "global")),
      storageUri: vscode.Uri.file(path.join(cwd, "workspace")),
      globalState: { get: (key: string) => stored[key], update: async (key: string, value: unknown) => 
{
 stored[key] = value 
} },
      workspaceState: { get: () => undefined, update: async () => undefined },
      subscriptions: []
    } as unknown as vscode.ExtensionContext
    const bridge = { handle: () => undefined, handleAll: () => undefined, emit: () => undefined } as unknown as ExtensionBridge
    const repository = new TodoRepository(path.join(cwd, "project.sqlite"))
    const todoScope = {
      projectFingerprint: PROJECT_FINGERPRINT,
      conversationId: "managed-vscode-chat",
      writer: "managed-vscode-chat"
    }
    await repository.getList(todoScope)
    const plan = {
      planId: "managed-vscode-plan",
      version: 1,
      revision: 1,
      goal: "Exercise managed command background wait continuation",
      constraints: [],
      tasks: [{
        id: "managed-vscode-task",
        title: "Verify managed command completion",
        description: "Launch, wait, and process completion.",
        criteria: [{ id: "managed-vscode-criterion", description: "The provider receives the completion host event.", verification: { kind: "evidence_lookup_completed" } }],
        dependencies: []
      }]
    }
    await repository.synchronizeIntentPlan(todoScope, plan, { plan })
    const chat = new ChatIn(new GenerationTracker(), undefined, context, bridge, undefined, undefined, repository)
    const settings = vscode.workspace.getConfiguration("moriarty")
    const previousCommands = settings.inspect<string>("chatToolsCommands")
    try 
{
      await settings.update("chatToolsCommands", "allow", vscode.ConfigurationTarget.Global)
      await chat.completion(
        [{ role: "user", content: "Launch a background command, do useful work, wait for it, and process completion." }],
        [],
        "off",
        "managed-vscode-chat",
        undefined
      )
      assert.equal(waitRequested, true)
      const chatInternals = chat as unknown as {
        _managedEvidence: () => { retrieve(executionId: never): Promise<{ status?: string } | undefined> } | undefined
        _hostDelivery: { replay(scope: ManagedCommandScope): Promise<Array<{ event: { executionId: string } }>> } | undefined
        _managedCommandScope: () => ManagedCommandScope
      }
      const evidenceRecord = await chatInternals._managedEvidence()?.retrieve(executionId as never)
      const envelopes = await chatInternals._hostDelivery?.replay(chatInternals._managedCommandScope())
      assert.equal(evidenceRecord?.status, "exited", "production evidence did not finalize the background command")
      assert.equal(envelopes?.some((envelope) => envelope.event.executionId === executionId) ?? false, true, "production host delivery did not persist the completion envelope")
      assert.equal(subsequentRequestSawHostEvent, true, `the provider's subsequent request did not contain the completion host event:\n${subsequentRequestText.slice(-3000)}`)
    }
 finally 
{
      chat.dispose()
      if (previousCommands) 
{
        await settings.update("chatToolsCommands", previousCommands.globalValue, vscode.ConfigurationTarget.Global)
      }
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("terminal host and resume callbacks cannot hold a foreground tool result", async () =>
{
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-unresolved-finalization-"))
    const scope: ManagedCommandScope = {
      projectId: "project-vscode-finalization",
      conversationId: "conversation-vscode-finalization",
      ownerId: "owner-vscode-finalization",
      securityContextId: "security-vscode-finalization",
      workspaceRoots: [cwd]
    }
    const authorization: AuthorizationSnapshot = {
      ticketId: "ticket-vscode-finalization",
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
      platformTarget: "linux",
      synchronousWait: { allowanceMs: 0, enforce: false },
      pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
    }
    const engine = new ManagedExecutionEngine({ config })
    const evidence = new CommandEvidenceAdapter({
      writer: memoryEvidenceWriter(),
      toolName: "run_command",
      storeScope: () => ({ projectId: scope.projectId })
    })
    const unresolved = new Promise<never>(() => undefined)
    const sink = managedTerminalCommands(
      () => "allow",
      async () => engine,
      async () => config,
      () => scope,
      () => authorization,
      async () => true,
      {
        evidence: () => evidence,
        hostDelivery: () => ({ notify: async () => unresolved } as never),
        onTerminalFinalized: async () => { await unresolved }
      }
    )
    try
{
      const first = await sink.run("printf first")
      assert.equal(first.ran, true)
      assert.equal(first.output, "first")
      const sessionId = first.sessionId
      const second = await sink.run("printf second", undefined, { sessionId })
      assert.equal(second.ran, true)
      assert.equal(second.output, "second")
      assert.equal(second.sessionId, sessionId)
    }
 finally
{
      for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("managed-command launch reuse and exact output", async () => 
{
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
      platformTarget: "linux",
  synchronousWait: { allowanceMs: 0, enforce: false },
  pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
    }
    const engine = new ManagedExecutionEngine({ config })
    try 
{
      const first = await engine.start({
        invocationId: "inv-vscode-1" as never,
        scope,
        command: "export MI_VSCODE=kept; printf first", cwd,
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
      }) as EngineExecutionRecord
      assert.equal(second.state, "exited")
      assert.equal(second.sessionId, first.sessionId)
      const page = await engine.readOutput(second.executionId)
      const text = Buffer.concat(page.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => Buffer.from(chunk.bytes))).toString()
      assert.equal(text, "kept")
      assert.ok(vscode.workspace)
    }
 finally 
{
      for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  test("managed-command production sink persists evidence and host delivery", async () => 
{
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
      platformTarget: "linux", synchronousWait: { allowanceMs: 0, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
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
      evidenceFinalized: async (executionId) => 
{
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
    try 
{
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
      for (let attempt = 0; attempt < 1000; attempt++) 
{
        const record = await evidence.retrieve(background.executionId as never)
        if (record?.status === "exited") break
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      const other = await sink.run("printf other-work")
      assert.equal(other.ran, true, "the second command ran in its own execution")
      assert.equal(typeof other.executionId, "string", "its execution is reported: " + JSON.stringify(other))
      await engine.wait({
        invocationId: "inv-vscode-other" as never,
        scope,
        executionIds: [other.executionId as never],
        condition: "one",
        hostWaitTimeoutMs: 1000
      })
      for (let attempt = 0; attempt < 1000; attempt++)
      {
        const record = await evidence.retrieve(other.executionId as never)
        if (record?.status === "exited") break
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      assert.equal((await evidence.retrieve(other.executionId as never))?.status, "exited", "the second command's execution is recorded as exited")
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
    }
 finally 
{
      await delivery.lifecycle(scope, "closed")
      sqlite.close()
      for (const session of await engine.sessions.list(scope)) await engine.sessions.close(session.sessionId, "host_shutdown")
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
