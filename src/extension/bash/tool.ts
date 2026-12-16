import type { ToolArguments } from "../tools/arguments"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type {
  AuthorizationSnapshot,
  EngineExecutionRecord,
  ExecutionId,
  ManagedCommandConfig,
  ManagedCommandScope
} from "../../common/managed-command-contract"
import { ManagedSessionBusyError, type ManagedExecutionEngine } from "../command/managed-execution"
import { parseSimpleCommands } from "../command/command-policy"
import { moriartyHierarchy } from "../hierarchical/registry"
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

const handlersFor = (options: BashToolManagedOptions): Record<string, (args: Record<string, unknown>) => Promise<unknown>> => ({
  run: async (args) => {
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
        authorization: options.authorization()
      })
    } catch (error) {
      if (error instanceof ManagedSessionBusyError)
        return failure("MORIARTY_SESSION_BUSY", `Session ${error.sessionId} already has active execution ${error.executionId}`, "Wait or cancel the active execution, or use an independent session.")
      throw error
    }
    if ("executionId" in outcome && !("state" in outcome))
      return envelope("bash_execution", outcome)
    const record = outcome as EngineExecutionRecord
    let page: { text: string; bytesRead: number; position: number; deliveredComplete: boolean; availableBytes: number }
    let stderrPage: { text: string; bytesRead: number; position: number; deliveredComplete: boolean; availableBytes: number }
    if (typeof (options.engine as unknown as { readOutputPosition?: unknown }).readOutputPosition === "function")
    {
      page = await options.engine.readOutputPosition(record.executionId, "stdout", 5000)
      stderrPage = await options.engine.readOutputPosition(record.executionId, "stderr", 5000)
    }
    else
    {
      const legacy = await options.engine.readOutputBytes(record.executionId, undefined, 5000)
      page = {
        text: legacy.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => chunk.text ?? Buffer.from(chunk.bytes).toString("utf8")).join(""),
        bytesRead: legacy.chunks.filter((chunk) => chunk.stream === "stdout").reduce((sum, chunk) => sum + chunk.byteLength, 0),
        position: legacy.nextCursor.stdout,
        deliveredComplete: legacy.deliveredComplete === true,
        availableBytes: legacy.availableBytes ?? legacy.nextCursor.stdout
      }
      stderrPage = {
        text: legacy.chunks.filter((chunk) => chunk.stream === "stderr").map((chunk) => chunk.text ?? Buffer.from(chunk.bytes).toString("utf8")).join(""),
        bytesRead: legacy.chunks.filter((chunk) => chunk.stream === "stderr").reduce((sum, chunk) => sum + chunk.byteLength, 0),
        position: legacy.nextCursor.stderr,
        deliveredComplete: legacy.deliveredComplete === true,
        availableBytes: legacy.availableBytes ?? legacy.nextCursor.stderr
      }
    }
    return envelope("bash_execution", {
      executionId: record.executionId,
      sessionId: record.sessionId,
      state: record.state,
      exitCode: record.exitCode,
      terminationReason: record.terminationReason,
      stdout: page.text,
      stderr: stderrPage.text,
      captureComplete: record.capturedComplete,
      deliveryComplete: page.deliveredComplete && stderrPage.deliveredComplete,
      deliveredBytes: page.bytesRead + stderrPage.bytesRead,
      availableBytes: page.availableBytes + stderrPage.availableBytes,
      position: { stdout: page.position, stderr: stderrPage.position }
    })
  },
  status: async (args) => {
    const executionId = text(args, ["executionId", "execution_id"])
    if (!executionId) return failure("MISSING_ARGUMENT", "bash.status needs executionId", "Use bash.status(\"execution-id\").")
    const status = await options.engine.status(executionId as ExecutionId)
    return envelope("bash_status", {
      executionId: status.executionId,
      state: status.state,
      exitCode: status.exitCode,
      terminationReason: status.terminationReason,
      captureComplete: status.capturedComplete, command: status.command, startedAt: status.startedAt, finishedAt: status.finishedAt, durationMs: status.finishedAt && status.startedAt ? Math.max(0, Date.parse(status.finishedAt) - Date.parse(status.startedAt)) : undefined
    })
  },
  wait: async (args) => {
    const ids = args.executionIds
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
      return failure("MISSING_ARGUMENT", "bash.wait needs executionIds", "Use bash.wait(\"execution-id\") or bash.wait(id1,id2).")
    const condition = args.condition === "all" ? "all" : args.condition === "any" ? "any" : "one"
    const result = await options.engine.wait({
      invocationId: `inv-bash-wait-${Date.now()}` as never,
      scope: options.scope(),
      executionIds: ids as ExecutionId[],
      condition,
      hostWaitTimeoutMs: options.config.hostWaitTimeoutMs
    })
    options.onWait?.({ executionIds: ids as ExecutionId[], condition, hostWaitTimeoutMs: options.config.hostWaitTimeoutMs })
    return envelope("bash_wait", result)
  },
  cancel: async (args) => {
    const executionId = text(args, ["executionId", "execution_id"])
    if (!executionId) return failure("MISSING_ARGUMENT", "bash.cancel needs executionId", "Send an executionId.")
    options.onCancel?.([executionId as ExecutionId])
    return envelope("bash_status", await options.engine.cancel(executionId as ExecutionId))
  },
  sessions: async (args) => {
    const action = text(args, ["action"]) ?? "list"
    if (action === "list") return envelope("bash_sessions", await options.engine.sessions.list(options.scope()))
    if (action === "create") {
      const temporary = booleanArgument(args, "temporary")
      if (temporary === "invalid") return failure("INVALID_ARGUMENT", "bash.sessions temporary must be a boolean", "Send temporary:true or temporary:false.")
      const session = await options.engine.sessions.create({
        scope: options.scope(),
        cwd: text(args, ["cwd"]),
        temporary,
        allowExperimentalConcurrency: temporary || options.config.experimentalConcurrency
      })
      return envelope("bash_session", session)
    }
    return failure("INVALID_ARGUMENT", "bash.sessions action must be list or create", "Use list or create.")
  },
  close: async (args) => {
    const sessionId = text(args, ["sessionId", "session_id"])
    if (!sessionId) return failure("MISSING_ARGUMENT", "bash.close needs sessionId", "Send a sessionId.")
    await options.engine.sessions.close(sessionId as never, "requested")
    return envelope("bash_session", await options.engine.sessions.get(sessionId as never))
  },
  man: async (args) => moriartyHierarchy.man(text(args, ["address"]) ?? "bash")
})

const registerOutputHandlers = (options: BashToolManagedOptions): void => {
  const validOrigin = (value: unknown): "SEEK_SET" | "SEEK_CUR" | "SEEK_END" | undefined =>
    value === "SEEK_SET" || value === "SEEK_CUR" || value === "SEEK_END" ? value : undefined

  for (const receiver of ["output", "executions.output", "execution.output"]) {
    moriartyHierarchy.registerReceiverHandler("bash", `${receiver}.seek`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = streamName(args.stream)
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
    moriartyHierarchy.registerReceiverHandler("bash", `${receiver}.tell`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = streamName(args.stream)
      const readerId = readerName(args)
      if (executionId)
        return envelope("bash_output_position", { executionId, stream, readerId, position: options.engine.tellOutput(executionId as ExecutionId, stream, readerId) })
      if (sessionId)
        return envelope("bash_output_position", { sessionId, stream, readerId, position: options.engine.tellSessionOutput(sessionId as never, stream, readerId) })
      return failure("MISSING_ARGUMENT", "tell needs execution or session identity", "Address a session or execution output resource.")
    })
    moriartyHierarchy.registerReceiverHandler("bash", `${receiver}.read`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = streamName(args.stream)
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
    moriartyHierarchy.registerReceiverHandler("bash", `${receiver}.grep`, async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const sessionId = text(args, ["sessionId", "session_id"])
      const stream = streamName(args.stream)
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
  moriartyHierarchy.registerResult({ type: "bash_output_position", fields: ["executionId", "sessionId", "stream", "readerId", "position"], operations: ["man"], manual: "Signed byte position for a stream reader." })
  moriartyHierarchy.registerResult({ type: "bash_output_page", fields: ["executionId", "sessionId", "stream", "readerId", "position", "text", "bytesRead", "captureComplete", "deliveryComplete", "availableBytes"], operations: ["grep", "man"], manual: "A bounded textual retained-output page." })
  moriartyHierarchy.registerResult({ type: "bash_output_search", fields: [], operations: ["man"], manual: "A JSON array of complete matching retained-output lines; grep has no cursor or pagination." })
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

const failure = (code: string, message: string, recovery: string, executed = false): {
  ok: false
  error: { code: string; message: string; recovery: string; executed: boolean }
} => ({ ok: false, error: { code, message, recovery, executed } })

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
  value === "stderr" || value === "terminal" ? value : "stdout"

const readerName = (args: Record<string, unknown>): string =>
  text(args, ["readerId", "reader_id"]) ?? "default"

export const registerBashHierarchy = (options: BashToolManagedOptions): void => {
  const hierarchy = moriartyHierarchy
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

  hierarchy.registerNamespace({
    name: "bash",
    purpose: "Authoritative managed Bash execution, persistent sessions, status, waits, retained output and retained-output search.",
    manual: "Use bash.run() for one command. Use bash.status(), bash.wait(), bash.cancel(), bash.sessions(), bash.close(), and bash(sessionId).output/read().",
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
        purpose: "Direct execution resource.",
        selector: { segment: "execution", parameter: "executionId", type: "string" },
        methods: [],
        manual: "Direct execution addressing."
      },
      {
        name: "output",
        parent: "bash.executions",
        purpose: "Execution retained output.",
        methods: [
          { name: "seek", purpose: "Position an execution output reader.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash(sessionId).executions(executionId).output.seek(0,SEEK_SET) positions the reader; name stream= when needed." },
          { name: "tell", purpose: "Return an execution output reader position.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash(sessionId).executions(executionId).output.tell() returns the current byte position." },
          { name: "read", purpose: "Read execution output and advance the reader.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash(sessionId).executions(executionId).output.read(5000) reads a bounded page and advances the reader." },
          { name: "grep", purpose: "Search the entire execution output independently of reader position.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash(sessionId).executions(executionId).output.grep(\"needle\") searches literally; grep(regex=\"error\") searches by regular expression and returns a JSON array of complete matching lines." },
        ],
        manual: "Execution-specific retained output."
      },
      {
        name: "output",
        parent: "bash.execution",
        purpose: "Direct execution retained output.",
        methods: [
          { name: "seek", purpose: "Position a direct execution output reader.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "offset", optional: false, type: "integer", positional: true }, { name: "origin", optional: false, type: "string", positional: true }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.execution(executionId).output.seek(0,SEEK_SET) positions the reader; name stream= when needed." },
          { name: "tell", purpose: "Return a direct execution output reader position.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_position", manual: "bash.execution(executionId).output.tell() returns the current byte position." },
          { name: "read", purpose: "Read direct execution output and advance the reader.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "limit", optional: true, type: "integer", positional: true, default: 5000 }, { name: "readerId", optional: true, type: "string" }], resultType: "bash_output_page", manual: "bash.execution(executionId).output.read(5000) reads a bounded page and advances the reader." },
          { name: "grep", purpose: "Search the entire direct execution output independently of reader position.", parameters: [{ name: "stream", optional: true, type: "string" }, { name: "regex", optional: true, type: "string" }, { name: "literal", optional: true, type: "string", positional: true }, { name: "limit", optional: true, type: "integer", positional: true, default: 1000 }], resultType: "bash_output_search", manual: "bash.execution(executionId).output.grep(\"needle\") searches literally; grep(regex=\"error\") searches by regular expression and returns a JSON array of complete matching lines." },
        ],
        manual: "Direct execution-specific retained output."
      }
    ],
    methods: [
      { name: "run", purpose: "Execute one Bash command.", parameters: [{ name: "command", optional: false, type: "string", shorthandIndex: 0, positional: true }, { name: "cwd", optional: true, type: "string" }, { name: "sessionId", optional: true, type: "string" }, { name: "temporary", optional: true, type: "boolean" }, { name: "mode", optional: true, type: "string" }], resultType: "bash_execution", manual: "bash.run(\"ls -l\") runs one command; bash.run(\"ls -1 test-results\",sessionId=\"session-id\") runs it in the session returned earlier." },
      { name: "status", purpose: "Inspect authoritative execution state.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.status(\"execution-id\") never reruns the command." },
      { name: "wait", purpose: "Wait asynchronously for executions.", parameters: [{ name: "executionIds", optional: false, type: "array", shorthandIndex: 0, positional: true, variadic: true }, { name: "condition", optional: true, type: "string", default: "one" }], resultType: "bash_wait", manual: "bash.wait(\"execution-id\"), bash.wait(id1,id2), or bash.wait(\"execution-id\",condition=\"all\") waits for managed completion." },
      { name: "cancel", purpose: "Cancel one execution.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.cancel(\"execution-id\") cancels the execution." },
      { name: "sessions", purpose: "List or create persistent sessions.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0, default: "list" }, { name: "cwd", optional: true, type: "string" }, { name: "temporary", optional: true, type: "boolean" }], resultType: "bash_sessions", manual: "bash.sessions() lists sessions; bash.sessions(\"create\",cwd=\"/tmp\") creates one." },
      { name: "close", purpose: "Close a persistent session.", parameters: [{ name: "sessionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_session", manual: "bash.close(\"session-id\") closes the session." },
      { name: "man", purpose: "Retrieve scoped Bash usage instructions.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "moriarty_manual", manual: "bash.man()." }
    ]
  }, handlersFor(options))
  registerOutputHandlers(options)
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
        output: JSON.stringify({ ok: false, error: { code: "MISSING_ARGUMENT", message: "Bash needs the hierarchical expression parameter", recovery: "Send expression such as bash.run(\"ls -l\") or bash.execution(\"execution-id\").output.read(5000).", executed: false } }),
        summary: "bash · missing expression"
      }
    const chain = moriartyHierarchy.parseChain(expression)
    if (!chain)
      return {
        failed: true,
        output: JSON.stringify({ ok: false, error: { code: "INVALID_INVOCATION", message: "Invalid Bash hierarchical invocation", recovery: "Use bash.run(), bash.status(), bash.output.seek(), bash.output.tell(), bash.output.read(), bash.output.grep(), or bash.man().", executed: false } }),
        summary: `bash · invalid invocation · ${expression}`
      }
    const delivered = await moriartyHierarchy.invokeChain(chain) as
      | { ok: true; resultType?: string; result?: unknown }
      | { ok: false; error: { code: string; message: string; recovery?: string; executed?: boolean } }
    if ("ok" in delivered && delivered.ok === false)
      return { failed: true, output: JSON.stringify(delivered), summary: `${hierarchicalToolActivity("bash", expression)} · ${delivered.error.code}${delivered.error.message ? ` · ${delivered.error.message}` : ""}` }
    const resultEnvelope = delivered as { resultType?: string; result?: unknown }
    const body = resultEnvelope.result as { stdout?: string; stderr?: string; executionId?: string; exitCode?: number } | undefined
    const rawStreams = resultEnvelope.resultType === "bash_execution" && body
      ? {
          ...(typeof body.stdout === "string" ? { stdout: Buffer.from(body.stdout, "utf8") } : {}),
          ...(typeof body.stderr === "string" ? { stderr: Buffer.from(body.stderr, "utf8") } : {})
        }
      : undefined
    const execution = resultEnvelope.resultType === "bash_execution" && body
      ? {
          command: "",
          exitCode: body.exitCode,
          output: typeof body.stdout === "string" ? body.stdout : "",
          captureMode: "pipes" as const,
          streams: {
            ...(typeof body.stdout === "string" ? { stdout: body.stdout } : {}),
            ...(typeof body.stderr === "string" ? { stderr: body.stderr } : {})
          }
        }
      : undefined
    return {
      output: JSON.stringify(delivered),
      summary: (() => { const executionContext = executionActivity(resultEnvelope.resultType, resultEnvelope.result); const base = hierarchicalToolActivity("bash", expression, executionContext); if (resultEnvelope.resultType === "bash_output_search" && Array.isArray(resultEnvelope.result)) return `${base} · ${resultEnvelope.result.length} matching line${resultEnvelope.result.length === 1 ? "" : "s"}`; if (resultEnvelope.resultType === "bash_execution" && body?.exitCode !== undefined) return `${base} · exit ${body.exitCode}`; return base })(),
      ...(rawStreams ? { rawStreams } : {}),
      ...(execution ? { execution } : {})
    }
  }

  return {
    name: "bash",
    description: "Hierarchical managed Bash authority using signed byte seek/tell/read positions and whole-resource grep.",
    guidance: "Use only the expression parameter. Run dependent commands in the session returned by bash.run(). Search that execution directly with bash.execution(\"executionId\").output.grep(\"needle\"); grep returns a JSON array and does not use seek, cursors or pagination.",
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
