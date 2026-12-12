/**
 * The bounded runtime capability probe for the native integrated browser.
 *
 * Installed as a scratch extension into a disposable extensions dir alongside a
 * disposable user-data dir; it never touches the user's profile. It probes the two
 * host surfaces (the proposed `browser` API and the native LM browser tools) against a
 * harmless local test page, records JSON results, and quits the editor.
 *
 * No consent mechanism is bypassed: LM tool invocations without a tool invocation token
 * surface the host's own consent behavior, which is recorded as an observation, not worked
 * around. The CDP capture path needs no consent and is the deterministic byte evidence.
 */
const vscode = require("vscode")
const fs = require("fs")
const path = require("path")

const OUT = process.env.PROBE_OUT || path.join(process.env.TMPDIR || "/tmp", "native-browser-probe-results.json")
const TEST_URL = "data:text/html,%3C!doctype%20html%3E%3Ctitle%3Eprobe%3C/title%3E%3Cbody%3Enative%20browser%20probe%3C/body%3E"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const results = {
  product: null,
  version: vscode.version,
  proposedApi: { present: false, browserTabs: false, openBrowserTab: false },
  lm: { toolIds: [], invokeAvailable: false },
  operations: {},
  consent: {},
  errors: [],
  finished: false
}

const record = (name, value) => { results.operations[name] = value }

const withTimeout = async (promise, ms, label) => {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms) })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function waitFor(predicate, ms, label) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (predicate()) return true
    await sleep(250)
  }
  return false
}

async function cdpCall(session, id, method, params, timeoutMs) {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { subscription.dispose(); reject(new Error(`${method} timed out`)) }, timeoutMs)
    const subscription = session.onDidReceiveMessage((message) => {
      if (!message || typeof message !== "object" || message.id !== id) return
      clearTimeout(timer)
      subscription.dispose()
      resolve(message)
    })
    session.sendMessage({ id, method, params }).catch((error) => { clearTimeout(timer); subscription.dispose(); reject(error) })
  })
}

async function activate() {
  const win = vscode.window
  results.product = vscode.version
  const proposed = Array.isArray(win.browserTabs) && typeof win.openBrowserTab === "function"
  results.proposedApi = {
    present: proposed,
    browserTabs: Array.isArray(win.browserTabs),
    openBrowserTab: typeof win.openBrowserTab === "function"
  }
  const lmTools = Array.isArray(vscode.lm.tools) ? vscode.lm.tools.map((tool) => tool.name).filter(Boolean) : []
  results.lm = { toolIds: lmTools, invokeAvailable: typeof vscode.lm.invokeTool === "function" }

  if (!proposed) {
    results.errors.push("proposed browser API absent; LM-only path recorded")
  } else {
    // 1. Discovery of a tab opened before the adapter-style operations begin.
    //    Simulate the user opening it with the workbench command; record the actual
    //    argument contract outcome.
    let manualOpened = false
    try {
      await vscode.commands.executeCommand("workbench.action.browser.open", TEST_URL)
      manualOpened = await waitFor(() => win.browserTabs.some((tab) => tab.url === TEST_URL), 8000, "manual open")
      record("manualOpen", { viaCommand: true, discovered: manualOpened })
    } catch (error) {
      record("manualOpen", { viaCommand: false, error: String(error instanceof Error ? error.message : error) })
    }

    // 2. Open a tab via the proposed API; duplicate URL must not replace the existing tab.
    try {
      const before = win.browserTabs.length
      const tab = await withTimeout(win.openBrowserTab(TEST_URL, { preserveFocus: true }), 10000, "openBrowserTab")
      record("open", {
        returnedHandle: !!tab,
        newHandle: before >= 0 ? win.browserTabs.length > before || win.browserTabs.some((entry) => entry === tab) : false,
        tabsAfter: win.browserTabs.length
      })
      const duplicates = win.browserTabs.filter((entry) => entry.url === TEST_URL).length
      record("duplicateUrl", { tabsWithSameUrl: duplicates, replacedExisting: duplicates < 2 })

      // 3. Refresh via CDP Page.reload on the specific handle.
      try {
        const session = await tab.startCDPSession()
        if (session) {
          const response = await withTimeout(cdpCall(session, 1, "Page.reload", {}, 8000), 9000, "Page.reload")
          record("refresh", { responded: !!response && response.id === 1, identityStable: win.browserTabs.includes(tab) })
          // 4. Screenshot via CDP Page.captureScreenshot: real bytes, no consent.
          const shot = await withTimeout(cdpCall(session, 2, "Page.captureScreenshot", { format: "png" }), 15000, "Page.captureScreenshot")
          const data = shot && typeof shot === "object" && shot.result && typeof shot.result.data === "string" ? shot.result.data : null
          record("screenshotCdp", { bytes: data ? Buffer.from(data, "base64").length : 0, hasBytes: !!data })
          await session.close().catch(() => undefined)
        } else {
          record("refresh", { sessionAvailable: false })
        }
      } catch (error) {
        record("refresh", { error: String(error instanceof Error ? error.message : error) })
      }

      // 5. Close the specific tab.
      await tab.close()
      record("close", { closed: !win.browserTabs.includes(tab) })
    } catch (error) {
      results.errors.push(`proposed-path: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 6. LM tool path: list, then screenshot attempt. Consent behavior is recorded, not bypassed.
  if (results.lm.invokeAvailable && lmTools.includes("screenshot_page")) {
    try {
      const listed = await withTimeout(vscode.lm.invokeTool("list_browser_pages", { input: {} }), 10000, "list_browser_pages")
      const parts = (listed && Array.isArray(listed.parts) ? listed.parts : []).map((part) => (typeof part.value === "string" ? part.value : "")).join("\n")
      record("lmList", { textChars: parts.length, hasPageId: /Page ID:/.test(parts) })
    } catch (error) {
      results.consent.lmList = String(error instanceof Error ? error.message : error)
    }
    try {
      const shot = await withTimeout(vscode.lm.invokeTool("screenshot_page", { input: {} }), 12000, "screenshot_page")
      const parts = Array.isArray(shot && shot.parts ? shot.parts : [])
      const image = parts.find((part) => part && (part.mimeType || "").startsWith("image/") || part && part.data)
      record("lmScreenshot", {
        parts: parts.length,
        imagePart: !!image,
        mimeType: image && image.mimeType ? image.mimeType : null,
        bytes: image && image.data ? (typeof image.data === "string" ? Buffer.from(image.data, "base64").length : image.data.length) : 0
      })
    } catch (error) {
      results.consent.lmScreenshot = String(error instanceof Error ? error.message : error)
    }
  }

  results.finished = true
  fs.writeFileSync(OUT, `${JSON.stringify(results, null, 2)}\n`)
  await vscode.commands.executeCommand("workbench.action.quit")
}

function deactivate() {}

module.exports = { activate, deactivate }