/**
 * Stage 5's command policy: what a shell call may be, and what is worth telling the model about before it runs.
 *
 * Three things are kept apart, because the design keeps them apart:
 * - enforceable rules (scope, backgrounding, authorization) block or refuse;
 * - native-preference recommendations soft-refuse only when semantic equivalence is high confidence and
 *   the command is read-only;
 * - ambiguous shell programming is allowed, with guidance, never rewritten.
 *
 * Nothing here rewrites a command, executes a substitute, or claims that a refusal had any effect. The
 * original command text is what the caller keeps, and the policy decision itself becomes an observation
 * through the evidence adapter. Detection uses a small shell tokenizer rather than substring matching: a
 * pattern is only reported when the parsed structure says so.
 */
import { posix as pathPosix } from "node:path"

import type { CommandPolicyDecision, ExecutionId, ExecutionRequest, ManagedCommandConfig, ManagedCommandScope, NativeToolPreference } from "../../common/managed-command-contract"

/** What the policy recognized, as a name and what it was seen on. */
export interface PolicyPattern {
  id: string
  /** `refuse` is only applied at `enforce`; at `recommend` the same pattern is guidance. */
  action: "refuse" | "advise"
  detail: string
}

export interface PolicyOutcome extends CommandPolicyDecision {
  scope: ManagedCommandScope
  command: string
  /** How sure the policy is about the equivalence it claims. No claim is made at `none`. */
  confidence: "high" | "medium" | "none"
  patterns: PolicyPattern[]
  advisories: string[]
}

/** A simple command as the tokenizer read it: a program, its words, and what surrounded it. */
interface SimpleCommand {
  program: string
  words: string[]
  redirections: string[]
  background: boolean
}

interface ShellParse {
  commands: SimpleCommand[]
  pipeline: boolean
  chained: boolean
  /** Constructs the tokenizer cannot assign a single-command meaning to. */
  shellStructure: string[]
}

export interface PolicyPorts {
  config: ManagedCommandConfig
  /** The native tools this host actually exposes; a suggestion is only made for one that exists. */
  enabledTools: ReadonlySet<string>
  /** Roots the caller may read; outside them nothing is claimed, and nothing is refused on equivalence. */
  roots: string[]
  /** A prior execution whose output is already retained, when the same call is being repeated. */
  priorExecution?: (command: string) => ExecutionId | undefined
}

const READ_PROGRAMS = new Set(["cat", "sed", "head", "tail"])
const SEARCH_PROGRAMS = new Set(["grep", "rg"])
const UNMANAGED_BACKGROUND = new Set(["nohup", "disown"])
const FILTER_PROGRAMS = new Set(["awk", "perl", "jq", "tr", "sort", "uniq", "cut", "xargs"])

const effectivePolicyMode = (mode: NativeToolPreference): "off" | "recommend" | "enforce" => 
{
  if (mode === "disabled") return "off"
  if (mode === "advisory") return "recommend"
  if (mode === "strict") return "enforce"
  return mode
}

/** Splits on shell operators without pretending to be a full shell grammar. */
const tokenize = (command: string): { tokens: string[]; structure: string[] } => 
{
  const tokens: string[] = []
  const structure: string[] = []
  let index = 0
  while (index < command.length) 
{
    const char = command[index]
    if (/\s/.test(char)) 
{
 index += 1; continue 
}
    if (char === "\"" || char === "'") 
{
      let value = char
      index += 1
      while (index < command.length && command[index] !== char) 
{
 value += command[index]; index += 1 
}
      value += char
      index += 1
      tokens.push(value)
      continue
    }
    if (char === "(" || char === ")" || char === "`") 
{
 structure.push("subshell_or_grouping"); tokens.push(char); index += 1; continue 
}
    if (command.startsWith("$(", index)) 
{
 structure.push("command_substitution"); tokens.push("$("); index += 2; continue 
}
    if (command.startsWith("<(", index)) 
{
 structure.push("process_substitution"); tokens.push("<("); index += 2; continue 
}
    if (char === ";" || char === "\n") 
{
 tokens.push(";"); index += 1; continue 
}
    if (char === "&" && command[index + 1] === "&") 
{
 tokens.push("&&"); index += 2; continue 
}
    if (char === "|" && command[index + 1] === "|") 
{
 tokens.push("||"); index += 2; continue 
}
    if (char === "|") 
{
 structure.push("pipeline"); tokens.push("|"); index += 1; continue 
}
    // A redirection is one token: `2>&1` is not a background operator seen from the middle.
    if (char === ">" || char === "<" || (/\d/.test(char) && command[index + 1] === ">")) 
{
      let value = ""
      while (index < command.length && !/[\s;()|`]/.test(command[index])) 
{
 value += command[index]; index += 1 
}
      structure.push("redirection")
      tokens.push(value)
      continue
    }
    if (char === "&") 
{
 structure.push("background_operator"); tokens.push("&"); index += 1; continue 
}
    let value = ""
    while (index < command.length && !/[\s;&|<>()`]/.test(command[index])) 
{
 value += command[index]; index += 1 
}
    if (!value) 
{
 index += 1; continue 
}
      tokens.push(value)
  }
  return { tokens, structure }
}

const commandOf = (tokens: string[], background: boolean): SimpleCommand => 
{
  const program = (tokens[0] ?? "").replace(/^!/, "")
  const words: string[] = []
  const redirections: string[] = []
  for (const token of tokens.slice(1)) 
{
    if (/^(?:&|\d*)&?[<>]/.test(token) || /^[<>]/.test(token)) redirections.push(token)
    else words.push(token)
  }
  return { program, words, redirections, background }
}

export const parseSimpleCommands = (command: string): ShellParse => 
{
  const { tokens, structure } = tokenize(command)
  const commands: SimpleCommand[] = []
  let part: string[] = []
  let background = false
  for (const token of tokens) 
{
    if (token === ";" || token === "&&" || token === "||" || token === "|") 
{
      if (part.length > 0) commands.push(commandOf(part, background))
      part = []
      background = false
      continue
    }
    if (token === "&") 
{
 background = true; continue 
}
    part.push(token)
  }
  if (part.length > 0) commands.push(commandOf(part, background))
  return { commands, pipeline: structure.includes("pipeline"), chained: commands.length > 1, shellStructure: structure }
}


const resolvePath = (path: string, roots: string[]): string => 
{
  const clean = path.replace(/^['"]|['"]$/g, "")
  if (clean.startsWith("/")) return pathPosix.normalize(clean)
  // A relative path is only resolved when exactly one root could be meant.
  return roots.length === 1 ? pathPosix.normalize(`${roots[0]}/${clean}`) : clean
}

const insideRoots = (path: string, roots: string[]): boolean => 
{
  if (path.startsWith("~") || path.startsWith("$")) return false
  const clean = pathPosix.normalize(resolvePath(path, roots))
  return roots.some((root) => 
{
    const normalizedRoot = pathPosix.normalize(root)
    return clean === normalizedRoot || clean.startsWith(`${normalizedRoot.replace(/\/$/, "")}/`)
  })
}

/** A `sed -n 'a,bp' file` script that only prints a range: nothing else it can do. */
const printOnlyScript = (script: string): { startLine: number; endLine: number } | undefined => 
{
  const clean = script.replace(/^['"]|['"]$/g, "")
  const match = /^(\d+),(\d+)p$/.exec(clean)
  if (!match) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  return start <= end ? { startLine: start, endLine: end } : undefined
}

/** A reader that only trims output the host can bound itself. */
const isTruncatingReader = (command: SimpleCommand): boolean =>
  (command.program === "head" || command.program === "tail") && (command.words.length === 0 || command.words.every((word) => /^-\d+$/.test(word)))

export class CommandPolicy 
{
  private readonly ports: PolicyPorts

  constructor(ports: PolicyPorts) 
{
    this.ports = ports
  }

  /** The decision for one call. It never changes what will run; it only says whether to run it here. */
  async evaluate(request: ExecutionRequest): Promise<PolicyOutcome> 
{
    const mode = effectivePolicyMode(this.ports.config.nativeToolPreference)
    const parsed = parseSimpleCommands(request.command)
    const patterns: PolicyPattern[] = []
    const advisories: string[] = []

    for (const command of parsed.commands) 
{
      if (command.background || UNMANAGED_BACKGROUND.has(command.program)) 
{
        patterns.push({ id: "unmanaged_background", action: "refuse", detail: `${command.background ? "a trailing &" : command.program} detaches work from the managed session` })
        advisories.push("Use the managed background mode so the host can return an execution ID for poll, read and cancel.")
      }
      if (command.redirections.some((redirection) => redirection.includes("2>&1"))) 
{
        patterns.push({ id: "merged_streams", action: "advise", detail: "stdout and stderr are captured separately by the host" })
        advisories.push("Drop `2>&1`; the result reports stdout, stderr and the actual exit status on their own.")
      }
      if (command.program === "echo" && command.words.some((word) => word.includes("$?"))) 
{
        patterns.push({ id: "printed_exit_code", action: "advise", detail: "the exit code is a field of the result, not text in the output" })
        advisories.push("Drop `echo $?`; the host reports the exit code from the process event.")
      }
      if (command.program === "cd") 
{
        const target = command.words[0] ?? ""
        if (this.ports.roots.some((root) => target === root)) patterns.push({ id: "redundant_cd", action: "advise", detail: "the session already starts in that project root" })
        else if (!insideRoots(target, this.ports.roots)) patterns.push({ id: "cd_outside_roots", action: "refuse", detail: `the target ${target} is outside the roots this call may use` })
      }
      if (command.program === "sleep" && parsed.chained) 
{
        patterns.push({ id: "poll_by_sleeping", action: "advise", detail: "a sleep plus a read is polling work the host already tracks" })
        advisories.push("Poll or wait on the execution ID instead of re-running; retained output is read from evidence, not by running the command again.")
      }
      if (parsed.pipeline && (FILTER_PROGRAMS.has(command.program) || isTruncatingReader(command))) 
{
        patterns.push({ id: "pipeline_filter_or_truncation", action: "advise", detail: `${command.program} is filtering output the native evidence query can read instead` })
        advisories.push("Ask for a bounded result or read a range from evidence; the full output stays retained.")
      }
    }

    if (mode === "off") return { scope: request.scope, command: request.command, disposition: "allow", executed: false, confidence: "none", patterns: [], advisories }

    const equivalence = this.nativeEquivalence(parsed)
    if (equivalence) 
{
      patterns.push({ id: equivalence.id, action: "refuse", detail: equivalence.detail })
      if (mode === "enforce") 
{
        return {
          scope: request.scope, command: request.command,
          disposition: "soft_refuse", executed: false,
          confidence: "high", reason: `A native tool answers this equivalently: ${equivalence.tool} with ${JSON.stringify(equivalence.args)}. The command was not run and nothing was changed.`,
          suggestedTool: equivalence.tool, suggestedArgs: equivalence.args, patterns, advisories
        }
      }
      return {
        scope: request.scope, command: request.command,
        disposition: "allow", executed: false,
        confidence: "high", patterns, advisories: [...advisories, `Native tool ${equivalence.tool} with ${JSON.stringify(equivalence.args)} would answer this without a shell.`]
      }
    }

    if (mode === "enforce") 
{
      const refusing = patterns.filter((pattern) => pattern.action === "refuse")
      if (refusing.length > 0) 
{
        const background = refusing.find((pattern) => pattern.id === "unmanaged_background")
        return {
          scope: request.scope, command: request.command,
          disposition: "soft_refuse", executed: false, confidence: "medium",
          reason: `${refusing.map((pattern) => `${pattern.id}: ${pattern.detail}`).join("; ")}. Nothing ran and nothing changed.${background ? " Use the managed background mode, which returns an execution ID that can be polled, read and cancelled." : ""}`,
          ...(background ? { suggestedTool: "bash", suggestedArgs: { expression: `bash.run({"command":${JSON.stringify(request.command)},"mode":"background"})` } } : {}),
          patterns, advisories
        }
      }
    }

    if (parsed.commands.length > 0 && this.ports.priorExecution) 
{
      const prior = this.ports.priorExecution(request.command)
      if (prior) advisories.push(`This command already ran as execution ${prior}; its output is retained and can be read from evidence.`)
    }

    return { scope: request.scope, command: request.command, disposition: "allow", executed: false, confidence: parsed.shellStructure.length > 0 ? "medium" : "none", patterns, advisories }
  }

  /** High-confidence equivalence only: one read-only program, plain arguments, inside the caller's roots. */
  private nativeEquivalence(parsed: ShellParse): { id: string; tool: string; args: Record<string, unknown>; detail: string } | undefined 
{
    if (parsed.pipeline || parsed.chained || parsed.shellStructure.length > 0) return undefined
    const command = parsed.commands[0]
    if (!command || command.redirections.length > 0) return undefined

    if (SEARCH_PROGRAMS.has(command.program)) 
{
      if (!this.ports.enabledTools.has("grep")) return undefined
      const flags = command.words.filter((word) => word.startsWith("-"))
      const rest = command.words.filter((word) => !word.startsWith("-"))
      if (rest.length === 0) return undefined
      // A flag that changes what the shell sees, or a target outside the roots, is not equivalent.
      if (flags.some((flag) => flag.includes("stdin") || flag === "-")) return undefined
      const targets = rest.slice(1)
      if (targets.length !== 1 || !insideRoots(targets[0], this.ports.roots)) return undefined
      return { id: "native_search", tool: "grep", args: { pattern: rest[0], path: resolvePath(targets[0], this.ports.roots) }, detail: `${command.program} searching files the native search already covers` }
    }

    if (!READ_PROGRAMS.has(command.program) || !this.ports.enabledTools.has("read_file")) return undefined
    const values = command.words.filter((word) => !word.startsWith("-"))
    if (values.length === 0) return undefined
    // For sed the first value is the script and the last is the file; for the others every value is a path.
    const path = resolvePath(values[values.length - 1], this.ports.roots)
    if (!insideRoots(path, this.ports.roots)) return undefined
    if (command.program === "cat") 
{
      if (values.length !== 1) return undefined
      return { id: "native_read", tool: "read_file", args: { path }, detail: "cat reading a whole file the native reader already covers" }
    }
    if (command.program === "sed") 
{
      if (values.length !== 2) return undefined
      const range = printOnlyScript(values[0])
      if (!range) return undefined
      return { id: "native_read", tool: "read_file", args: { path, start_line: range.startLine, end_line: range.endLine }, detail: "sed printing a line range the native reader already covers" }
    }
    if (command.program === "head" || command.program === "tail") 
{
      if (values.length !== 1) return undefined
      const count = Number((command.words.find((word) => /^-\d+$/.test(word)) ?? "").replace(/[^0-9]/g, ""))
      if (!Number.isInteger(count) || count <= 0) return undefined
      const args: Record<string, unknown> = { path }
      if (command.program === "head") args.end_line = count
      else args.start_line = Math.max(1, count)
      return { id: "native_read", tool: "read_file", args, detail: `${command.program} reading the head of a file the native reader already covers` }
    }
    return undefined
  }

  /** The mode this policy is running under, kept for the record. */
  get mode(): NativeToolPreference 
{
    return this.ports.config.nativeToolPreference
  }
}
