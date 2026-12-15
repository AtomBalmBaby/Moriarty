/**
 * Bootstrap startup consumption: once the conversation and provider infrastructure is
 * ready, the pending one-shot continuation is restored and resumed.
 *
 * The flag is persistently cleared immediately before inference starts, so a later reload
 * never replays the same continuation. Startup readiness is checked before that clear:
 * while the originating conversation cannot yet be restored, nothing is cleared, so the
 * armed continuation stays and a later attempt resumes it. A conversation that never
 * becomes restorable is cleared once the attempt budget runs out and reported, never
 * retried silently. The originating conversation, its completed tool results,
 * context-management state and outstanding assignment are preserved by the existing
 * conversation machinery; the continuation message is delivered as an internal
 * continuation instruction.
 */
import { USER } from "../../common/constants"
import { logger } from "../../common/logger"
import type { ChatCompletionMessage, Conversation } from "../../common/types"
import { DEFAULT_CONTINUATION_MESSAGE, type BootstrapPendingRecord } from "./service"

/** The messages a resumed conversation carries: its stored history plus the continuation instruction. */
export const continuationMessages = (conversation: Conversation, message: string): ChatCompletionMessage[] => [
  ...conversation.messages,
  { role: USER, prompt: message } as ChatCompletionMessage
]

/** Startup backoff for an armed continuation whose conversation is not restorable yet. */
export const BOOTSTRAP_CONTINUATION_RETRY_DELAYS_MS = [250, 1000, 2500, 5000, 10000] as const

/** The delay before the next startup attempt, or undefined once the attempt budget is exhausted. */
export const bootstrapContinuationRetryDelay = (attempt: number): number | undefined =>
  attempt < BOOTSTRAP_CONTINUATION_RETRY_DELAYS_MS.length ? BOOTSTRAP_CONTINUATION_RETRY_DELAYS_MS[attempt] : undefined

/** Nothing was armed, the conversation resumed, or the conversation is not restorable yet. */
export type BootstrapConsumptionStatus = "none" | "resumed" | "deferred"

export interface BootstrapConsumption {
  status: BootstrapConsumptionStatus
  record?: BootstrapPendingRecord
}

export interface BootstrapContinuationDeps {
  /** Reads the pending record without clearing it, so startup readiness is checked first. */
  peek: () => BootstrapPendingRecord | undefined
  /** Persistently clears the pending record, before any inference starts. */
  take: () => Promise<BootstrapPendingRecord | undefined>
  /** Restores the originating conversation, or nothing while it is not available. */
  restore: (record: BootstrapPendingRecord) => Conversation | undefined
  /** Resumes the conversation through the established continuation machinery. */
  resume: (record: BootstrapPendingRecord, conversation: Conversation, message: string) => void
}

/**
 * Consumes the pending continuation once: the conversation is restored first, the flag is
 * persistently cleared immediately before inference starts, and the conversation resumes
 * with the stored message or the default. A conversation that cannot be restored leaves the
 * flag armed and reports "deferred", so a later startup attempt can resume it.
 */
export const consumeBootstrapContinuation = async (deps: BootstrapContinuationDeps): Promise<BootstrapConsumption> => {
  const pending = deps.peek()
  if (!pending) return { status: "none" }
  const conversation = deps.restore(pending)
  // Not restorable yet: nothing is cleared, so the continuation stays armed for the next attempt.
  if (!conversation) return { status: "deferred", record: pending }
  const taken = await deps.take()
  // Another consumer may have taken it meanwhile: the continuation is never resumed twice.
  if (!taken) return { status: "none" }
  deps.resume(pending, conversation, pending.message ?? DEFAULT_CONTINUATION_MESSAGE)
  logger.info(`[Bootstrap] resumed conversation ${pending.conversationId} after reload`)
  return { status: "resumed", record: taken }
}