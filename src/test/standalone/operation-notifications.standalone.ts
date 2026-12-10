import assert from "node:assert/strict"
import { test } from "node:test"

import { OperationLifecycle } from "../../extension/chat/operation-lifecycle"
import { buildOperationNotification, notifyOperationTerminal, operationNotificationConfig, type OperationNotificationEvent, OperationNotifier } from "../../extension/chat/operation-notifications"
import { notifyApprovalRequired } from "../../extension/chat/operation-notifications"
import { ToolSteps } from "../../extension/chat/tool-steps"

const all: OperationNotificationEvent[] = ["completed", "failed", "step-limit", "approval-required", "paused"]

test("notification payload is concise and contains identity and timestamp", () => 
{
  const payload = buildOperationNotification("completed", "project", "conversation", "done", () => new Date("2025-01-01T00:00:00.000Z"))
  assert.deepEqual(payload, { event: "completed", projectId: "project", conversationId: "conversation", timestamp: "2025-01-01T00:00:00.000Z", status: "done" })
})

test("notifications are disabled by default and filter selected events", async () => 
{
  const calls: string[] = []
  let enabled = false
  const notifier = new OperationNotifier(() => ({ enabled, executable: "notify", args: [], events: ["failed"] }), { error: () => undefined }, async (_exe, _args, payload) => 
{
 calls.push(payload) 
})
  notifier.notify("a", "failed", "p", "c", "failed")
  enabled = true
  notifier.notify("b", "completed", "p", "c", "done")
  notifier.notify("c", "failed", "p", "c", "failed")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(JSON.parse(calls[0]).event, "failed")
})

test("workspace trust removes external notification settings and transport", () => 
{
  const settings = {
    get<T>(section: string, fallback: T): T 
{
      const values: Record<string, unknown> = {
        "operationNotifications.enabled": true,
        "operationNotifications.executable": "/trusted/notify",
        "operationNotifications.args": ["--json"],
        "operationNotifications.events": all,
        "operationNotifications.desktopMode": "always",
        "operationNotifications.desktopEvents": all
      }
      return (section in values ? values[section] : fallback) as T
    }
  }

  const trusted = operationNotificationConfig(true, settings, false, false)
  assert.equal(trusted.enabled, true)
  assert.equal(trusted.executable, "/trusted/notify")
  assert.deepEqual(trusted.args, ["--json"])

  const untrusted = operationNotificationConfig(false, settings, false, false)
  assert.equal(untrusted.enabled, false)
  assert.equal(untrusted.executable, "")
  assert.deepEqual(untrusted.args, [])
})

test("duplicate occurrence is dispatched once and asynchronous failure is logged", async () => 
{
  const errors: string[] = []
  let calls = 0
  const notifier = new OperationNotifier(() => ({ enabled: true, executable: "notify", args: ["--json"], events: all }), { error: (message) => errors.push(String(message)) }, async () => 
{
    calls += 1
    throw new Error("spawn failed")
  })
  notifier.notify("same", "paused", "p", "c", "paused")
  notifier.notify("same", "paused", "p", "c", "paused")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 1)
  assert.deepEqual(errors, ["[Operation notification] spawn failed"])
})

test("actual operation lifecycle classifies rejected work as failed, never completed", async () => 
{
  const events: OperationNotificationEvent[] = []
  const notifier = new OperationNotifier(() => ({ enabled: true, executable: "notify", args: [], events: all }), { error: () => undefined }, async (_exe, _args, payload) => 
{
 events.push(JSON.parse(payload).event) 
})
  let id = "operation-failure"
  const lifecycle = new OperationLifecycle(() => undefined, (operationId, outcome) => 
{
    id = operationId
    notifier.notify(operationId, outcome === "completed" ? "completed" : "failed", "project", "conversation", outcome)
  })
  await assert.rejects(lifecycle.run(async () => 
{
 throw new Error("provider failed") 
}), /provider failed/)
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ["failed"])
  assert.notEqual(id, "operation-failure")
})

test("successful operation lifecycle emits exactly one completion notification", async () => 
{
  const events: OperationNotificationEvent[] = []
  const notifier = new OperationNotifier(() => ({ enabled: true, executable: "notify", args: [], events: all }), { error: () => undefined }, async (_exe, _args, payload) => 
{
 events.push(JSON.parse(payload).event) 
})
  const lifecycle = new OperationLifecycle(() => undefined, (operationId, outcome) => 
{
    notifier.notify(operationId, outcome === "completed" ? "completed" : "failed", "project", "conversation", outcome)
  })
  await lifecycle.run(async () => "ok")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ["completed"])
})

test("pause and step-limit lifecycle paths notify terminal events without completion; cancellation fails", async () => 
{
  for (const scenario of [
    { name: "pause", outcome: "cancelled" as const, options: { paused: true }, expected: "paused" as const },
    { name: "step limit", outcome: "completed" as const, options: { stepLimit: true }, expected: "step-limit" as const },
    { name: "cancellation", outcome: "cancelled" as const, options: {}, expected: "failed" as const }
  ]) 
{
    const events: OperationNotificationEvent[] = []
    const notifier = new OperationNotifier(
      () => ({ enabled: true, executable: "notify", args: [], events: all }),
      { error: () => undefined },
      async (_exe, _args, payload) => 
{
 events.push(JSON.parse(payload).event) 
}
    )
    let operationId = ""
    const lifecycle = new OperationLifecycle(
      () => undefined,
      (id, outcome) => 
{
        operationId = id
        notifyOperationTerminal(notifier, id, outcome, "project", "conversation", scenario.options)
      }
    )
    if (scenario.name === "pause" || scenario.name === "cancellation") 
{
      const work = lifecycle.run(() => new Promise<string>(() => undefined))
      await new Promise((resolve) => setImmediate(resolve))
      lifecycle.cancel(scenario.name)
      await work
    }
 else 
{
      await lifecycle.run(async () => "step limit reached")
    }
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(operationId)
    assert.deepEqual(events, [scenario.expected])
    assert.equal((events as OperationNotificationEvent[]).includes("completed"), false)
  }
})

test("approval integration notifies each distinct request once", async () => 
{
  const events: string[] = []
  const notifier = new OperationNotifier(() => ({ enabled: true, executable: "notify", args: [], events: all }), { error: () => undefined }, async (_exe, _args, payload) => 
{
 events.push(payload) 
})
  const emitted: import("../../common/types").ToolStepView[][] = []
  const steps = new ToolSteps((snapshot) => 
{
    emitted.push(snapshot)
    const waiting = snapshot.filter((step) => step.status === "waiting" && step.approvalRequestId)
    for (const step of waiting) notifyApprovalRequired(notifier, "operation-1", step.approvalRequestId!, "project", "conversation")
  })
  steps.reset()
  steps.start({ id: "approval-1", name: "shell", args: {} })
  const first = steps.approve("command one")
  await new Promise((resolve) => setImmediate(resolve))
  const firstSnapshot = emitted.at(-1)!
  // Re-delivering the same waiting snapshot must not duplicate the request.
  for (const step of firstSnapshot.filter((item) => item.status === "waiting")) notifyApprovalRequired(notifier, "operation-1", step.approvalRequestId!, "project", "conversation")
  steps.answer("approval-1", true)
  await first
  steps.start({ id: "approval-2", name: "shell", args: {} })
  const second = steps.approve("command two")
  await new Promise((resolve) => setImmediate(resolve))
  steps.answer("approval-2", true)
  await second
  await new Promise((resolve) => setImmediate(resolve))
  const payloads = events.map((payload) => JSON.parse(payload))
  assert.deepEqual(payloads.map((payload) => payload.event), ["approval-required", "approval-required"])
  assert.deepEqual(payloads.map((payload) => payload.status), ["Operation requires user approval", "Operation requires user approval"])
})

test("desktop transport honors independent mode and selection and preserves external delivery on desktop failure", async () => 
{
  const delivered: string[] = []
  const errors: string[] = []
  const notifier = new OperationNotifier(
    () => ({ enabled: true, executable: "external", args: [], events: ["failed"], desktopMode: "always", desktopEvents: ["completed"], windowFocused: false }),
    { error: (message) => errors.push(String(message)) },
    async (_exe, _args, payload) => 
{
 delivered.push(`external:${JSON.parse(payload).event}`) 
},
    async () => 
{
 throw new Error("desktop unavailable") 
}
  )
  notifier.notify("failed-1", "failed", "/workspace/example", "c1", "failed")
  notifier.notify("complete-1", "completed", "/workspace/example", "c1", "done")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(delivered, ["external:failed"])
  assert.deepEqual(errors, ["[Desktop notification] desktop unavailable"])
})

test("desktop focus mode is opt-in and remote extension hosts do not notify remote desktop", async () => 
{
  const calls: string[] = []
  const notifier = new OperationNotifier(
    () => ({ enabled: false, executable: "", args: [], events: [], desktopMode: "windowNotFocused", desktopEvents: ["paused"], windowFocused: false, remoteHost: true }),
    { error: (message) => calls.push(String(message)) },
    async () => 
{
 calls.push("external") 
},
    async () => 
{
 calls.push("desktop") 
}
  )
  notifier.notify("pause", "paused", "/workspace/example", "c1", "paused")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ["[Operation notification] Local desktop notifications are unavailable from a remote extension host"])
})

test("desktop notification mode off suppresses desktop transport", async () => 
{
  let calls = 0
  const notifier = new OperationNotifier(
    () => ({ enabled: false, executable: "", args: [], events: [], desktopMode: "off", desktopEvents: all, windowFocused: false }),
    { error: () => undefined },
    async () => 
{
 calls += 1 
},
    async () => 
{
 calls += 1 
}
  )
  notifier.notify("off", "completed", "p", "c", "done")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls, 0)
})
