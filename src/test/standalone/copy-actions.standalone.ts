import * as assert from "node:assert"
import * as fs from "node:fs"
import * as path from "node:path"
import test from "node:test"

import type { InferenceProgressView } from "../../common/types"
import { transitionInferenceProgressOperation } from "../../webview/inference-progress-operation"

const source = (file: string) =>
  fs.readFileSync(path.resolve(__dirname, "../../../", file), "utf8")

test("copy controls copy full content and never bubble their click", () => 
{
  const copyButton = source("src/webview/copy-button.tsx")
  assert.match(copyButton, /navigator\.clipboard\.writeText\(text\)/)
  assert.match(copyButton, /event\.preventDefault\(\)/)
  assert.match(copyButton, /event\.stopPropagation\(\)/)
  assert.match(copyButton, /copied \? "check" : "copy"/)
  assert.match(copyButton, /COPIED_MS = 1500/)
  assert.match(copyButton, /onMouseLeave=\{clearCopied\}/)
  assert.match(copyButton, /onBlur=\{clearCopied\}/)

  const message = source("src/webview/message.tsx")
  assert.match(message, /<CopyButton[\s\S]*?text=\{messageContent\}/)
  assert.match(message, /data-action-row="message"/)
  assert.match(message, /directActionRow\(event\.target, event\.currentTarget\)/)
  assert.match(message, /data-action-row="error"/)
  assert.match(message, /styles\.taskBoxChevron/)

  const reasoning = source("src/webview/reasoning-block.tsx")
  assert.match(reasoning, /data-action-row="reasoning"/)
  assert.match(reasoning, /<CopyButton[\s\S]*?text=\{round\.text\}/)

  const toolSteps = source("src/webview/tool-steps.tsx")
  assert.match(toolSteps, /data-action-row="tool"/)
  assert.match(toolSteps, /text=\{toolStepCompleteCopyText\(step\)\}/)
  assert.match(toolSteps, /data-action-row="tool-detail"/)

  const replyChanges = source("src/webview/reply-changes.tsx")
  assert.match(replyChanges, /styles\.disclosureChevron/)
})

test("keep and undo controls stay flexible in narrow change panels", () => 
{
  const styles = source("src/webview/styles/reply-changes.module.css")
  assert.match(styles, /\.head\s*\{[^}]*flex-wrap:\s*wrap;/)
  assert.match(styles, /\.actions,[\s\S]*?margin-left:\s*auto;/)

  const replyChanges = source("src/webview/reply-changes.tsx")
  assert.match(replyChanges, /changes-keep-all/)
  assert.match(replyChanges, /changes-keep/)
  assert.match(replyChanges, /changes-undo/)
})

test("tool terminal and copy actions sit before a rightmost chevron", () => 
{
  const toolSteps = source("src/webview/tool-steps.tsx")
  const head = toolSteps.slice(toolSteps.indexOf("className={styles.head}"), toolSteps.indexOf("{waiting &&"))
  assert.ok(head.indexOf("styles.headActions") < head.indexOf("styles.chevronSlot"))
  assert.match(toolSteps, /className=\{styles\.summary\} title=\{step\.summary\}/)

  const toolStyles = source("src/webview/styles/tool-steps.module.css")
  assert.match(toolStyles, /\.head\s*\{[^}]*grid-template-columns: minmax\(0, 1fr\) 16px;/)
  assert.match(toolStyles, /\.headActions\s*\{[^}]*position: absolute;/)
  assert.match(toolStyles, /\.headActions\s*\{[^}]*right: 16px;/)
  assert.match(toolStyles, /\.summary\s*\{[^}]*text-overflow: ellipsis;/)
  assert.match(toolStyles, /\.summary\s*\{[^}]*white-space: nowrap;/)
  assert.match(toolStyles, /\.headActions\s*\{[^}]*opacity: 0;/)
  assert.match(toolStyles, /\.chevronSlot\s*\{[^}]*margin: 0;/)
  assert.match(toolStyles, /\.chevronSlot\s*\{[^}]*width: 16px;/)
  assert.match(toolStyles, /\.expandedCopy\s*\{[^}]*position: absolute;/)

  const toolOutput = source("src/webview/tool-output.tsx")
  assert.match(toolOutput, /text=\{code\}/)
  assert.match(toolOutput, /text=\{lines\.map/)
  assert.match(toolOutput, /text=\{text\}/)
  assert.match(toolOutput, /JSON\.stringify\(args, null, 2\)/)
  assert.match(toolOutput, /text=\{output\.trimEnd\(\)\}/)

  assert.match(toolSteps, /toolStepCompleteCopyText\(step\)/)
  assert.match(toolSteps, /className=\{styles\.detailCopy\}/)

  const stepModel = source("src/extension/chat/tool-steps.ts")
  assert.doesNotMatch(stepModel, /MAX_ARG_IN_SUMMARY/)
})

test("prefill bar settings are VS Code configuration keys", () => 
{
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")) as {
    contributes: { configuration: { properties: Record<string, { type?: string; default?: unknown; minimum?: number; maximum?: number }> } }
  }
  const properties = manifest.contributes.configuration.properties
  assert.equal(properties["moriarty.prefillProgressFillColor"].type, "string")
  assert.equal(properties["moriarty.prefillProgressFillColor"].default, "var(--vscode-progressBar-background)")
  assert.equal(properties["moriarty.prefillProgressFillOpacity"].type, "number")
  assert.equal(properties["moriarty.prefillProgressFillOpacity"].default, 0.32)
  assert.equal(properties["moriarty.prefillProgressFillOpacity"].minimum, 0)
  assert.equal(properties["moriarty.prefillProgressFillOpacity"].maximum, 1)
})

test("later tool rounds preserve and emit prefill before fallback activity", () => 
{
  const chat = source("src/webview/chat.tsx")
  assert.match(chat, /transitionInferenceProgressOperation\(activeOperationIdRef\.current, operationId, inferenceProgress\)/)
  assert.match(chat, /setInferenceProgress\(transition\.progress\)/)

  const progress = {
    phase: "prefilling",
    processedPromptTokens: 20,
    totalPromptTokens: 40,
    lastConfirmedProgressMs: 100,
    lastProviderCommunicationMs: 100,
    telemetryAvailable: true,
    telemetryFresh: true,
    completion: "active"
  } satisfies InferenceProgressView
  const same = transitionInferenceProgressOperation("op-a", "op-a", progress)
  assert.equal(same.sameOperation, true)
  assert.strictEqual(same.progress, progress, "later loading for the same operation preserves prefill progress")
  const unrelated = transitionInferenceProgressOperation("op-a", "op-b", progress)
  assert.equal(unrelated.sameOperation, false)
  assert.equal(unrelated.progress, undefined, "a new operation resets progress")

  const loop = source("src/extension/tools/loop.ts")
  assert.match(loop, /if \(chunk\.promptProgress\)\s*\{[\s\S]*?emitProgress\(\)[\s\S]*?if \(typeof chunk\.reasoning/)

  const generation = source("src/extension/chat/generation.ts")
  assert.match(generation, /if \(chunk\.promptProgress\)\s*\{[\s\S]*?emitProgress\(\)[\s\S]*?if \(chunk\.toolCalls/)
})

test("one live operation status renders prefill and all fallback operations", () => 
{
  const typing = source("src/webview/typing-indicator.tsx")
  assert.match(typing, /liveOperationStatusFromInference/)
  assert.match(typing, /LiveOperationStatus/)
  assert.doesNotMatch(typing, /className=\{styles\.prefillBar\}/)

  const status = source("src/webview/live-operation-status.tsx")
  assert.match(status, /LiveOperationStatusData/)
  assert.match(status, /brainFallback/)
  assert.match(status, /role="progressbar"/)
  assert.match(status, /backgroundColor: config\.fillColor/)
  assert.match(status, /opacity: config\.fillOpacity/)
  assert.doesNotMatch(status, /progressPercentage\).*toFixed/)

  const styles = source("src/webview/styles/live-operation-status.module.css")
  assert.match(styles, /\.progressBar\s*\{[^}]*height: 18px;/)
  assert.match(styles, /\.progressFill\s*\{[^}]*transition: width 240ms ease-out;/)
  assert.match(styles, /\.progressText\s*\{[^}]*text-shadow:/)
  assert.match(styles, /\.prefillIcon/)
  assert.match(styles, /\.thinkingIcon/)
  assert.match(styles, /\.brainFallback/)

  const chat = source("src/webview/chat.tsx")
  assert.doesNotMatch(chat, /agentGlyph/)
  assert.doesNotMatch(chat, /AGENT_GLYPHS/)
  assert.doesNotMatch(chat, /glyphState/)

  const chatStyles = source("src/webview/styles/chat.module.css")
  assert.doesNotMatch(chatStyles, /\.agentGlyph/)

  const reasoning = source("src/webview/reasoning-block.tsx")
  assert.match(reasoning, /\{!active &&/)
  assert.match(reasoning, /reasoningActiveBody/)

  const startup = source("src/index.ts")
  assert.match(startup, /__MORIARTY_BUILD_REVISION__/)
  assert.match(startup, /build=/)
  const build = source("scripts/build.mjs")
  assert.match(build, /gitRevision/)
  assert.match(build, /__MORIARTY_BUILD_REVISION__/)
})

test("tool-call chunks are classified after reasoning and preparation is attached historically", () => 
{
  const generation = source("src/extension/chat/generation.ts")
  assert.match(generation, /if \(chunk\.toolCalls\?\.length\)[\s\S]*?progressTracker\.recordToolCall/)
  assert.match(generation, /if \(!chunk\.toolCalls\?\.length\) progressTracker\.fallbackActivity\("reasoning"\)/)

  const loop = source("src/extension/tools/loop.ts")
  assert.match(loop, /reasoning.*!chunk\.toolCalls\?\.length/)
  assert.match(loop, /chunk\.content && !chunk\.toolCalls\?\.length/)

  const status = source("src/common/inference-progress.ts")
  assert.match(status, /toolActivityDescription\(snapshot\.toolCallName/)
  assert.doesNotMatch(status, /name: "Tool call"/)

  const toolSteps = source("src/extension/chat/tool-steps.ts")
  assert.match(toolSteps, /public prepare/)
  assert.match(toolSteps, /matching.*shift/)

  const details = source("src/webview/tool-steps.tsx")
  assert.match(details, /toolActivityDescription/)
  assert.match(details, /data-tool-status=\{step\.status\}/)
  assert.match(details, /data-tool-id=\{step\.id\}/)
})

test("context actions reserve space and nested hover does not reveal parent actions", () => 
{
  const messageStyles = source("src/webview/styles/message.module.css")
  assert.match(messageStyles, /\.rowHovered \.messageOptions/)
  assert.match(messageStyles, /\.rowFocused \.messageOptions/)
  assert.doesNotMatch(messageStyles, /\.message:hover \.messageOptions/)

  const reasoningStyles = source("src/webview/styles/message.module.css")
  assert.match(reasoningStyles, /\.thinkingActions\s*\{[^}]*right: 0;/)
  assert.match(reasoningStyles, /\.reasoningChevron\s*\{[^}]*right: 0;/)
  assert.match(reasoningStyles, /\.reasoningCopy\s*\{[^}]*visibility: hidden;/)
  assert.match(reasoningStyles, /\.reasoningCopy\s*\{[^}]*right: 16px;/)
  assert.match(reasoningStyles, /\.thinkingHeader:hover \.reasoningCopy/)

  const codeStyles = source("src/webview/styles/code-block.module.css")
  assert.match(codeStyles, /\.codeOptions\s*\{[^}]*opacity: 0;/)
  assert.match(codeStyles, /\.codeOptions\s*\{[^}]*visibility: hidden;/)
  assert.match(codeStyles, /\.codeBlock:hover \.codeOptions/)

  const toolStyles = source("src/webview/styles/tool-steps.module.css")
  assert.match(toolStyles, /\.headActions\s*\{[^}]*visibility: hidden;/)
  assert.match(toolStyles, /\.expandedCopy\s*\{[^}]*opacity: 0;/)
})
