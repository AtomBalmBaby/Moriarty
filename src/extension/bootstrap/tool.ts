/**
 * The public `bootstrap` tool: one hierarchical namespace on Moriarty's existing registry,
 * not a parallel dispatch mechanism. Conformance to the hierarchical design reference:
 * - The `bootstrap` namespace is registered on `moriartyHierarchy` with methods `install`,
 *   `enable`, `disable`, `reload`, `query` and the discovery methods `grep` and `man` —
 *   the same conventions the `git` and `browser` namespaces use.
 * - Calls are parsed with `moriartyHierarchy.parseChain` and dispatched with `invokeChain`.
 * - Every operation returns a registered result envelope (`resultType` + `result`).
 *
 * The tool exists only when `moriarty.bootstrap.enabled` is on; the host decides that and
 * never registers the namespace otherwise, so a disabled Bootstrap is absent from the
 * model-facing inventory, discovery results and generated instructions, and nothing
 * teaches the model about unavailable Bootstrap operations.
 *
 * Authorization: `install` and `reload` are mutations and go through the host's approval
 * wiring; without it they are refused, never run. `enable`, `disable` and `query` are
 * conversation bookkeeping and reads. Installation, continuation arming and reloading stay
 * separate operations: arming never reloads, and reloading works with nothing armed.
 */
import { logger } from "../../common/logger"
import { moriartyHierarchy } from "../hierarchical/registry"
import { registerUniversalParameterVocabulary } from "../hierarchical/vocabulary"
import type { ToolArguments, ToolErrorCode } from "../tools/arguments"
import type { Tool, ToolContext, ToolResult } from "../tools/workspace"
import { DEFAULT_CONTINUATION_MESSAGE, type BootstrapService } from "./service"

const jsonError = (code: string, message: string, recovery: string, hostCode: ToolErrorCode = "application_failed"): ToolResult => ({
  output: JSON.stringify({ ok: false, error: { code, message, recovery, executed: false } }),
  summary: `bootstrap · ${message}`,
  failed: true,
  error: { code: hostCode, message, executed: false, recovery }
})

const envelope = (result: unknown, resultType: string, summary: string): ToolResult => ({
  output: JSON.stringify({ ok: true, resultType, result }),
  summary
})

const firstText = (args: ToolArguments, names: string[]): string | undefined => {
  for (const name of names) {
    const value = args[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

export interface BootstrapToolOptions {
  /** The host's approval wiring for mutations; without it, mutations are refused. */
  approve?: (detail: string) => Promise<boolean>
  /** The conversation the calling reply belongs to; `enable` arms its continuation. */
  conversationId?: () => string | undefined
  /** The operation identity of the calling reply, retained with the pending record. */
  operationId?: () => string | undefined
  /** How long after the result the reload command runs, so the result is delivered first. */
  reloadDelayMs?: number
}

const refusalFor = (method: string, approve?: (detail: string) => Promise<boolean>): Promise<{ ok: false; error: { code: string; message: string; recovery: string } } | undefined> => {
  if (!approve)
    return Promise.resolve({
      ok: false,
      error: {
        code: "APPROVAL_REQUIRED",
        message: `bootstrap.${method} is a mutation and this host has no approval wiring for it`,
        recovery: "Bootstrap mutations require the host's approval wiring; reads need none."
      }
    })
  return approve(`bootstrap.${method}`).then((approved) =>
    approved
      ? undefined
      : {
          ok: false,
          error: {
            code: "APPROVAL_DENIED",
            message: `the user did not approve bootstrap.${method}`,
            recovery: "Retry, or run the operation manually in the editor."
          }
        }
  )
}

const registerBootstrapHierarchy = (service: BootstrapService, options: BootstrapToolOptions): void => {
  const vocabulary = moriartyHierarchy
  registerUniversalParameterVocabulary(vocabulary)
  // `message` is published as this method's applicable parameter; the central vocabulary
  // already holds a `message` concept for another domain, and a concept is never re-registered
  // with a different meaning here.
  vocabulary.registerNamespace({
    name: "bootstrap",
    purpose: "Extension lifecycle for this editor instance: install local VSIX packages, arm a one-shot continuation of the originating conversation across a reload, reload the window, and compare the running and installed Moriarty extension hashes.",
    manual: "Use bootstrap.install(), bootstrap.enable(), bootstrap.disable(), bootstrap.reload(), bootstrap.query(), and the discovery methods grep and man. Installation, arming and reloading are separate operations: arming never reloads, and reloading works with nothing armed.",
    methods: [
      { name: "install", purpose: "Install a local VSIX package through the host editor's native extension installer.", parameters: [{ name: "pathname", optional: false, type: "string" }], resultType: "bootstrap_install", manual: "bootstrap.install({\"pathname\":\"/home/user/moriarty-bootstrap.vsix\"}) installs any valid VSIX into this editor instance's extension environment, including a package with the same version number as an already installed extension. The installation targets the current instance's profile and extension-directory isolation. A mutation; requires approval. Installation and reload are separate operations." },
      { name: "enable", purpose: "Arm a persistent one-shot continuation of the originating conversation across the next editor reload.", parameters: [{ name: "message", optional: true, type: "string" }], resultType: "bootstrap_continuation", manual: "bootstrap.enable({\"message\":\"Continue runtime verification.\"}) persists the conversation and operation identity, the pending flag and the message in the instance's persistent storage, surviving host termination, reload and extension replacement. The message is optional; the default is \"We're back.\" Enabling does not itself initiate a reload." },
      { name: "disable", purpose: "Clear the pending one-shot continuation.", parameters: [], resultType: "bootstrap_continuation", manual: "bootstrap.disable() clears the pending flag independently of the setting that controls Bootstrap availability." },
      { name: "reload", purpose: "Invoke the host editor's native Developer: Reload Window operation.", parameters: [], resultType: "bootstrap_reload", manual: "bootstrap.reload() records this operation and schedules the reload after its result is delivered; the conversation stays available for continuation. It works whether or not a continuation is armed. A mutation; requires approval." },
      { name: "query", purpose: "Report the running and installed Moriarty extension hashes and the pending continuation.", parameters: [], resultType: "bootstrap_status", manual: "bootstrap.query() reports runningHash (computed at activation, unchanged until the extension activates again), installedHash (the extension the host currently installs, including a replacement in a different directory), matches, pending, and the pending message when present. A read; needs no approval." },
      { name: "grep", purpose: "Search bootstrap contracts.", parameters: [{ name: "pattern", optional: false, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_discovery", manual: "Searches names and manuals. bootstrap.grep(\"reload\")." },
      { name: "man", purpose: "Retrieve a bootstrap contract manual.", parameters: [{ name: "address", optional: true, type: "string", shorthandIndex: 0 }], resultType: "hierarchical_manual", manual: "Use bootstrap.man() or bootstrap.install.man()." }
    ]
  }, {
    install: async (args) => {
      const refusal = await refusalFor("install", options.approve)
      if (refusal) return refusal
      const result = await service.install(firstText(args, ["pathname", "path"]) ?? "")
      if (!result.ok) return { ok: false, error: result.error! }
      return { ok: true, resultType: "bootstrap_install", result: result.result! }
    },
    enable: async (args) => {
      const conversationId = options.conversationId?.()
      if (!conversationId)
        return { ok: false, error: { code: "NO_CONVERSATION", message: "bootstrap.enable needs an active conversation to arm", retryable: false } }
      const message = firstText(args, ["message"])
      const armed = await service.arm({ conversationId, operationId: options.operationId?.(), ...(message !== undefined ? { message } : {}) })
      return { ok: true, resultType: "bootstrap_continuation", result: { armed: true, conversationId, message: armed.message ?? DEFAULT_CONTINUATION_MESSAGE } }
    },
    disable: async () => {
      const { cleared } = await service.cancel()
      return { ok: true, resultType: "bootstrap_continuation", result: { armed: false, pending: false, cleared } }
    },
    reload: async () => {
      const refusal = await refusalFor("reload", options.approve)
      if (refusal) return refusal
      const pending = service.pending() !== undefined
      // The pending continuation state is already durable; the reload runs after this
      // result is delivered, so the operation and its outcome are recorded first.
      void service.reload(options.reloadDelayMs ?? 500).catch((error) => {
        logger.error(`[Bootstrap] reload invocation failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      return { ok: true, resultType: "bootstrap_reload", result: { reloadScheduled: true, pending } }
    },
    query: async () => ({ ok: true, resultType: "bootstrap_status", result: await service.status() }),
    grep: async (args) => moriartyHierarchy.grep("bootstrap", typeof args.pattern === "string" ? args.pattern : ""),
    man: async (args) => moriartyHierarchy.man(typeof args.address === "string" ? args.address : "bootstrap")
  })
  vocabulary.registerResult({ type: "bootstrap_install", fields: ["installed", "pathname"], operations: ["query", "grep", "man"], manual: "One installed VSIX package, named by the pathname installed." })
  vocabulary.registerResult({ type: "bootstrap_continuation", fields: ["armed", "conversationId", "message", "pending"], operations: ["query", "grep", "man"], manual: "The state of the armed one-shot continuation for this instance." })
  vocabulary.registerResult({ type: "bootstrap_reload", fields: ["reloadScheduled", "pending"], operations: ["query", "grep", "man"], manual: "The scheduled host reload, and whether a continuation was pending when it was scheduled." })
  vocabulary.registerResult({ type: "bootstrap_status", fields: ["runningHash", "installedHash", "matches", "pending", "message"], operations: ["query", "grep", "man"], manual: "The running and installed Moriarty extension hashes, whether they match, and the pending continuation state." })
  vocabulary.registerResult({ type: "hierarchical_discovery", fields: ["scope", "namespaces"], operations: ["grep", "man", "query"], manual: "Discovery result." })
  vocabulary.registerResult({ type: "hierarchical_manual", fields: ["found", "namespace", "method"], operations: ["query", "grep", "man"], manual: "Contract manual result." })
}

const READ_METHODS = new Set(["query", "grep", "man"])

export const bootstrapTool = (service: BootstrapService, options: BootstrapToolOptions = {}): Tool => {
  registerBootstrapHierarchy(service, options)

  const run = async (raw: ToolArguments, _context?: ToolContext): Promise<ToolResult> => {
    const expression = firstText(raw, ["expression", "call", "invocation"])
    if (expression) {
      const chain = moriartyHierarchy.parseChain(expression)
      if (!chain) return jsonError("INVALID_INVOCATION", "Invalid hierarchical invocation", "Use a registered dotted call such as bootstrap.query() or bootstrap.install({\"pathname\":\"…\"}).", "malformed_arguments")
      const result = await moriartyHierarchy.invokeChain(chain) as { ok?: boolean; resultType?: string; error?: { code?: string; message?: string }; result?: unknown }
      if (result?.ok === false) return jsonError(result.error?.code ?? "INVALID_INVOCATION", result.error?.message ?? "Hierarchical invocation failed", "Use bootstrap.query() or bootstrap.man() to inspect available contracts.")
      return envelope(result?.result ?? result, result?.resultType ?? "bootstrap_result", "bootstrap · hierarchical invocation")
    }

    const operation = firstText(raw, ["operation"])
    if (!operation) return jsonError("MISSING_ARGUMENT", "bootstrap needs an operation or hierarchical invocation", "Use bootstrap.install({\"pathname\":…}), bootstrap.enable(), bootstrap.disable(), bootstrap.reload(), bootstrap.query(), bootstrap.grep(), or bootstrap.man().", "missing_argument")

    if (operation === "grep" || operation === "man") {
      const result = operation === "grep" ? moriartyHierarchy.grep("bootstrap", firstText(raw, ["pattern"]) ?? "")
        : moriartyHierarchy.man(firstText(raw, ["address"]) ?? "bootstrap")
      return envelope(result.result, "hierarchical_discovery", `bootstrap · ${operation}`)
    }

    // Typed compatibility form: the registered method executes with its own applicable arguments.
    const typedArgs: Record<string, unknown> = {}
    if (operation === "install") typedArgs.pathname = firstText(raw, ["pathname", "path"]) ?? ""
    if (operation === "enable") {
      const message = firstText(raw, ["message"])
      if (message !== undefined) typedArgs.message = message
    }
    const handler = await moriartyHierarchy.invokeChain({ invocations: [{ expression: `bootstrap.${operation}()`, namespace: "bootstrap", method: operation, arguments: typedArgs }], composition: [] }) as { ok?: boolean; resultType?: string; error?: { code?: string; message?: string }; result?: unknown }
    if (handler?.ok === false) return jsonError(handler.error?.code ?? "INVALID_INVOCATION", handler.error?.message ?? "Bootstrap operation failed", "Use bootstrap.query() or bootstrap.man() to inspect available contracts.")
    return envelope(handler?.result ?? handler, handler?.resultType ?? "bootstrap_result", `bootstrap · ${operation}`)
  }

  return {
    name: "bootstrap",
    description: "Extension lifecycle for this editor instance: install local VSIX packages through the host's native installer, arm a persistent one-shot continuation of the originating conversation across the next window reload, invoke Developer: Reload Window, and compare the running and installed Moriarty extension hashes. Use bootstrap.install({\"pathname\":…}), bootstrap.enable({\"message\":…}), bootstrap.disable(), bootstrap.reload(), bootstrap.query(), or dotted hierarchical expressions. Use bootstrap.grep(), bootstrap.man() for discovery.",
    guidance: "Use bootstrap.query() to observe the running and installed hashes and the pending continuation. Install with bootstrap.install({\"pathname\":…}), then arm with bootstrap.enable({\"message\":…}) when a continuation is wanted, then bootstrap.reload(). Installation, arming and reloading are separate operations; arming never reloads. bootstrap.disable() clears a pending continuation. Install and reload are mutations requiring approval.",
    parameters: [
      { name: "expression", description: "A safe dotted hierarchical invocation, for example bootstrap.query() or bootstrap.install({\"pathname\":\"/home/user/moriarty-bootstrap.vsix\"}).", type: "string", optional: true },
      { name: "operation", description: "One of install, enable, disable, reload, query, grep, man.", type: "string", optional: true },
      { name: "pathname", description: "The pathname of the local .vsix package bootstrap.install installs.", type: "string", optional: true },
      { name: "message", description: "The continuation message bootstrap.enable arms; optional, the default is \"We're back.\".", type: "string", optional: true }
    ],
    schema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "A registered dotted invocation expression." },
        operation: { type: "string", description: "install | enable | disable | reload | query | grep | man" },
        pathname: { type: "string", description: "The pathname of the local .vsix package to install." },
        message: { type: "string", description: "The continuation message to arm; optional." }
      }
    },
    readOnly: false,
    readOnlyFor: (args) => {
      const operation = typeof args.operation === "string" ? args.operation : undefined
      return operation !== undefined ? READ_METHODS.has(operation) : false
    },
    ownContract: true,
    run
  }
}