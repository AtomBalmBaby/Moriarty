/**
 * The browser half of the scrolling check. It renders the production path -
 * Virtuoso, the production CSS modules, the live operation status, the panel hook
 * and the conversation view hook - then walks through the cases the requirements
 * name, sampling what was actually laid out each frame: where the view is, where
 * the live status is, which decision moved it, whether that decision took effect,
 * and whether a movement came from the authority or from a reader's own scroll.
 */
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { Virtuoso } from "react-virtuoso"

import "./browser-stub"

import { useReasoningScroll } from "../../webview/hooks/useReasoningScroll"
import { useViewportAnchor } from "../../webview/hooks/useViewportAnchor"
import { type ScrollDecision,scrollInstrumentation } from "../../webview/scroll-instrumentation"

import chatStyles from "../../webview/styles/chat.module.css"
import statusStyles from "../../webview/styles/live-operation-status.module.css"
import messageStyles from "../../webview/styles/message.module.css"
import typingStyles from "../../webview/styles/typing-indicator.module.css"

export interface FrameSample {
  frame: number
  scenario: string
  following: boolean
  scrollTop: number
  clientHeight: number
  scrollHeight: number
  statusTop: number
  statusBottom: number
  /** The reasoning section's top edge, which a fold must not move. */
  sectionTop: number
  panelScrollTop: number
  panelScrollHeight: number
  panelClientHeight: number
  /** A conversation decision the authority applied for this frame. */
  authorityMoved: boolean
  frameDecisions: number
  decisionOrigin?: string
  /** What the authority asked for, so the position read back can be compared with it. */
  decisionTarget?: number
  /** Whether the position written by the authority was still there when measured. */
  writeTookEffect: boolean
  /** The harness moved something as a reader's own scroll would, so the two can be told apart. */
  readerMoved: boolean
}

export interface RenderProbe {
  /** What Virtuoso hands the hook as the scroller: the window or an element. */
  scrollerKind: string
  viewportType: string
  overflowY: string
  /** Whether the surface the hook writes to is the element that actually scrolls. */
  hookWritesToTheScrollingElement: boolean
  scrollerScrollable: boolean
  documentScrollable: boolean
  /** Reading the position back after writing it, in the same frame. */
  writeReadBack: number
  maxScrollTop: number
}

export interface RenderReport {
  samples: FrameSample[]
  decisions: ScrollDecision[]
  signals: Array<{ frame: number; name: string }>
  probe: RenderProbe
}

declare global {
  interface Window {
    __reportReady: boolean
    __report: RenderReport
    __reportError?: string
  }
}

const VIEWPORT_HEIGHT = 420
const CONVERSATION_PATH = "conversation"

let snapshot = { historyRows: 3, panelText: "thinking line 1", text: "reply line 1", open: true }
let commit: (() => void) | null = null
let followingNow = false
let jumpToLatestNow: (() => void) | null = null
let applyHeightNow: (() => void) | null = null
let hookScroller: HTMLElement | Window | null = null

const samples: FrameSample[] = []
const signals: Array<{ frame: number; name: string }> = []
let frameNumber = 0
let decisionSeen = 0
let readerMoved = false

const PanelRow = () => 
{
  const panel = useReasoningScroll(snapshot.panelText, snapshot.open)
  return (
    <div className={messageStyles.thinkingSection} data-reasoning-section data-scenario-row="panel">
      {!snapshot.open && (
        <div className={messageStyles.thinkingHeader} role="button" tabIndex={0}>thinking</div>
      )}
      {snapshot.open && (
        <div
          ref={panel.ref}
          className={`${messageStyles.thinkingContent} ${messageStyles.reasoningScroll} ${messageStyles.reasoningText}`}
          style={{ maxHeight: "18px" }}
          onScroll={panel.onScroll}
          data-reasoning-state="active"
        >
          {snapshot.panelText}
        </div>
      )}
    </div>
  )
}

const TextRow = () => (
  <div className={`${messageStyles.message} ${messageStyles.row}`} data-scenario-row="text">
    <div className={`${messageStyles.messageContent} ${messageStyles.reasoningText}`}>{snapshot.text}</div>
  </div>
)

const StatusRow = () => (
  <div className={typingStyles.pending} data-scenario-row="status">
    <div className={statusStyles.statusWrap} role="status" data-live-operation-id="operation-1">
      <div className={statusStyles.status}>
        <span className={statusStyles.text}>thinking</span>
      </div>
    </div>
  </div>
)

const HistoryRow = ({ index }: { index: number }) => (
  <div className={`${messageStyles.message} ${messageStyles.row}`} style={{ height: ROW_HEIGHT }}>
    history line {index}
  </div>
)

const ROW_HEIGHT = 60

const Transcript = () => 
{
  const [, setVersion] = useState(0)
  commit = () => setVersion((version) => version + 1)
  const viewport = useViewportAnchor()
  followingNow = viewport.following
  jumpToLatestNow = viewport.jumpToLatest
  applyHeightNow = viewport.onTotalListHeightChanged

  return (
    <div className={chatStyles.transcript} style={{ height: VIEWPORT_HEIGHT }} data-scenario-viewport>
      <Virtuoso
        style={{ height: "100%", paddingBottom: "8px" }}
        data={Array.from({ length: snapshot.historyRows + 3 }, (_, index) => index)}
        defaultItemHeight={ROW_HEIGHT}
        itemContent={(index) => 
{
          if (index === snapshot.historyRows) return <PanelRow />
          if (index === snapshot.historyRows + 1) return <TextRow />
          if (index === snapshot.historyRows + 2) return <StatusRow />
          return <HistoryRow index={index} />
        }}
        scrollerRef={(element: HTMLElement | Window | null) => 
{
          scrollerKind = element === window ? "window" : element instanceof HTMLElement ? "element" : "none"
          hookScroller = element
          viewport.scrollerRef(element)
        }}
        totalListHeightChanged={() => 
{
          signals.push({ frame: frameNumber, name: "totalListHeightChanged" })
          viewport.onTotalListHeightChanged()
        }}
        rangeChanged={() => 
{
          signals.push({ frame: frameNumber, name: "rangeChanged" })
          viewport.onRangeChanged()
        }}
      />
    </div>
  )
}

let scrollerKind = "none"

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

const observe = async (scenario: string): Promise<void> => 
{
  await nextFrame()
  await nextFrame()
  await nextFrame()
  if (scenario === "overflow reaches the live status") 
{
    jumpToLatestNow?.()
    for (let frame = 0; frame < 6; frame++) await nextFrame()
  }
  const added = scrollInstrumentation.decisions.slice(decisionSeen)
  decisionSeen += added.length
  const conversationDecisions = added.filter((decision) => decision.path === CONVERSATION_PATH)

  const scroller = document.querySelector<HTMLElement>("[data-virtuoso-scroller]")
  const status = document.querySelector<HTMLElement>("[data-live-operation-id]")
  const section = document.querySelector<HTMLElement>("[data-reasoning-section]")
  const panel = document.querySelector<HTMLDivElement>("[data-reasoning-state='active']")

  samples.push({
    frame: ++frameNumber,
    scenario,
    following: followingNow,
    scrollTop: scroller?.scrollTop ?? -1,
    clientHeight: scroller?.clientHeight ?? -1,
    scrollHeight: scroller?.scrollHeight ?? -1,
    statusTop: status?.getBoundingClientRect().top ?? -1,
    statusBottom: status?.getBoundingClientRect().bottom ?? -1,
    sectionTop: section?.getBoundingClientRect().top ?? -1,
    panelScrollTop: panel?.scrollTop ?? -1,
    panelScrollHeight: panel?.scrollHeight ?? -1,
    panelClientHeight: panel?.clientHeight ?? -1,
    authorityMoved: conversationDecisions.some((decision) => decision.applied),
    frameDecisions: conversationDecisions.length,
    decisionOrigin: conversationDecisions[0]?.origin,
    decisionTarget: conversationDecisions[0]?.target,
    writeTookEffect: !scroller || !conversationDecisions.some((decision) => decision.applied)
      ? true
      : !readerMoved,
    readerMoved
  })
  readerMoved = false
}

const grow = async (scenario: string, text: string): Promise<void> => 
{
  snapshot = { ...snapshot, panelText: `${snapshot.panelText}${snapshot.panelText ? "\n" : ""}${text}` }
  if (scenario === "sustained streaming advances") 
{
    snapshot = { ...snapshot, text: `${snapshot.text}${snapshot.text ? "\n" : ""}${text}` }
    snapshot = { ...snapshot, historyRows: snapshot.historyRows + 1 }
  }
  commit?.()
  applyHeightNow?.()
  await observe(scenario)
}

const changeTo = async (scenario: string, patch: Partial<typeof snapshot>): Promise<void> => 
{
  snapshot = { ...snapshot, ...patch }
  commit?.()
  applyHeightNow?.()
  if (patch.historyRows !== undefined) jumpToLatestNow?.()
  await observe(scenario)
}

/** A reader's scroll is input first and movement second; the authority must read it that way. */
const readerScrollTo = async (scenario: string, position: number): Promise<void> => 
{
  const scroller = document.querySelector<HTMLElement>("[data-virtuoso-scroller]")
  if (!scroller) return
  readerMoved = true
  scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: position > scroller.scrollTop ? 120 : -120 }))
  scroller.scrollTop = position
  await observe(scenario)
}

const panelReaderScrollTo = async (scenario: string, position: number): Promise<void> => 
{
  const panel = document.querySelector<HTMLDivElement>("[data-reasoning-state='active']")
  if (!panel) return
  readerMoved = true
  panel.scrollTop = position
  await observe(scenario)
}

const run = async (): Promise<RenderReport> => 
{
  const root = createRoot(document.getElementById("root")!)
  scrollInstrumentation.enabled = true

  // Content that fits: nothing needs moving, so the view holds.
  root.render(<Transcript />)
  await observe("everything fits")
  for (let i = 0; i < 3; i++) await grow("growth inside the panel height", `thinking line ${i + 1}`)

  // Enough content to overflow the viewport: one decision, downward, reaching the live status.
  await changeTo("overflow reaches the live status", { historyRows: 20 })

  // Sustained streaming while overflowing: at most one decision per frame, never backward.
  for (let i = 0; i < 6; i++) await grow("sustained streaming advances", `stream line ${i}`)

  // A reader inside the panel keeps their place; the panel follows only its own growth.
  const overflowing = samples[samples.length - 1]
  await panelReaderScrollTo("panel reader keeps their place", Math.max(0, overflowing.panelScrollHeight - 40))
  for (let i = 0; i < 3; i++) await grow("panel reader keeps their place", `more line ${i}`)

  // Folding releases space without compensating for it.
  await changeTo("fold releases space", { open: false })

  // The reader goes back through history while thinking is still arriving.
  const beforeReading = samples[samples.length - 1]
  await readerScrollTo("reader scroll suspends following", Math.max(0, beforeReading.scrollTop - 200))
  for (let i = 0; i < 3; i++) await grow("reader scroll suspends following", `late line ${i}`)

  // Coming back to the tail resumes following.
  const scroller = document.querySelector<HTMLElement>("[data-virtuoso-scroller]")
  if (scroller) await readerScrollTo("return to the tail resumes", scroller.scrollHeight - scroller.clientHeight)

  jumpToLatestNow?.()
  await observe("jump through the authority")

  // A changed viewport has to be measured, not assumed.
  const transcript = document.querySelector<HTMLElement>("[data-scenario-viewport]")
  if (transcript) transcript.style.height = "240px"
  window.dispatchEvent(new Event("resize"))
  await observe("resize is measured")

  const queried = document.querySelector<HTMLElement>("[data-virtuoso-scroller]")
  const writtenTo = hookScroller instanceof HTMLElement ? hookScroller : (document.scrollingElement as HTMLElement | null)
  const maxScrollTop = writtenTo ? Math.max(0, writtenTo.scrollHeight - writtenTo.clientHeight) : -1
  if (writtenTo) 
{
    writtenTo.scrollTop = Math.min(140, maxScrollTop)
  }

  const probe: RenderProbe = {
    scrollerKind,
    viewportType: document.querySelector<HTMLElement>("[data-viewport-type]")?.dataset.viewportType ?? "none",
    overflowY: queried ? getComputedStyle(queried).overflowY : "none",
    hookWritesToTheScrollingElement: writtenTo === queried,
    scrollerScrollable: Boolean(queried && maxScrollTop > 0),
    documentScrollable: Boolean(document.scrollingElement && document.scrollingElement.scrollHeight > document.scrollingElement.clientHeight),
    writeReadBack: writtenTo ? writtenTo.scrollTop : -1,
    maxScrollTop
  }

  return { samples, decisions: scrollInstrumentation.decisions, signals, probe }
}

run().then((report) => 
{
  window.__report = report
  window.__reportReady = true
}).catch((error) => 
{
  window.__reportError = String(error instanceof Error ? error.stack ?? error.message : error)
  window.__reportReady = true
})
