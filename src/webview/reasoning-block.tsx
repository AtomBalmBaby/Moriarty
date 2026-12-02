import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"

import { EVENT_NAME } from "../common/constants"
import { formatDuration } from "../common/time"
import type { ReasoningRoundView } from "../common/types"

import { useCollapseHeaderAnchor } from "./collapse-anchor"
import { CopyButton } from "./copy-button"
import { bridge, useServerEvent } from "./messaging"
import type { ReasoningView } from "./reasoning-rounds"

import styles from "./styles/message.module.css"

const DEFAULT_REASONING_MAX_HEIGHT = 300
const REASONING_MAX_HEIGHT_KEY = "reasoningMaxHeight"

export const useReasoningScroll = (text: string, open: boolean) => {
  const [maxHeight, setMaxHeight] = useState(DEFAULT_REASONING_MAX_HEIGHT)
  const ref = useRef<HTMLDivElement>(null)
  const followBottom = useRef(true)

  useEffect(() => {
    bridge
      .request(EVENT_NAME.twinnyGetConfigValue, { key: REASONING_MAX_HEIGHT_KEY })
      .then(({ value }) => {
        if (typeof value === "number" && Number.isFinite(value) && value >= 100) {
          setMaxHeight(Math.min(2000, Math.round(value)))
        }
      })
      .catch(() => undefined)
  }, [])

  useServerEvent(EVENT_NAME.twinnyConfigValueChanged, ({ key, value }) => {
    if (key === REASONING_MAX_HEIGHT_KEY && typeof value === "number" && Number.isFinite(value) && value >= 100) {
      setMaxHeight(Math.min(2000, Math.round(value)))
    }
  })

  useLayoutEffect(() => {
    if (open && followBottom.current && ref.current) {
      ref.current.scrollTop = ref.current.scrollHeight
    }
  }, [text, open, maxHeight])

  const onScroll = () => {
    const element = ref.current
    if (!element) return
    followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2
  }

  return { ref, maxHeight, onScroll }
}

/**
 * The reader's open or closed choice for each round, kept for the life of the
 * page. The live block and the saved reply are different components, so this
 * is what keeps a choice made while thinking through the hand-over.
 */
const choices = new Map<string, boolean>()
const CHOICE_LIMIT = 500

const rememberChoice = (id: string, open: boolean) => {
  if (choices.size >= CHOICE_LIMIT) choices.clear()
  choices.set(id, open)
}

interface ReasoningRoundProps {
  round: ReasoningRoundView
  active: boolean
  interrupted?: "paused" | "stopped"
}

export const ReasoningRound = ({ round, active, interrupted }: ReasoningRoundProps) => {
  const { t } = useTranslation()
  const [choice, setChoice] = useState<boolean | undefined>(() => choices.get(round.id))
  // Streaming opens the round; finishing collapses it unless the reader chose otherwise.
  const open = choice ?? active
  const headerRef = useRef<HTMLDivElement>(null)
  useCollapseHeaderAnchor(headerRef, open)
  const reasoningScroll = useReasoningScroll(round.text, open)

  const toggle = () => {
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
      <div
        ref={headerRef}
        className={styles.thinkingHeader}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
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
          <span className={`codicon ${open ? "codicon-chevron-down" : "codicon-chevron-right"} ${styles.reasoningChevron}`} aria-hidden="true" />
        </div>
      </div>
      {open && (
        <div
          ref={reasoningScroll.ref}
          className={`${styles.thinkingContent} ${styles.reasoningText} ${styles.reasoningScroll}`}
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

/** The provider's reasoning for a reply, one collapsible block per round. Nothing renders without rounds. */
const ReasoningBlock = ({ reasoning, interrupted }: ReasoningBlockProps) => {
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
