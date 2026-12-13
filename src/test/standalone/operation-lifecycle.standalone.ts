import assert from "node:assert/strict"
import { test } from "node:test"

import { EVENT_NAME } from "../../common/constants"
import type { ReplyMeta, MoriartyProvider } from "../../common/types"
import { ChatGeneration } from "../../extension/chat/generation"
import { OperationLifecycle } from "../../extension/chat/operation-lifecycle"
import { GenerationTracker } from "../../extension/generations"
import type { ChatRequest, InferenceClient } from "../../extension/inference"
import { toInferenceError } from "../../extension/inference/errors"
import type { ExtensionBridge } from "../../extension/messaging/bridge"
import { CommandCapture } from "../../extension/tools/command-evidence"

const recorder = () => 
{
  const events: string[] = []
  const lifecycle = new OperationLifecycle(
    () => events.push("opened"),
    () => events.push("terminal")
  )
  return { events, lifecycle }
}

test("a single operation announces opened then one terminal", async () => 
{
  const { events, lifecycle } = recorder()
  const result = await lifecycle.run(async () => "reply")
  assert.equal(result, "reply")
  assert.deepEqual(events, ["opened", "terminal"])
  assert.equal(lifecycle.active, false)
})

test("continuations inside an operation keep it open until the outermost run settles", async () => 
{
  const { events, lifecycle } = recorder()
  await lifecycle.run(async () => 
{
    await lifecycle.run(async () => 
{
      assert.equal(lifecycle.active, true)
    })
    // A gap between requests: the operation is still open, so Stop stays.
    assert.equal(lifecycle.active, true)
    assert.deepEqual(events, ["opened", "opened"])
  })
  assert.deepEqual(events, ["opened", "opened", "terminal"])
})

test("a failing operation still reaches its terminal state", async () => 
{
  const { events, lifecycle } = recorder()
  await assert.rejects(lifecycle.run(async () => 
{
    throw new Error("provider failed")
  }), /provider failed/)
  assert.deepEqual(events, ["opened", "terminal"])
  assert.equal(lifecycle.active, false)
})

test("a reconnected webview hears about an open operation only", async () => 
{
  const { events, lifecycle } = recorder()
  lifecycle.reannounce()
  assert.deepEqual(events, [])
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => 
{
 release = resolve 
})
  const pending = lifecycle.run(() => gate)
  lifecycle.reannounce()
  assert.deepEqual(events, ["opened", "opened"])
  release()
  await pending
  assert.deepEqual(events, ["opened", "opened", "terminal"])
})

test("no operation is active between sequential operations", async () => 
{
  const { events, lifecycle } = recorder()
  await lifecycle.run(async () => undefined)
  await lifecycle.run(async () => undefined)
  assert.deepEqual(events, ["opened", "terminal", "opened", "terminal"])
})

const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => 
{
  if (signal.aborted) resolve()
  else signal.addEventListener("abort", () => resolve(), { once: true })
})

const streamingClient = () => 
{
  const calls = { started: 0, signal: undefined as AbortSignal | undefined }
  const inference = {
    chat: (_request: unknown, options: { signal: AbortSignal }) => 
{
      calls.started += 1
      calls.signal = options.signal
      return (async function* () 
{
        yield { content: "partial" }
        await untilAborted(options.signal)
      })()
    }
  }
  return { calls, inference: inference as unknown as InferenceClient }
}

const chatRequest = { model: "test", messages: [] } as unknown as ChatRequest
const provider = { provider: "llamacpp", modelName: "test", label: "test", apiHostname: "" } as unknown as MoriartyProvider
const bridge = { emit: () => undefined } as unknown as ExtensionBridge

test("stopping mid-stream aborts the request, and no later request starts", async () => 
{
  const generation = new ChatGeneration(bridge, new GenerationTracker())
  const { calls, inference } = streamingClient()
  const reply = generation.generate(inference, chatRequest, provider)
  await new Promise((resolve) => setImmediate(resolve))
  generation.abort("user")
  await reply
  assert.equal(calls.signal?.aborted, true)
  assert.equal(generation.cancelled, true)
  assert.equal(await generation.generate(inference, chatRequest, provider), "")
  assert.equal(calls.started, 1)
  generation.dispose()
})

test("a late provider completion is suppressed after cancellation", async () => 
{
  const emitted: string[] = []
  const recording = { emit: (type: string) => emitted.push(type) } as unknown as ExtensionBridge
  const generation = new ChatGeneration(recording, new GenerationTracker())
  const inference = {
    async *chat() 
{
      yield { content: "partial before stop", finishReason: "stop" as const }
    }
  } as unknown as InferenceClient
  generation.abort("user")
  await generation.generate(inference, chatRequest, provider)
  assert.equal(generation.cancelled, true)
  assert.equal(emitted.filter((type) => type === EVENT_NAME.moriartyOnCompletion).length, 0)
  generation.dispose()
})


test("a held answer still streams its reasoning, and only its text waits for the delivery gate", async () => 
{
  const emitted: string[] = []
  const recording = { emit: (type: string) => emitted.push(type) } as unknown as ExtensionBridge
  const generation = new ChatGeneration(recording, new GenerationTracker())
  const inference = {
    async *chat() 
{
      yield { content: "", reasoning: "Weighing the source" }
      yield { content: "read_file is at lines 218 to 282", finishReason: "stop" as const }
    }
  } as unknown as InferenceClient
  await generation.generate(inference, chatRequest, provider, "", { hold: () => true })
  assert.equal(emitted.filter((type) => type === EVENT_NAME.moriartyOnReasoning).length, 1)
  assert.equal(emitted.filter((type) => type === EVENT_NAME.moriartyOnCompletion).length, 0)
  generation.dispose()
})

test("a held answer released as unverified keeps the reason, with its detail bounded", async () => 
{
  const shown: { content: string; meta?: { unverified?: { reason: string; detail?: string } } }[] = []
  const recording = {
    emit: (type: string, data?: unknown) => 
{
      if (type === EVENT_NAME.moriartyAddMessage) shown.push(data as (typeof shown)[number])
    }
  } as unknown as ExtensionBridge
  const generation = new ChatGeneration(recording, new GenerationTracker())
  const inference = {
    async *chat() 
{
      yield { content: "read_file is at lines 218 to 282", finishReason: "stop" as const }
    }
  } as unknown as InferenceClient
  await generation.generate(inference, chatRequest, provider, "", { hold: () => true })
  assert.equal(shown.length, 0)
  generation.releaseHeld({ reason: "delivery", detail: "x".repeat(400) })
  assert.equal(shown.length, 1)
  assert.equal(shown[0].content, "read_file is at lines 218 to 282")
  assert.equal(shown[0].meta?.unverified?.reason, "delivery")
  assert.equal(shown[0].meta?.unverified?.detail?.length, 300)
  generation.dispose()
})

test("a held answer released without a verdict carries no unverified marker", async () => 
{
  const shown: { meta?: { unverified?: unknown } }[] = []
  const recording = {
    emit: (type: string, data?: unknown) => 
{
      if (type === EVENT_NAME.moriartyAddMessage) shown.push(data as (typeof shown)[number])
    }
  } as unknown as ExtensionBridge
  const generation = new ChatGeneration(recording, new GenerationTracker())
  const inference = {
    async *chat() 
{
      yield { content: "read_file is at lines 218 to 282", finishReason: "stop" as const }
    }
  } as unknown as InferenceClient
  await generation.generate(inference, chatRequest, provider, "", { hold: () => true })
  generation.releaseHeld()
  assert.equal(shown.length, 1)
  assert.equal(shown[0].meta?.unverified, undefined)
  generation.dispose()
})

test("stopping before a request is dispatched starts no model request", async () => 
{
  const generation = new ChatGeneration(bridge, new GenerationTracker())
  const { calls, inference } = streamingClient()
  generation.abort("user")
  assert.equal(await generation.generate(inference, chatRequest, provider), "")
  assert.equal(calls.started, 0)
  generation.dispose()
})


test("a repeated cancel reports one terminal and an idle operation reports none", async () => 
{
  const { events, lifecycle } = recorder()
  assert.equal(lifecycle.cancel("user"), false)
  const pending = lifecycle.run(() => new Promise<never>(() => undefined))
  assert.equal(lifecycle.cancel("user"), true)
  assert.equal(lifecycle.cancel("user"), false)
  assert.equal(await pending, undefined)
  assert.deepEqual(events, ["opened", "terminal"])
})

test("late results of a cancelled operation neither reopen it nor overwrite a newer one", async () => 
{
  const { events, lifecycle } = recorder()
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => 
{
 release = resolve 
})
  let continuationRan = false
  const stale = lifecycle.run(async () => 
{
    await gate
    // A continuation of the cancelled turn must not join or reopen a newer operation.
    await lifecycle.run(async () => 
{
 continuationRan = true 
})
    return "late reply"
  })
  assert.equal(lifecycle.cancel("user"), true)
  assert.equal(await stale, undefined)
  const newer = lifecycle.run(async () => "newer reply")
  release()
  assert.equal(await newer, "newer reply")
  assert.equal(continuationRan, false)
  assert.deepEqual(events, ["opened", "terminal", "opened", "terminal"])
  assert.equal(lifecycle.active, false)
})

test("repetition recovery exhaustion suspends instead of failing or completing", async () =>
{
  const outcomes: string[] = []
  const lifecycle = new OperationLifecycle(() => undefined, (_operationId, outcome) => outcomes.push(outcome))
  const suspended = Object.assign(new Error("repetition recovery exhausted"), { reason: "repetition-recovery-exhausted" })
  await lifecycle.run(async () =>
  {
    throw suspended
  }).catch(() => undefined)
  assert.deepEqual(outcomes, ["paused"])
})

test("each operation has its own id, and the work inside it reports that id, even after cancel", async () => 
{
  const terminals: string[] = []
  const lifecycle = new OperationLifecycle(() => undefined, (operationId) => terminals.push(operationId))
  let inside: string | undefined
  await lifecycle.run(async () => 
{
    inside = lifecycle.contextOperationId
  })
  assert.equal(inside, terminals[0])

  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => 
{
 release = resolve 
})
  let abandoned: string | undefined
  let abandonedCancelled = false
  const pending = lifecycle.run(async () => 
{
    await gate
    abandoned = lifecycle.contextOperationId
    abandonedCancelled = lifecycle.contextCancelled
  })
  const cancelled = lifecycle.operationId
  lifecycle.cancel("user")
  await pending
  release()
  await new Promise((resolve) => setTimeout(resolve, 0))

  assert.notEqual(cancelled, terminals[0])
  assert.equal(terminals[1], cancelled)
  assert.equal(abandoned, cancelled)
  assert.equal(abandonedCancelled, true)
  assert.equal(lifecycle.contextCancelled, false)
  assert.notEqual(terminals[0], terminals[1])
})

test("operation ids stay unique across sequential operations, so a persisted task never matches a new one", async () => 
{
  const terminals: string[] = []
  const lifecycle = new OperationLifecycle(() => undefined, (operationId) => terminals.push(operationId))
  for (let index = 0; index < 5; index += 1) 
{
    await lifecycle.run(async () => undefined)
  }
  assert.equal(new Set(terminals).size, 5)
})

test("an operation's terminal state is the one its run reached; a later claim cannot reopen it", async () => 
{
  const { events, lifecycle } = recorder()
  const capture = new CommandCapture({ command: "npm test", cwd: "/tmp", executionId: "exec-op", captureMode: "pipes" })
  await lifecycle.run(async () => 
{
    capture.launch()
    capture.record("stdout", Buffer.from("running\n"))
    capture.settle({ terminationReason: "timeout" })
    assert.equal(capture.facts().state, "timed_out")
    assert.equal(lifecycle.active, true, "the operation is still open while its run is unsettled")
    capture.settle({ exitCode: 0, terminationReason: "exit" })
    assert.equal(capture.facts().state, "timed_out", "a run that timed out is not rewritten as a success")
    assert.equal(capture.facts().exitCode, undefined, "no exit code is claimed for it")
  })
  assert.deepEqual(events, ["opened", "terminal"])
  assert.equal(capture.facts().executed, true, "the run happened; only its ending was a timeout")
})

test("an engine that stops mid-stream records the failure on what it wrote, not a completion", async () => 
{
  const shown: { content: string; meta?: ReplyMeta }[] = []
  const recording = {
    emit: (type: string, data?: unknown) => 
{
      if (type === EVENT_NAME.moriartyAddMessage) shown.push(data as (typeof shown)[number])
    }
  } as unknown as ExtensionBridge
  const generation = new ChatGeneration(recording, new GenerationTracker())
  const inference = {
    async *chat() 
{
      yield { content: "half an answer" }
      throw toInferenceError(new Error("the inference engine terminated (500)"))
    }
  } as unknown as InferenceClient
  await generation.generate(inference, chatRequest, provider)
  assert.equal(shown.length, 2)
  assert.equal(shown[0].content, "half an answer")
  assert.equal(shown[0].meta?.ended?.outcome, "failed")
  assert.match(shown[0].meta?.ended?.reason ?? "", /the inference engine terminated/)
  assert.equal(shown[1].meta?.ended?.outcome, "failed", "the failure notice itself is not a completed reply")
  generation.dispose()
})
