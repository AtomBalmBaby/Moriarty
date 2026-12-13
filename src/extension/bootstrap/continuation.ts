/**
 * Bootstrap startup consumption: once the conversation and provider infrastructure is
 * ready, the pending one-shot continuation is restored and resumed.
 *
 * Order matters: the pending flag is read and persistently cleared before any provider
 * inference starts, so a later reload never replays the same continuation. The
 * originating conversation, its completed tool results, context-management state and
 * outstanding assignment are preserved by the existing conversation machinery; the
 * continuation message is delivered as an internal continuation instruction.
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

export interface BootstrapContinuationDeps {
  /** Reads the pending record and persistently clears it, before any inference starts. */
  take: () => Promise<BootstrapPendingRecord | undefined>
  /** Restores the originating conversation for the record, or nothing when it is gone. */
  restore: (record: BootstrapPendingRecord) => Conversation | undefined
  /** Resumes the conversation through the established continuation machinery. */
  resume: (record: BootstrapPendingRecord, conversation: Conversation, message: string) => void
}

/**
 * Consumes the pending continuation once: clears the flag, restores the conversation,
 * and resumes it with the stored message or the default. Returns the consumed record,
 * or nothing when none was pending.
 */
export const consumeBootstrapContinuation = async (deps: BootstrapContinuationDeps): Promise<BootstrapPendingRecord | undefined> => {
  const pending = await deps.take()
  if (!pending) return undefined
  const conversation = deps.restore(pending)
  if (!conversation) {
    // The flag was already cleared; a missing conversation is reported, never retried.
    logger.warn(`[Bootstrap] the pending continuation for conversation ${pending.conversationId} could not be restored; the flag was consumed`)
    return pending
  }
  deps.resume(pending, conversation, pending.message ?? DEFAULT_CONTINUATION_MESSAGE)
  logger.info(`[Bootstrap] resumed conversation ${pending.conversationId} after reload`)
  return pending
}