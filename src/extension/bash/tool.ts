import type { ToolArguments } from "../tools/arguments"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type {
  AuthorizationSnapshot,
  EngineExecutionRecord,
  ExecutionId,
  ManagedCommandConfig,
  ManagedCommandScope
} from "../../common/managed-command-contract"
import { ManagedExecutionLimitError, ManagedSessionBusyError, type ManagedExecutionEngine } from "../command/managed-execution"
import { ManagedSessionLimitError } from "../command/session-manager"
import { parseSimpleCommands } from "../command/command-policy"
import { moriartyHierarchy, type MoriartyHierarchyRegistry, type MoriartyMethodHandler, type MoriartyNamespaceContract } from "../hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"
import { hierarchicalToolActivity, type HierarchicalExecutionActivity } from "../../common/tool-activity"

export interface BashToolManagedOptions {
  engine: ManagedExecutionEngine
  config: ManagedCommandConfig
  scope: () => ManagedCommandScope
  authorization: () => AuthorizationSnapshot
  onWait?: (request: {
    executionIds: ExecutionId[]
    condition: "one" | "any" | "all"
    hostWaitTimeoutMs: number
  }) => void
  onCancel?: (executionIds: readonly ExecutionId[]) => void
}

const handlersFor = (options: BashToolManagedOptions): Record<string, MoriartyMethodHandler> => ({
  /**
   * One command. The optional context carries cancellation for this invocation only,
   * propagated from the protocol when it was requested; a caller that supplies none —
   * including the legacy chat path — behaves exactly as before.
   */
  run: async (args, context) => {
    const command = text(args, ["command"])
    if (!command) return failure("MISSING_ARGUMENT", "bash.run needs command", "Send one command string.")
    const blocked = prohibited(command)
    if (blocked) return failure("POLICY_REFUSAL", blocked, "Use one bash.run call with no sleep, redirection, pipe or chain.")
    const parsed = parseSimpleCommands(command)
    if (parsed.chained || parsed.pipeline) return failure("POLICY_REFUSAL", "chained commands and pipes are prohibited", "Submit dependent commands separately.")
    for (const simple of parsed.commands)
      if (simple.redirections.length) return failure("POLICY_REFUSAL", "output redirection is prohibited", "Use retained output read and grep.")
    const cwd = text(args, ["cwd"]) ?? options.scope().workspaceRoots[0]
    const sessionId = text(args, ["sessionId", "session_id"])
    const temporary = booleanArgument(args, "temporary")
    if (temporary === "invalid") return failure("INVALID_ARGUMENT", "bash.run temporary must be a boolean", "Send temporary:true or temporary:false.")
    let outcome
    try {
      outcome = await options.engine.start({
        invocationId: `inv-bash-${Date.now()}-${Math.random().toString(36).slice(2)}` as never,
        scope: options.scope(),
        ...(sessionId ? { sessionId: sessionId as never } : {}),
        ...(cwd ? { cwd } : {}),
        temporary,
        command,
        mode: text(args, ["mode"]) === "background" ? "background" : "foreground",
        toolCallWaitMs: options.config.toolCallWaitMs,
        executionTimeoutMs: options.config.executionTimeoutMs,
        authorization: options.authorization(),
        // Cancellation for this invocation only. The managed execution honours it through
        // its own cancellation mechanism: an execution cancelled before it was dispatched
        // is recorded as cancelled with no exit code, and one cancelled in flight is
        // cancelled by the engine itself. The handler reports the outcome that actually
        // happened rather than claiming an execution stopped on request alone.
        ...(context?.signal ? { signal: context.signal } : {})
      })
    } catch (error) {
      if (error instanceof ManagedSessionBusyError)
        return failure("MORIARTY_SESSION_BUSY", `Session ${error.sessionId} already has active execution ${error.executionId}`, "Wait or cancel the active execution, or use an independent session.")
      const limit = limitFailure(error)
      if (limit) return limit
      throw error
    }
    if ("executionId" in outcome && !("state" in outcome))
      return envelope("bash_execution", sparseExecution(outcome))
    const record = outcome as EngineExecutionRecord
    return envelope("bash_execution", sparseExecution(record))
  },
  status: async (args) => {
    const executionId = text(args, ["executionId", "execution_id"])
    if (!executionId) return failure("MISSING_ARGUMENT", "bash.status needs executionId", "Use bash.status(\"exec-id\").")
    const status = await options.engine.status(executionId as ExecutionId)
    return envelope("bash_status", sparseExecution(status))
  },
  wait: async (args) => {
    const ids = args.executionIds
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
      return failure("MISSING_ARGUMENT", "bash.wait needs executionIds", "Use bash.wait(\"exec-id\") or bash.wait(id1,id2).")
    const condition = args.condition === "all" ? "all" : args.condition === "any" ? "any" : "one"
    const result = await options.engine.wait({
      invocationId: `inv-bash-wait-${Date.now()}` as never,
      scope: options.scope(),
      executionIds: ids as ExecutionId[],
      condition,
      hostWaitTimeoutMs: options.config.hostWaitTimeoutMs
    })
    options.onWait?.({ executionIds: ids as ExecutionId[], condition, hostWaitTimeoutMs: options.config.hostWaitTimeoutMs })
    return envelope("bash_wait", sparseWait(result))
  },
  cancel: async (args) => {
    const executionId = text(args, ["executionId", "execution_id"])
    if (!executionId) return failure("MISSING_ARGUMENT", "bash.cancel needs executionId", "Send an executionId.")
    options.onCancel?.([executionId as ExecutionId])
    const record = await options.engine.cancel(executionId as ExecutionId)
    return envelope("bash_status", sparseExecution(record))
  },
  sessions: async (args) => 
{
    const action = text(args, ["action"]) ?? "list"
    if (action === "list") 
{
      const sessions = await options.engine.sessions.list(options.scope())
      return envelope("bash_sessions", { sessions, capacity: options.engine.sessions.capacity(options.scope()) })
    }
    if (action === "capacity") return envelope("bash_sessions", options.engine.sessions.capacity(options.scope()))
    if (action === "create") 
    {
      const temporary = booleanArgument(args, "temporary")
      if (temporary === "invalid") return failure("INVALID_ARGUMENT", "bash.sessions temporary must be a boolean", "Send temporary:true or temporary:false.")
      try 
      {
        const session = await options.engine.sessions.create({
          scope: options.scope(),
          cwd: text(args, ["cwd"]),
          temporary,
          allowExperimentalConcurrency: temporary || options.config.experimentalConcurrency
        })
        return envelope("bash_session", session)
      } 
catch (error) 
{
        const limit = limitFailure(error)
        if (limit) return limit
        throw error
      }
    }
    return failure("INVALID_ARGUMENT", "bash.sessions action must be list, capacity or create", "Use list, capacity or create.")
  },
  close: async (args) => {
    const sessionId = text(args, ["sessionId", "session_id"])
    if (!sessionId) return failure("MISSING_ARGUMENT", "bash.close needs sessionId", "Send a sessionId.")
    const closed = await options.engine.closeSession(sessionId as never, "requested")
    return envelope("bash_session", closed)
  },
  man: async (args) => moriartyHierarchy.man(text(args, ["address"]) ?? "bash")
})

const registerOutputHandlers = (options: BashToolManagedOptions, hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy): void => {
  const validOrigin = (value: unknown): "SEEK_SET" | "SEEK_CUR" | "SEEK_END" | undefined =>
    value === "SEEK_SET" || value === "SEEK_CUR" || value === "SEEK_END" ? value : undefined

  for (const receiver of ["output", "executions.output", "execution.output", "exec.output", "exec.stdout", "exec.stderr"]) {
    const fixedStream = receiver.endsWith(".stdout") ? "stdout" : receiver.endsWith(".stderr") ? "stderr" : receiver.endsWith(".output") ? "terminal" : undefined
    hierarchy.registerReceiverHandler("bash", `${receiver}.seek`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = fixedStream ?? streamName(args.stream)
      const offset = integer(args, "offset")
      const origin = validOrigin(args.origin)
      const readerId = readerName(args)
      if (offset === undefined || origin === undefined)
        return failure("INVALID_ARGUMENT", "seek needs integer offset and SEEK_SET, SEEK_CUR or SEEK_END origin", "Send signed offset and one of SEEK_SET, SEEK_CUR or SEEK_END.")
      if (executionId) {
        const position = options.engine.seekOutput(executionId as ExecutionId, stream, offset, origin, readerId)
        return envelope("bash_output_position", { executionId, stream, readerId, position })
      }
      if (sessionId) {
        const position = options.engine.seekSessionOutput(sessionId as never, stream, offset, origin, readerId)
        return envelope("bash_output_position", { sessionId, stream, readerId, position })
      }
      return failure("MISSING_ARGUMENT", "seek needs execution or session identity", "Address a session or execution output resource.")
    })
    hierarchy.registerReceiverHandler("bash", `${receiver}.tell`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = fixedStream ?? streamName(args.stream)
      const readerId = readerName(args)
      if (executionId)
        return envelope("bash_output_position", { executionId, stream, readerId, position: options.engine.tellOutput(executionId as ExecutionId, stream, readerId) })
      if (sessionId)
        return envelope("bash_output_position", { sessionId, stream, readerId, position: options.engine.tellSessionOutput(sessionId as never, stream, readerId) })
      return failure("MISSING_ARGUMENT", "tell needs execution or session identity", "Address a session or execution output resource.")
    })
    hierarchy.registerReceiverHandler("bash", `${receiver}.read`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = fixedStream ?? streamName(args.stream)
      const limit = integer(args, "limit") ?? 5000
      const readerId = readerName(args)
      if (limit < 0) return failure("INVALID_ARGUMENT", "read limit must be a non-negative integer", "Send a bounded limit.")
      if (executionId) {
        let page: { position: number; text: string; bytesRead: number; captureComplete: string; deliveredComplete: boolean; availableBytes: number }
        if (typeof (options.engine as unknown as { readOutputPosition?: unknown }).readOutputPosition === "function")
          page = options.engine.readOutputPosition(executionId as ExecutionId, stream, limit, readerId)
        else
        {
          const legacy = await options.engine.readOutputBytes(executionId as ExecutionId, undefined, limit)
          const text = legacy.chunks.filter((chunk) => chunk.stream === stream).map((chunk) => chunk.text ?? Buffer.from(chunk.bytes).toString("utf8")).join("")
          const bytesRead = legacy.chunks.filter((chunk) => chunk.stream === stream).reduce((sum, chunk) => sum + chunk.byteLength, 0)
          page = {
            position: bytesRead,
            text,
            bytesRead,
            captureComplete: legacy.capturedComplete,
            deliveredComplete: legacy.deliveredComplete === true,
            availableBytes: legacy.availableBytes ?? bytesRead
          }
        }
        return envelope("bash_output_page", {
          executionId,
          stream,
          readerId,
          position: page.position,
          text: page.text,
          bytesRead: page.bytesRead,
          captureComplete: page.captureComplete,
          deliveryComplete: page.deliveredComplete,
          availableBytes: page.availableBytes
        })
      }
      if (sessionId) {
        let page
        if (typeof (options.engine as unknown as { readSessionOutput?: unknown }).readSessionOutput === "function")
          page = await options.engine.readSessionOutput(sessionId as never, stream, limit, readerId)
        else
        {
          const records = options.engine.sessions ? await options.engine.sessions.list(options.scope()) : []
          const sessionRecords = records.filter((record) => record.sessionId === sessionId)
          page = {
            chunks: [],
            capturedComplete: "complete",
            deliveredComplete: true
          }
        }
        return envelope("bash_output_page", {
          sessionId,
          stream,
          readerId,
          text: page.chunks.map((chunk) => chunk.text ?? Buffer.from(chunk.bytes).toString("utf8")).join(""),
          position: options.engine.tellSessionOutput(sessionId as never, stream, readerId),
          captureComplete: page.capturedComplete,
          deliveryComplete: page.deliveredComplete
        })
      }
      return failure("MISSING_ARGUMENT", "read needs execution or session identity", "Address a session or execution output resource.")
    })
    hierarchy.registerReceiverHandler("bash", `${receiver}.grep`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = fixedStream ?? streamName(args.stream)
      const regex = text(args, ["regex"])
      const literal = text(args, ["literal"])
      if (regex && literal) return failure("INVALID_ARGUMENT", "grep accepts only one of regex or literal", "Send regex or literal, not both.")
      const query = regex ?? literal
      if (!query) return failure("MISSING_ARGUMENT", "grep needs regex or literal", "Send exactly one search expression.")
      const limit = integer(args, "limit") ?? 1000
      if (executionId) {
        const result = await options.engine.searchOutput(executionId as ExecutionId, query, regex ? "regex" : "literal", stream, limit)
        return envelope("bash_output_search", result.matches.map((match) => match.text))
      }
      if (sessionId) {
        const result = await options.engine.searchSessionOutput(sessionId as never, query, regex ? "regex" : "literal", stream, limit)
        return envelope("bash_output_search", result.matches.map((match) => match.text))
      }
      return failure("MISSING_ARGUMENT", "grep needs execution or session identity", "Address a session or execution output resource.")
    })
  }
}

const text = (args: Record<string, unknown>, names: readonly string[]): string | undefined => {
  for (const name of names) {
    const value = args[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

const integer = (args: Record<string, unknown>, name: string): number | undefined => {
  const value = args[name]
  return typeof value === "number" && Number.isInteger(value) ? value : undefined
}

const booleanArgument = (args: Record<string, unknown>, name: string): boolean | "invalid" => {
  if (!(name in args) || args[name] === undefined) return false
  return typeof args[name] === "boolean" ? args[name] as boolean : "invalid"
}

const sparseExecution = (record: { executionId?: ExecutionId; state?: string; exitCode?: number; terminationReason?: string }): { id: ExecutionId | string; exit?: number; status?: string; reason?: string } => {
  const id = record.executionId ?? ""
  if (record.exitCode !== undefined) return { id, exit: record.exitCode }
  if (record.state === "exited") return { id, status: "exited", ...(record.terminationReason ? { reason: record.terminationReason } : {}) }
  if (record.state === "running" || record.state === "accepted" || record.state === "queued" || record.state === "starting")
    return { id, status: "running" }
  if (record.state) return { id, status: record.state, ...(record.terminationReason ? { reason: record.terminationReason } : {}) }
  return { id, status: "running" }
}

const sparseWait = (result: { state: string; executions?: readonly { executionId: ExecutionId; state?: string; exitCode?: number; terminationReason?: string }[] }): unknown => {
  const entries = (result.executions ?? []).map(record => sparseExecution(record))
  if (entries.length === 1) return entries[0]
  return { executions: entries }
}


const failure = (code: string, message: string, recovery: string, executed = false): {
  ok: false
  error: { code: string; message: string; recovery: string; executed: boolean }
} => ({ ok: false, error: { code, message, recovery, executed } })

/** An explicit configured limit that refused admission, reported with the exact limit, consumption and occupants. */
const limitFailure = (error: unknown): { ok: false; error: { code: string; message: string; recovery: string; executed: boolean } } | undefined => 
{
  if (error instanceof ManagedSessionLimitError)
    return failure("MORIARTY_SESSION_LIMIT", error.message, `commands.${error.limitKey} is an explicit limit of ${error.limit} with ${error.live} live sessions occupying it (${error.occupyingSessionIds.join(", ")}); set commands.${error.limitKey} to 0 for unlimited sessions in .moriarty/config.json, or close the occupying sessions with bash.close(...)`)
  if (error instanceof ManagedExecutionLimitError)
    return failure("MORIARTY_EXECUTION_LIMIT", error.message, `commands.${error.limitKey} is an explicit limit of ${error.limit} with ${error.active} active executions occupying it (${error.occupyingExecutionIds.join(", ")}); set commands.${error.limitKey} to 0 for unlimited executions in .moriarty/config.json, or cancel one with bash.cancel(...)`)
  return undefined
}

const envelope = (resultType: string, result: unknown): { ok: true; resultType: string; result: unknown } =>
  ({ ok: true, resultType, result })

const prohibited = (command: string): string | undefined => {
  if (/\bsleep\b/.test(command)) return "sleep is prohibited; use bash.wait() for managed completion"
  if (/[<>]/.test(command)) return "output redirection is prohibited; stdout and stderr are returned separately"
  if (/[|]/.test(command)) return "pipes are prohibited; use dependent bash.run() calls in one persistent session"
  if (/;|&&|\|\|/.test(command)) return "chained commands are prohibited; use dependent bash.run() calls"
  return undefined
}

const streamName = (value: unknown): "stdout" | "stderr" | "terminal" =>
  value === "stderr" || value === "terminal" || value === "output" ? (value === "output" ? "terminal" : value) : "stdout"

const readerName = (args: Record<string, unknown>): string =>
  text(args, ["readerId", "reader_id"]) ?? "default"

/**
 * The bash namespace contract: its declaration. One contract is read by both the
 * declaration-only path and the implementation binding, so no second description of
 * the capability exists and existing consumers read the same inventory.
 */
export const bashNamespaceContract = (): MoriartyNamespaceContract => ({
    name: "bash",
    purpose: "Authoritative managed Bash execution, persistent sessions, status, waits, retained output and retained-output search.",
    manual: "Use bash.run() for one command or bash(sessId).run(command) for a selected persistent session. Use bash.sessions() to discover or create session IDs, bash.status() for execution state, and bash.exec(execId).stdout/stderr/output for retained output.",
    selectors: [{ segment: "bash", parameter: "sessionId", type: "string" }],
    resources: [
      {
        name: "output",
        parent: "bash",
        purpose: "Session-wide retained output.",
        methods: [
          { name: "seek", purpose: "Position a session output reader.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash(sessionId).output.seek(0,SEEK_SET) positions the reader; name stream= and readerId= when needed." },
          { name: "tell", purpose: "Return a session output reader position.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash(sessionId).output.tell() returns the current byte position." },
          { name: "read", purpose: "Read and advance a session output reader.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash(sessionId).output.read(5000) reads a bounded page and advances the reader." },


          { name: "grep", purpose: "Search the entire session output without moving reader positions.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash(sessionId).output.grep(\"needle\") searches literally; grep(regex=\"moriarty\") searches by regular expression and returns a JSON array of complete matching lines." },
        ],
        manual: "Session-wide view over existing execution records."
      },
      {
        name: "executions",
        parent: "bash",
        purpose: "Execution collection.",
        selector: { segment: "executions", parameter: "executionId", type: "string" },
        methods: [],
        manual: "Select one execution from a persistent session."
      },
      {
        name: "execution",
        parent: "bash",
        purpose: "Compatibility direct execution resource.",
        selector: { segment: "execution", parameter: "executionId", type: "string" },
        methods: [],
        manual: "Compatibility syntax; prefer bash.exec(execId)."
      },
      {
        name: "exec",
        parent: "bash",
        purpose: "Preferred direct execution resource.",
        selector: { segment: "exec", parameter: "executionId", type: "string" },
        methods: [],
        manual: "Use bash.exec(execId).stdout, stderr or output for retained execution streams."
      },
      {
        name: "output",
        parent: "bash.executions",
        purpose: "Compatibility execution retained combined output.",
        methods: [
          { name: "seek", purpose: "Position execution combined output reader.", parameters: [{ name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash(sessionId).executions(execId).output.seek(0,SEEK_SET)" },
          { name: "tell", purpose: "Return execution combined output reader position.", parameters: [{ name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash(sessionId).executions(execId).output.tell()" },
          { name: "read", purpose: "Read execution combined output.", parameters: [{ name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash(sessionId).executions(execId).output.read(5000)" },
          { name: "grep", purpose: "Search execution combined output.", parameters: [{ name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash(sessionId).executions(execId).output.grep(\"needle\")" }
        ],
        manual: "Compatibility execution combined output."
      },
      {
        name: "output",
        parent: "bash.execution",
        purpose: "Compatibility direct execution retained combined output.",
        methods: [
          { name: "seek", purpose: "Position direct execution combined output reader.", parameters: [{ name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.execution(execId).output.seek(0,SEEK_SET)" },
          { name: "tell", purpose: "Return direct execution combined output reader position.", parameters: [{ name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.execution(execId).output.tell()" },
          { name: "read", purpose: "Read direct execution combined output.", parameters: [{ name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash.execution(execId).output.read(5000)" },
          { name: "grep", purpose: "Search direct execution combined output.", parameters: [{ name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash.execution(execId).output.grep(\"needle\")" }
        ],
        manual: "Compatibility syntax; prefer bash.exec(execId).output."
      },
      {
        name: "stdout",
        parent: "bash.exec",
        purpose: "Standard output for one execution.",
        methods: [
          { name: "seek", purpose: "Position stdout reader.", parameters: [{ name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.exec(execId).stdout.seek(0,SEEK_SET)" },
          { name: "tell", purpose: "Return stdout reader position.", parameters: [{ name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.exec(execId).stdout.tell()" },
          { name: "read", purpose: "Read stdout.", parameters: [{ name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash.exec(execId).stdout.read(5000)" },
          { name: "grep", purpose: "Search stdout.", parameters: [{ name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash.exec(execId).stdout.grep(regex=\"error\")" }
        ],
        manual: "Independent stdout cursor and search."
      },
      {
        name: "stderr",
        parent: "bash.exec",
        purpose: "Standard error for one execution.",
        methods: [
          { name: "seek", purpose: "Position stderr reader.", parameters: [{ name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.exec(execId).stderr.seek(0,SEEK_SET)" },
          { name: "tell", purpose: "Return stderr reader position.", parameters: [{ name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.exec(execId).stderr.tell()" },
          { name: "read", purpose: "Read stderr.", parameters: [{ name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash.exec(execId).stderr.read(5000)" },
          { name: "grep", purpose: "Search stderr.", parameters: [{ name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash.exec(execId).stderr.grep(regex=\"error\")" }
        ],
        manual: "Independent stderr cursor and search."
      },
      {
        name: "output",
        parent: "bash.exec",
        purpose: "Combined retained output in recorded chronology.",
        methods: [
          { name: "seek", purpose: "Position combined output reader.", parameters: [{ name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.exec(execId).output.seek(0,SEEK_SET)" },
          { name: "tell", purpose: "Return combined output reader position.", parameters: [{ name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.exec(execId).output.tell()" },
          { name: "read", purpose: "Read combined output.", parameters: [{ name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash.exec(execId).output.read(5000)" },
          { name: "grep", purpose: "Search combined output.", parameters: [{ name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash.exec(execId).output.grep(\"error\")" }
        ],
        manual: "Combined stdout and stderr in available chronology."
      }
    ],
    methods: [
      { name: "run", purpose: "Execute one Bash command.", parameters: [{ name: "command", optional: false, type: "string", shorthandIndex: 0, positional: true }, { name: "cwd", optional: true, type: "string" }, { name: "sessionId", optional: true, type: "string" }, { name: "temporary", optional: true, type: "boolean" }, { name: "mode", optional: true, type: "string" }], resultType: "bash_execution", manual: "bash.run(\"ls -l\") uses the default session; bash(sessId).run(\"ls -l\") runs in a selected session. bash.run(...,sessionId=\"session-id\") remains accepted for compatibility." },
      { name: "status", purpose: "Inspect authoritative execution state.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.status(\"execution-id\") never reruns the command." },
      { name: "wait", purpose: "Wait asynchronously for executions.", parameters: [{ name: "executionIds", optional: false, type: "array", shorthandIndex: 0, positional: true, variadic: true }, { name: "condition", optional: true, type: "string", default: "one" }], resultType: "bash_wait", manual: "bash.wait(\"execution-id\"), bash.wait(id1,id2), or bash.wait(\"execution-id\",condition=\"all\") waits for managed completion." },
      { name: "cancel", purpose: "Cancel one execution.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.cancel(\"execution-id\") cancels the execution." },
    { name: "sessions", purpose: "List retained sessions with capacity, or create one.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "cwd", optional: true, type: "string" }, { name: "temporary", optional: true, type: "boolean" }], resultType: "bash_sessions", manual: "bash.sessions() lists retained sessions with their capacity view; bash.sessions(\"capacity\") reports the configured limits, live consumption and occupying sessions; bash.sessions(\"create\",cwd=\"/tmp\") creates one." },
    { name: "close", purpose: "Close a persistent session, settling its active execution first.", parameters: [{ name: "sessionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_session", manual: "bash(sessId).close() closes the selected session after settling its active execution; bash.close(\"session-id\") remains accepted for compatibility." },
    { name: "man", purpose: "Retrieve scoped Bash usage instructions.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "bash.man()." }
    ]
})

/**
 * Declare the bash capability without binding any implementation: the declaration is
 * established independently of the legacy chat lifecycle, so a capability provider can
 * declare it at activation and the participant can announce it when it connects.
 */
export const declareBashCapabilities = (hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy): void =>
{
  registerUniversalParameterVocabulary(hierarchy)
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "Persistent Bash session identity." })
  hierarchy.registerParameter({ name: "executionId", type: "string", description: "Managed Bash execution identity." })
  hierarchy.registerParameter({ name: "executionIds", type: "array", description: "Managed Bash execution identities." })
  hierarchy.registerParameter({ name: "cwd", type: "string", description: "Authorized working directory." })
  hierarchy.registerParameter({ name: "temporary", type: "boolean", description: "Whether to create an isolated temporary session." })
  hierarchy.registerParameter({ name: "stream", type: "string", description: "stdout, stderr or terminal." })
  hierarchy.registerParameter({ name: "offset", type: "integer", description: "Signed byte offset." })
  hierarchy.registerParameter({ name: "origin", type: "string", description: "SEEK_SET, SEEK_CUR or SEEK_END." })
  hierarchy.registerParameter({ name: "readerId", type: "string", description: "Independent retained-output reader identity." })
  hierarchy.registerParameter({ name: "command", type: "string", description: "One Bash command with no redirection, pipe, sleep or chain." })
  hierarchy.registerParameter({ name: "condition", type: "string", description: "one, any or all managed executions." })
  hierarchy.registerNamespace(bashNamespaceContract())
  hierarchy.registerResult({ type: "bash_output_position", fields: ["executionId", "sessionId", "stream", "readerId", "position"], operations: ["man"], manual: "Signed byte position for a stream reader." })
  hierarchy.registerResult({ type: "bash_output_page", fields: ["executionId", "sessionId", "stream", "readerId", "position", "text", "bytesRead", "captureComplete", "deliveryComplete", "availableBytes"], operations: ["grep", "man"], manual: "A bounded textual retained-output page." })
  hierarchy.registerResult({ type: "bash_output_search", fields: [], operations: ["man"], manual: "A JSON array of complete matching retained-output lines; grep has no cursor or pagination." })
}

/** Bind the bash implementation onto the declared contract. Existing consumers keep
 *  their own binding exactly as before; a capability provider binds lazily upon invocation. */
export const bindBashHandlers = (options: BashToolManagedOptions, hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy): void =>
{
  hierarchy.registerNamespace(bashNamespaceContract(), handlersFor(options))
  registerOutputHandlers(options, hierarchy)
}

export const registerBashHierarchy = (options: BashToolManagedOptions): void =>
{
  declareBashCapabilities()
  bindBashHandlers(options)
}


const executionActivity = (resultType: string | undefined, result: unknown): HierarchicalExecutionActivity | undefined =>
  {
    if (!result || typeof result !== "object") return undefined
    const body = result as Record<string, unknown>
    if (resultType === "bash_wait")
    {
      const executions = Array.isArray(body.executions) ? body.executions : []
      const record = executions.find((entry) => entry && typeof entry === "object") as Record<string, unknown> | undefined
      if (!record) return body.state === "wait_timeout" ? { waitResultState: "wait_timeout" } : undefined
      const startedAt = typeof record.startedAt === "string" ? record.startedAt : undefined
      const finishedAt = typeof record.finishedAt === "string" ? record.finishedAt : undefined
      const duration = typeof record.durationMs === "number" ? record.durationMs : startedAt && finishedAt ? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt)) : undefined
      return {
        command: typeof record.command === "string" ? record.command : undefined,
        state: typeof record.state === "string" ? record.state : undefined,
        exitCode: typeof record.exitCode === "number" ? record.exitCode : undefined,
        startedAt,
        finishedAt,
        durationMs: duration,
        waitResultState: body.state === "wait_timeout" ? "wait_timeout" : undefined
      }
    }
    return {
      command: typeof body.command === "string" ? body.command : undefined,
      state: typeof body.state === "string" ? body.state : undefined,
      exitCode: typeof body.exitCode === "number" ? body.exitCode : undefined,
      startedAt: typeof body.startedAt === "string" ? body.startedAt : undefined,
      finishedAt: typeof body.finishedAt === "string" ? body.finishedAt : undefined
    }
  }

export const bashTool = (options: BashToolManagedOptions): Tool => {
  registerBashHierarchy(options)

  const run = async (raw: ToolArguments): Promise<ToolResult> => {
    const expression = typeof raw.expression === "string" ? raw.expression : undefined
    if (!expression)
      return {
        failed: true,
        output: JSON.stringify({ ok: false, error: { code: "MISSING_ARGUMENT", message: "Bash needs the hierarchical expression parameter", recovery: "Send expression such as bash.run(\"ls -l\") or bash.exec(\"exec-id\").stdout.read(5000).", executed: false } }),
        summary: "bash · missing expression"
      }
    const chain = moriartyHierarchy.parseChain(expression)
    if (!chain)
      return {
        failed: true,
        output: JSON.stringify({ ok: false, error: { code: "INVALID_INVOCATION", message: "Invalid Bash hierarchical invocation", recovery: "Use bash.run(), bash.status(), bash.exec(\"exec-id\").stdout.read(), bash.exec(\"exec-id\").stderr.grep(), bash.exec(\"exec-id\").output.read(), or bash.man().", executed: false } }),
        summary: `bash · invalid invocation · ${expression}`
      }
    const delivered = await moriartyHierarchy.invokeChain(chain) as
      | { ok: true; resultType?: string; result?: unknown }
      | { ok: false; error: { code: string; message: string; recovery?: string; executed?: boolean } }
    if ("ok" in delivered && delivered.ok === false)
      return { failed: true, output: JSON.stringify(delivered), summary: `${hierarchicalToolActivity("bash", expression)} · ${delivered.error.code}${delivered.error.message ? ` · ${delivered.error.message}` : ""}` }
    const resultEnvelope = delivered as { resultType?: string; result?: unknown }
    const body = resultEnvelope.result as { id?: string; exit?: number; status?: string } | undefined
    const execution = resultEnvelope.resultType === "bash_execution" && body
      ? {
          command: "",
          exitCode: body.exit,
          output: "",
          captureMode: "pipes" as const,
          streams: {}
        }
      : undefined
    const direct = resultEnvelope.resultType === "bash_execution" || resultEnvelope.resultType === "bash_status" || resultEnvelope.resultType === "bash_wait"
    return {
      output: direct ? JSON.stringify(resultEnvelope.result) : JSON.stringify(delivered),
      summary: (() => { const executionContext = executionActivity(resultEnvelope.resultType, resultEnvelope.result); const base = hierarchicalToolActivity("bash", expression, executionContext); if (resultEnvelope.resultType === "bash_output_search" && Array.isArray(resultEnvelope.result)) return `${base} · ${resultEnvelope.result.length} matching line${resultEnvelope.result.length === 1 ? "" : "s"}`; if (resultEnvelope.resultType === "bash_execution" && body?.exit !== undefined) return `${base} · exit ${body.exit}`; return base })(),
      ...(execution ? { execution } : {})
    }
  }

  return {
    name: "bash",
    description: "Hierarchical managed Bash authority using signed byte seek/tell/read positions and whole-resource grep.",
    guidance: "Use only the expression parameter. Discover or create sessions with bash.sessions(); run in a selected session with bash(sessId).run(\"command\"). Run dependent commands in one persistent session. Search stdout, stderr or combined output with bash.exec(\"execId\").stdout.grep(\"needle\"), bash.exec(\"execId\").stderr.grep(\"needle\") or bash.exec(\"execId\").output.grep(\"needle\"); grep does not use cursors.",
    readOnly: false,
    parameters: [
      { name: "expression", description: "One hierarchical Bash invocation expression.", optional: false, type: "string" }
    ],
    schema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "One hierarchical invocation using seek/tell/read/grep; no cursor or flat operation fields." }
      },
      required: ["expression"],
      additionalProperties: false
    },
    run
  }
}
