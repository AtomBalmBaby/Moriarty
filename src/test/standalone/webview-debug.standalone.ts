import assert from "node:assert/strict"
import { test } from "node:test"

import {
  isWebviewDebugEnabled,
  setWebviewDebugEnabled,
  webviewDebugLog
} from "../../webview/debug"

test("webview routine diagnostics are disabled by default and only log while enabled", () => 
{
  setWebviewDebugEnabled(false)
  const originalLog = console.log
  let calls = 0
  console.log = () => 
{
 calls++ 
}
  try 
{
    assert.equal(isWebviewDebugEnabled(), false)
    webviewDebugLog("routine disabled")
    assert.equal(calls, 0)

    setWebviewDebugEnabled(true)
    webviewDebugLog("routine enabled")
    assert.equal(isWebviewDebugEnabled(), true)
    assert.equal(calls, 1)
  }
 finally 
{
    console.log = originalLog
    setWebviewDebugEnabled(false)
  }
})
