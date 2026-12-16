export interface HierarchicalExecutionActivity {
  command?: string
  state?: string
  exitCode?: number
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  waitResultState?: string
}

import type { ToolStepView } from "./types"

export interface ToolActivityDescription {
  preparation: string
  execution: string
}

const parseArgs = (args?: Record<string, string>): Record<string, unknown> => 
{
  if (!args) return {}
  const raw = args.arguments ?? args.raw
  if (raw) 
{
    try 
{
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    }
 catch 
{
      return args
    }
  }
  return args
}

const text = (args: Record<string, unknown>, names: readonly string[]): string | undefined => 
{
  for (const name of names) 
{
    const value = args[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

const filename = (args: Record<string, unknown>): string | undefined =>
  text(args, ["path", "filename", "file", "from", "to"])

const command = (args: Record<string, unknown>): string | undefined =>
  text(args, ["command", "commands"])

const target = (args: Record<string, unknown>): string | undefined =>
  text(args, ["pattern", "query", "target", "symbol", "repository", "session_id", "execution_id"])


const hierarchicalExpression = (args: Record<string, unknown>): string | undefined =>
  text(args, ["expression", "call", "invocation"])

const elapsedSeconds = (execution: HierarchicalExecutionActivity): number | undefined =>
  {
    if (typeof execution.durationMs === "number" && Number.isFinite(execution.durationMs))
      return Math.max(0, Math.floor(execution.durationMs / 1000))
    const started = execution.startedAt ? Date.parse(execution.startedAt) : Number.NaN
    if (!Number.isFinite(started)) return undefined
    const finished = execution.finishedAt ? Date.parse(execution.finishedAt) : Date.now()
    if (!Number.isFinite(finished)) return undefined
    return Math.max(0, Math.floor((finished - started) / 1000))
  }

const executionOutcome = (execution?: HierarchicalExecutionActivity): string | undefined =>
  {
    if (!execution) return undefined
    if (execution.waitResultState === "wait_timeout")
    {
      const elapsed = elapsedSeconds(execution)
      return elapsed === undefined ? "waiting" : `waiting (${elapsed}s)`
    }
    if (execution.state === "cancelled") return "cancelled"
    if (execution.state === "timed_out") return "timed out"
    if (execution.state === "failed_to_start") return "failed to start"
    if (execution.state === "lost") return "lost"
    if (execution.state === "unknown") return "unknown"
    if (execution.state === "running")
    {
      const elapsed = elapsedSeconds(execution)
      return elapsed === undefined ? "running" : `running (${elapsed}s)`
    }
    if (execution.state === "exited")
    {
      const elapsed = elapsedSeconds(execution)
      const exit = typeof execution.exitCode === "number" ? `exit ${execution.exitCode}` : "exited"
      return elapsed === undefined ? exit : `${exit} (${elapsed}s)`
    }
    return execution.state
  }

const parseHierarchicalArgs = (body: string): Record<string, unknown> =>
  {
    const trimmed = body.trim()
    if (trimmed)
    {
      try
      {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>
      }
      catch
      {
        // Fall through to shorthand and named-argument parsing.
      }
    }
    const extracted: Record<string, unknown> = {}
    for (const match of trimmed.matchAll(/(?:^|[,\s])([A-Za-z_$][\w$]*)\s*[:=]\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?|true|false|null)/g))
    {
      try
      {
        extracted[match[1]] = JSON.parse(match[2].replace(/^'|'$/g, "\""))
      }
      catch
      {
        extracted[match[1]] = match[2].replace(/^['"]|['"]$/g, "")
      }
    }
    const shorthand = trimmed.match(/^\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\s*$/)
    if (shorthand) extracted.value = shorthand[1] ?? shorthand[2]
    else if (/^-?(?:\d+(?:\.\d+)?)$/.test(trimmed)) extracted.value = Number(trimmed)
    return extracted
  }
export const hierarchicalToolActivity = (name: string, expression: string, execution?: HierarchicalExecutionActivity): string =>
  {
    const trimmed = expression.trim().replace(/;\s*$/, "")
    let callMatch: RegExpExecArray | null = null
    const callPattern = /([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\(/g
    let match: RegExpExecArray | null
    while ((match = callPattern.exec(trimmed)) !== null) callMatch = match
    if (!callMatch) return `Running ${name}`
    const address = callMatch[1]
    const parts = address.split(".")
    const namespace = parts[0] === "output" ? name : parts[0] || name
    const method = parts[parts.length - 1]
    const open = trimmed.indexOf("(", callMatch.index)
    let depth = 0
    let close = trimmed.length
    for (let index = open + 1; index < trimmed.length; index++)
    {
      if (trimmed[index] === "\\") index++
      else if (trimmed[index] === "\"")
      {
        while (++index < trimmed.length && trimmed[index] !== "\"") if (trimmed[index] === "\\") index++
      }
      else if (trimmed[index] === "'")
      {
        while (++index < trimmed.length && trimmed[index] !== "'") if (trimmed[index] === "\\") index++
      }
      else if (trimmed[index] === "(") depth++
      else if (trimmed[index] === ")")
      {
        if (depth === 0)
        {
          close = index
          break
        }
        depth--
      }
    }
    const args = parseHierarchicalArgs(trimmed.slice(open + 1, close).trim())
    let detail: string | undefined
    if (method === "run") detail = text(args, ["command", "value"])
    else if (method === "grep") detail = text(args, ["literal", "regex", "pattern", "value"])
    else if (method === "seek")
    {
      const offset = typeof args.offset === "number" ? String(args.offset) : text(args, ["offset", "value"])
      const origin = text(args, ["origin"])
      detail = offset && origin ? `${offset} bytes from ${origin}` : undefined
    }
    else if (method === "man") detail = name === "bash" ? "Bash instructions" : name === "git" ? "Git instructions" : text(args, ["address", "value"])
    else if (method === "merge") detail = text(args, ["branch", "target", "value"])
    else if (method === "open") detail = text(args, ["url", "value"])
    else if (method === "screenshot") detail = text(args, ["tabId", "tab_id", "value"])
    else if (method === "install") detail = text(args, ["pathname", "path", "value"])
    else if (method === "status" || method === "wait" || method === "close" || method === "cancel") detail = execution?.command || text(args, ["executionId", "execution_id", "sessionId", "session_id", "executionIds", "value"])
    let resolved = `${namespace}.${method}`
    if (["grep", "seek", "tell", "read"].includes(method) && trimmed.includes(".output.")) resolved = `${namespace}.output.${method}`
    if (trimmed.match(/\boutput\.grep\b/) && method === "grep") resolved = `${namespace}.output.grep`
    const outcome = executionOutcome(execution); return detail ? `${resolved} · ${detail}${outcome ? ` · ${outcome}` : ""}` : outcome ? `${resolved} · ${outcome}` : resolved
  }

const catalogue: Record<string, (args: Record<string, unknown>) => ToolActivityDescription> = {
  read_file: (args) => ({
    preparation: filename(args) ? `Preparing file read: ${filename(args)}` : "Preparing file read",
    execution: filename(args) ? `Reading ${filename(args)}` : "Reading file"
  }),
  edit_lines: (args) => ({
    preparation: filename(args) ? `Preparing edit to ${filename(args)}` : "Preparing edit",
    execution: filename(args) ? `Editing ${filename(args)}` : "Editing file"
  }),
  replace_text: (args) => ({
    preparation: filename(args) ? `Preparing replacement in ${filename(args)}` : "Preparing replacement",
    execution: filename(args) ? `Updating ${filename(args)}` : "Updating file"
  }),
  edit_file: (args) => ({
    preparation: filename(args) ? `Preparing edit to ${filename(args)}` : "Preparing edit",
    execution: filename(args) ? `Editing ${filename(args)}` : "Editing file"
  }),
  create_file: (args) => ({
    preparation: filename(args) ? `Preparing new file: ${filename(args)}` : "Preparing new file",
    execution: filename(args) ? `Creating ${filename(args)}` : "Creating file"
  }),
  run_command: (args) => ({
    preparation: command(args) ? `Preparing command: ${command(args)}` : "Preparing command",
    execution: command(args) ? `Running ${command(args)}` : "Running command"
  }),
  run_command_wait: () => ({
    preparation: "Preparing command wait",
    execution: "Waiting for command"
  }),
  run_command_read_output: () => ({
    preparation: "Preparing output retrieval",
    execution: "Reading command output"
  }),
  run_command_status: () => ({
    preparation: "Preparing command status",
    execution: "Checking command status"
  }),
  run_command_cancel: () => ({
    preparation: "Preparing command cancellation",
    execution: "Cancelling command"
  }),
  run_command_batch: (args) => ({
    preparation: "Preparing command batch",
    execution: command(args) ? `Running command batch: ${command(args)}` : "Running command batch"
  }),
  run_command_session: (args) => ({
    preparation: "Preparing shell session",
    execution: target(args) ? `Managing shell session ${target(args)}` : "Managing shell session"
  }),
  grep: (args) => ({
    preparation: target(args) ? `Preparing search: ${target(args)}` : "Preparing search",
    execution: target(args) ? `Searching workspace: ${target(args)}` : "Searching workspace"
  }),
  find_files: (args) => ({
    preparation: target(args) ? `Preparing file search: ${target(args)}` : "Preparing file search",
    execution: target(args) ? `Finding files: ${target(args)}` : "Finding files"
  }),
  search_code: (args) => ({
    preparation: target(args) ? `Preparing code search: ${target(args)}` : "Preparing code search",
    execution: target(args) ? `Searching code: ${target(args)}` : "Searching code"
  }),
  query_evidence: (args) => ({
    preparation: target(args) ? `Preparing evidence query: ${target(args)}` : "Preparing evidence query",
    execution: target(args) ? `Retrieving evidence: ${target(args)}` : "Retrieving evidence"
  }),
  resolve_current_evidence: (args) => ({
    preparation: target(args) ? `Preparing source resolution: ${target(args)}` : "Preparing source resolution",
    execution: target(args) ? `Resolving source: ${target(args)}` : "Resolving current source"
  }),
  twinny_todo_update: () => ({
    preparation: "Preparing task update",
    execution: "Updating tasks"
  }),
  twinny_todo_create: () => ({
    preparation: "Preparing task",
    execution: "Creating task"
  }),
  twinny_todo_list: () => ({
    preparation: "Preparing task list",
    execution: "Listing tasks"
  }),
  twinny_todo_get: () => ({
    preparation: "Preparing task lookup",
    execution: "Retrieving task"
  }),
  twinny_evidence_lookup: (args) => ({
    preparation: target(args) ? `Preparing evidence lookup: ${target(args)}` : "Preparing evidence lookup",
    execution: target(args) ? `Looking up evidence: ${target(args)}` : "Looking up evidence"
  }),
  twinny_todo_evidence: () => ({
    preparation: "Preparing task evidence",
    execution: "Recording task evidence"
  }),
  list_dir: (args) => ({
    preparation: filename(args) ? `Preparing directory listing: ${filename(args)}` : "Preparing directory listing",
    execution: filename(args) ? `Listing ${filename(args)}` : "Listing workspace"
  }),
  find_symbol: (args) => ({
    preparation: target(args) ? `Preparing symbol lookup: ${target(args)}` : "Preparing symbol lookup",
    execution: target(args) ? `Finding symbol ${target(args)}` : "Finding symbol"
  }),
  find_references: (args) => ({
    preparation: target(args) ? `Preparing reference search: ${target(args)}` : "Preparing reference search",
    execution: target(args) ? `Finding references to ${target(args)}` : "Finding references"
  }),
  go_to_definition: (args) => ({
    preparation: target(args) ? `Preparing definition lookup: ${target(args)}` : "Preparing definition lookup",
    execution: target(args) ? `Opening definition for ${target(args)}` : "Opening definition"
  }),
  diagnostics: (args) => ({
    preparation: filename(args) ? `Preparing diagnostics: ${filename(args)}` : "Preparing diagnostics",
    execution: filename(args) ? `Checking diagnostics in ${filename(args)}` : "Checking diagnostics"
  }),
  delete_file: (args) => ({
    preparation: filename(args) ? `Preparing file deletion: ${filename(args)}` : "Preparing file deletion",
    execution: filename(args) ? `Deleting ${filename(args)}` : "Deleting file"
  }),
  move_file: (args) => ({
    preparation: filename(args) ? `Preparing file move: ${filename(args)}` : "Preparing file move",
    execution: filename(args) ? `Moving ${filename(args)}` : "Moving file"
  }),
  search_workspace: (args) => ({
    preparation: target(args) ? `Preparing workspace search: ${target(args)}` : "Preparing workspace search",
    execution: target(args) ? `Searching workspace: ${target(args)}` : "Searching workspace"
  }),
  git: (args) => ({
    preparation: hierarchicalExpression(args) ? `Preparing ${hierarchicalToolActivity("git", hierarchicalExpression(args)!)} `.trim() : "Preparing Git operation",
    execution: hierarchicalExpression(args) ? hierarchicalToolActivity("git", hierarchicalExpression(args)!) : "Running Git operation"
  }),
  bash: (args) => ({
    preparation: hierarchicalExpression(args) ? `Preparing ${hierarchicalToolActivity("bash", hierarchicalExpression(args)!)} `.trim() : "Preparing Bash command",
    execution: hierarchicalExpression(args) ? hierarchicalToolActivity("bash", hierarchicalExpression(args)!) : "Running Bash"
  }),
  browser: (args) => ({
    preparation: hierarchicalExpression(args) ? `Preparing ${hierarchicalToolActivity("browser", hierarchicalExpression(args)!)} `.trim() : "Preparing browser operation",
    execution: hierarchicalExpression(args) ? hierarchicalToolActivity("browser", hierarchicalExpression(args)!) : "Running browser operation"
  }),
  bootstrap: (args) => ({
    preparation: hierarchicalExpression(args) ? `Preparing ${hierarchicalToolActivity("bootstrap", hierarchicalExpression(args)!)} `.trim() : "Preparing Bootstrap operation",
    execution: hierarchicalExpression(args) ? hierarchicalToolActivity("bootstrap", hierarchicalExpression(args)!) : "Running Bootstrap operation"
  })
}

export const toolActivityDescription = (
  name: string,
  args?: Record<string, string>,
  phase: "preparation" | "execution" = "execution"
): string => 
{
  const parsed = parseArgs(args)
  const described = catalogue[name]?.(parsed)
  if (described) return described[phase]
  if (name.includes("__")) 
{
    return phase === "preparation"
      ? `Preparing ${name.replace(/__/g, " ")}`
      : `Running ${name.replace(/__/g, " ")}`
  }
  return phase === "preparation"
    ? `Preparing ${name}`
    : `Running ${name}`
}

export const toolActivityFromStep = (
  step: ToolStepView,
  phase: "preparation" | "execution" = "execution"
): string =>
  toolActivityDescription(step.name, step.args, phase)
