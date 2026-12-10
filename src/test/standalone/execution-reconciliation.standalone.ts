import assert from "assert"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { ToolStepView } from "../../common/types"
import {
  allIntentTasksComplete,
  classifyUnresolvedPlan,
  continuationContext,
  ExecutionReconciliationController,
  forbiddenDeleteReason,
  unresolvedPlanMessage
} from "../../extension/chat/execution-reconciliation"
import { ToolSteps } from "../../extension/chat/tool-steps"
import { taskRequiresWorkspaceChanges } from "../../extension/todos/deterministic-verifier"

test("completed mutation warnings stay done and retain warning presentation severity", () => 
{
  let latest: ToolStepView[] = []
  const steps = new ToolSteps((list) => 
{
 latest = list 
})
  steps.start({ id: "edit-1", name: "edit_lines", args: { path: "panel.tsx" } })
  steps.finish({
    id: "edit-1",
    index: 0,
    mode: "native",
    name: "edit_lines",
    summary: "edit_lines warning · save completed; requested edits are not fully verified",
    output: "{\"ok\":true,\"save\":\"completed\",\"requested_edits\":\"partial\"}",
    severity: "warning",
    failed: undefined,
    promptChars: 100
  })
  assert.equal(latest[0].status, "done")
  assert.equal(latest[0].severity, "warning")
  assert.match(latest[0].summary, /^edit_lines warning/)
})

test("tool steps are emitted when each call starts and finish updates in place", () => 
{
  const sent: string[] = []
  const steps = new ToolSteps((list) => sent.push(list.map((step) => `${step.id}:${step.status}`).join(",")))
  steps.start({ id: "t1", name: "read_file", args: { path: "a.ts" } })
  assert.equal(sent.length, 1)
  assert.equal(sent[0], "t1:running", "a running call is visible before its result exists")
  steps.finish({ id: "t1", index: 0, mode: "native", output: "ok", failed: false, summary: "1 line of output" } as never)
  assert.equal(sent[sent.length - 1], "t1:done")
})

test("the no-progress reason reports the number of no-progress turns actually counted", () => 
{
  const controller = new ExecutionReconciliationController()
  assert.equal(controller.continueExecution("same-failure").continue, true)
  const blocked = controller.continueExecution("same-failure")
  assert.equal(blocked.continue, false)
  assert.match(blocked.reason ?? "", /for 2 consecutive turns/)
})

test("an incomplete implementation turn is independently continued once", () => 
{
  const controller = new ExecutionReconciliationController()
  const decision = controller.continueExecution("no-edits:no-tool-success")
  assert.equal(decision.continue, true)
  assert.equal(decision.state, "continue")
  assert.equal(controller.claimContinuation(), true)
  assert.equal(controller.claimContinuation(), false)
  controller.continuationStarted()
  assert.equal(controller.claimContinuation(), true)
})

test("accepted and analysis-only turns do not cause unnecessary retries", () => 
{
  const controller = new ExecutionReconciliationController()
  assert.equal(controller.advanceAcceptedTask("verified", true).state, "accepted")
  assert.equal(controller.claimContinuation(), false)
  assert.equal(taskRequiresWorkspaceChanges([{ id: "explain", description: "Explain how the todo panel works", verification: { kind: "evidence_lookup_completed" } }]), false)
  assert.equal(taskRequiresWorkspaceChanges([{ id: "modify", description: "Modify the todo panel to be compact", verification: { kind: "workspace_mutation" } }]), true)
})

test("retry and no-progress limits block repetitive execution", () => 
{
  const controller = new ExecutionReconciliationController({ maxIterations: 4, maxNoProgress: 2 })
  assert.equal(controller.continueExecution("same-failure").continue, true)
  assert.equal(controller.continueExecution("same-failure").continue, false)
  assert.equal(controller.state, "blocked")
})

test("deleting a named component as a recovery attempt is rejected but authorized deletion remains possible", () => 
{
  assert.match(forbiddenDeleteReason("Modify src/webview/todo-panel.tsx", "src/webview/todo-panel.tsx") ?? "", /conflicts/)
  assert.equal(forbiddenDeleteReason("Delete src/webview/todo-panel.tsx", "src/webview/todo-panel.tsx"), undefined)
  assert.match(forbiddenDeleteReason("Modify src/webview/todo-panel.tsx and remove obsolete CSS", "src/webview/todo-panel.tsx") ?? "", /conflicts/)
  assert.equal(forbiddenDeleteReason("Modify the panel", "src/webview/todo-panel.tsx"), undefined)
})

test("continuation context stays bounded and marks prior prose as untrusted", () => 
{
  const message = continuationContext({
    goal: "modify panel",
    constraints: ["no new dependencies"],
    task: "implement collapse",
    criteria: ["cards collapse"],
    guidance: ["No file edits were verified"],
    finalResponse: "Done"
  })
  assert.ok(message.length <= 6000)
  assert.match(message, /untrusted claim/)
  assert.match(message, /No file edits were verified/)
})

test("a tool result that could not be recorded stays blocking for the whole request, across continuations", () => 
{
  const execution = new ExecutionReconciliationController({ maxIterations: 8, maxNoProgress: 2 })
  assert.equal(execution.hasUnrecordedTool, false)
  execution.markUnrecordedTool()
  assert.equal(execution.hasUnrecordedTool, true)
  assert.equal(execution.advanceAcceptedTask("next-task").continue, true)
  execution.continuationStarted()
  assert.equal(execution.hasUnrecordedTool, true, "a later continuation must not forget the unrecorded effect")
  assert.equal(execution.continueExecution("retry", "criteria").continue, true)
  assert.equal(execution.hasUnrecordedTool, true)
})

test("cancellation prevents dispatching a continuation", () => 
{

  const controller = new ExecutionReconciliationController()
  controller.cancel()
  assert.equal(controller.continueExecution("no-progress").state, "cancelled")
  assert.equal(controller.claimContinuation(), false)
})


test("a repeated runtime inventory snapshot is progress once per controller and cannot reset the no-progress budget", () => 
{
  const inventory = { toolName: "twinny_runtime_inventory", arguments: {}, failed: false }
  const controller = new ExecutionReconciliationController({ maxIterations: 8, maxNoProgress: 2 })
  assert.equal(controller.recordEvidence({ observations: [inventory], passedCriteria: [] }), "observations", "the first snapshot is initial context")
  assert.equal(controller.recordEvidence({ observations: [inventory], passedCriteria: [] }), "none", "the same snapshot is not new evidence")
  assert.equal(controller.continueExecution("task", "observations").continue, true)
  assert.equal(controller.continueExecution("task", "none").continue, true)
  const stopped = controller.continueExecution("task", "none")
  assert.equal(stopped.continue, false)
  assert.match(stopped.reason ?? "", /no measurable progress for 2 consecutive turns/)
})

test("a provider failure resumes only while it keeps producing evidence, and stops on repetition", () => 
{
  const nonRetryable = new ExecutionReconciliationController({ maxIterations: 8, maxNoProgress: 2 })
  assert.equal(nonRetryable.providerFailed(false, "observations").continue, false)
  assert.equal(nonRetryable.state, "blocked")

  const repeated = new ExecutionReconciliationController({ maxIterations: 8, maxNoProgress: 2 })
  assert.equal(repeated.providerFailed(true, "none").continue, true)
  assert.equal(repeated.providerFailed(true, "none").continue, true)
  const stopped = repeated.providerFailed(true, "none")
  assert.equal(stopped.continue, false)
  assert.equal(stopped.state, "blocked")
  assert.match(stopped.reason ?? "", /failed 3 times in a row/)

  const bounded = new ExecutionReconciliationController({ maxIterations: 2, maxNoProgress: 2 })
  assert.equal(bounded.providerFailed(true, "observations").continue, true)
  assert.equal(bounded.providerFailed(true, "observations").continue, true)
  assert.match(bounded.providerFailed(true, "observations").reason ?? "", /exceeded 2 reconciliation iterations/)

  const reset = new ExecutionReconciliationController({ maxIterations: 8, maxNoProgress: 2 })
  assert.equal(reset.providerFailed(true, "none").continue, true)
  assert.equal(reset.providerFailed(true, "none").continue, true)
  assert.equal(reset.continueExecution("next-task", "criteria").continue, true)
  assert.equal(reset.providerFailed(true, "none").continue, true)
  assert.equal(reset.providerFailed(true, "none").continue, true)
  assert.equal(reset.providerFailed(true, "none").continue, false)

  const cancelled = new ExecutionReconciliationController()
  cancelled.cancel()
  assert.equal(cancelled.providerFailed(true, "none").state, "cancelled")
})

test("an accepted task advances to the next task without accepting the overall goal", () => 
{
  const controller = new ExecutionReconciliationController({ maxIterations: 4, maxNoProgress: 2 })
  const advanced = controller.advanceAcceptedTask("task-1:inspection-accepted")
  assert.deepEqual(advanced, { state: "continue", continue: true })
  assert.equal(controller.claimContinuation(), true)
  controller.continuationStarted()
  assert.equal(controller.state, "executing")
  assert.equal(controller.advanceAcceptedTask("all-plan-tasks-verified", true).state, "accepted")
})


test("overall goal completion requires every nonempty intent plan task to be completed", () => 
{
  assert.equal(allIntentTasksComplete(["completed", "pending"]), false)
  assert.equal(allIntentTasksComplete(["completed", "in_progress"]), false)
  assert.equal(allIntentTasksComplete(["completed", "cancelled"]), false)
  assert.equal(allIntentTasksComplete(["completed", "completed"]), true)
  assert.equal(allIntentTasksComplete([]), false)
})

test("automatic continuations share one host-generated execution identity, and a new request gets its own", () => 
{
  const controller = new ExecutionReconciliationController()
  const executionId = controller.executionId
  assert.match(executionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  controller.continueExecution("no-edits:no-tool-success")
  assert.equal(controller.claimContinuation(), true)
  controller.continuationStarted()
  controller.continueExecution("no-edits:no-tool-success")
  assert.equal(controller.executionId, executionId, "a continuation is the same logical execution")
  assert.notEqual(new ExecutionReconciliationController().executionId, executionId, "a new request is a new execution")
})

test("no eligible task is classified by why the plan cannot advance", () => 
{
  assert.equal(classifyUnresolvedPlan([{ status: "completed" }, { status: "cancelled" }]), "plan_complete")
  assert.equal(classifyUnresolvedPlan([{ status: "blocked" }, { status: "pending", dependenciesMet: false }]), "blocked")
  assert.equal(classifyUnresolvedPlan([{ status: "completed" }, { status: "pending", dependenciesMet: false }]), "dependency_waiting")
  assert.equal(classifyUnresolvedPlan([{ status: "pending", dependenciesMet: true }]), "no_actionable_work", "a runnable task that is not selected is a scheduling inconsistency")
  assert.equal(classifyUnresolvedPlan([{ status: "pending" }]), "no_actionable_work", "unknown dependency state is never treated as a wait")
})

test("the pause message names the blocked and dependency reasons", () => 
{
  assert.match(unresolvedPlanMessage("blocked", [{ title: "Edit panel", status: "blocked", blockedReason: "Needs permission" }]), /Needs permission/)
  assert.doesNotMatch(unresolvedPlanMessage("blocked", [{ title: "Edit panel", status: "blocked", blockedReason: "Needs permission" }]), /review/)
  assert.match(unresolvedPlanMessage("dependency_waiting", [{ title: "Validate", status: "pending" }]), /prerequisites/)
  assert.equal(unresolvedPlanMessage("plan_complete", []), "All plan tasks are complete.")
})


test("the complete retired Feedback subsystem stays absent", () => 
{
  const root = path.resolve(process.cwd(), "src")
  const forbidden = [
    "isFeedbackEnabled",
    "feedbackProviderSelection",
    "evaluateTodoReview",
    "hostDecidesReview",
    "TodoEvaluationProviderError",
    "feedbackContext",
    "reviewCandidates",
    "_feedbackPlanner",
    "_feedbackGate",
    "_childReviewer",
    "todo_assessments",
    "todo_assessment_reactions",
    "todo_assessment_current",
    "todo_child_proposals",
    "todo_evaluations",
    "in_review",
    "name: \"feedback\"",
    "FEEDBACK_PROVIDER",
    "FEEDBACK_ENABLED"
  ]
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => 
{
    const value = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(value) : entry.isFile() && value.endsWith(".ts") || value.endsWith(".tsx") ? [value] : []
  })
  const offenders = walk(root).flatMap((file) => 
{
    if (file.includes("/test/") || file.includes("/test\\") ) return []
    if (path.relative(root, file).replace(/\\/g, "/") === "extension/todos/sqlite.ts") return []
    const text = fs.readFileSync(file, "utf8")
    return forbidden.filter((name) => text.includes(name)).map((name) => `${path.relative(root, file)}:${name}`)
  })
  assert.deepEqual(offenders, [], "retired Feedback exports must not be restored")
})
