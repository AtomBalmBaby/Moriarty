import assert from "node:assert/strict"
import { test } from "node:test"

import { reasoningScrollTarget } from "../../webview/reasoning-scroll"
import {
  anchorResponse,
  anchorRowTarget,
  BOTTOM_GUARD,
  conversationScrollTarget,
  followingViewport,
  followLatest,
  GROWTH_ROOM,
  isAtTail,
  lockedScrollTarget,
  lockedViewport,
  lockLatest,
  scrollAway,
  TAIL_THRESHOLD,
  unlockLatest
} from "../../webview/viewport-anchor"

test("a new response is anchored once, and only while the view follows it", () => 
{
  const first = anchorResponse(followingViewport, "op-1")
  assert.deepEqual(first, { following: true, anchoredKey: "op-1" })
  assert.equal(anchorResponse(first, "op-1"), first, "the same operation does not anchor again")
  assert.deepEqual(anchorResponse(first, "op-2"), { following: true, anchoredKey: "op-2" })
  const reading = scrollAway(followingViewport)
  assert.equal(anchorResponse(reading, "op-2"), reading, "a view that is reading history anchors nothing")
})

test("following is the reader's state: a manual scroll suspends it, coming back resumes it", () => 
{
  const anchored = anchorResponse(followingViewport, "op-1")
  const away = scrollAway(anchored)
  assert.equal(away.following, false)
  assert.equal(away.anchoredKey, "op-1", "which response was read is not forgotten by scrolling away")
  assert.equal(scrollAway(away), away, "reading further back changes nothing")

  const back = followLatest(away)
  assert.equal(back.following, true)
  assert.deepEqual(back, anchored, "coming back to the tail restores the same state")
  assert.equal(followLatest(followingViewport), followingViewport)
})

test("the reader at the tail is measured from the position, not from a flag", () => 
{
  assert.equal(isAtTail(980, 1000), true)
  assert.equal(isAtTail(900, 1000), false)
  assert.equal(isAtTail(0, 0), true, "nothing to scroll means the reader is at the tail")
  assert.equal(TAIL_THRESHOLD > BOTTOM_GUARD, true, "the tail is measured more widely than a single adjustment")
})

test("with room below the live status, the view holds and content grows downward", () => 
{
  const inside = {
    viewportTop: 0,
    viewportBottom: 600,
    subjectTop: 300,
    subjectBottom: 330,
    scrollPosition: 200,
    maxScrollPosition: 900
  }
  assert.equal(conversationScrollTarget(inside), 200, "content inside the viewport does not move the view")

  // Just approaching the bottom edge is not yet an occlusion.
  const approaching = { ...inside, subjectTop: 560, subjectBottom: 578 }
  assert.equal(conversationScrollTarget(approaching), 200, "the view does not chase every arriving token")
})

test("when the live status would leave the viewport, the view advances by the overflow plus room", () => 
{
  const geometry = {
    viewportTop: 0,
    viewportBottom: 600,
    subjectTop: 590,
    subjectBottom: 640,
    scrollPosition: 500,
    maxScrollPosition: 1200
  }
  const target = conversationScrollTarget(geometry)
  assert.equal(target, geometry.scrollPosition + (geometry.subjectBottom - geometry.viewportBottom) + BOTTOM_GUARD + GROWTH_ROOM)
  assert.ok(target > geometry.scrollPosition, "the advance is downward")

  // Room only exists where content can still be scrolled into view.
  const atTheEnd = { ...geometry, maxScrollPosition: 505 }
  assert.equal(conversationScrollTarget(atTheEnd), 505, "the advance cannot go past what is there to show")

  // A following view that cannot measure its subject reaches the end of what exists;
  // a view that is not following makes no decision at all, which the hook holds.
  const unmeasured = { ...geometry, subjectTop: undefined, subjectBottom: undefined }
  assert.equal(conversationScrollTarget(unmeasured), 1200, "a following view reaches the end it cannot measure")
  assert.equal(conversationScrollTarget({ ...unmeasured, maxScrollPosition: 480 }), 500,
    "there is nothing to reach when there is nothing past the view")
})

test("a single decision never reverses the direction it was made in", () => 
{
  const geometry = {
    viewportTop: 100,
    viewportBottom: 700,
    subjectTop: 640,
    subjectBottom: 680,
    scrollPosition: 400,
    maxScrollPosition: 1500
  }
  const target = conversationScrollTarget(geometry)
  assert.ok(target >= geometry.scrollPosition, "the view is not pulled back up for a token")
})

test("anchoring a response puts its top edge at the top edge, once", () => 
{
  const geometry = {
    viewportTop: 100,
    viewportBottom: 700,
    subjectTop: 260,
    subjectBottom: 320,
    scrollPosition: 260,
    maxScrollPosition: 1500
  }
  assert.equal(anchorRowTarget(geometry, 400), geometry.scrollPosition + 300)
  assert.equal(anchorRowTarget(geometry, 100), geometry.scrollPosition, "a row already at the top is left where it is")
  assert.equal(anchorRowTarget({ ...geometry, maxScrollPosition: 300 }, 400), 300, "anchoring does not read past what is there")
})

test("the panel follows only measured growth, and stays still below its height", () => 
{
  // Below the panel height there is nothing to follow: growth is room, not overflow.
  const growing = reasoningScrollTarget(0, 220, 200, 300, true)
  assert.equal(growing, 0, "content inside a panel that has not filled does not move inside it")

  // At its height, only the overflow is followed, by the amount it overflowed.
  const full = reasoningScrollTarget(120, 460, 440, 300, true)
  assert.equal(full, 140, "the newest line shows without dragging the lines above it")

  assert.equal(reasoningScrollTarget(140, 460, 460, 300, true), 140, "an unchanged panel does not move")
  assert.equal(reasoningScrollTarget(140, 420, 460, 300, true), 140, "a shrinking panel does not jump downward")
  assert.equal(reasoningScrollTarget(60, 500, 460, 300, false), 60, "a reader inside the panel keeps their place")
})

test("a reader's scroll inside the panel is read as theirs, not as the panel's", () => 
{
  const element = { scrollTop: 120, scrollHeight: 460, clientHeight: 300 }
  const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= 2
  assert.equal(atEnd, false, "reading inside the panel suspends its own following")

  const backToEnd = { ...element, scrollTop: 158 }
  assert.equal(backToEnd.scrollHeight - backToEnd.scrollTop - backToEnd.clientHeight <= 2, true)
})

test("temporary bottom locking has one locked state that manual and button scrolling can leave", () => 
{
  assert.deepEqual(lockLatest(followingViewport), lockedViewport)
  assert.equal(lockedScrollTarget({
    viewportTop: 100,
    viewportBottom: 600,
    scrollPosition: 220,
    maxScrollPosition: 900
  }), 900, "a locked transcript jumps directly to its bottom")
  assert.equal(unlockLatest(lockedViewport).locked, undefined)
  assert.equal(unlockLatest(lockedViewport).following, true)

  const manual = scrollAway(lockedViewport)
  assert.deepEqual(manual, { following: false })
  assert.equal(manual.locked, undefined)
})

test("locking preserves response anchoring while manual unlock removes the lock", () => 
{
  const anchored = anchorResponse(lockedViewport, "op-1")
  assert.deepEqual(anchored, { following: true, locked: true, anchoredKey: "op-1" })
  assert.equal(anchorResponse(anchored, "op-1"), anchored)
  assert.deepEqual(scrollAway(anchored), { following: false, anchoredKey: "op-1" })
})
