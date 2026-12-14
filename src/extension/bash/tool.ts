import type { ToolArguments } from "../tools/arguments"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import type {
  AuthorizationSnapshot,
  EngineExecutionRecord,
  ExecutionId,
  ManagedCommandConfig,
  ManagedCommandScope
} from "../../common/managed-command-contract"
import type { ManagedExecutionEngine } from "../command/managed-execution"
import { parseSimpleCommands } from "../command/command-policy"
import { moriartyHierarchy } from "../hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"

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

const booleanArgument = (args: Record<string, unknown>, name: string): boolean | "invalid" =>
{
  if (!(name in args) || args[name] === undefined) return false
  const value = args[name]
  return typeof value === "boolean" ? value : "invalid"
}

const failure = (code: string, message: string, recovery: string, executed = false): {
  ok: false
  error: { code: string; message: string; recovery: string; executed: boolean }
} => ({ ok: false, error: { code, message, recovery, executed } })

const prohibited = (command: string): string | undefined => {
  if (/\bsleep\b/.test(command)) return "sleep is prohibited; use bash.wait() for managed completion"
  if (/[<>]/.test(command)) return "output redirection is prohibited; stdout and stderr are returned separately"
  if (/[|]/.test(command)) return "pipes are prohibited; use dependent bash.run() calls in one persistent session"
  if (/;|&&|\|\|/.test(command)) return "chained commands are prohibited; use dependent bash.run() calls"
  return undefined
}

const envelope = (resultType: string, result: unknown): { ok: true; resultType: string; result: unknown } =>
  ({ ok: true, resultType, result })

export const registerBashHierarchy = (options: BashToolManagedOptions): void => {
  const hierarchy = moriartyHierarchy
  registerUniversalParameterVocabulary(hierarchy)
  hierarchy.registerParameter({ name: "sessionId", type: "string", description: "Persistent Bash session identity." })
  hierarchy.registerParameter({ name: "executionId", type: "string", description: "Managed Bash execution identity." })
  hierarchy.registerParameter({ name: "executionIds", type: "array", description: "Managed Bash execution identities." })
  hierarchy.registerParameter({ name: "cwd", type: "string", description: "Authorized working directory." })
  hierarchy.registerParameter({ name: "temporary", type: "boolean", description: "Whether to create an isolated temporary session." })
  hierarchy.registerParameter({ name: "byteLimit", type: "integer", description: "Maximum bytes returned by bash.read." })
  hierarchy.registerParameter({ name: "cursor", type: "object", description: "Independent stdout/stderr/terminal byte cursors." })
  hierarchy.registerParameter({ name: "searchCursor", type: "integer", description: "Byte offset for the next page of bash.search matches." })
  hierarchy.registerParameter({ name: "query", type: "string", description: "Literal or regex text searched in retained Bash output." })
  hierarchy.registerParameter({ name: "stream", type: "string", description: "stdout, stderr or terminal." })
  hierarchy.registerParameter({ name: "mode", type: "string", description: "foreground/background or literal/regex." })
  hierarchy.registerParameter({ name: "command", type: "string", description: "One Bash command with no redirection, pipe, sleep or chain." })
  hierarchy.registerParameter({ name: "condition", type: "string", description: "one, any or all managed executions." })

  hierarchy.registerNamespace({
    name: "bash",
    purpose: "Authoritative managed Bash execution, persistent sessions, status, waits, bounded output retrieval and retained-output search.",
    manual: "Use bash.run() for one command, bash.status(), bash.wait(), bash.read(), bash.search(), bash.cancel(), bash.sessions(), and bash.close(). Dependent commands use one persistent session. Never use sleep, redirection, pipes or chains.",
    methods: [
      { name: "run", purpose: "Execute one Bash command.", parameters: [{ name: "command", optional: false, type: "string", shorthandIndex: 0 }, { name: "cwd", optional: true, type: "string" }, { name: "sessionId", optional: true, type: "string" }, { name: "temporary", optional: true, type: "boolean" }, { name: "mode", optional: true, type: "string" }], resultType: "bash_execution", manual: "bash.run(\"ls -l\", {\"cwd\":\"/home/stark/source/moriarty-two\"}) executes one command once. Use bash.wait(), bash.status() and bash.read()." },
      { name: "status", purpose: "Inspect authoritative execution state.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.status(\"execution-...\") never reruns the command." },
      { name: "wait", purpose: "Wait asynchronously for executions.", parameters: [{ name: "executionIds", optional: false, type: "array", shorthandIndex: 0 }, { name: "condition", optional: true, type: "string" }], resultType: "bash_wait", manual: "bash.wait([\"execution-...\"], {\"condition\":\"one\"}) waits without rerunning." },
      { name: "read", purpose: "Read a byte-bounded retained-output page.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }, { name: "cursor", optional: true, type: "object" }, { name: "byteLimit", optional: true, type: "integer" }], resultType: "bash_output_page", manual: "bash.read(\"execution-...\", {\"cursor\":{\"stdout\":0,\"stderr\":0,\"terminal\":0},\"byteLimit\":5000}) never returns more than byteLimit bytes." },
      { name: "search", purpose: "Search retained output without rerunning.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }, { name: "query", optional: false, type: "string" }, { name: "mode", optional: true, type: "string" }, { name: "stream", optional: true, type: "string" }, { name: "searchCursor", optional: true, type: "integer" }, { name: "limit", optional: true, type: "integer" }], resultType: "bash_output_search", manual: "bash.search(\"execution-...\", {\"query\":\"test-results\",\"mode\":\"literal\",\"stream\":\"stdout\",\"searchCursor\":0}) searches retained output." },
      { name: "cancel", purpose: "Cancel one execution.", parameters: [{ name: "executionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_status", manual: "bash.cancel(\"execution-...\") cancels the execution without rerunning." },
      { name: "sessions", purpose: "List or create persistent sessions.", parameters: [{ name: "action", optional: true, type: "string", shorthandIndex: 0 }, { name: "cwd", optional: true, type: "string" }, { name: "temporary", optional: true, type: "boolean" }], resultType: "bash_sessions", manual: "bash.sessions(\"list\") or bash.sessions(\"create\", {\"cwd\":\"/home/stark/source/moriarty-two\"})." },
      { name: "close", purpose: "Close a persistent session.", parameters: [{ name: "sessionId", optional: false, type: "string", shorthandIndex: 0 }], resultType: "bash_session", manual: "bash.close(\"session-...\") closes the session." },
      { name: "query", purpose: "Discover Bash operations.", parameters: [{ name: "pattern", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "bash.query()." },
      { name: "grep", purpose: "Search Bash contracts.", parameters: [{ name: "pattern", optional: false, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "bash.grep(\"output\")." },
      { name: "man", purpose: "Retrieve one Bash contract manual.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_manual", manual: "bash.man() or bash.read.man()." }
    ]
  }, {
    run: async (args) => {
      const command = text(args, ["command"])
      if (!command) return failure("MISSING_ARGUMENT", "bash.run needs command", "Send one command string.", false)
      const blocked = prohibited(command)
      if (blocked) return failure("POLICY_REFUSAL", blocked, "Use one bash.run call with no sleep, redirection, pipe or chain.", false)
      const parsed = parseSimpleCommands(command)
      if (parsed.chained || parsed.pipeline) return failure("POLICY_REFUSAL", "chained commands and pipes are prohibited", "Submit dependent commands through separate bash.run calls in one persistent session.", false)
      for (const simple of parsed.commands)
        if (simple.redirections.length) return failure("POLICY_REFUSAL", "output redirection is prohibited", "Use bash.read and bash.search for retained output.", false)
      const cwd = text(args, ["cwd"]) ?? options.scope().workspaceRoots[0]
      const sessionId = text(args, ["sessionId", "session_id"])
      const temporary = booleanArgument(args, "temporary")
      if (temporary === "invalid") return failure("INVALID_ARGUMENT", "bash.run temporary must be a boolean", "Send temporary:true or temporary:false.")
      const mode = text(args, ["mode"]) === "background" ? "background" : "foreground"
      const outcome = await options.engine.start({
        invocationId: `inv-bash-${Date.now()}-${Math.random().toString(36).slice(2)}` as never,
        scope: options.scope(),
        ...(sessionId ? { sessionId: sessionId as never } : {}),
        ...(cwd ? { cwd } : {}),
        temporary,
        command,
        mode,
        toolCallWaitMs: options.config.toolCallWaitMs,
        executionTimeoutMs: options.config.executionTimeoutMs,
        authorization: options.authorization()
      })
      if ("executionId" in outcome && !("state" in outcome))
        return envelope("bash_execution", outcome)
      const record = outcome as EngineExecutionRecord
      const page = await options.engine.readOutputBytes(record.executionId, undefined, 5000)
      return envelope("bash_execution", {
        executionId: record.executionId,
        sessionId: record.sessionId,
        state: record.state,
        exitCode: record.exitCode,
        terminationReason: record.terminationReason,
        stdout: Buffer.concat(page.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => Buffer.from(chunk.bytes))).toString("utf8"),
        stderr: Buffer.concat(page.chunks.filter((chunk) => chunk.stream === "stderr").map((chunk) => Buffer.from(chunk.bytes))).toString("utf8"),
        nextCursor: page.nextCursor,
        capturedComplete: page.capturedComplete
      })
    },
    status: async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      if (!executionId) return failure("MISSING_ARGUMENT", "bash.status needs executionId", "Use bash.status({\"executionId\":\"execution-...\"}).")
      return envelope("bash_status", await options.engine.status(executionId as ExecutionId))
    },
    wait: async (args) => {
      const ids = args.executionIds ?? args.execution_ids
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return failure("MISSING_ARGUMENT", "bash.wait needs executionIds", "Send an executionIds array.")
      const result = await options.engine.wait({
        invocationId: `inv-bash-wait-${Date.now()}` as never,
        scope: options.scope(),
        executionIds: ids as ExecutionId[],
        condition: args.condition === "all" ? "all" : args.condition === "any" ? "any" : "one",
        hostWaitTimeoutMs: options.config.hostWaitTimeoutMs
      })
      options.onWait?.({ executionIds: ids as ExecutionId[], condition: args.condition === "all" ? "all" : args.condition === "any" ? "any" : "one", hostWaitTimeoutMs: options.config.hostWaitTimeoutMs })
      return envelope("bash_wait", result)
    },
    read: async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      if (!executionId) return failure("MISSING_ARGUMENT", "bash.read needs executionId", "Send an executionId.")
      const cursor = args.cursor && typeof args.cursor === "object" ? args.cursor as { stdout?: number; stderr?: number; terminal?: number } : undefined
      const byteLimit = integer(args, "byteLimit") ?? integer(args, "limit") ?? 5000
      const page = await options.engine.readOutputBytes(executionId as ExecutionId, cursor, byteLimit)
      return envelope("bash_output_page", page)
    },
    search: async (args) => {
      const executionId = text(args, ["executionId", "execution_id"])
      const query = text(args, ["query"])
      if (!executionId || !query) return failure("MISSING_ARGUMENT", "bash.search needs executionId and query", "Send executionId and query.")
      const mode = args.mode === "regex" ? "regex" : "literal"
      const stream = args.stream === "stderr" || args.stream === "terminal" ? args.stream : "stdout"
      const cursor = typeof args.searchCursor === "number" ? args.searchCursor : typeof args.cursor === "number" ? args.cursor : 0
      const limit = integer(args, "limit") ?? 100
      const matches = await options.engine.searchOutput(executionId as ExecutionId, query, mode, stream, cursor, limit)
      return envelope("bash_output_search", matches)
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
    query: async (args) => moriartyHierarchy.query("bash", text(args, ["pattern", "query"])),
    grep: async (args) => moriartyHierarchy.grep("bash", text(args, ["pattern", "query"]) ?? ""),
    man: async (args) => moriartyHierarchy.man(text(args, ["address"]) ?? "bash")
  })

  hierarchy.registerResult({ type: "bash_execution", fields: ["executionId", "sessionId", "state", "exitCode", "stdout", "stderr", "nextCursor", "capturedComplete"], operations: ["query", "grep", "man"], manual: "One actual Bash execution." })
  hierarchy.registerResult({ type: "bash_status", fields: ["executionId", "state", "exitCode", "terminationReason", "capturedComplete"], operations: ["query", "grep", "man"], manual: "Authoritative Bash execution status." })
  hierarchy.registerResult({ type: "bash_wait", fields: ["condition", "state", "executions"], operations: ["query", "grep", "man"], manual: "Managed Bash wait result." })
  hierarchy.registerResult({ type: "bash_output_page", fields: ["executionId", "state", "chunks", "nextCursor", "capturedComplete"], operations: ["query", "grep", "man"], manual: "A byte-bounded Bash output page." })
  hierarchy.registerResult({ type: "bash_output_search", fields: ["executionId", "matches", "nextCursor", "matchCount"], operations: ["query", "grep", "man"], manual: "Search matches from retained Bash output." })
  hierarchy.registerResult({ type: "bash_sessions", fields: ["sessions"], operations: ["query", "grep", "man"], manual: "Persistent Bash sessions." })
  hierarchy.registerResult({ type: "bash_session", fields: ["sessionId", "state", "cwd"], operations: ["query", "grep", "man"], manual: "One persistent Bash session." })
  hierarchy.registerResult({ type: "hierarchical_discovery", fields: ["scope", "namespaces"], operations: ["grep", "man", "query"], manual: "Discovery result." })
  hierarchy.registerResult({ type: "hierarchical_manual", fields: ["found", "namespace", "method"], operations: ["query", "grep", "man"], manual: "Contract manual." })
}

export const bashTool = (options: BashToolManagedOptions): Tool => {
  registerBashHierarchy(options)

  const run = async (raw: ToolArguments, _context?: ToolContext): Promise<ToolResult> => {
    const expression = typeof raw.expression === "string"
      ? raw.expression
      : typeof raw.call === "string"
        ? raw.call
        : typeof raw.invocation === "string"
          ? raw.invocation
          : undefined
    if (expression) {
      const chain = moriartyHierarchy.parseChain(expression)
      if (!chain) return {
        failed: true,
        output: JSON.stringify({ ok: false, error: { code: "INVALID_INVOCATION", message: "Invalid Bash hierarchical invocation", recovery: "Use bash.run(), bash.status(), bash.wait(), bash.read(), bash.search(), bash.cancel(), bash.sessions(), bash.close(), or bash.man.", executed: false } }),
        summary: "bash · invalid invocation"
      }
      const delivered = await moriartyHierarchy.invokeChain(chain) as
        | { ok: true; resultType?: string; result?: unknown }
        | { ok: false; error: { code: string; message: string; recovery?: string; executed?: boolean } }
      if ("ok" in delivered && delivered.ok === false)
        return {
          failed: true,
          output: JSON.stringify(delivered),
          summary: `bash · ${delivered.error.code}`
        }
      return {
        output: JSON.stringify(delivered),
        summary: "bash · hierarchical invocation"
      }
    }

    const operation = typeof raw.operation === "string" ? raw.operation.trim() : undefined
    if (!operation)
      return {
        failed: true,
        output: JSON.stringify({ ok: false, error: { code: "MISSING_ARGUMENT", message: "Bash needs a hierarchical operation", recovery: "Use bash.run(), bash.status(), bash.wait(), bash.read(), bash.search(), bash.cancel(), bash.sessions(), bash.close(), or bash.man.", executed: false } }),
        summary: "bash · missing operation"
      }

    const args = { ...raw }
    delete args.expression
    delete args.call
    delete args.invocation
    delete args.operation
    const chain = moriartyHierarchy.parseChain(`bash.${operation}(${JSON.stringify(args)})`)
    if (!chain)
      return {
        failed: true,
        output: JSON.stringify({ ok: false, error: { code: "INVALID_INVOCATION", message: `Invalid Bash operation ${operation}`, recovery: "Use bash.query(), bash.grep(), or bash.man.", executed: false } }),
        summary: `bash · ${operation}`
      }
    const delivered = await moriartyHierarchy.invokeChain(chain) as
      | { ok: true; resultType?: string; result?: unknown }
      | { ok: false; error: { code: string; message: string; recovery?: string } }
    if ("ok" in delivered && delivered.ok === false)
      return {
        failed: true,
        output: JSON.stringify(delivered),
        summary: `bash · ${delivered.error.code}`
      }
    return {
      output: JSON.stringify(delivered),
      summary: `bash · ${operation}`
    }
  }

  return {
    name: "bash",
    description: "One hierarchical managed Bash authority for execution, status, waits, bounded retained-output retrieval, retained-output search, cancellation and persistent sessions.",
    guidance: "Use bash.run({\"command\":\"ls -l\",\"cwd\":\"/home/stark/source/moriarty-two\"}) for one command. Use bash.status(), bash.wait(), bash.read(), bash.search(), bash.cancel(), bash.sessions(), and bash.close(). Never use sleep, redirection, pipes or chained commands.",
    readOnly: false,
    parameters: [
      { name: "expression", description: "A hierarchical Bash invocation, for example bash.run(\"ls -l\", {\"cwd\":\"/home/stark/source/moriarty-two\"}).", optional: true, type: "string" },
      { name: "operation", description: "Structured compatibility operation: run, status, wait, read, search, cancel, sessions or close.", optional: true, type: "string" },
      { name: "command", description: "One Bash command with no redirection, pipe, sleep or chain.", optional: true, type: "string" },
      { name: "sessionId", description: "Existing persistent Bash session ID.", optional: true, type: "string" },
      { name: "cwd", description: "Authorized working directory for a new session.", optional: true, type: "string" },
      { name: "temporary", description: "Create an isolated temporary session.", optional: true, type: "boolean" },
      { name: "executionId", description: "Execution identity for status, wait, read, search or cancel.", optional: true, type: "string" },
      { name: "executionIds", description: "Execution identities for wait.", optional: true, type: "array" },
      { name: "cursor", description: "Independent stdout/stderr/terminal byte cursors.", optional: true, type: "object" },
      { name: "searchCursor", description: "Byte offset for the next bash.search match page.", optional: true, type: "integer" },
      { name: "byteLimit", description: "Maximum bytes returned by bash.read.", optional: true, type: "integer" },
      { name: "query", description: "Literal or regex text for bash.search.", optional: true, type: "string" },
      { name: "mode", description: "foreground/background or literal/regex.", optional: true, type: "string" },
      { name: "stream", description: "stdout, stderr or terminal.", optional: true, type: "string" },
      { name: "limit", description: "Maximum matches or bounded results.", optional: true, type: "integer" },
      { name: "action", description: "sessions list/create/close action.", optional: true, type: "string" }
    ],
    run
  }
}

