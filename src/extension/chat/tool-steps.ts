/**
 * The tool steps of the reply being written, as the chat shows them: each
 * call appears when it starts, fills in when it finishes, and a command
 * waits in it for the user's Run or Skip. The webview gets the whole list
 * each time something changes and keeps it with the reply.
 */
import { toolActivityDescription } from "../../common/tool-activity"
import { ToolCallPreparationView, ToolStepView } from "../../common/types"
import { ToolStart, ToolStep } from "../tools/loop"

/**
 * Characters of a tool's output, and of each of its arguments, kept for
 * the user to read. The steps are saved with the conversation, so a
 * created file's whole content or a long diff is not kept in full; the
 * model's own copy is not cut here.
 */
/** The largest result the model is given back (see `planContext`), so a saved transcript keeps everything the model saw. */
const MAX_SHOWN_OUTPUT = 100_000
const MAX_SHOWN_ARG = 2000
/** What a running command has printed is shown as its tail, refreshed this often. */
const MAX_LIVE_OUTPUT = 2000
const LIVE_EVERY_MS = 250

const shown = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}\n… (${text.length - limit} more characters)` : text

const shownArgs = (args: Record<string, string>) =>
  Object.fromEntries(Object.entries(args).map(([name, value]) => [name, shown(value, MAX_SHOWN_ARG)]))

const omitted = (text: string, limit: number) => Math.max(0, text.length - limit)


export class ToolSteps {
  private _steps: ToolStepView[] = []
  private readonly _preparations = new Map<string, ToolCallPreparationView[]>()
  private readonly _waiting = new Map<string, (run: boolean) => void>()
  private readonly _skipped = new Set<string>()
  private readonly _stoppers = new Map<string, () => void>()
  private readonly _stopped = new Set<string>()
  private _live: { id: string; output: string } | undefined
  private _liveTimer: ReturnType<typeof setTimeout> | undefined
  private _lastSentSignature: string | undefined
  /** The reply was discarded: its late steps are not sent, until the next reply starts. */
  private _muted = false

  constructor(private readonly _emit: (steps: ToolStepView[]) => void) {}

  /** A new reply: forget the last one's steps and any command still waiting. */
  public reset() {
    this.cancelWaiting()
    this._muted = false
    this._steps = []
    this._preparations.clear()
    this._skipped.clear()
    this._stoppers.clear()
    this._stopped.clear()
    clearTimeout(this._liveTimer)
    this._liveTimer = undefined
    this._live = undefined
    this._lastSentSignature = undefined
  }

  public get steps(): ToolStepView[] {
    return this._steps
  }

  /** Real generation telemetry for a call, queued until that call starts execution. */
  public prepare(
    toolName: string | undefined,
    toolCallTokens?: number,
    processingRate?: number,
    argumentsText?: string,
    callId?: string
  ) {
    if (!toolName) return
    const preparation: ToolCallPreparationView = {
      toolName,
      ...(typeof toolCallTokens === "number" && Number.isFinite(toolCallTokens) && toolCallTokens >= 0
        ? { toolCallTokens }
        : {}),
      ...(typeof processingRate === "number" && Number.isFinite(processingRate) && processingRate > 0
        ? { processingRate }
        : {}),
      ...(argumentsText !== undefined ? { arguments: argumentsText } : {})
    }
    if (argumentsText === undefined && callId === undefined) {
      const queue = this._preparations.get(toolName) ?? []
      queue.push(preparation)
      this._preparations.set(toolName, queue)
    }
    if (argumentsText === undefined && callId === undefined) {
      const existing = [...this._steps].reverse().find((step) => step.status === "preparing" && step.name === toolName)
      if (existing) {
        this._steps = this._steps.map((step) => step.id === existing.id
          ? { ...step, preparation: { ...existing.preparation, ...preparation } }
          : step)
        this.send()
        return
      }
    }
    const sameName = [...this._steps].reverse().find((step) => step.status === "preparing" && step.name === toolName)
    const id = callId
      ? sameName?.id ?? `preparing:${callId}`
      : sameName?.id ?? `preparing:${toolName}:${this._steps.filter((step) => step.status === "preparing" && step.name === toolName).length}`
    const existing = this._steps.find((step) => step.id === id)
    const args: Record<string, string> = argumentsText !== undefined ? { arguments: argumentsText } : {}
    const summary = toolActivityDescription(toolName, args, "preparation")
    this._steps = existing
      ? this._steps.map((step) => step.id === id
          ? { ...step, preparation, args, summary, startedAtMs: step.startedAtMs ?? Date.now() }
          : step)
      : [...this._steps, {
          id,
          name: toolName,
          preparation,
          args,
          summary,
          status: "preparing",
          startedAtMs: Date.now()
        }]
    this.send()
  }

  public start(start: ToolStart) {
    const argsOmitted = Object.values(start.args).reduce((total, value) => total + omitted(value, MAX_SHOWN_ARG), 0)
    const matching = this._preparations.get(start.name)
    const livePreparation = [...this._steps].reverse().find((step) => step.status === "preparing" && step.name === start.name)
    const preparation = matching?.shift() ?? livePreparation?.preparation
    if (matching?.length) this._preparations.set(start.name, matching)
    else this._preparations.delete(start.name)
    if (livePreparation) this._steps = this._steps.filter((step) => step.id !== livePreparation.id)
    this._steps = [
      ...this._steps,
      {
        id: start.id,
        name: start.name,
        ...(preparation ? { preparation } : {}),
        args: shownArgs(start.args),
        summary: toolActivityDescription(start.name, shownArgs(start.args), "execution"),
        status: "running",
        startedAtMs: Date.now(),
        ...(argsOmitted ? { argsOmitted } : {})
      }
    ]
    this.send()
  }

  public finish(step: ToolStep) {
    const output = shown(step.output, MAX_SHOWN_OUTPUT)
    const outputOmitted = omitted(step.output, MAX_SHOWN_OUTPUT)
    this._stoppers.delete(step.id)
    const status = this._skipped.has(step.id)
      ? "skipped"
      : this._stopped.has(step.id)
        ? "stopped"
        : step.failed
          ? "failed"
          : "done"
    this.update(step.id, {
      summary: step.summary,
      output,
      integrity: step.integrity,
      observationId: step.observationId,
      severity: step.severity,
      outputOmitted: outputOmitted || undefined,
      status,
      endedAtMs: Date.now(),
      command: undefined,
      approval: undefined,
      noAlways: undefined,
      mcpTool: undefined,
      stoppable: undefined
    })
  }

  /**
   * An independent Feedback review of the active task, in the same timeline:
   * shown as running while it is evaluated, then as done or failed (rejected).
   * `output` is the whole verdict when `summary` had to be cut short.
   */
  public review(id: string, summary: string, status: "running" | "done" | "failed", output?: string) {
    const exists = this._steps.some((step) => step.id === id)
    const change = {
      summary,
      status,
      ...(status !== "running" ? { endedAtMs: Date.now() } : {}),
      ...(output ? { output } : {})
    }
    this._steps = exists
      ? this._steps.map((step) => (step.id === id ? { ...step, ...change } : step))
      : [...this._steps, { id, name: "feedback", args: {}, startedAtMs: Date.now(), ...(status !== "running" ? { endedAtMs: Date.now() } : {}), ...change }]
    this.send()
  }

  /** A message the user sent mid-reply, shown where the model read it. */
  public said(id: string, text: string) {
    this._steps = [...this._steps, { id: `said.${id}`, name: "said", summary: text, status: "done", said: true }]
    this.send()
  }

  /** How to stop the running step's command alone; its step gets a stop button. */
  public stoppable(stop: () => void) {
    const step = [...this._steps].reverse().find((s) => s.status === "running")
    if (!step) return
    this._stoppers.set(step.id, stop)
    this.update(step.id, { stoppable: true })
  }

  /**
   * The reply's steps were saved with it: the list starts again, so the
   * steps that follow (a Feedback review, the next turn) are not sent twice.
   */
  public handOff() {
    this._steps = []
    this._preparations.clear()
    this._skipped.clear()
    this._stoppers.clear()
    this._stopped.clear()
    clearTimeout(this._liveTimer)
    this._liveTimer = undefined
    this._live = undefined
  }

  /** The user's stop on a running step: that command ends, the reply goes on. */
  public stop(id: string) {
    const stop = this._stoppers.get(id)
    if (!stop) return
    this._stoppers.delete(id)
    this._stopped.add(id)
    this.update(id, { stoppable: undefined })
    stop()
  }

  /**
   * What the running step has printed so far (a command's output), sent
   * at most a few times a second; `finish` replaces it with the result.
   */
  public progress(output: string) {
    const step = [...this._steps].reverse().find((s) => s.status === "running")
    if (!step) return
    this._live = { id: step.id, output: output.slice(-MAX_LIVE_OUTPUT) }
    if (this._liveTimer) return
    this._liveTimer = setTimeout(() => {
      this._liveTimer = undefined
      const live = this._live
      if (!live || !this._steps.some((s) => s.id === live.id && s.status === "running")) return
      this.update(live.id, { output: live.output })
    }, LIVE_EVERY_MS)
  }

  /**
   * Hold the running step until the user answers in the chat: a command
   * to run, or a change to make that has no diff to review. Resolves
   * false if they skip it, stop the reply, or a new one starts.
   */
  public approve(
    detail: string,
    approval: "command" | "change" = "command",
    options: { always?: boolean; mcpTool?: string; operation?: "remove" | "move" | "rename" | "delete-recreate"; resource?: string } = {}
  ): Promise<boolean> {
    const step = [...this._steps].reverse().find((s) => s.status === "running")
    if (!step) return Promise.resolve(false)
    return new Promise((resolve) => {
      this._waiting.set(step.id, (run) => {
        if (!run) this._skipped.add(step.id)
        resolve(run)
      })
      this.update(step.id, {
        status: "waiting",
        command: detail,
        approval,
        approvalRequestId: step.id,
        ...(approval === "command" && options.always === false ? { noAlways: true } : {}),
        ...(options.mcpTool ? { mcpTool: options.mcpTool } : {}),
        ...(options.operation ? { operation: options.operation } : {}),
        ...(options.resource ? { resource: options.resource } : {})
      })
    })
  }

  /** The user's Run or Skip, from the webview. */
  public answer(id: string, run: boolean) {
    const resolve = this._waiting.get(id)
    if (!resolve) return
    this._waiting.delete(id)
    this.update(id, { status: "running", command: undefined, approval: undefined, noAlways: undefined, mcpTool: undefined })
    resolve(run)
  }

  /** Stopping the reply skips whatever is waiting. */
  public cancelWaiting() {
    for (const id of [...this._waiting.keys()]) this.answer(id, false)
  }

  /**
   * The reply is over. A step still running or waiting was cut off by a
   * stop or a failure, and says so rather than spinning for ever in the
   * saved conversation.
   */
  public settle() {
    this.cancelWaiting()
    if (!this._steps.some((step) => step.status === "running" || step.status === "waiting")) return
    this._steps = this._steps.map((step) =>
      step.status === "running" || step.status === "waiting"
        ? { ...step, status: "stopped" as const, endedAtMs: Date.now(), command: undefined, approval: undefined, stoppable: undefined }
        : step
    )
    this.send()
  }

  private update(id: string, change: Partial<ToolStepView>) {
    this._steps = this._steps.map((step) => (step.id === id ? { ...step, ...change } : step))
    this.send()
  }

  /**
   * The reply is being thrown away (the user left its conversation):
   * whatever waits is skipped, and nothing more is sent for it.
   */
  public discard() {
    this.cancelWaiting()
    this._muted = true
    this._steps = []
    this._preparations.clear()
    this._lastSentSignature = undefined
  }

  private send() {
    if (this._muted) return
    const signature = JSON.stringify(this._steps)
    if (this._lastSentSignature === signature) return
    this._lastSentSignature = signature
    this._emit(this._steps)
  }
}
