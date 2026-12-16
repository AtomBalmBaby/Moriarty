import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"

import { ASSISTANT, EVENT_NAME } from "../common/constants"
import { buildChatRows } from "../common/reply-parts"
import type { ChatCompletionMessage, InferenceProgressView, ToolStepView } from "../common/types"

import { useConversationHistory } from "./hooks/useConversationHistory"
import { useReasoningRounds } from "./hooks/useReasoningRounds"
import { useToolSteps } from "./hooks/useToolSteps"
import MessageItem from "./message-item"
import { emit, useServerEvent } from "./messaging"
import {
  classicFollowLatest,
  classicManualScrollAway,
  classicReturnToLatest,
  classicScrollTarget,
  followingClassicViewport,
  type ClassicViewportState
} from "./classic-viewport"

import styles from "./styles/classic.module.css"

interface ClassicChatProps {
  fullScreen?: boolean
  active?: boolean
  onFallback?: () => void
}

export const ClassicChat = ({ fullScreen, active = true, onFallback }: ClassicChatProps) => {
  void active
  const scrollerRef = useRef<HTMLDivElement>(null)
  const viewportRef = useRef<ClassicViewportState>(followingClassicViewport)
  const frameRef = useRef<number | null>(null)
  const [draft, setDraft] = useState("")
  const [messages, setMessages] = useState<ChatCompletionMessage[]>([])
  const [completion, setCompletion] = useState<ChatCompletionMessage | null>()
  const completionRef = useRef<ChatCompletionMessage | null>()
  const [loading, setLoading] = useState(false)
  const [inferenceProgress, setInferenceProgress] = useState<InferenceProgressView>()
  const [following, setFollowing] = useState(true)
  const { conversation, conversationLoaded, setActiveConversation, saveLastConversation } = useConversationHistory()
  const replyText = () => String(completionRef.current?.content ?? "")
  const reasoningRounds = useReasoningRounds(replyText)
  const toolSteps = useToolSteps(replyText)
  // The live reply body, accumulated from what the host states: deltas append,
  // snapshots replace. The event's stated semantics decide, never a guess.
  const liveBodyRef = useRef<{ operationId?: string; content: string }>({ content: "" })

  useEffect(() => {
    if (!conversationLoaded) return
    setMessages(conversation?.messages ?? [])
  }, [conversationLoaded, conversation?.id])
  useServerEvent(EVENT_NAME.moriartyAddMessage, (incoming: ChatCompletionMessage | undefined) => {
    if (!incoming) return
    setMessages((previous) => {
      const existing = incoming.id ? previous.findIndex((message) => message.id === incoming.id) : -1
      const next = existing >= 0
        ? previous.map((message, index) => index === existing ? incoming : message)
        : [...previous, incoming]
      saveLastConversation({ ...conversation, id: conversation?.id ?? "classic", title: conversation?.title ?? "Chat", messages: next })
      return next
    })
    if (incoming.role === ASSISTANT) {
      toolSteps.take()
      reasoningRounds.take(incoming.meta?.stopped !== true)
    }
    liveBodyRef.current = { content: "" }
    setCompletion(null)
  })

  useServerEvent(EVENT_NAME.moriartyOnCompletion, (incoming) => {
    // The event states what its content is: deltas append to the body in
    // progress, snapshots replace it. Nothing is inferred here.
    const visible = typeof incoming?.content === "string" ? incoming.content : ""
    const body = liveBodyRef.current
    if (incoming?.streamSemantics === "delta" && incoming?.operationId === body.operationId) {
      body.content += visible
    } else {
      body.content = visible
      body.operationId = incoming?.operationId
    }
    const accumulated: ChatCompletionMessage = { role: ASSISTANT, content: body.content, operationId: body.operationId }
    completionRef.current = accumulated
    setCompletion(accumulated)
  })

  useServerEvent(EVENT_NAME.moriartyOnLoading, () => setLoading(true))
  useServerEvent(EVENT_NAME.moriartyInferenceProgress, (update) => {
    if (update?.progress) setInferenceProgress(update.progress)
  })
  useServerEvent(EVENT_NAME.moriartyStopGeneration, () => {
    setLoading(false)
    setInferenceProgress(undefined)
  })
  useServerEvent(EVENT_NAME.moriartyNewConversation, () => {
    setMessages([])
    liveBodyRef.current = { content: "" }
    setCompletion(null)
    setDraft("")
    setLoading(false)
  })

  const commitViewport = useCallback((state: ClassicViewportState) => {
    viewportRef.current = state
    setFollowing(state.following)
  }, [])

  const applyFollowing = useCallback(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    const subject = scroller.querySelector("[data-live-operation-id]")
    const measured = subject?.getBoundingClientRect()
    const viewport = scroller.getBoundingClientRect()
    const geometry = {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      subjectBottom: measured ? measured.bottom - viewport.top + scroller.scrollTop : undefined
    }
    scroller.scrollTop = classicScrollTarget(geometry, viewportRef.current)
  }, [])

  const requestFollowing = useCallback(() => {
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      applyFollowing()
    })
  }, [applyFollowing])

  useLayoutEffect(() => {
    requestFollowing()
  }, [messages, completion, loading, inferenceProgress, toolSteps.steps, reasoningRounds.rounds, requestFollowing])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!scroller) return
    scroller.style.overflowAnchor = "none"
    const onScroll = () => {
      const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      if (max - scroller.scrollTop <= 40) commitViewport(classicFollowLatest())
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) commitViewport(classicManualScrollAway())
    }
    scroller.addEventListener("scroll", onScroll)
    scroller.addEventListener("wheel", onWheel, { passive: true })
    return () => {
      scroller.removeEventListener("scroll", onScroll)
      scroller.removeEventListener("wheel", onWheel)
    }
  }, [commitViewport])

  const send = useCallback(() => {
    const text = draft.trim()
    if (!text || loading) return
    const message: ChatCompletionMessage = { role: "user", content: text, contentFormat: "markdown" }
    setMessages((previous) => [...previous, message])
    setDraft("")
    emit(EVENT_NAME.moriartyChatMessage, { messages: [...messages, message], mentions: [], conversationId: conversation?.id })
  }, [draft, loading, messages, conversation?.id])

  const rows = useMemo(() => buildChatRows({
    messages,
    completion,
    reasoning: { rounds: reasoningRounds.rounds, activeId: undefined },
    steps: toolSteps.steps,
    pending: loading && !completion
  }).rows, [messages, completion, reasoningRounds.rounds, toolSteps.steps, loading])

  return (
    <div className={styles.container} data-classic-interface="true" data-full-screen={fullScreen ? "true" : "false"}>
      <div className={styles.toolbar}>
        <span>Classic</span>
        {onFallback && <button type="button" onClick={onFallback}>Production Chat</button>}
        {following ? null : <button type="button" onClick={() => { commitViewport(classicReturnToLatest()); requestFollowing() }}>Return to latest</button>}
      </div>
      <div ref={scrollerRef} className={styles.viewport} role="log" aria-live="polite">
        {rows.map((row) => (
          <MessageItem
            key={row.key}
            row={row}
            messages={messages}
            completion={completion}
            steps={toolSteps.steps}
            isLoading={loading}
            handleDeleteMessage={() => undefined}
            handleEditMessage={() => undefined}
            handleRegenerateMessage={() => undefined}
          />
        ))}
      </div>
      <div className={styles.composer}>
        <textarea
          aria-label="Chat message"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault()
              send()
            }
          }}
          placeholder="Message Moriarty"
        />
        <button type="button" onClick={send} disabled={!draft.trim() || loading}>Send</button>
        {loading && <button type="button" onClick={() => emit(EVENT_NAME.moriartyStopGeneration, {})}>Stop</button>}
      </div>
    </div>
  )
}
