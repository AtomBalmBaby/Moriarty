import { useState } from "react"
import { useTranslation } from "react-i18next"

import { formatDuration } from "../common/time"
import type { ReasoningRoundView } from "../common/types"

import { useReasoningScroll } from "./hooks/useReasoningScroll"
import { CopyButton } from "./copy-button"
import type { ReasoningView } from "./reasoning-rounds"

import styles from "./styles/message.module.css"

/**
 * The reader's open or closed choice for each round, kept for the life of the
 * page. The live block and the saved reply are different components, so this is
 * what keeps a choice made while thinking through the hand-over.
 */
const choices = new Map<string, boolean>()
const CHOICE_LIMIT = 500

const rememberChoice = (id: string, open: boolean) => 
{
  if (choices.size >= CHOICE_LIMIT) choices.clear()
  choices.set(id, open)
}

interface ReasoningRoundProps {
  round: ReasoningRoundView
  active: boolean
  interrupted?: "paused" | "stopped"
}

export const ReasoningRound = ({ round, active, interrupted }: ReasoningRoundProps) => 
{
  const { t } = useTranslation()
  const [choice, setChoice] = useState<boolean | undefined>(() => choices.get(round.id))
  // Thinking stays open while it is arriving; the fold at the end is a layout change only.
  const open = choice ?? active
  const reasoningScroll = useReasoningScroll(round.text, open)

  const toggle = () => 
{
    rememberChoice(round.id, !open)
    setChoice(!open)
  }

  const label = active
    ? t("reasoning-thinking")
    : round.complete
      ? round.durationMs !== undefined
        ? t("reasoning-thought-for", { duration: formatDuration(round.durationMs) })
        : t("reasoning-thought")
      : interrupted === "paused"
        ? t("reasoning-paused")
        : t("reasoning-stopped")

  return (
    <div
      className={styles.thinkingSection}
      data-action-row="reasoning"
      data-reasoning-state={active ? "active" : round.complete ? "complete" : interrupted ?? "stopped"}
    >
      {!active && (
        <div
          className={styles.thinkingHeader}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={toggle}
          onKeyDown={(event) => 
{
            if (event.key === "Enter" || event.key === " ") 
{
              event.preventDefault()
              toggle()
            }
          }}
        >
          <span>{label}</span>
          <div className={styles.thinkingActions}>
            <CopyButton
              text={round.text}
              title={t("copy-code")}
              copiedTitle={t("copied-to-clipboard")}
              className={styles.reasoningCopy}
            />
            <span
              className={`codicon ${open ? "codicon-chevron-down" : "codicon-chevron-right"} ${styles.reasoningChevron}`}
              aria-hidden="true"
            />
          </div>
        </div>
      )}
      {open && (
        <div
          ref={reasoningScroll.ref}
          className={`${styles.thinkingContent} ${styles.reasoningText} ${styles.reasoningScroll} ${active ? styles.reasoningActiveBody : ""}`}
          style={{ maxHeight: `${reasoningScroll.maxHeight}px` }}
          onScroll={reasoningScroll.onScroll}
        >
          {round.text}
        </div>
      )}
    </div>
  )
}

interface ReasoningBlockProps {
  reasoning: ReasoningView
  /** How the reply was interrupted: an unfinished round reads paused or stopped. */
  interrupted?: "paused" | "stopped"
}

/** The provider's reasoning for a reply, one collapsible block per round. Nothing renders where there is none. */
const ReasoningBlock = ({ reasoning, interrupted }: ReasoningBlockProps) => 
{
  if (!reasoning.rounds.length) return null
  return (
    <>
      {reasoning.rounds.map((round) => (
        <ReasoningRound
          key={round.id}
          round={round}
          active={round.id === reasoning.activeId}
          interrupted={interrupted}
        />
      ))}
    </>
  )
}

export default ReasoningBlock
