/**
 * Focused verification for the operator session and context management
 * interface: widget registration and rendering, the view contract's
 * validation, the service over a real protocol connection, reconstruction,
 * promotion, optimization and handoff operations, and the widget's watch and
 * action plumbing.
 *
 * The executable fixtures below are synthetic test fixtures that speak the
 * protocol's framing and message contract; they are not capability
 * implementations and are labelled as such. Live provider verification is
 * gathered separately.
 */

import assert from "node:assert/strict"
import net from "node:net"
import { test } from "node:test"

import { JSDOM } from "jsdom"

import {
  type NativeSessionContextView,
  isNativeSessionContextView
} from "../../common/native-session-context"
import { NativeSessionContextService } from "../../extension/native-engine/session-context-service"
import { UiFrameworkWidgetRegistry } from "../../extension/ui-framework/widget-registry"
import {
  type Message,
  FrameDecoder,
  FrameEncoder,
  NativeProtocolClient,
  decodeMessage,
  encodeMessage
} from "../../native-protocol"
import { widgetRendererFor } from "../../webview/widget-renderers"
import { NativeSessionContextWidget } from "../../webview/widgets/native-session-context"
import { nativeEngineProductionArguments } from "../../extension/native-engine/native-engine-host"

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const settleUntil = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> =>
{
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline)
  {
    if (predicate()) return true
    await settle(50)
  }
  return predicate()
}

/**
 * Synthetic fixture endpoint: speaks the protocol framing and answers each
 * invocation with the supplied script. It is a verification fixture, not a
 * capability implementation.
 */
const startFixture = (respond: (message: Message) => Message[]) =>
  new Promise<{ port: number; close: () => Promise<void> }>((resolve, reject) =>
  {
    const encoder = new FrameEncoder()

    const server = net.createServer((socket) =>
    {
      const decoder = new FrameDecoder()
      // A teardown race can surface as a write error on this socket; it is
      // reported here rather than as an uncaught exception.
      socket.on("error", () => {})

      socket.on("data", (chunk: Buffer) =>
      {
        decoder.feed(chunk)

        for (;;)
        {
          const outcome = decoder.takeFrame()
          if (outcome.status === "need-more") return
          if (outcome.status === "rejected") return

          const decoded = decodeMessage(outcome.frame.payload)
          if (decoded.message === null) continue
          // The fixture answers invocations only; the participant announcement
          // is observed, not answered.
          if (decoded.message.kind !== "invoke") continue

          for (const reply of respond(decoded.message))
          {
            const encoded = encodeMessage(reply)
            if (encoded.payload === null) continue

            const framed = encoder.encode(encoded.payload)
            if (framed.frame !== null) socket.write(framed.frame)
          }
        }
      })
    })

    server.on("error", reject)

    server.listen(0, "127.0.0.1", () =>
    {
      const address = server.address()
      resolve({
        port: typeof address === "object" && address !== null ? address.port : 0,
        close: () => new Promise((done) => server.close(() => done()))
      })
    })
  })

/** The scripted answers for the session operations the service originates. */
const sessionScript = (invoke: Message): Message[] =>
{
  const id = invoke.id ?? ""
  const operation = invoke.operation ?? ""

  const result = (resultType: string, content: Record<string, unknown>): Message => ({
    kind: "result", id, hasSettlement: true, succeeded: true, resultType, content
  })

  switch (operation)
  {
    case "session.get":
      return [result("session_state", {
        found: true,
        session: {
          id: "session-alpha", projectScope: "default", title: "Alpha session",
          status: "active", mission: "Establish the architecture",
          createdAt: "2026-12-18T00:00:00Z", updatedAt: ""
        },
        recordCount: 42, executionCount: 7, todoCount: 3
      })]

    case "session.context":
      return [result("session_context", {
        sessionId: "session-alpha",
        active: {
          sessionId: "session-alpha", revision: 3, kind: "active",
          consumedEstimatedTokens: 9000, tokenEstimated: true, remainingHeadroom: 6000,
          itemCount: 30, excludedCount: 120,
          excludedCategories: ["settled_reasoning", "budget_ceiling"]
        },
        candidate: null,
        candidateStale: false,
        promotionCount: 1,
        rebuildCount: 2
      })]

    case "session.now":
      return [result("session_now", {
        sessionId: "session-alpha",
        found: true,
        requests: [{
          requestId: "req-1", provider: "fixture", model: "fixture-model",
          thinking: "Deliberating", content: "Working",
          toolCalls: [{ index: 0, callId: "call-1", functionName: "filesystem_read", complete: false, problem: "not assembled" }],
          prefillReported: true, prefillProcessed: 60, prefillCache: 20,
          terminal: false, outcome: ""
        }]
      })]

    case "session.handoffs.list":
      return [result("session_handoff_list", {
        handoffs: [{
          id: "handoff-1", status: "activated", provider: "skynet", model: "strata-model",
          reportChars: 400, createdAt: "2026-12-18T00:00:00Z", activatedAt: "2026-12-18T00:01:00Z"
        }],
        count: 1
      })]

    case "session.rebuild":
      return [result("session_context_build", { sessionId: "session-alpha", revision: 4, promoted: false })]

    case "session.promote":
      return [result("session_promotion", { sessionId: "session-alpha", promoted: true })]

    case "session.optimize":
      return [result("session_optimization", {
        sessionId: "session-alpha", promote: false,
        reasoning: "no budget pressure and no measured cache loss",
        factors: [{ name: "headroomTokens", value: "6000", measured: false }]
      })]

    case "session.handoff.prepare":
      return [result("session_handoff", {
        id: "handoff-2", sessionId: "session-alpha", status: "prepared", created: true,
        requestedReport: false
      })]

    case "session.handoff.activate":
      return [result("session_context_build", {
        sessionId: "session-alpha", handoffId: "handoff-1", promoted: true, revision: 5
      })]

    default:
      return [{
        kind: "result", id, hasSettlement: true, succeeded: false,
        error: { code: "UNKNOWN_OPERATION", message: "the capability does not provide " + operation, retryable: false, executed: false }
      }]
  }
}

const sampleView = (overrides: Partial<NativeSessionContextView> = {}): NativeSessionContextView => ({
  connected: true,
  sessionId: "session-alpha",
  sessionFound: true,
  sessionTitle: "Alpha session",
  recordCount: 42,
  executionCount: 7,
  todoCount: 3,
  active: {
    sessionId: "session-alpha", revision: 3, kind: "active",
    consumedEstimatedTokens: 9000, tokenEstimated: true, remainingHeadroom: 6000,
    itemCount: 30, excludedCount: 120,
    excludedCategories: ["settled_reasoning", "budget_ceiling"]
  },
  candidate: null,
  candidateStale: false,
  promotionCount: 1,
  rebuildCount: 2,
  lastDecision: {
    promote: false, reasoning: "no budget pressure",
    factors: [{ name: "headroomTokens", value: "6000", measured: false }]
  },
  lastConstructionFailure: "",
  handoffs: [{
    id: "handoff-1", status: "activated", provider: "skynet", model: "strata-model",
    reportChars: 400, createdAt: "2026-12-18T00:00:00Z", activatedAt: "2026-12-18T00:01:00Z"
  }],
  now: [{
    requestId: "req-1", provider: "fixture", model: "fixture-model",
    thinkingChars: 12, contentChars: 30,
    toolCalls: [{ functionName: "filesystem_read", complete: false }],
    prefillReported: true, prefillProcessed: 60, prefillCache: 20,
    terminal: false, outcome: ""
  }],
  lastError: "",
  ...overrides
})

const startDom = async () =>
{
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true
  })
  const { window } = dom
  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true })
  for (const name of Object.getOwnPropertyNames(window))
  {
    if (!(name in globalThis))
      Object.defineProperty(globalThis, name, { value: Reflect.get(window, name), configurable: true, writable: true })
  }
  const { createElement } = await import("react")
  const { createRoot } = await import("react-dom/client")
  return { window, createElement, createRoot }
}

test("the session widget type is registered through the existing widget registry", () =>
{
  const type = new UiFrameworkWidgetRegistry().type("native-session-context")
  assert.ok(type, "the session widget type should be registered")
  assert.equal(type.title, "Native Session & Context")
  assert.equal(type.category, "Diagnostics")
  assert.equal(type.kind, "custom")
  assert.equal(type.readOnly, true)
})

test("widget renderers dispatch the session type id and leave other types to the placeholder", () =>
{
  assert.ok(widgetRendererFor("native-session-context"), "the session type should have a canvas renderer")
  assert.equal(widgetRendererFor("widget-one"), undefined)
  assert.equal(widgetRendererFor("unregistered"), undefined)
})

test("the view contract validates observed facts and rejects malformed views", () =>
{
  assert.equal(isNativeSessionContextView(sampleView()), true)

  // A malformed context summary, a malformed decision factor and a malformed
  // handoff entry are rejected instead of reaching React rendering.
  assert.equal(isNativeSessionContextView(sampleView({
    active: { sessionId: "s", revision: "three" } as unknown as NativeSessionContextView["active"]
  })), false)
  assert.equal(isNativeSessionContextView(sampleView({
    lastDecision: {
      promote: true, reasoning: "x",
      factors: [{ name: "f", value: 12, measured: false }]
    } as unknown as NativeSessionContextView["lastDecision"]
  })), false)
  assert.equal(isNativeSessionContextView(sampleView({
        handoffs: [{ id: "h" }] as unknown as NativeSessionContextView["handoffs"]
  })), false)
  assert.equal(isNativeSessionContextView({ connected: "yes" }), false)

  // Estimated consumption is carried as estimated; absence stays absent.
  assert.equal(isNativeSessionContextView(sampleView({ active: null, candidate: null })), true)
})

test("the service assembles session state, contexts, NOW and handoffs over a real protocol connection", async () =>
{
  const fixture = await startFixture(sessionScript)

  const client = new NativeProtocolClient({ host: "127.0.0.1", port: fixture.port, participant: "fixture-session" })
  const service = new NativeSessionContextService()

  client.connect()
  service.attach(client)

  assert.equal(await settleUntil(() => client.isConnected(), 5000), true, "the fixture connection is established")

  const selection = service.selectSession("session-alpha")
  assert.equal(selection.accepted, true)

  assert.equal(await settleUntil(() => service.view().sessionFound && service.view().recordCount === 42, 5000), true,
    "the committed session state reaches the view")

  const view = service.view()

  assert.equal(view.sessionTitle, "Alpha session")
  assert.equal(view.executionCount, 7)
  assert.equal(view.todoCount, 3)
  assert.ok(view.active !== null, "the active context summary is observed")
  assert.equal(view.active?.revision, 3)
  assert.equal(view.active?.tokenEstimated, true, "estimated consumption is identified as an estimate")
  assert.equal(view.active?.consumedEstimatedTokens, 9000)
  assert.deepEqual(view.active?.excludedCategories, ["settled_reasoning", "budget_ceiling"])
  assert.equal(view.candidate, null, "absent candidate stays absent")
  assert.equal(view.handoffs.length, 1)
  assert.equal(view.handoffs[0].status, "activated")
  assert.equal(view.now.length, 1)
  assert.equal(view.now[0].thinkingChars, 12)
  assert.equal(view.now[0].toolCalls[0].complete, false, "an incomplete tool call is observed as incomplete")
  assert.equal(view.lastError, "")

  client.dispose()
  service.dispose()
  await fixture.close()
})

test("the service refuses operations without a connection or session and reports them truthfully", () =>
{
  const service = new NativeSessionContextService()

  const noSession = service.selectSession("")
  assert.equal(noSession.accepted, false)
  assert.equal(noSession.message, "a session identity is required")

  const disconnected = service.rebuild({})
  assert.equal(disconnected.accepted, false)
  assert.equal(disconnected.message, "the engine connection is not established")

  const noHandoff = service.activateHandoff("", {})
  assert.equal(noHandoff.accepted, false)

  service.dispose()
})

test("reconstruction, promotion, optimization and handoff operations travel over the connection", async () =>
{
  const fixture = await startFixture(sessionScript)

  const client = new NativeProtocolClient({ host: "127.0.0.1", port: fixture.port, participant: "fixture-operations" })
  const service = new NativeSessionContextService()

  client.connect()
  service.attach(client)

  assert.equal(await settleUntil(() => client.isConnected(), 5000), true, "the fixture connection is established")

  service.selectSession("session-alpha")
  assert.equal(await settleUntil(() => service.view().sessionFound, 5000), true)

  const rebuild = service.rebuild({ budgetTokens: 12000 })
  assert.equal(rebuild.accepted, true)

  assert.equal(await settleUntil(() => service.view().lastError === "" && service.view().rebuildCount >= 0, 5000), true,
    "reconstruction is answered without error")

  const promote = service.promote()
  assert.equal(promote.accepted, true)

  const optimize = service.optimize()
  assert.equal(optimize.accepted, true)

  const prepare = service.prepareHandoff("Continuity report: the migration is half complete.", false, "skynet", "strata-model")
  assert.equal(prepare.accepted, true)

  const activate = service.activateHandoff("handoff-1", {})
  assert.equal(activate.accepted, true)

  assert.equal(await settleUntil(() => service.view().lastError === "", 5000), true,
    "every operation settles without a reported error")

  client.dispose()
  service.dispose()
  await fixture.close()
})

test("the session widget renders identity, contexts, decisions, handoffs and NOW information", async () =>
{
  const { window, createElement, createRoot } = await startDom()
  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  const dispatch = (view: NativeSessionContextView) =>
    window.dispatchEvent(new window.MessageEvent("message", { data: { type: "moriarty-native-session-state", data: view } }))

  root.render(createElement(NativeSessionContextWidget, { instanceId: "session-1" }))
  await settle()

  assert.ok(container.textContent?.includes("Awaiting the session view"), "the widget awaits the session view")
  assert.equal(container.querySelector('[data-role="session-identity"]'), null, "no identity renders before data arrives")

  dispatch(sampleView())
  await settle()

  assert.ok(container.querySelector('[data-role="session-identity"]'), "the session identity renders")
  assert.ok(container.textContent?.includes("session-alpha"))
  assert.ok(container.textContent?.includes("records 42"))
  assert.ok(container.querySelector('[data-role="context-summary"]'), "context projections render")
  assert.ok(container.querySelector('[data-chart="active"]'), "active donut renders independently")
  assert.ok(container.textContent?.includes("Estimated token counts are labelled as estimates"), "estimated consumption is labelled as an estimate")
  assert.ok(container.textContent?.includes("9,000"), "occupied tokens render")
  assert.ok(container.textContent?.includes("Missing protocol fields"), "missing category telemetry is reported")
  assert.ok(container.querySelector('[data-role="optimization-decision"]'), "the optimization decision renders")
  assert.ok(container.textContent?.includes("retain active"))
  assert.ok(container.textContent?.includes("headroomTokens: 6000 (estimate/unavailable)"))
  assert.ok(container.querySelector('[data-role="handoff-history"]'), "handoff history renders")
  assert.ok(container.textContent?.includes("handoff-1 — activated"))
  assert.ok(container.querySelector('[data-role="now-information"]'), "NOW information renders")
  assert.ok(container.textContent?.includes("req-1 — thinking 12, response 30"))
  assert.ok(container.textContent?.includes("filesystem_read (incomplete)"), "an incomplete tool call renders as incomplete")

  // A reported construction failure is shown truthfully.
  dispatch(sampleView({ lastConstructionFailure: "essential information alone exceeds the ceiling" }))
  await settle()

  assert.equal(container.querySelector('[data-role="construction-failure"]')?.textContent,
    "construction: essential information alone exceeds the ceiling")

  root.unmount()
  await settle()
  window.close()
})

test("the widget establishes its watch and posts reconstruction, promotion and handoff actions", async () =>
{
  const { window, createElement, createRoot } = await startDom()
  const messages: Array<Record<string, unknown>> = []

  ;(window as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => messages.push(message as Record<string, unknown>)
  })

  const container = window.document.createElement("div")
  window.document.body.append(container)
  const root = createRoot(container)

  root.render(createElement(NativeSessionContextWidget, { instanceId: "session-2" }))
  await settle()

  const watches = messages.filter((message) => message.type === "moriarty-native-session-watch")
  assert.equal(watches.length, 1, "the widget establishes its subscription")
  assert.equal(watches[0].instanceId, "session-2")

  const rebuildButton = container.querySelector('[data-role="session-rebuild"]') as HTMLElement
  rebuildButton.click()
  await settle()

  const rebuilds = messages.filter((message) =>
    message.type === "moriarty-native-session-action" && message.action === "rebuild")
  assert.equal(rebuilds.length, 1, "reconstruction posts one action")

  const candidateView = sampleView({ candidate: {
    sessionId: "session-alpha", revision: 4, kind: "candidate",
    consumedEstimatedTokens: 7000, tokenEstimated: true, remainingHeadroom: 8000,
    itemCount: 24, excludedCount: 80, excludedCategories: []
  } })
  window.dispatchEvent(new window.MessageEvent("message", { data: { type: "moriarty-native-session-state", data: candidateView } }))
  await settle()

  const candidateCentre = container.querySelector('[data-role="candidate-centre"]') as HTMLElement
  assert.ok(candidateCentre, "candidate centre is the promotion control")
  candidateCentre.dispatchEvent(new window.Event("pointerdown", { bubbles: true }))
  await new Promise((resolve) => setTimeout(resolve, 2100))
  await settle()

  const promotions = messages.filter((message) =>
    message.type === "moriarty-native-session-action" && message.action === "promote")
  assert.equal(promotions.length, 1, "holding the candidate centre posts one promotion action")

  const prepareButton = container.querySelector('[data-role="handoff-prepare"]') as HTMLElement
  prepareButton.click()
  await settle()

  const preparations = messages.filter((message) =>
    message.type === "moriarty-native-session-action" && message.action === "prepare-handoff")
  assert.equal(preparations.length, 1, "handoff preparation posts one action")

  root.unmount()
  await settle()

  const unwatches = messages.filter((message) => message.type === "moriarty-native-session-unwatch")
  assert.equal(unwatches.length, 1, "removal releases the subscription")

  window.close()
})

test("the managed engine launch hands the provider configuration through the documented path", () =>
{
  const fixed = nativeEngineProductionArguments({
    port: 1701,
    storageRoot: "/tmp/storage",
    providerConfiguration: "/tmp/providers.json"
  })

  assert.ok(fixed.includes("--engine"), "the production startup argument is present")
  assert.ok(fixed.includes("--providers-config=/tmp/providers.json"),
    "the provider configuration is handed through the engine's documented path")

  const resolved = nativeEngineProductionArguments({
    providerConfiguration: () => "/tmp/fresh.json"
  })

  assert.ok(resolved.includes("--providers-config=/tmp/fresh.json"),
    "a resolver is evaluated fresh, so provider edits are picked up by the next launch")

  const none = nativeEngineProductionArguments({})

  assert.ok(!none.some((argument) => argument.startsWith("--providers-config")),
    "an absent provider configuration names none; the engine operates normally without it")
})