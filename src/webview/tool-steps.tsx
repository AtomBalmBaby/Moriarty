import React, { useState } from "react"
import { useTranslation } from "react-i18next"
import cx from "classnames"

import { EVENT_NAME } from "../common/constants"
import { toolActivityDescription } from "../common/tool-activity"
import { ToolStepView } from "../common/types"

import { CopyButton } from "./copy-button"
import { emit } from "./messaging"
import { Code, ToolOutput,toolStepCompleteCopyText } from "./tool-output"

import styles from "./styles/tool-steps.module.css"

const STATUS_ICON: Record<ToolStepView["status"], string> = {
  preparing: "codicon-tools",
  running: "codicon-loading codicon-modifier-spin",
  waiting: "codicon-terminal",
  done: "codicon-check",
  failed: "codicon-error",
  skipped: "codicon-circle-slash",
  stopped: "codicon-debug-stop"
}

const LIVE_LINES = 8

const lastLines = (text: string, count: number) => text.trimEnd().split("\n").slice(-count).join("\n")

/** `a \`b\` c` with the backticked parts set as code. */
const Summary = ({ text }: { text: string }) => (
  <>
    {text.split(/(`[^`]+`)/).map((part, i) =>
      part.startsWith("`") && part.endsWith("`") && part.length > 1 ? (
        <code key={i}>{part.slice(1, -1)}</code>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      )
    )}
  </>
)

/**
 * The user's answer to a step waiting on them: run it, run it and keep
 * that exact command to run unasked from then on, or skip it. The
 * composer's keys answer through this too.
 */
export const answerToolStep = (step: ToolStepView, how: "run" | "session" | "project" | "always" | "skip") =>
  emit(EVENT_NAME.moriartyToolApproval, {
    id: step.id,
    run: how !== "skip",
    ...(how === "always" && step.approval !== "change" && !step.noAlways ? { always: true } : {}),
    ...(how === "session" && step.approval === "change" ? { always: true } : {}),
    ...(how === "project" && step.approval === "change" ? { project: true } : {})
  })

const Step = ({ step }: { step: ToolStepView }) => 
{
  const { t } = useTranslation()
  const waiting = step.status === "waiting"
  const [open, setOpen] = useState(false)
  const inspectable = !!step.output || !!Object.keys(step.args ?? {}).length
  // A command's output shows as it prints, without a click, until it ends.
  const live = step.status === "running" && step.name === "run_command" && !!step.output?.trim()
  // A command that has had its turn can be copied, or put in the user's terminal to run again.
  const finishedCommand =
    step.name === "run_command" && step.status !== "running" && step.status !== "waiting" ? step.args?.command?.trim() : undefined
  const preparationText = step.preparation
      ? [
          toolActivityDescription(step.preparation.toolName, step.args, "preparation"),
          step.preparation.toolCallTokens !== undefined
            ? `${step.preparation.toolCallTokens.toLocaleString("en-US")} generated`
            : "",
          step.preparation.processingRate !== undefined
            ? `${step.preparation.processingRate.toFixed(1)} tok/s`
            : ""
        ].filter(Boolean).join(" · ")
      : ""
  return (
    <li
      className={cx(styles.step, styles[step.status], step.severity ? styles[step.severity] : undefined)}
      data-action-row="tool"
      data-tool-id={step.id}
      data-tool-status={step.status}
    >
      <div className={styles.head}>
        <button
          type="button"
          className={styles.row}
          onClick={() => setOpen((prev) => !prev)}
          disabled={!inspectable || waiting}
          aria-expanded={open}
        >
          <span className={styles.glyph} aria-hidden="true">
            <span
              className={cx(
                "codicon",
                step.severity === "warning"
                  ? "codicon-warning"
                  : step.severity === "error"
                    ? "codicon-error"
                    : waiting && step.approval === "change"
                      ? "codicon-question"
                      : STATUS_ICON[step.status]
              )}
            />
          </span>
          <span className={styles.summary} title={step.summary}>
            <Summary text={step.summary} />
          </span>
        </button>
        <div className={styles.headActions}>
          <CopyButton
            text={toolStepCompleteCopyText(step)}
            title={step.status === "failed" ? t("copy-code") : t("tool-copy-command")}
            copiedTitle={t("copied-to-clipboard")}
            className={styles.rowCopy}
          />
          {finishedCommand && (
            <button
              type="button"
              className={styles.stop}
              onClick={() => emit(EVENT_NAME.moriartyRunInTerminal, finishedCommand)}
              title={t("tool-command-to-terminal-title")}
              aria-label={t("tool-command-to-terminal")}
            >
              <span className="codicon codicon-terminal" aria-hidden="true" />
            </button>
          )}
          {step.stoppable && step.status === "running" && (
            <button
              type="button"
              className={styles.stop}
              onClick={() => emit(EVENT_NAME.moriartyToolStop, { id: step.id })}
              title={t("tool-stop-title")}
              aria-label={t("tool-stop")}
            >
              <span className="codicon codicon-debug-stop" aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          type="button"
          className={styles.chevronSlot}
          disabled={!inspectable || waiting}
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          title={open ? t("show-less") : t("show-more")}
          aria-label={open ? t("show-less") : t("show-more")}
        >
          {inspectable && !waiting && (
            <span
              className={cx("codicon", open ? "codicon-chevron-down" : "codicon-chevron-right", styles.chevron)}
              aria-hidden="true"
            />
          )}
        </button>
      </div>
      {waiting && (
        <div className={styles.approval}>
          <div className={styles.approvalLabel}>
            {t(step.approval === "change" ? "tool-change-waiting" : step.mcpTool ? "tool-mcp-waiting" : "tool-command-waiting")}
          </div>
          <div className={styles.command}>
            {step.approval === "change" || step.mcpTool ? (
              <div className={styles.expandedSection} data-action-row="tool-detail">
                <CopyButton text={step.command ?? ""} title={t("copy-code")} copiedTitle={t("copied-to-clipboard")} className={styles.expandedCopy} />
                <pre className={styles.output}>{step.command}</pre>
              </div>
            ) : (
              <Code code={step.command ?? ""} language="bash" />
            )}
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.run} onClick={() => answerToolStep(step, "run")}>
              <span className={cx("codicon", step.approval === "change" ? "codicon-check" : "codicon-play")} aria-hidden="true" />
              {t(step.approval === "change" ? "tool-allow-once" : "tool-run")}
            </button>
            {step.approval === "change" && (
              <>
                <button type="button" className={styles.skip} onClick={() => answerToolStep(step, "project")}>
                  {t("tool-allow-project")}
                </button>
              </>
            )}
            {step.approval !== "change" && !step.noAlways && (
              <button
                type="button"
                className={styles.skip}
                title={t(step.mcpTool ? "tool-always-run-mcp-title" : "tool-always-run-title", { tool: step.mcpTool })}
                onClick={() => answerToolStep(step, "always")}
              >
                {t("tool-always-run")}
              </button>
            )}
            <button type="button" className={styles.skip} onClick={() => answerToolStep(step, "skip")}>
              {t("tool-skip")}
            </button>
          </div>
          <div className={styles.keys}>
            {t(step.approval === "change" ? "tool-change-keys" : step.noAlways ? "tool-command-keys-ask" : "tool-command-keys")}
          </div>
        </div>
      )}
      {live && !open && (
        <div className={styles.expandedSection} data-action-row="tool-detail">
          <CopyButton text={step.output ?? ""} title={t("copy-code")} copiedTitle={t("copied-to-clipboard")} className={styles.expandedCopy} />
          <pre className={styles.live}>{lastLines(step.output!, LIVE_LINES)}</pre>
        </div>
      )}
      {open && !waiting && (
        <div className={styles.detail}>
          <CopyButton
            text={toolStepCompleteCopyText(step)}
            title={t("copy-code")}
            copiedTitle={t("copied-to-clipboard")}
            className={styles.detailCopy}
          />
          {preparationText && <div className={styles.note}>{preparationText}</div>}
          <ToolOutput step={step} />
        </div>
      )}
    </li>
  )
}

/** A message the user sent while the reply worked, where the model read it. */
const Said = ({ step }: { step: ToolStepView }) => 
{
  const { t } = useTranslation()
  return (
    <li className={styles.said} data-action-row="tool">
      <span className={styles.saidWho}>{t("tool-said")}</span>
      <span className={styles.saidText}>{step.summary}</span>
      <CopyButton
        text={step.summary}
        title={t("copy-code")}
        copiedTitle={t("copied-to-clipboard")}
        className={styles.saidCopy}
      />
    </li>
  )
}

/**
 * The tools the model used for a stretch of a reply, a line each. A
 * line opens to what the tool was given and what came back; a command
 * waiting for the user shows Run and Skip in place. What the user said
 * along the way sits among them, where the model read it.
 */
export const ToolSteps = ({ steps }: { steps?: ToolStepView[] }) => 
{
  if (!steps?.length) return null
  return (
    <ol className={styles.panel}>
      {steps.map((step) => (step.said ? <Said key={step.id} step={step} /> : <Step key={step.id} step={step} />))}
    </ol>
  )
}

export default ToolSteps
