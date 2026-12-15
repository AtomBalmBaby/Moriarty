import * as assert from "node:assert"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"

import type { Conversation } from "../../common/types"
import { BOOTSTRAP_CONTINUATION_RETRY_DELAYS_MS, bootstrapContinuationRetryDelay, consumeBootstrapContinuation, continuationMessages } from "../../extension/bootstrap/continuation"
import {
  BOOTSTRAP_ENABLED_SETTING,
  BOOTSTRAP_PENDING_STORAGE_KEY,
  BootstrapService,
  DEFAULT_CONTINUATION_MESSAGE,
  hashExtensionDirectory,
  installedExtensionDirectory,
  bootstrapEnabled,
  type BootstrapStateStore
} from "../../extension/bootstrap/service"
import { bootstrapTool } from "../../extension/bootstrap/tool"
import { moriartyHierarchy } from "../../extension/hierarchical/registry"
import { workspaceTools } from "../../extension/tools/workspace"

const scratch = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

class MemoryState implements BootstrapStateStore {
  readonly values = new Map<string, unknown>()
  get<T>(key: string): T | undefined {
    return this.values.get(key) as T | undefined
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.values.delete(key)
    else this.values.set(key, value)
  }
}

interface Harness {
  service: BootstrapService
  state: MemoryState
  installs: string[]
  reloads: number
  tool: ReturnType<typeof bootstrapTool>
}

const makeHarness = (overrides: Partial<ConstructorParameters<typeof BootstrapService>[0]> = {}): Harness => {
  const extensionPath = scratch("moriarty-bootstrap-ext-")
  fs.writeFileSync(path.join(extensionPath, "package.json"), "{\"name\":\"moriarty\"}")
  const state = new MemoryState()
  const installs: string[] = []
  let reloads = 0
  const service = new BootstrapService({
    extensionPath,
    extensionId: "vandebelt.moriarty",
    state,
    installVsix: async (pathname) => {
      installs.push(pathname)
    },
    reloadWindow: async () => {
      reloads += 1
    },
    ...overrides
  })
  const harness: Harness = { service, state, installs, get reloads() { return reloads }, tool: undefined as never }
  return harness
}

const withTool = (harness: Harness, options: Parameters<typeof bootstrapTool>[1] = {}): Harness => {
  harness.tool = bootstrapTool(harness.service, options)
  return harness
}

const run = async (harness: Harness, args: Record<string, unknown>) => {
  const result = await harness.tool.run(args)
  return JSON.parse(result.output) as { ok?: boolean; resultType?: string; result?: Record<string, unknown>; error?: { code?: string; message?: string } }
}

test("bootstrap registers on the hierarchical registry and is discoverable through status query and man", async () => {
  const harness = withTool(makeHarness())
  const namespace = moriartyHierarchy.getNamespace("bootstrap")
  assert.ok(namespace, "the bootstrap namespace is registered when the tool is offered")
  assert.deepStrictEqual(namespace!.methods.map((method) => method.name).sort(), ["disable", "enable", "install", "man", "query", "reload"])
  const manual = moriartyHierarchy.man("bootstrap.install")
  assert.strictEqual((manual.result as { found: boolean }).found, true)
  const viaTool = await run(harness, { operation: "man", address: "bootstrap" })
  assert.strictEqual(viaTool.ok, true)
})

test("the tool is offered only when the host supplies it, and absent otherwise", () => {
  const root = scratch("moriarty-bootstrap-offer-")
  fs.writeFileSync(path.join(root, "a.txt"), "hello\n")
  const harness = withTool(makeHarness())
  const offered = workspaceTools(root, [], { bootstrap: harness.tool }).tools.find((tool) => tool.name === "bootstrap")
  assert.ok(offered, "bootstrap is offered when the host supplies it under the enabled setting")
  assert.strictEqual(offered!.ownContract, true)
  const absent = workspaceTools(root, [], {}).tools.find((tool) => tool.name === "bootstrap")
  assert.strictEqual(absent, undefined, "bootstrap is absent from the inventory when the setting is off")
  assert.ok(offered!.readOnlyFor!({ operation: "query" }), "query is a read")
  assert.ok(!offered!.readOnlyFor!({ operation: "install" }), "install is a mutation")
  assert.ok(!offered!.readOnlyFor!({ operation: "reload" }), "reload is a mutation")
})

test("availability is read from the root configuration; the extension section aligns with the moriarty namespace", () => {
  // Mirrors the editor: getConfiguration(section).get(key) resolves to "<section>.<key>".
  const settings: Record<string, unknown> = { "moriarty.bootstrap.enabled": true }
  const reader = (section: string, key: string, fallback: boolean): boolean => {
    const value = settings[section ? `${section}.${key}` : key]
    return typeof value === "boolean" ? value : fallback
  }
  assert.strictEqual(bootstrapEnabled({ get: reader }), true, "the setting is on when read against the root configuration")
  assert.strictEqual(reader("moriarty", "bootstrap.enabled", false), true, "the extension's own section resolves the availability setting now that the section is the moriarty namespace")
  assert.ok(BOOTSTRAP_ENABLED_SETTING.startsWith("moriarty."), "the availability setting belongs to the moriarty section")
  // The manifest declares the availability setting under exactly the key the code reads.
  const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../package.json"), "utf8")) as {
    contributes: { configuration: { properties: Record<string, { type?: string; default?: unknown }> } }
  }
  const declared = manifest.contributes.configuration.properties[BOOTSTRAP_ENABLED_SETTING]
  assert.ok(declared, "package.json declares the availability setting under the key the code reads")
  assert.strictEqual(declared.type, "boolean")
  assert.strictEqual(declared.default, false, "Bootstrap is off by default")
})

test("bootstrap.install dispatches through the native installer and reports the actual outcome", async () => {
  const harness = withTool(makeHarness())
  const vsix = path.join(scratch("moriarty-bootstrap-vsix-"), "moriarty-bootstrap.vsix")
  fs.writeFileSync(vsix, "fake vsix contents")
  const installed = await run(harness, { operation: "install", pathname: vsix })
  assert.strictEqual(installed.ok, true)
  assert.strictEqual(installed.resultType, "bootstrap_install")
  assert.strictEqual(installed.result!.installed, true)
  assert.strictEqual(installed.result!.pathname, vsix)
  assert.deepStrictEqual(harness.installs, [vsix], "the host installer received exactly the named pathname")

  // A same-version package installs the same way: the installer is invoked again.
  const again = await run(harness, { expression: `bootstrap.install({"pathname":${JSON.stringify(vsix)}})` })
  assert.strictEqual(again.ok, true)
  assert.strictEqual(harness.installs.length, 2, "a same-version installation is dispatched, not refused as a duplicate")
})

test("bootstrap.install runs with no approval wiring and validates the pathname", async () => {
  // The operator opt-in is the authorization, so the tool carries no approval callback and
  // install never asks the operator.
  const harness = withTool(makeHarness())
  const vsix = path.join(scratch("moriarty-bootstrap-noapproval-"), "candidate.vsix")
  fs.writeFileSync(vsix, "fake vsix contents")
  const installed = await run(harness, { operation: "install", pathname: vsix })
  assert.strictEqual(installed.ok, true, "install runs without an approval prompt")
  assert.deepStrictEqual(harness.installs, [vsix])
  const missing = await run(harness, { operation: "install", pathname: "/tmp/definitely-absent.vsix" })
  assert.strictEqual(missing.ok, false)
  assert.strictEqual(missing.error!.code, "MISSING_FILE")
  const wrongKind = await run(harness, { operation: "install", pathname: "/tmp/not-a-vsix.txt" })
  assert.strictEqual(wrongKind.ok, false)
  assert.strictEqual(wrongKind.error!.code, "INVALID_ARGUMENT")
})

test("bootstrap.enable arms the pending continuation with the optional or default message", async () => {
  const harness = withTool(makeHarness(), {
    conversationId: () => "conversation-1",
    operationId: () => "operation-1"
  })
  const armed = await run(harness, { operation: "enable", message: "Continue runtime verification." })
  assert.strictEqual(armed.ok, true)
  assert.strictEqual(armed.resultType, "bootstrap_continuation")
  assert.strictEqual(armed.result!.armed, true)
  assert.strictEqual(armed.result!.message, "Continue runtime verification.")
  const record = harness.service.pending()!
  assert.strictEqual(record.conversationId, "conversation-1")
  assert.strictEqual(record.operationId, "operation-1")
  assert.strictEqual(record.message, "Continue runtime verification.")
  assert.strictEqual(harness.reloads, 0, "arming does not initiate a reload")

  const plain = await run(harness, { operation: "enable" })
  assert.strictEqual(plain.ok, true)
  assert.strictEqual(plain.result!.message, DEFAULT_CONTINUATION_MESSAGE, "the default continuation message is \"We're back.\"")
  assert.strictEqual(harness.service.pending()!.message, undefined, "no message was stored when none was given")

  const orphan = await run(withTool(makeHarness()), { operation: "enable" })
  assert.strictEqual(orphan.ok, false)
  assert.strictEqual(orphan.error!.code, "NO_CONVERSATION")
})

test("bootstrap.disable clears the pending continuation and reports the state after the call", async () => {
  const harness = withTool(makeHarness(), { conversationId: () => "conversation-1" })
  await run(harness, { operation: "enable", message: "Keep going." })
  assert.ok(harness.service.pending(), "the continuation is armed")
  const cancelled = await run(harness, { operation: "disable" })
  assert.strictEqual(cancelled.ok, true)
  assert.strictEqual(cancelled.resultType, "bootstrap_continuation")
  assert.strictEqual(cancelled.result!.armed, false)
  assert.strictEqual(cancelled.result!.pending, false, "nothing is pending after disable")
  assert.strictEqual(cancelled.result!.cleared, true, "a pending record was there to clear")
  assert.strictEqual(harness.service.pending(), undefined, "the pending record is gone from persistent storage")
})

test("arming persists, survives a new host over the same store, and disable cancels it", async () => {
  const state = new MemoryState()
  const make = () => new BootstrapService({
    extensionPath: scratch("moriarty-bootstrap-ext-"),
    extensionId: "vandebelt.moriarty",
    state,
    installVsix: async () => undefined,
    reloadWindow: async () => undefined
  })
  const first = make()
  await first.arm({ conversationId: "conversation-1", message: "Keep going." })
  assert.ok(state.values.has(BOOTSTRAP_PENDING_STORAGE_KEY), "the pending record is in persistent storage")
  // A replacement extension host over the same instance store reads the same pending record.
  const second = make()
  assert.strictEqual(second.pending()?.conversationId, "conversation-1", "the pending record survives reload and extension replacement")
  assert.strictEqual(second.pending()?.message, "Keep going.")
  const cancelled = await second.cancel()
  assert.strictEqual(cancelled.cleared, true)
  assert.strictEqual(second.pending(), undefined)
  // Independent instance stores keep independent pending state.
  const other = new BootstrapService({
    extensionPath: scratch("moriarty-bootstrap-ext-"),
    extensionId: "vandebelt.moriarty",
    state: new MemoryState(),
    installVsix: async () => undefined,
    reloadWindow: async () => undefined
  })
  assert.strictEqual(other.pending(), undefined, "another instance's store holds no pending continuation")
})

test("the pending continuation is consumed once across startup, clearing before inference", async () => {
  const harness = withTool(makeHarness(), { conversationId: () => "conversation-1", operationId: () => "operation-1" })
  await harness.service.arm({ conversationId: "conversation-1", message: "Continue runtime verification." })
  const conversation: Conversation = { id: "conversation-1", messages: [{ role: "user", content: "Build it." }] }
  const resumed: Array<{ conversationId?: string; message: string; messages: unknown[] }> = []
  let storeEmptyAtResume = false
  const deps = {
    peek: () => harness.service.pending(),
    take: () => harness.service.takePending(),
    restore: (record: { conversationId: string }) => (record.conversationId === conversation.id ? conversation : undefined),
    resume: (_record: unknown, restored: Conversation, message: string) => {
      storeEmptyAtResume = harness.service.pending() === undefined
      resumed.push({ conversationId: restored.id, message, messages: continuationMessages(restored, message) })
    }
  }
  const consumed = await consumeBootstrapContinuation(deps)
  assert.strictEqual(consumed.status, "resumed")
  assert.strictEqual(consumed.record?.conversationId, "conversation-1")
  assert.ok(storeEmptyAtResume, "the pending flag is cleared before provider inference starts")
  assert.strictEqual(resumed[0].message, "Continue runtime verification.")
  assert.strictEqual(resumed[0].conversationId, "conversation-1", "the originating conversation is the one resumed")
  assert.strictEqual((resumed[0].messages as Array<{ role: string }>).at(-1)!.role, "user", "the continuation message is delivered as an internal continuation instruction")

  // One-shot: a second startup finds nothing pending.
  const second = await consumeBootstrapContinuation(deps)
  assert.strictEqual(second.status, "none")
  assert.strictEqual(resumed.length, 1, "the continuation is not replayed")

  // The default message is used when none was armed.
  await harness.service.arm({ conversationId: "conversation-1" })
  await consumeBootstrapContinuation(deps)
  assert.strictEqual(resumed[1].message, DEFAULT_CONTINUATION_MESSAGE)
})

test("a conversation that is not restorable at startup defers instead of consuming", async () => {
  const harness = withTool(makeHarness(), { conversationId: () => "conversation-1" })
  await harness.service.arm({ conversationId: "conversation-late", message: "Resume after reload." })
  const resumed: Array<string | undefined> = []
  const deps = {
    peek: () => harness.service.pending(),
    take: () => harness.service.takePending(),
    restore: (_record: { conversationId: string }) => undefined,
    resume: (_record: unknown, restored: Conversation) => { resumed.push(restored.id) }
  }

  // Startup runs before the conversation is available: nothing is cleared.
  const deferred = await consumeBootstrapContinuation(deps)
  assert.strictEqual(deferred.status, "deferred")
  assert.strictEqual(deferred.record?.conversationId, "conversation-late")
  assert.strictEqual(resumed.length, 0, "nothing resumes while the conversation cannot be restored")
  assert.strictEqual(harness.service.pending()?.message, "Resume after reload.", "the armed continuation stays so a later attempt can resume it")

  // The conversation becomes available: it resumes exactly once, and the flag is cleared.
  const available: Record<string, Conversation> = { "conversation-late": { id: "conversation-late", messages: [{ role: "user", content: "Build it." }] } }
  const late = await consumeBootstrapContinuation({ ...deps, restore: (record) => available[record.conversationId] })
  assert.strictEqual(late.status, "resumed")
  assert.deepStrictEqual(resumed, ["conversation-late"])
  assert.strictEqual(harness.service.pending(), undefined, "the flag is cleared once inference starts")

  // Nothing is armed: startup finds nothing and resumes nothing.
  const none = await consumeBootstrapContinuation({ ...deps, restore: (record) => available[record.conversationId] })
  assert.strictEqual(none.status, "none")
  assert.strictEqual(resumed.length, 1, "an unarmed startup resumes nothing")
})

test("the startup attempt budget is bounded and reported once exhausted", () => {
  assert.deepStrictEqual([...BOOTSTRAP_CONTINUATION_RETRY_DELAYS_MS], [250, 1000, 2500, 5000, 10000], "the startup backoff grows so a slow host can still resume")
  assert.strictEqual(bootstrapContinuationRetryDelay(0), 250)
  assert.strictEqual(bootstrapContinuationRetryDelay(4), 10000)
  assert.strictEqual(bootstrapContinuationRetryDelay(BOOTSTRAP_CONTINUATION_RETRY_DELAYS_MS.length), undefined, "the attempt budget is exhausted")
})

test("bootstrap.reload schedules the native reload after the result, armed or not", async () => {
  // Scheduled reload: the result is returned before the reload command runs.
  const scheduledRelays: Array<() => void> = []
  const scheduledHarness = withTool(makeHarness({
    schedule: (fn) => {
      scheduledRelays.push(fn)
    }
  }), { reloadDelayMs: 500 })
  const plain = await run(scheduledHarness, { operation: "reload" })
  assert.strictEqual(plain.ok, true)
  assert.strictEqual(plain.resultType, "bootstrap_reload")
  assert.strictEqual(plain.result!.reloadScheduled, true)
  assert.strictEqual(plain.result!.pending, false, "an ordinary reload works with nothing armed")
  assert.strictEqual(scheduledHarness.reloads, 0, "the reload has not run while the result is still being delivered")
  scheduledRelays[0]!()
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(scheduledHarness.reloads, 1, "the native reload command runs after the result is delivered")

  // Armed reload: the pending state is durable when the reload command runs, and stays armed.
  const harness = withTool(makeHarness(), { reloadDelayMs: 0 })
  await harness.service.arm({ conversationId: "conversation-1", message: "Resume after reload." })
  const armed = await run(harness, { operation: "reload" })
  assert.strictEqual(armed.ok, true)
  assert.strictEqual(armed.result!.pending, true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(harness.reloads, 1, "the scheduled reload command runs")
  assert.strictEqual(harness.service.pending()?.message, "Resume after reload.", "reloading does not clear the pending continuation; startup consumption does")

  // Reload needs no approval prompt either: the setting is the authorization.
  const unapproved = await run(withTool(makeHarness()), { operation: "reload" })
  assert.strictEqual(unapproved.ok, true, "reload runs without an approval prompt")
})

test("bootstrap.reload persists the accumulated conversation before the reload command runs", async () => {
  const order: string[] = []
  const harness = withTool(makeHarness({
    reloadWindow: async () => { order.push("reload") },
    persistBeforeReload: async () => { order.push("persist") }
  }), { reloadDelayMs: 0 })
  await harness.service.arm({ conversationId: "conversation-1", message: "Resume after reload." })
  const result = await run(harness, { operation: "reload" })
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.resultType, "bootstrap_reload")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepStrictEqual(order, ["persist", "reload"], "the conversation is persisted before the reload command runs")
  assert.strictEqual(harness.service.pending()?.message, "Resume after reload.", "the pending continuation stays intact across the reload save")
})

test("bootstrap.query reports running and installed hashes and the pending state", async () => {
  const harness = withTool(makeHarness())
  const before = await run(harness, { operation: "query" })
  assert.strictEqual(before.ok, true)
  assert.strictEqual(before.resultType, "bootstrap_status")
  assert.strictEqual(typeof before.result!.runningHash, "string")
  assert.strictEqual(typeof before.result!.installedHash, "string")
  assert.strictEqual(before.result!.matches, true, "nothing installed yet: running equals installed")
  assert.strictEqual(before.result!.pending, false)

  await harness.service.arm({ conversationId: "conversation-1", message: "Continue runtime verification." })
  const armed = await run(harness, { operation: "query" })
  assert.strictEqual(armed.result!.pending, true)
  assert.strictEqual(armed.result!.message, "Continue runtime verification.")
})

test("installed-extension hashing is deterministic and independent of directory order", async () => {
  const left = scratch("moriarty-bootstrap-hash-left-")
  const right = scratch("moriarty-bootstrap-hash-right-")
  fs.writeFileSync(path.join(left, "b.txt"), "second\n")
  fs.writeFileSync(path.join(left, "a.txt"), "first\n")
  fs.mkdirSync(path.join(left, "nested"))
  fs.writeFileSync(path.join(left, "nested", "c.txt"), "nested\n")
  fs.writeFileSync(path.join(right, "a.txt"), "first\n")
  fs.mkdirSync(path.join(right, "nested"))
  fs.writeFileSync(path.join(right, "nested", "c.txt"), "nested\n")
  fs.writeFileSync(path.join(right, "b.txt"), "second\n")
  const [first, second] = await Promise.all([hashExtensionDirectory(left), hashExtensionDirectory(right)])
  assert.strictEqual(first, second, "identical contents produce identical hashes regardless of creation order")

  fs.writeFileSync(path.join(right, "a.txt"), "changed\n")
  const changed = await hashExtensionDirectory(right)
  assert.notStrictEqual(changed, first, "different content produces a different hash")
})

test("the installed directory is the highest-version installation, falling back to the running directory", () => {
  const root = scratch("moriarty-bootstrap-installroot-")
  fs.mkdirSync(path.join(root, "vandebelt.moriarty-1.0.0"))
  fs.mkdirSync(path.join(root, "vandebelt.moriarty-1.1.0"))
  fs.mkdirSync(path.join(root, "other-extension-2.0.0"))
  const running = path.join(root, "vandebelt.moriarty-1.0.0")
  const installed = installedExtensionDirectory({ extensionPath: running, extensionId: "vandebelt.moriarty", extensionsRoot: root })
  assert.strictEqual(installed, path.join(root, "vandebelt.moriarty-1.1.0"), "a replacement in a different directory is the current installation")
  const alone = installedExtensionDirectory({ extensionPath: running, extensionId: "vandebelt.moriarty", extensionsRoot: scratch("moriarty-bootstrap-empty-") })
  assert.strictEqual(alone, running, "with no matching installation the running directory is the installation")
})

test("the running hash stays unchanged when installed contents change, and matches after reactivation", async () => {
  const extensionPath = scratch("moriarty-bootstrap-reactivate-")
  fs.mkdirSync(path.join(extensionPath, "dist"))
  fs.writeFileSync(path.join(extensionPath, "dist", "index.js"), "old build\n")
  const state = new MemoryState()
  const make = () => new BootstrapService({
    extensionPath,
    extensionId: "vandebelt.moriarty",
    state,
    installVsix: async () => undefined,
    reloadWindow: async () => undefined
  })
  const service = make()
  const running = await service.runningHash
  // A same-version reinstall overwrites the directory while this host keeps running.
  fs.writeFileSync(path.join(extensionPath, "dist", "index.js"), "new build\n")
  const installed = await service.installedHash()
  assert.notStrictEqual(installed, running, "the installed hash reflects the replacement contents")
  assert.strictEqual(await service.runningHash, running, "the running hash is retained for the host's lifetime")
  // After activation again, the new build is the running extension.
  assert.strictEqual(await make().runningHash, installed, "the reactivated running hash matches the new installation")
})

test("installation and reload remain independent operations", async () => {
  const scheduledRelays: Array<() => void> = []
  const harness = withTool(makeHarness({ schedule: (fn) => { scheduledRelays.push(fn) } }), { conversationId: () => "conversation-1" })
  const vsix = path.join(scratch("moriarty-bootstrap-independent-"), "candidate.vsix")
  fs.writeFileSync(vsix, "candidate")
  const installed = await run(harness, { operation: "install", pathname: vsix })
  assert.strictEqual(installed.ok, true)
  assert.strictEqual(harness.service.pending(), undefined, "installing does not arm a continuation")
  assert.strictEqual(harness.reloads, 0, "installing does not reload")
  const armed = await run(harness, { operation: "enable", message: "Resume." })
  assert.strictEqual(armed.ok, true)
  assert.strictEqual(harness.reloads, 0, "arming does not reload")
  const reloaded = await run(harness, { operation: "reload" })
  assert.strictEqual(reloaded.ok, true)
  assert.strictEqual(harness.reloads, 0, "the reload waits for the result to be delivered")
  scheduledRelays[0]!()
  await new Promise((resolve) => setImmediate(resolve))
  assert.strictEqual(harness.reloads, 1)
  assert.strictEqual(harness.service.pending()?.message, "Resume.", "reload leaves the armed continuation intact for startup consumption")
})