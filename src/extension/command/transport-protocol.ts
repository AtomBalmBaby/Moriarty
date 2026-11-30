import type { ExecutionId, SessionId } from "../../common/managed-command-contract"

export interface TransportCompletion {
  exitCode?: number
  signal?: string
  terminationReason: "exit" | "signal" | "timeout" | "cancel" | "lost" | "spawn_error"
  cwd: string
  exportedShellState: string
  capturedComplete: "complete" | "partial" | "not_captured" | "excluded"
  stdoutFile: string
  stderrFile: string
  stdoutBytes: number
  stderrBytes: number
  stdoutSnapshot?: Uint8Array
  stderrSnapshot?: Uint8Array
}

export interface TransportDispatchResult {
  completion: TransportCompletion
}

export interface TransportDispatchRequest {
  executionId: ExecutionId
  sessionId: SessionId
  command: string
  cwd: string
  stdoutFile: string
  stderrFile: string
  timeoutMs: number
  maxBytes: number
  onOutput?: (stream: "stdout" | "stderr", bytes: Uint8Array) => void
}

export function encodeShellArgument(value: string): string {
  return Buffer.from(value, "utf8").toString("base64")
}

export function decodeShellArgument(value: string): string {
  return Buffer.from(value, "base64").toString("utf8")
}

export function buildBashDispatch(commandBase64: string, stdoutFileBase64: string, stderrFileBase64: string, completionNonce: string, _maxBytes: number, isolated = false): string {
  const nonce = completionNonce
  return [
    `printf 'MI1 START ${nonce}\\n' >&3`,
    `__mi_command=$(printf %s ${commandBase64} | base64 --decode)`,
    `__mi_stdout=$(printf %s ${stdoutFileBase64} | base64 --decode)`,
    `__mi_stderr=$(printf %s ${stderrFileBase64} | base64 --decode)`,
    `${isolated ? "( eval \"$__mi_command\" )" : "eval \"$__mi_command\""} > "$__mi_stdout" 2> "$__mi_stderr"`,
    "__mi_status=$?",
    "__mi_cwd=$(printf %s \"$PWD\" | base64 -w0)",
    "__mi_exports=$(export -p | base64 -w0)",
    "__mi_jobs=$(jobs -pr | tr '\\n' ' ')",
    "if [ -n \"$__mi_jobs\" ]; then __mi_capture=partial; else __mi_capture=complete; fi",
    `printf 'MI1 DONE ${nonce} %s %s %s %s\\n' "$__mi_status" "$__mi_cwd" "$__mi_exports" "$__mi_capture" >&3`
  ].join("\n")
}
