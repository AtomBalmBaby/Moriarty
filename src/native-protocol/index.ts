/**
 * The Moriarty native communication protocol counterpart, as one reusable module.
 *
 * It exposes framing, the logical message contract, the capability registry and the TCP
 * client. It depends on neither the chat webview nor any individual IDE capability, so the
 * existing extension integrations can reuse it directly.
 */

export * from "./frame"
export * from "./messages"
export * from "./capabilities"
export * from "./client"