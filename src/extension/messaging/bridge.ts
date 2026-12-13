import { Disposable, Webview, workspace } from "vscode"

import { messageOf } from "../../common/errors"
import { logger } from "../../common/logger"
import { Envelope, isEnvelope } from "../../common/messaging/envelope"
import {
  ClientEventName,
  PayloadOf,
  ReplyOf,
  ServerEventName,
  ServerPayloadOf
} from "../../common/messaging/protocol"
import { liveObservationHub } from "../live-observation-hub"

import { WebviewPayloadDiagnostics } from "./payload-diagnostics"

export type Handler<K extends ClientEventName> = (
  payload: PayloadOf<K>
) => ReplyOf<K> | Promise<ReplyOf<K>> | void | Promise<void>

/**
 * Handlers are contravariant in their payload, so a table holding one per
 * channel has no single safe element type. `never` is the honest erasure: it
 * accepts every concrete handler and forces the one unavoidable cast to live
 * here, at the dispatch boundary, instead of at every registration site.
 */
type ErasedHandler = (payload: never) => unknown

/**
 * The extension's half of the message bus.
 *
 * One `onDidReceiveMessage` subscription per webview, one handler table, and
 * one place that knows how a reply gets back to its caller. Services register
 * the channels they own and never touch `webview.postMessage` directly.
 *
 * A handler simply returns its result:
 *
 *   bridge.handle(EVENT_NAME.moriartySendTheme, () => getTheme())
 *
 * If the caller used `request()` the value is routed back to that exact call;
 * otherwise it is broadcast on the same channel, which is what the
 * fire-a-request-then-listen components expect.
 */
export class ExtensionBridge implements Disposable 
{
  private readonly _handlers = new Map<string, ErasedHandler>()
  private readonly _subscription: Disposable
  private readonly _payloadDiagnostics = new WebviewPayloadDiagnostics()
  private readonly _payloadTimer: ReturnType<typeof setInterval>
  private _disposed = false

  constructor(private readonly _webview: Webview) 
{
    this._subscription = _webview.onDidReceiveMessage((message: unknown) => 
{
      void this._dispatch(message)
    })
    const interval = workspace
      .getConfiguration("moriarty")
      .get<number>("debug.memoryPayloadIntervalMs", 30_000)
    this._payloadTimer = setInterval(() => this.reportPayloadDiagnostics(), Math.max(1_000, interval))
    const payloadTimer = this._payloadTimer as ReturnType<typeof setInterval> & { unref?: () => void }
    payloadTimer.unref?.()
  }

  /**
   * Claim a channel. Each channel has exactly one owner — registering twice is
   * a bug (two services silently answering the same question), so it warns
   * loudly rather than quietly appending another listener.
   */
  public handle<K extends ClientEventName>(type: K, handler: Handler<K>): this 
{
    if (this._handlers.has(type)) 
{
      logger.error(new Error(`Duplicate handler registered for "${type}"`))
    }
    this._handlers.set(type, handler as ErasedHandler)
    return this
  }

  /** Register a whole table at once — the common case for a service. */
  public handleAll(handlers: {
    [K in ClientEventName]?: Handler<K>
  }): this 
{
    for (const [type, handler] of Object.entries(handlers)) 
{
      if (handler) this.handle(type as ClientEventName, handler as never)
    }
    return this
  }

  /** Push an unsolicited event to the webview. */
  public emit<K extends ServerEventName>(
    type: K,
    data?: ServerPayloadOf<K>
  ): void 
{
    if (this._disposed) return
    liveObservationHub.publish(type, data)
    this.deliver(type, data)
  }

  /** Deliver an observed server event without publishing it back into the Lab journal. */
  public emitObserved<K extends ServerEventName>(
    type: K,
    data?: ServerPayloadOf<K>
  ): void 
{
    if (this._disposed) return
    this.deliver(type, data)
  }

  private deliver<K extends ServerEventName>(
    type: K,
    data?: ServerPayloadOf<K>
  ): void 
{
    const configuration = workspace.getConfiguration("moriarty")
    const webviewDebugEnabled = configuration.get<boolean>("debug.webview", false)
    const aggregateEnabled = webviewDebugEnabled && configuration.get<boolean>("debug.memoryPayloads", false)
    const traceEnabled = webviewDebugEnabled && configuration.get<boolean>("debug.memoryPayloadTrace", false)
    if (aggregateEnabled) 
{
      const bytes = this._payloadDiagnostics.record(type, data)
      if (traceEnabled) 
{
        logger.trace(`[Memory] webview.payload type=${type} bytes=${bytes}`)
      }
      if (bytes >= 64 * 1024) 
{
        logger.debug(`[Memory] webview.payload.large type=${type} bytes=${bytes}`)
      }
    }
 else if (traceEnabled) 
{
      try 
{
        const bytes = Buffer.byteLength(JSON.stringify({ type, data }), "utf8")
        logger.trace(`[Memory] webview.payload type=${type} bytes=${bytes}`)
        if (bytes >= 64 * 1024) 
{
          logger.debug(`[Memory] webview.payload.large type=${type} bytes=${bytes}`)
        }
      }
 catch 
{
        // Diagnostics must never affect delivery.
      }
    }
    void this._webview.postMessage({ type, data } satisfies Envelope)
  }

  private reportPayloadDiagnostics(): void 
{
    if (this._disposed) return
    const configuration = workspace.getConfiguration("moriarty")
    if (!configuration.get<boolean>("debug.webview", false)) return
    if (!configuration.get<boolean>("debug.memoryPayloads", false)) return
    const snapshot = this._payloadDiagnostics.snapshot()
    if (!Object.keys(snapshot).length) return
    logger.debug(
      `[Memory] webview.payload.stats types=${JSON.stringify(
        Object.fromEntries(
          Object.entries(snapshot).map(([type, stats]) => [
            type,
            {
              count: stats.count,
              bytes: stats.bytes,
              maxBytes: stats.maxBytes
            }
          ])
        )
      )}`
    )
    this._payloadDiagnostics.reset()
  }

  public dispose(): void 
{
    this._disposed = true
    clearInterval(this._payloadTimer)
    this._handlers.clear()
    this._subscription.dispose()
  }

  private async _dispatch(message: unknown): Promise<void> 
{
    if (!isEnvelope(message)) return

    const handler = this._handlers.get(message.type)
    if (!handler) return

    const { id, type } = message

    try 
{
      const result = await handler(message.data as never)
      if (result === undefined && !id) return
      // A correlated reply goes only to its caller; anything else is a
      // broadcast on the same channel.
      void this._webview.postMessage(
        id ? { type, id, data: result } : { type, data: result }
      )
    }
 catch (error) 
{
      const reason = messageOf(error)
      logger.error(new Error(`Handler for "${type}" failed: ${reason}`))
      if (id) void this._webview.postMessage({ type, id, error: reason })
    }
  }
}
