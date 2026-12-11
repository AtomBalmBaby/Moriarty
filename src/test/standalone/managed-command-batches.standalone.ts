import assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type { AuthorizationSnapshot, BatchId, BatchRequest, ManagedCommandConfig, ManagedCommandScope } from "../../common/managed-command-contract"
import { BatchCoordinator } from "../../extension/command/batch-coordinator"
import { ManagedExecutionEngine } from "../../extension/command/managed-execution"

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
  toolCallWaitMs: 1000,
  hostWaitTimeoutMs: 1000,
  mutationConcurrency: "serialize_mutating",
  nativeToolPreference: "recommend",
  terminalPresentation: "none",
  recovery: "host_restart_lost",
  platformTarget: "linux",
  synchronousWait: { allowanceMs: 1000, enforce: false },
  pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
}
test("ordered batch assigns independent identities and stopOnFailure cancels remaining work", async () => 
{
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-managed-batch-"))
  const scope: ManagedCommandScope = {
    projectId: "p", conversationId: "c", ownerId: "o", securityContextId: "s", workspaceRoots: [cwd]
  }
  const authorization: AuthorizationSnapshot = {
    ticketId: "ticket", scope, mode: "allow", workspaceRoots: [cwd], grantedAt: new Date().toISOString()
  }
  const engine = new ManagedExecutionEngine({ config })
  const batches = new BatchCoordinator(engine)
  try 
{
    const batchId = "batch-test" as BatchId
    const result = await batches.execute({
      invocationId: "inv-batch" as BatchRequest["invocationId"],
      batchId,
      scope,
      cwd,
      commands: ["printf first", "exit 9", "printf never"],
      stopOnFailure: true,
      executionTimeoutMsPerCommand: 3000,
      toolCallWaitMs: 1000,
      authorization
    })
    assert.equal(result.executions.length, 2)
    assert.equal(result.stoppedAtSequence, 1)
    assert.equal(result.executions[0].exitCode, 0)
    assert.equal(result.executions[1].exitCode, 9)
    assert.notEqual(result.executions[0].executionId, result.executions[1].executionId)
  }
 finally 
{
    const sessions = await engine.sessions.list(scope)
    for (const session of sessions) await engine.sessions.close(session.sessionId, "host_shutdown")
    fs.rmSync(cwd, { recursive: true, force: true })
  }
})
