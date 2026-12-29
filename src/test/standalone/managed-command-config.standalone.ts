/**
 * Stage 5's configuration reader: defaults when the file says nothing, an actionable error when it says
 * something wrong, three timeouts that stay independent, and a reload that takes effect without a restart.
 * Nothing here writes or resets a user's file.
 */
import assert from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { createCommandConfigSource, DEFAULT_COMMAND_CONFIG, effectiveSessionLimits, readCommandConfig } from "../../extension/command/config"

const scratch = (): { root: string; file: string } => 
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "managed-command-config-"))
  return { root, file: path.join(root, ".moriarty", "config.json") }
}

const write = (file: string, document: unknown): void => 
{
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(document))
}

test("a missing file uses the documented defaults with unlimited sessions", async () => 
{
  const { root } = scratch()
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "effective")
  if (reading.state !== "effective") return
  assert.equal(reading.reading.source, "defaults")
  assert.deepEqual(reading.reading.config, DEFAULT_COMMAND_CONFIG)
  assert.equal(effectiveSessionLimits(reading.reading).concurrentSessions, 0, "the defaults impose no arbitrary session-count restriction; zero means unlimited")
})

test("the three timeouts stay independent: setting one does not move the others", async () => 
{
  const { root, file } = scratch()
  write(file, { commands: { executionTimeoutMs: 45_000 } })
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "effective")
  if (reading.state !== "effective") return
  assert.equal(reading.reading.config.executionTimeoutMs, 45_000)
  assert.equal(reading.reading.config.toolCallWaitMs, DEFAULT_COMMAND_CONFIG.toolCallWaitMs)
  assert.equal(reading.reading.config.hostWaitTimeoutMs, DEFAULT_COMMAND_CONFIG.hostWaitTimeoutMs)
})

test("an aliased timeout key is refused rather than read as all three", async () => 
{
  const { root, file } = scratch()
  write(file, { commands: { timeout: 5_000 } })
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "invalid")
  if (reading.state !== "invalid") return
  assert.match(reading.reason, /executionTimeoutMs, toolCallWaitMs and hostWaitTimeoutMs/)
})

test("an invalid value is reported as the problem it is and never silently fallen back on", async () => 
{
  const { root, file } = scratch()
  write(file, { commands: { maxConcurrentSessions: 40, mutationConcurrency: "parallel", nativeToolPreference: "auto" } })
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "invalid")
  if (reading.state !== "invalid") return
  assert.match(reading.reason, /commands.maxConcurrentSessions 40 is outside/)
  assert.match(reading.reason, /commands.mutationConcurrency must be one of/)
  assert.match(reading.reason, /commands.nativeToolPreference must be one of/)
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as { commands: Record<string, unknown> }
  assert.equal(onDisk.commands.maxConcurrentSessions, 40, "the reader left the user's file exactly as it was")
})

test("configured concurrent-session counts are consumed as they stand and zero means unlimited", async () => 
{
  const { root, file } = scratch()
  write(file, { commands: { experimentalConcurrency: true } })
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "effective")
  if (reading.state !== "effective") return
  assert.equal(effectiveSessionLimits(reading.reading).concurrentSessions, 0, "no count is configured; sessions are unlimited")

  write(file, { commands: { experimentalConcurrency: true, maxConcurrentSessions: 2 } })
  const narrowed = await readCommandConfig(root)
  if (narrowed.state !== "effective") return
  assert.equal(effectiveSessionLimits(narrowed.reading).concurrentSessions, 2)

  write(file, { commands: { experimentalConcurrency: false, maxConcurrentSessions: 6 } })
  const off = await readCommandConfig(root)
  if (off.state !== "effective") return
  const limits = effectiveSessionLimits(off.reading)
  assert.equal(limits.concurrentSessions, 6, "a configured count applies whether or not experimental concurrency is on")
  assert.deepEqual(limits.ineffective, [], "a consumable configured count is never reported as ineffective")
})

test("zero is an accepted configured limit meaning unlimited", async () => 
{
  const { root, file } = scratch()
  write(file, { commands: { maxSessionsPerProject: 0, maxSessionsPerConversation: 0, maxConcurrentSessions: 0 } })
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "effective")
  if (reading.state !== "effective") return
  const limits = effectiveSessionLimits(reading.reading)
  assert.equal(limits.concurrentSessions, 0)
  assert.match(limits.basis, /unlimited/)
})

test("keys outside the section this reader uses are reported, not dropped", async () => 
{
  const { root, file } = scratch()
  write(file, { evidence: { storage: { maxBlobBytes: 100 } }, commands: { unknownKey: 1 } })
  const reading = await readCommandConfig(root)
  assert.equal(reading.state, "effective")
  if (reading.state !== "effective") return
  assert.deepEqual(reading.reading.otherKeys, ["evidence"])
  assert.deepEqual(reading.reading.ignoredKeys, ["unknownKey"])
})

test("a changed file is read again, and an unchanged one is not parsed twice", async () => 
{
  const { root, file } = scratch()
  write(file, { commands: { maxOutputPreviewChars: 900 } })
  const source = createCommandConfigSource(root)
  const first = await source.effective()
  if (first.state !== "effective") return
  const again = await source.effective()
  assert.equal(again, first, "an unchanged file answers with the same reading")
  write(file, { commands: { maxOutputPreviewChars: 1500 } })
  const changed = await source.effective()
  assert.notEqual(changed, first, "a changed file is read again without a restart")
  if (changed.state !== "effective") return
  assert.equal(changed.reading.config.maxOutputPreviewChars, 1500)
  assert.equal(first.reading.config.maxOutputPreviewChars, 900, "the earlier reading is not rewritten after the fact")
})
