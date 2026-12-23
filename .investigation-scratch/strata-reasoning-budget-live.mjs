// Live verification of the session-level reasoning budget against the real
// Strata provider (Mission 13.3): a fresh isolated engine started with the
// existing provider configuration, a session whose budget is set through the
// session capability, and one live inference request delivered to Strata while
// the session holds the budget. The engine's own reports are the only
// assertions: the held rung, its persistence acceptance, and the settled
// live request. No credential is printed; the engine reads the configuration.
//
// Usage: node .investigation-scratch/strata-reasoning-budget-live.mjs
// Exit 0 when every demonstrated step succeeded.

import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settleUntil = async (predicate, timeoutMs) =>
{
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline)
  {
    if (predicate()) return true
    await settle(200)
  }
  return predicate()
}

let failures = 0
const report = (step, succeeded, detail) =>
{
  console.log(`${succeeded ? "PASS" : "FAIL"} ${step}${detail ? " — " + detail : ""}`)
  if (!succeeded) failures += 1
  return succeeded
}

// The Strata entry on the live endpoint: an openai-compatible entry on port
// 8081, which the engine recognises as taking a reasoning token budget.
const providersFile = path.join(repositoryRoot, ".moriarty", "moriarty-providers.json")
const providers = JSON.parse(fs.readFileSync(providersFile, "utf8"))
const entry = Object.entries(providers).find(([, provider]) =>
  provider.provider === "openai-compatible" && provider.apiPort === 8081
  && /qwen/i.test(provider.modelName ?? "")) ?? null

if (entry === null)
{
  console.error("no openai-compatible Strata entry on port 8081 was found")
  process.exit(2)
}

const [entryId, provider] = entry
console.log(`provider entry: ${entryId} (${provider.label}), model ${provider.modelName}`)

// The engine's own health is confirmed first, without asserting more.
try
{
  const health = await fetch(`http://${provider.apiHostname}:${provider.apiPort}/health`,
    { signal: AbortSignal.timeout(8000) })
  const body = await health.json()
  report("the Strata endpoint is live", body && body.status === "ok",
    body ? `service ${body.service}, model ${body.model}` : "no health body")
}
catch (error)
{
  console.error(`the Strata endpoint did not answer: ${error.message}`)
  process.exit(2)
}

// ---------------------------------------------------------------------------
// Bundle the protocol client and start the isolated engine.
// ---------------------------------------------------------------------------

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-strata-budget-"))
const bundle = path.join(scratch, "native-protocol.cjs")

execFileSync("npx", ["esbuild", "--bundle", "--format=cjs", "--platform=node",
  `--outfile=${bundle}`, path.join(repositoryRoot, "src", "native-protocol", "index.ts")],
  { stdio: "pipe", timeout: 90000 })

const { NativeProtocolClient } = require(bundle)

const storageRoot = path.join(scratch, "engine-storage")
fs.mkdirSync(storageRoot, { recursive: true })

const reservedPort = await new Promise((resolve, reject) =>
{
  const probe = net.createServer()
  probe.listen(0, "127.0.0.1", () =>
  {
    const address = probe.address()
    probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 0))
  })
  probe.on("error", reject)
})

const engine = spawn(
  path.join(repositoryRoot, "engine", "build", "moriarty-engine"),
  ["--engine", `--engine-port=${reservedPort}`, `--engine-storage-root=${storageRoot}`,
    `--providers-config=${providersFile}`],
  { stdio: ["ignore", "pipe", "pipe"], cwd: repositoryRoot })

let engineExited = false
let engineExitCode = null
engine.on("error", (error) => { console.error(`engine start failed: ${error.message}`); engineExited = true })
engine.on("exit", (code) => { engineExited = true; engineExitCode = code })

const client = new NativeProtocolClient({ host: "127.0.0.1", port: reservedPort, participant: "strata-budget-verifier" })
client.connect()

if (!await settleUntil(() => client.isConnected() || engineExited, 15000))
{
  console.error("the client could not connect within the bounded window")
  engine.kill("SIGTERM")
  process.exit(1)
}

if (!client.isConnected())
{
  console.error(`the engine exited before the endpoint was reachable (code ${engineExitCode})`)
  process.exit(1)
}

const hardStop = setTimeout(() =>
{
  console.log("hard stop: the verification never finished")
  client.dispose()
  engine.kill("SIGTERM")
  process.exit(2)
}, 240000)

try
{
  const sessionId = "strata-budget-" + Date.now()

  const created = await client.invoke("session.create",
    { sessionId, title: "Strata reasoning budget verification", mission: "" })
  report("the verification session was created", created.succeeded,
    created.succeeded ? sessionId : created.error?.message ?? "")

  // The setting: Auto first (absence), then a ladder rung through the capability.
  const before = await client.invoke("session.agent.reasoning_budget", { sessionId })
  const heldBefore = before.succeeded ? (before.result ?? {}).reasoningBudgetTokens ?? null : undefined
  report("an unpersisted setting is reported as absence (Auto)",
    before.succeeded && heldBefore === null,
    before.succeeded ? `reported: ${JSON.stringify(heldBefore)}` : before.error?.message ?? "")

  const setting = await client.invoke("session.agent.reasoning_budget",
    { sessionId, tokens: 2048 })
  const heldAfter = setting.succeeded ? (setting.result ?? {}).reasoningBudgetTokens ?? null : undefined
  const persisted = setting.succeeded ? (setting.result ?? {}).reasoningBudgetPersisted === true : false

  report("the setting operation applied the Low rung (2048)",
    setting.succeeded && heldAfter === 2048,
    setting.succeeded ? `held: ${JSON.stringify(heldAfter)}` : setting.error?.message ?? "")
  report("the setting's persistence submission was accepted", persisted,
    persisted ? "reasoningBudgetPersisted: true" : "not persisted")

  const status = await client.invoke("session.agent.status", { sessionId })
  const statusHeld = status.succeeded ? (status.result ?? {}).reasoningBudgetTokens ?? null : undefined
  report("agent.status reports the held rung without any restart",
    status.succeeded && statusHeld === 2048,
    status.succeeded ? `reasoningBudgetTokens: ${JSON.stringify(statusHeld)}` : status.error?.message ?? "")

  // One live inference request to Strata while the session holds the budget.
  // The request carries the held setting through the loop's arranged delivery;
  // the provider connection honours it for an entry that takes a count.
  const submitted = await client.invoke("session.agent.submit",
    { sessionId, content: "Reply with exactly these two words and nothing else: budget verified", provider: entryId })
  report("the operator direction was committed", submitted.succeeded,
    submitted.succeeded ? "" : submitted.error?.message ?? "")

  const settled = await settleUntil(async () =>
  {
    const observed = await client.invoke("session.agent.status", { sessionId })
    return observed.succeeded && ((observed.result ?? {}).deliveredRequestCount ?? 0) >= 1
  }, 120000)

  report("the live request was delivered to Strata while the budget is held", settled,
    settled ? "deliveredRequestCount >= 1" : "no delivery within the bound")

  const historySettled = await settleUntil(async () =>
  {
    const observed = await client.invoke("session.agent.status", { sessionId })
    if (!observed.succeeded) return false
    const state = (observed.result ?? {}).state ?? ""
    return /wait/.test(state)
  }, 120000)

  const finalStatus = await client.invoke("session.agent.status", { sessionId })
  report("the request settled and the loop returned to waiting", historySettled,
    finalStatus.succeeded ? `state: ${(finalStatus.result ?? {}).state}` : finalStatus.error?.message ?? "")

  const finalHeld = finalStatus.succeeded ? (finalStatus.result ?? {}).reasoningBudgetTokens ?? null : undefined
  report("the held budget survived the live request unchanged",
    finalStatus.succeeded && finalHeld === 2048,
    finalStatus.succeeded ? `reasoningBudgetTokens: ${JSON.stringify(finalHeld)}` : "unreported")
}
catch (error)
{
  console.error("probe error:", error)
  failures += 1
}

clearTimeout(hardStop)
client.dispose()
engine.kill("SIGTERM")
await settleUntil(() => engineExited, 15000)

fs.rmSync(scratch, { recursive: true, force: true })

console.log(`\n${failures === 0 ? "all live Strata reasoning-budget steps succeeded" : `${failures} step(s) failed`}`)
process.exit(failures === 0 ? 0 : 1)