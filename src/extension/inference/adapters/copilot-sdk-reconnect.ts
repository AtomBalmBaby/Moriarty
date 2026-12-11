/**
 * Recovery of the Copilot SDK runtime connection.
 *
 * The SDK's native runtime keeps its own WebSocket transport to the Copilot
 * backend. When that transport resets mid-operation, the runtime reports the
 * failure and the turn dies with it. These are recoverable connection
 * failures: the operation, conversation and retained evidence stay intact, so
 * Moriarty reconnects and resumes rather than ending the work or blaming the
 * SDK installation.
 *
 * Pure: no vscode imports, so it is unit-tested directly.
 */
import { InferenceError } from "../errors"

/** Failure classes the runtime reports when its connection is lost or refused. */
const TRANSPORT_FAILURE =
  /websocket receive failed|websocket protocol error|websocket closed|unexpected websocket|connection reset|closing handshake|socket hang up|transport closed|relay connection|connection aborted|network error|client disconnected|connection lost|econnreset|econnrefused|econnaborted|epipe|etimedout|enasd|enotfound|ehostunreach|fetch failed/i

interface ErrorChain {
  name?: unknown
  message?: unknown
  code?: unknown
  cause?: unknown
}

/** Every message and code in the cause chain, so the real failure is not lost. */
export const sdkTransportErrorText = (error: unknown): string => 
{
  const parts: string[] = []
  let current = error as ErrorChain | string | undefined
  let depth = 0
  while (current && depth < 4) 
{
    if (typeof current === "string") 
{
      parts.push(current)
      break
    }
    if (typeof current.message === "string" && current.message) parts.push(current.message)
    if (typeof current.code === "string" && current.code) parts.push(current.code)
    current = current.cause as ErrorChain | string | undefined
    depth++
  }
  return parts.join(" | ").slice(0, 500) || "The Copilot SDK connection failed without a reported error."
}

/**
 * Whether asking the SDK again can succeed without a human: a lost or refused
 * connection, not an auth, model or cancellation failure. Cancellation is
 * structural (the caller stopped or paused the operation), never reconnectable.
 */
export const isRecoverableSdkTransportFailure = (error: unknown): boolean => 
{
  if (error instanceof InferenceError && error.kind === "cancelled") return false
  const e = error as ErrorChain | undefined
  if (e?.name === "AbortError" || e?.code === "ABORT_ERR") return false
  return TRANSPORT_FAILURE.test(sdkTransportErrorText(error))
}

/** Exponential backoff, capped at 30 seconds: 1s, 2s, 4s, 8s, 16s, 30s, 30s… */
export const SDK_RECONNECTION_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000] as const

export const sdkReconnectionDelayMs = (attempt: number): number => 
{
  const index = Math.min(Math.max(1, Math.floor(attempt)), SDK_RECONNECTION_BACKOFF_MS.length) - 1
  return SDK_RECONNECTION_BACKOFF_MS[index]
}

/**
 * One reconnection state per operation: the attempt count, the backoff, and a
 * guard so a second concurrent attempt for the same operation never starts.
 * Resetting after a successful recovery keeps the sequence honest.
 */
export class SdkReconnectionController 
{
  private attempts = 0
  private inFlight = false

  public get attemptCount(): number 
{
    return this.attempts
  }

  public get reconnecting(): boolean 
{
    return this.inFlight
  }

  /** Claims the reconnection slot; false while one is already in flight. */
  public begin(): boolean 
{
    if (this.inFlight) return false
    this.inFlight = true
    return true
  }

  public finish(): void 
{
    this.inFlight = false
  }

  public nextAttempt(): number 
{
    this.attempts += 1
    return this.attempts
  }

  public nextDelayMs(): number 
{
    return sdkReconnectionDelayMs(this.attempts)
  }

  public reset(): void 
{
    this.attempts = 0
    this.inFlight = false
  }
}

/**
 * Waits for `ms`, or rejects as cancelled the moment the signal aborts. Stop
 * ends the wait at once; pause interrupts it the same way, and continuing
 * starts a fresh reconnection from the authoritative conversation.
 */
export const sdkReconnectionDelay = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => 
{
    const cancelled = () =>
      new InferenceError("cancelled", "Copilot request was cancelled.", { cause: signal?.reason })
    if (signal?.aborted) 
{
      reject(cancelled())
      return
    }
    const onAbort = () => 
{
      clearTimeout(timer)
      reject(cancelled())
    }
    const timer = setTimeout(() => 
{
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })