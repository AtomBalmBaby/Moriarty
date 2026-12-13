import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { BOTTOM_GUARD } from "../../webview/viewport-anchor"
import type { FrameSample, RenderReport } from "../harness/conversation-render-harness"

/**
 * The check that reads rendered geometry over time instead of the shape of the
 * code. The production path is bundled as a browser runs it: Virtuoso, the
 * production CSS modules, the live operation status, the panel hook and the
 * scrolling authority. Each frame records where the view was, where the live
 * status was, which decision moved it, whether that decision took effect, and
 * whether a movement came from the authority or from a reader's own scroll.
 *
 * When no browser is available this says so rather than asserting anything: a
 * passing source test does not show how the view moves.
 */
const BROWSER = process.env.MORIARTY_BROWSER || "google-chrome"
const PORT = Number(process.env.MORIARTY_RENDER_PORT || 9443)

const browserAvailable = (): boolean => 
{
  try 
{
    execFileSync(BROWSER, ["--headless=new", "--disable-gpu", "--no-sandbox", "--dump-dom", "about:blank"],
      { timeout: 20000, stdio: "pipe" })
    return true
  }
 catch 
{
    return false
  }
}

const buildPage = (outDir: string): string => 
{
  execFileSync("npx", ["esbuild", "--bundle", "--format=iife", "--platform=browser",
    `--outfile=${path.join(outDir, "harness.js")}`,
    path.resolve(__dirname, "../../../src/test/harness/conversation-render-harness.tsx")],
    { stdio: "pipe", timeout: 90000 })

  const html = path.join(outDir, "page.html")
  fs.writeFileSync(html,
    "<!doctype html><html><head><meta charset=\"utf-8\"></head>" +
    "<body><div id=\"root\"></div><script src=\"harness.js\"></script></body></html>")
  return html
}

interface CdpResponse { id?: number; result?: { result?: { value?: unknown } } }

const openPage = async (pageUrl: string): Promise<{ webSocketDebuggerUrl: string }> => 
{
  for (let attempt = 0; attempt < 40; attempt++) 
{
    try 
{
      const response = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(pageUrl)}`, { method: "PUT" })
      return await response.json() as { webSocketDebuggerUrl: string }
    }
 catch 
{
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  throw new Error("the browser did not answer on the debugging port")
}

const readReport = async (pageUrl: string): Promise<RenderReport> => 
{
  const target = await openPage(pageUrl)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => 
{
    socket.addEventListener("open", () => resolve())
    socket.addEventListener("error", () => reject(new Error("could not reach the browser")))
  })

  let nextId = 0
  const waiting = new Map<number, (response: CdpResponse) => void>()
  socket.addEventListener("message", (event) => 
{
    const message = JSON.parse(String(event.data)) as CdpResponse
    if (message.id && waiting.has(message.id)) 
{
      waiting.get(message.id)!(message)
      waiting.delete(message.id)
    }
  })

  const call = (method: string, params: object) => new Promise<CdpResponse>((resolve) => 
{
    const id = ++nextId
    waiting.set(id, resolve)
    socket.send(JSON.stringify({ id, method, params }))
  })

  const evaluate = async (expression: string) => 
{
    const response = await call("Runtime.evaluate", { expression, returnByValue: true })
    return response.result?.result?.value
  }

  try 
{
    for (let attempt = 0; attempt < 60; attempt++) 
{
      if (await evaluate("window.__reportReady === true")) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const error = await evaluate("window.__reportError || ''")
    if (error) throw new Error(String(error))
    const report = await evaluate("window.__report")
    if (!report) throw new Error("the page reported nothing")
    return report as RenderReport
  }
 finally 
{
    socket.close()
  }
}

const byScenario = (report: RenderReport, scenario: string): FrameSample[] =>
  report.samples.filter((sample) => sample.scenario === scenario)

const applied = (samples: FrameSample[]): FrameSample[] => samples.filter((sample) => sample.authorityMoved)

const summary = (report: RenderReport): string =>
  report.samples.map((sample) => [String(sample.frame).padStart(3), sample.scenario.slice(0, 24).padEnd(25), "top=" + String(sample.scrollTop).padStart(4), "vh=" + String(sample.clientHeight).padStart(3), "sh=" + String(sample.scrollHeight).padStart(5), "statusBot=" + String(sample.statusBottom).padStart(3), "panelH=" + String(sample.panelClientHeight).padStart(3), sample.authorityMoved ? "MOVED" : "     ", sample.writeTookEffect ? "ok  " : "FAIL", (sample.decisionOrigin || "-").padEnd(21), sample.following ? "follow" : "reading"].join(" ")).join("\n")

test("the rendered view is moved by one authority, and only when it must", { skip: !browserAvailable() }, async () => 
{
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-render-"))
  const url = `file://${buildPage(outDir)}`
  const browser = spawn(BROWSER, ["--headless=new", "--disable-gpu", "--no-sandbox",
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(outDir, "profile")}`], { stdio: "pipe" })

  try 
{
    const report = await readReport(url)
    if (process.env.MORIARTY_RENDER_DEBUG) console.log(summary(report))
    if (process.env.MORIARTY_RENDER_DEBUG) console.log(JSON.stringify(report.decisions.map((d) => [d.path, d.origin, d.following, d.positionBefore, d.target, d.applied]), null, 1))

    assert.ok(report.samples.length >= 20, `${report.samples.length} frames is not enough to see how the view moves`)

    // The authority writes on the surface that actually scrolls, and its write lands.
    assert.ok(report.probe.scrollerScrollable, "nothing was ever scrollable, so no advancement can be observed")
    assert.ok(report.probe.hookWritesToTheScrollingElement,
      `the authority writes to a ${report.probe.scrollerKind} surface while the scrolling element is another`)
    assert.equal(report.probe.writeReadBack, Math.min(140, report.probe.maxScrollTop),
      `writing the position was undone by something else (read back ${report.probe.writeReadBack})`)

    // While everything fits inside the viewport, nothing moves.
    const fitting = [...byScenario(report, "everything fits"), ...byScenario(report, "growth inside the panel height")]
    assert.ok(fitting.length >= 4)
    assert.ok(fitting.every((sample) => !sample.authorityMoved), "the view moved while content still fit")

    // Overflow: one decision, downward, and it took effect.
    const reached = byScenario(report, "overflow reaches the live status")
    assert.ok(reached.length === 1 && reached[0].authorityMoved,
      `content overflowed without the view reaching the live status: ${JSON.stringify(reached[0])}`)
    assert.ok(reached[0].writeTookEffect, "the decision was written but something moved the view back")
    assert.ok(reached[0].statusBottom <= reached[0].clientHeight + BOTTOM_GUARD,
      "the live status was left beyond the existing bottom guard")

    // Sustained streaming: at most one decision per frame, never backward.
    const streaming = byScenario(report, "sustained streaming advances")
    assert.ok(streaming.length >= 3)
    assert.ok(applied(streaming).length >= 1, "streaming content never advanced the view")
    for (const sample of streaming) 
{
      assert.ok(sample.frameDecisions <= 1, `frame ${sample.frame} made ${sample.frameDecisions} decisions`)
      assert.ok(sample.writeTookEffect, `frame ${sample.frame}: the written position did not hold`)
    }
    const moving = applied(streaming)
    for (let i = 1; i < streaming.length; i++) 
{
      if (streaming[i].scrollTop < streaming[i - 1].scrollTop) 
{
        assert.ok(!applied([streaming[i]]).length, `frame ${streaming[i].frame} moved the view backward`)
      }
    }
    assert.ok(moving.every((sample) => sample.statusBottom <= sample.clientHeight + BOTTOM_GUARD),
      "the live status was pushed beyond the existing bottom guard while streaming")

    // A full panel follows its own growth; a reader inside it keeps their place.
    const panelReader = byScenario(report, "panel reader keeps their place")
    assert.ok(panelReader.length >= 2)
    assert.equal(panelReader[0].readerMoved, true)
    assert.ok(panelReader[0].panelScrollHeight > panelReader[0].panelClientHeight,
      "the panel never overflowed its height, so internal following cannot be observed")
    for (const sample of panelReader.slice(1)) 
{
      assert.equal(sample.panelScrollTop, panelReader[0].panelScrollTop,
        `frame ${sample.frame}: the panel moved past the reader's place`)
    }

    // Folding collapses into its header without compensating for the released space.
    const folded = byScenario(report, "fold releases space")
    assert.ok(folded.length === 1)
    assert.ok(!folded[0].authorityMoved, "the fold moved the view to make up for released space")

    // A reader's own scroll suspends following, and their place survives later growth.
    const reading = byScenario(report, "reader scroll suspends following")
    assert.ok(reading.length >= 2)
    assert.equal(reading[0].readerMoved, true)
    assert.equal(reading[0].following, false, "the reader's scroll was read as the authority's own movement")
    for (const sample of reading.slice(1)) 
{
      assert.equal(sample.following, false, "streaming resumed following while the reader was reading back")
      assert.ok(!sample.authorityMoved, `frame ${sample.frame} pulled the view back to the live status`)
      assert.equal(sample.scrollTop, reading[0].scrollTop, "the reader's place was not kept")
    }

    // Coming back to the tail resumes following; an explicit jump is measured as a jump.
    const returned = byScenario(report, "return to the tail resumes")
    assert.ok(returned.length === 1)
    assert.equal(returned[0].following, true, "coming back to the tail did not resume following")

    const jumped = report.decisions.filter((decision) => decision.origin === "jump-to-latest")
    assert.ok(jumped.length >= 1, "an explicit jump was never recorded")
    assert.ok(jumped.every((decision) => decision.target >= decision.positionBefore), "a jump moved the view backward")

    // A changed viewport is measured, not assumed.
    const resized = report.decisions.filter((decision) => decision.origin === "viewport-resize")
    assert.ok(resized.length >= 1, "the smaller viewport was never measured")
    assert.equal(resized[0].geometry.viewportBottom - resized[0].geometry.viewportTop, 240 + BOTTOM_GUARD,
      "the resize decision used the old viewport")

    // Every conversation decision came from the authority.
    for (const decision of report.decisions) 
{
      if (decision.path !== "conversation") continue
      assert.ok(["conversation-measurement", "operation-anchor", "jump-to-latest", "viewport-resize"].includes(decision.origin),
        `a conversation decision came from ${decision.origin}`)
    }

    // Over the whole run, no decision reversed direction on its own.
    const allApplied = report.decisions.filter((decision) => decision.path === "conversation" && decision.applied)
    assert.ok(allApplied.every((decision) => decision.target >= decision.positionBefore),
      "a decision moved the view backward")
  }
 finally 
{
    if (browser.pid) 
{
      await new Promise<void>((resolve) => 
{
        if (browser.exitCode !== null) 
{
          resolve()
          return
        }
        browser.once("exit", () => resolve())
        browser.kill("SIGTERM")
      })
    }
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
