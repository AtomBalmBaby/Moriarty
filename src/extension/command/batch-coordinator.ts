import type {
  BatchId,
  BatchRequest,
  BatchResult,
  EngineExecutionRecord,  ClaimTicketDelivery} from "../../common/managed-command-contract"
import type { ExecutionStartOutcome } from "../../common/managed-command-contract"

import { ManagedExecutionEngine } from "./managed-execution"

export interface BatchCoordinatorOptions {
  engine: ManagedExecutionEngine
}

export class BatchCoordinator {
  constructor(private readonly engine: ManagedExecutionEngine) {}

  async execute(request: BatchRequest): Promise<BatchResult> {
    let sessionId = request.sessionId
    const executions: EngineExecutionRecord[] = []
    let stoppedAtSequence: number | undefined

    for (let sequence = 0; sequence < request.commands.length; sequence++) {
      const result = await this.engine.start({
        invocationId: request.invocationId,
        scope: request.scope,
        sessionId,
        cwd: request.cwd,
        command: request.commands[sequence],
        mode: "foreground",
        executionTimeoutMs: request.executionTimeoutMsPerCommand,
        toolCallWaitMs: request.toolCallWaitMs,
        batch: { batchId: request.batchId, sequence },
        authorization: request.authorization
      })
      if ('state' in result) {
        sessionId = result.sessionId
        executions.push(result)
        let settled = result
        if (!settled.state || !["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(settled.state)) {
          await this.engine.wait({
            invocationId: request.invocationId,
            scope: request.scope,
            executionIds: [result.executionId],
            condition: "one",
            hostWaitTimeoutMs: request.executionTimeoutMsPerCommand
          })
          settled = await this.engine.status(result.executionId)
          executions[executions.length - 1] = settled
        }
        if (request.stopOnFailure && settled.state !== "exited") {
          stoppedAtSequence = sequence
          break
        }
        if (request.stopOnFailure && settled.exitCode !== 0) {
          stoppedAtSequence = sequence
          break
        }
      } else {
        const claim = result
        sessionId = claim.sessionId
        executions.push(await this.engine.status(claim.executionId))
      }
    }

    const terminalState = stoppedAtSequence !== undefined
      ? (executions[stoppedAtSequence]?.state === "timed_out" ? "timed_out" :
        executions[stoppedAtSequence]?.state === "cancelled" ? "cancelled" : "failed")
      : "exited"
    return {
      batchId: request.batchId,
      sessionId: sessionId!,
      state: terminalState,
      executions,
      stoppedAtSequence
    }
  }

  async cancel(batchId: BatchId): Promise<BatchResult> {
    const records = this.engine.registryRecordsForBatch(batchId)
    for (const record of records) {
      if (!["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"].includes(record.state)) {
        await this.engine.cancel(record.executionId)
      }
    }
    const executions = this.engine.registryRecordsForBatch(batchId)
    const sessionId = executions[0]?.sessionId
    if (!sessionId) throw new Error(`Unknown batch ${batchId}`)
    return {
      batchId,
      sessionId,
      state: "cancelled",
      executions
    }
  }
}
