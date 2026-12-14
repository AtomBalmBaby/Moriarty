/** What was thrown, as a line to show. Pure; shared by the extension, the webview and the gateway. */

/** An Error's message; anything else, as text. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** A complete, redaction-safe diagnostic line for activation and host failures. */
export const stackOf = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error)
