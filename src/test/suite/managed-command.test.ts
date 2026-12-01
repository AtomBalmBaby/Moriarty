import * as assert from "assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"

import type { AuthorizationSnapshot, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"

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
})
