import { JSDOM } from "jsdom"
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as path from "node:path"
import test from "node:test"

import { COPY_CONTROL_ATTRIBUTE, copyPress } from "../../webview/copy-focus"

const source = (file: string) =>
  fs.readFileSync(path.join(process.cwd(), file), "utf8")

/** A press, typed from the window that made it. */
type Press = InstanceType<JSDOM["window"]["MouseEvent"]>

/** The control the press lands on, typed from the same window. */
type Button = InstanceType<JSDOM["window"]["HTMLElement"]>

/** A real DOM press on a real copy control, as the webview delivers it. */
const withPress = (run: (press: Press, button: Button) => void): void =>
{
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" })
  try
  {
    const button = dom.window.document.createElement("button")
    button.setAttribute(COPY_CONTROL_ATTRIBUTE, "")
    dom.window.document.body.append(button)
    const press = new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true })
    button.dispatchEvent(press)
    run(press, button)
  }
  finally
  {
    dom.window.close()
  }
}

test("a copy control's press is denied, so copying never takes focus from the reader's typing place", () =>
{
  withPress((press, button) =>
  {
    // Standing, the press is what moves focus onto the control; denying it is what stops that.
    assert.equal(press.defaultPrevented, false, "a delivered press starts undenied, which is the stranding this fix removes")
    assert.equal(button.hasAttribute(COPY_CONTROL_ATTRIBUTE), true, "the press is on a control marked as a copy control")

    copyPress(press)
    assert.equal(press.defaultPrevented, true, "the copy control denies the default action of its press")
  })
})

test("denying a press that cannot be denied changes nothing and does not throw", () =>
{
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" })
  try
  {
    const press = new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: false })
    assert.equal(press.defaultPrevented, false)
    copyPress(press)
    assert.equal(press.defaultPrevented, false, "a non-cancelable press stays as it was")
  }
  finally
  {
    dom.window.close()
  }
})

test("every copy control in the transcript denies its press through the one choke point", () =>
{
  const copyButton = source("src/webview/copy-button.tsx")
  assert.match(copyButton, /import \{ copyPress \} from "\.\/copy-focus"/, "the shared press denial comes from the copy-focus module")
  assert.match(copyButton, /onMouseDown=\{copyPress\}/)
  assert.match(copyButton, new RegExp(COPY_CONTROL_ATTRIBUTE), "the control carries the named copy-control marker")
  // What the press denial must not undo.
  assert.match(copyButton, /navigator\.clipboard\.writeText\(text\)/)
  assert.match(copyButton, /event\.stopPropagation\(\)/)

  const codeBlock = source("src/webview/code-block.tsx")
  assert.match(codeBlock, /import \{ copyPress \} from "\.\/copy-focus"/)
  assert.match(codeBlock, /onMouseDown=\{copy \? copyPress : undefined\}/)
  assert.match(codeBlock, /data-copy-control=\{copy \? "" : undefined\}/)
  assert.ok(codeBlock.includes(COPY_CONTROL_ATTRIBUTE), "the fenced block's marker is the named copy-control attribute")
  assert.match(
    codeBlock,
    /onClick=\{handleCopy\}[\s\S]*?active=\{copied\}[\s\S]*?\n\s*copy\s*\n\s*\/>/,
    "the fenced block's copy action is the one marked as a copy control"
  )

  // The rest of the transcript copies through CopyButton, so one choke point covers all of them.
  for (const file of ["src/webview/message.tsx", "src/webview/reasoning-block.tsx", "src/webview/tool-steps.tsx"])
  {
    const row = source(file)
    assert.match(row, /<CopyButton/, `${file} copies through the shared control`)
    assert.doesNotMatch(row, /navigator\.clipboard/, `${file} builds no copy control of its own`)
  }
})

test("the chat's keys stay owned by whatever has focus; the fix is at the control, not the router", () =>
{
  const chat = source("src/webview/chat.tsx")
  assert.match(chat, /button, vscode-button, a, summary/, "the router still leaves a focused control's keys to it")
  assert.match(chat, /KEY_OWNERS/, "the router still reads its key owners from one list")
  assert.doesNotMatch(chat, /data-copy-control/, "the router was not loosened to let printable keys out of a copy control")
})

test("a copy while a reply streams moves nothing but its own icon", () =>
{
  const copyButton = source("src/webview/copy-button.tsx")
  // The scroll authority and the operation state belong to the chat and its hook; a copy reaches neither.
  assert.doesNotMatch(copyButton, /scrollTop|scrollIntoView|scrollTo/)
  assert.doesNotMatch(copyButton, /viewport|virtuoso|scrolledAway|anchorOperation/)
  assert.doesNotMatch(copyButton, /emit\(/, "a copy sends no operation event to the extension")

  // The icon state is bounded and cleaned up, so a row unmounted mid-stream leaves nothing behind.
  assert.match(copyButton, /COPIED_MS = 1500/)
  assert.match(copyButton, /window\.clearTimeout\(timerRef\.current\)/)
  assert.match(copyButton, /useEffect\(\(\) => \(\) =>/, "the timer is cleared when the control unmounts")
  assert.match(copyButton, /onMouseLeave=\{clearCopied\}/)
  assert.match(copyButton, /onBlur=\{clearCopied\}/)
})