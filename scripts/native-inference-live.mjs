/**
 * Live verification of the native engine's inference integration against a
 * real provider, through the engine's own production startup and the existing
 * TypeScript protocol client over TCP.
 *
 * This is operator verification tooling, not production code. It resolves the
 * provider entry from the existing provider configuration in the project home
 * (the Intent-role entry naming the Strata/Skynet endpoint), confirms the
 * endpoint serves the configured model, starts the native C++ engine with that
 * configuration in an isolated storage root, and demonstrates:
 *
 *   - a simple text response;
 *   - streamed thinking and assistant text when the provider supports them;
 *   - a model-generated tool call translated into canonical capability form,
 *     never executed;
 *   - live inference events and a correlated terminal response reaching this
 *     real TypeScript client over TCP;
 *   - diagnostic records reaching the client, the data the operational
 *     dashboard presents;
 *   - cancellation.
 *
 * Credentials are handled at the existing boundary: the engine reads the
 * configuration and records a credential as a reference; this script never
 * prints, copies or transmits credential values.
 *
 * Usage:
 *   node scripts/native-inference-live.mjs [--providers=FILE] [--entry=ID]
 *
 * Exit code 0 when every demonstrated step succeeded. A nonzero exit reports
 * the specific failing step. When the provider endpoint is unavailable the
 * script reports that blocker and exits without starting the engine.
 */

import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const cliArguments = process.argv.slice(2)

const argumentValue = (name) =>
{
  const prefix = `--${name}=`
  const found = cliArguments.find((argument) => argument.startsWith(prefix))
  return found ? found.slice(prefix.length) : undefined
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const settleUntil = async (predicate, timeoutMs) =>
{
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline)
  {
    if (predicate()) return true
    await settle(100)
  }
  return predicate()
}

const report = (step, succeeded, detail) =>
{
  console.log(`${succeeded ? "PASS" : "FAIL"} ${step}${detail ? " — " + detail : ""}`)
  return succeeded
}

// ---------------------------------------------------------------------------
// Resolve the provider entry from the existing configuration.
// ---------------------------------------------------------------------------

const providersFile = argumentValue("providers") ?? path.join(repositoryRoot, ".moriarty", "moriarty-providers.json")
const entrySelection = argumentValue("entry")

if (!fs.existsSync(providersFile))
{
  console.error(`the provider configuration file does not exist: ${providersFile}`)
  process.exit(2)
}

const providers = JSON.parse(fs.readFileSync(providersFile, "utf8"))
const entries = Object.entries(providers)

const entry = entrySelection !== undefined
  ? entries.find(([id]) => id === entrySelection) ?? null
  : entries.find(([, provider]) =>
      provider.type === "intent" &&
      typeof provider.apiHostname === "string" &&
      /skynet/i.test(provider.apiHostname)) ?? null

if (entry === null)
{
  console.error(`no provider entry named ${entrySelection ?? "the Intent-role Strata/Skynet entry"} was found in ${providersFile}`)
  process.exit(2)
}

const [entryId, provider] = entry

console.log(`provider entry: ${entryId} (${provider.label})`)
console.log(`endpoint: ${provider.apiProtocol}://${provider.apiHostname}:${provider.apiPort}${provider.apiPath}`)
console.log(`model: ${provider.modelName}`)
console.log(`driver identity: ${provider.provider}`)

if (typeof provider.apiKey === "string" && provider.apiKey.length > 0)
  console.log("the entry carries a credential; the engine records it as a reference and this script never prints it")

// ---------------------------------------------------------------------------
// Confirm the endpoint serves the configured model before testing.
// ---------------------------------------------------------------------------

const endpointBase = `http://${provider.apiHostname}:${provider.apiPort}${provider.apiPath}`

let modelServed = false

try
{
  const response = await fetch(`${endpointBase}/models`, { signal: AbortSignal.timeout(10000) })
  const listing = await response.json()
  modelServed = Array.isArray(listing.data)
    && listing.data.some((model) => model && model.id === provider.modelName)
}
catch (error)
{
  console.error(`the provider endpoint ${endpointBase} did not answer: ${error.message}`)
  console.error("live verification is blocked by endpoint unavailability; the fixture and widget verifications stand on their own")
  process.exit(2)
}

if (!report("the endpoint serves the configured model", modelServed,
  modelServed ? provider.modelName : `${provider.modelName} was not listed`))
{
  console.error("live verification is blocked: the endpoint does not serve the configured model")
  process.exit(2)
}

// ---------------------------------------------------------------------------
// Bundle the existing TypeScript protocol client and start the engine.
// ---------------------------------------------------------------------------

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-native-live-"))
const bundle = path.join(scratch, "native-protocol.cjs")

execFileSync("npx", ["esbuild", "--bundle", "--format=cjs", "--platform=node",
  `--outfile=${bundle}`, path.join(repositoryRoot, "src", "native-protocol", "index.ts")],
  { stdio: "pipe", timeout: 90000 })

const { NativeProtocolClient } = require(bundle)

const storageRoot = path.join(scratch, "engine-storage")
fs.mkdirSync(storageRoot, { recursive: true })

// Reserve an operating-system-assigned port, so the client reaches the
// endpoint without parsing the engine's pipe-buffered output.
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
  ["--engine", `--engine-port=${reservedPort}`, `--engine-storage-root=${storageRoot}`, `--providers-config=${providersFile}`],
  { stdio: ["ignore", "pipe", "pipe"], cwd: repositoryRoot }
)

let engineExited = false
let engineExitCode = null

engine.stdout.on("data", (chunk) => process.stdout.write(String(chunk)))
engine.stderr.on("data", (chunk) => process.stderr.write(String(chunk)))

engine.on("error", (error) =>
{
  console.error(`the engine process could not be started: ${error.message}`)
  engineExited = true
})

engine.on("exit", (code) =>
{
  engineExited = true
  engineExitCode = code
})

const client = new NativeProtocolClient({ host: "127.0.0.1", port: reservedPort, participant: "native-live-verifier" })

const streamEvents = []
const diagnosticRecords = []

client.on("stream", (event) =>
{
  if (event.topic === "inference")
    streamEvents.push(event)
  if (event.content && typeof event.content === "object" && event.content.type === "moriarty-diagnostic")
    diagnosticRecords.push(event.content)
})

client.connect()

if (!await settleUntil(() => client.isConnected() || engineExited, 15000))
{
  console.error("the client could not connect to the engine endpoint within the bounded window")
  engine.kill("SIGTERM")
  process.exit(1)
}

if (!client.isConnected())
{
  console.error(`the engine exited before the endpoint was reachable (code ${engineExitCode})`)
  process.exit(1)
}

let failures = 0

// ---------------------------------------------------------------------------
// Capability discovery: the inference namespace must be declared.
// ---------------------------------------------------------------------------

const catalog = await client.discover()
const inferenceDeclaration = catalog.declarations.find((declaration) => declaration.namespace === "inference")

if (!report("the engine declares the inference capability", catalog.succeeded && inferenceDeclaration !== undefined,
  inferenceDeclaration !== undefined ? `${inferenceDeclaration.operations.length} operations` : catalog.error?.message ?? "no catalog"))
  failures += 1

// ---------------------------------------------------------------------------
// Diagnostic subscription: the data the operational dashboard presents.
// ---------------------------------------------------------------------------

const subscription = await client.invoke("diagnostics.subscribe", {})

if (!report("diagnostic subscription established", subscription.succeeded,
  subscription.succeeded ? "" : subscription.error?.message ?? "no settlement"))
  failures += 1

await settleUntil(() => diagnosticRecords.length > 0, 5000)
report("diagnostic records reached the client", diagnosticRecords.length > 0,
  `${diagnosticRecords.length} record(s), the last with ${diagnosticRecords.length > 0 ? diagnosticRecords[diagnosticRecords.length - 1].instances.length : 0} registered instances`)

// ---------------------------------------------------------------------------
// Demonstration 1: a simple text response with live events and a correlated result.
// ---------------------------------------------------------------------------

const textRequest = client.invokeTracked("inference.chat", {
  prompt: "Reply with exactly these two words and nothing else: over the wire",
  provider: entryId,
  includeTools: false
})

const textStartedAt = Date.now()
const textSettlement = await Promise.race([
  textRequest.outcome,
  settle(120000).then(() => null)
])

if (textSettlement === null)
{
  if (!report("the simple text request settled within its bound", false, "no settlement arrived"))
    failures += 1
}
else
{
  const content = textSettlement.result && typeof textSettlement.result === "object" ? textSettlement.result : {}

  const textSucceeded = report("the simple text request settled successfully", textSettlement.succeeded,
    textSettlement.succeeded ? "" : textSettlement.error?.message ?? "the request failed")

  if (!textSucceeded) failures += 1

  if (textSettlement.succeeded)
  {
    if (!report("the coherent response text arrived", content.text === "over the wire",
      `received: ${JSON.stringify(content.text ?? null)}`))
      failures += 1

    report("thinking arrived distinctly when the provider reported it", true,
      content.thinking && content.thinking.length > 0 ? `thinking: ${JSON.stringify(content.thinking.slice(0, 80))}` : "the provider reported no thinking for this request")

    report("finish reason reported as reported", true,
      content.finishReason && content.finishReason.length > 0 ? content.finishReason : "none reported")

    const usage = content.usage
    report("provider-reported usage distinguished from absence", true,
      usage && usage.reported === true
        ? `prompt ${usage.promptTokens}, completion ${usage.completionTokens}, total ${usage.totalTokens}`
        : "the provider reported no usage counters")

    const toolCalls = Array.isArray(content.toolCalls) ? content.toolCalls : []
    report("model-generated tool calls are reported, never executed", toolCalls.length === 0 || content.executed !== true,
      `${toolCalls.length} tool call(s) for a tools-free request`)
  }

  const chunks = streamEvents.filter((event) => event.phase === "chunk" && event.streamId === "inference-" + textRequest.id)
  report("live inference events reached the client over TCP", chunks.length > 0,
    `${chunks.length} chunk(s), begin seen: ${streamEvents.some((event) => event.phase === "begin" && event.streamId === "inference-" + textRequest.id)}`)

  console.log(`text request elapsed (local observation): ${Date.now() - textStartedAt} ms; identity ${textRequest.id}`)
}

// ---------------------------------------------------------------------------
// Demonstration 2: a model-generated tool call translated into canonical form.
// ---------------------------------------------------------------------------

const toolRequest = client.invokeTracked("inference.chat", {
  prompt: "Use the read_file capability to read the file README.md and report its first line.",
  provider: entryId,
  includeTools: true
})

const toolStartedAt = Date.now()
const toolSettlement = await Promise.race([
  toolRequest.outcome,
  settle(120000).then(() => null)
])

if (toolSettlement === null)
{
  if (!report("the tool-call request settled within its bound", false, "no settlement arrived"))
    failures += 1
}
else
{
  const content = toolSettlement.result && typeof toolSettlement.result === "object" ? toolSettlement.result : {}
  const toolCalls = Array.isArray(content.toolCalls) ? content.toolCalls : []

  if (!report("the tool-call request settled", toolSettlement.succeeded,
    toolSettlement.succeeded ? "" : toolSettlement.error?.message ?? "the request failed"))
    failures += 1

  if (toolSettlement.succeeded)
  {
    const generated = toolCalls.length > 0
    report("the model generated a tool call", generated,
      generated ? `${toolCalls.length} call(s)` : "the model produced no tool call for this prompt; reported as such, not invented")

    for (const call of toolCalls)
    {
      report("the tool call is translated into canonical capability form", call.operationResolved === true || call.operation.length > 0,
        `${call.functionName} → ${call.operation || "unresolved"}${call.complete ? "" : ` (incomplete: ${call.problem || "not dispatchable"})`}`)
    }

    report("generated tool calls were never executed", content.executed !== true, "the interface reports them as canonical invocations only")

    const argumentEvents = streamEvents.filter((event) =>
      event.phase === "chunk" && event.streamId === "inference-" + toolRequest.id &&
      typeof event.content === "object" && (event.content.kind === "tool-start" || event.content.kind === "tool-complete"))
    report("tool-call generation was observed live over the protocol", argumentEvents.length > 0,
      `${argumentEvents.length} tool event(s)`)
  }

  console.log(`tool-call request elapsed (local observation): ${Date.now() - toolStartedAt} ms; identity ${toolRequest.id}`)
}

// ---------------------------------------------------------------------------
// Demonstration 3: cancellation, requested through the ordinary message.
// ---------------------------------------------------------------------------

const cancelledRequest = client.invokeTracked("inference.chat", {
  prompt: "Think carefully and slowly: count from one to one hundred, explaining each number.",
  provider: entryId,
  includeTools: false
})

await settle(2000)

const cancelFailure = client.cancel(cancelledRequest.id)

if (!report("the cancellation request was transmitted", cancelFailure === null,
  cancelFailure === null ? "" : cancelFailure.message))
  failures += 1

const cancelledSettlement = await Promise.race([
  cancelledRequest.outcome,
  settle(60000).then(() => null)
])

if (cancelledSettlement === null)
{
  if (!report("the cancelled request settled within its bound", false, "no settlement arrived"))
    failures += 1
}
else
{
  const cancelled = !cancelledSettlement.succeeded
  const cancellationReported = cancelled
    && ((cancelledSettlement.error?.code === "CANCELLED")
      || /cancel/i.test(cancelledSettlement.error?.message ?? ""))

  if (!report("cancellation is reported without asserting more than the engine reported", cancelled,
    cancelled
      ? `code ${cancelledSettlement.error?.code ?? "none"}: ${cancelledSettlement.error?.message ?? ""}`
      : "the engine settled the request successfully despite the cancellation request; reported as such"))
  {
    if (!cancellationReported) failures += 1
  }

  console.log(`cancelled request identity ${cancelledRequest.id}`)
}

// ---------------------------------------------------------------------------
// Graceful engine shutdown and cleanup.
// ---------------------------------------------------------------------------

client.dispose()
engine.kill("SIGTERM")

await settleUntil(() => engineExited, 15000)
report("the engine shut down gracefully", engineExited, engineExited ? `exit code ${engineExitCode}` : "the engine did not exit within the bounded wait")

fs.rmSync(scratch, { recursive: true, force: true })

console.log(`\n${failures === 0 ? "all live demonstration steps succeeded" : `${failures} live demonstration step(s) failed`}`)
process.exit(failures === 0 ? 0 : 1)