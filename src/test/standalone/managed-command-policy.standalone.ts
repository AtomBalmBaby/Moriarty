/**
 * Stage 5's policy gates, tested as decisions only: what would be refused, what is guidance, and what is
 * left alone because the tokenizer cannot prove equivalence. A test asserts that the command text comes
 * back unchanged and that no execution is claimed for a refusal.
 */
import assert from "node:assert"
import { test } from "node:test"

import type { ExecutionId, ExecutionRequest, InvocationId, ManagedCommandConfig,ManagedCommandScope  } from "../../common/managed-command-contract"
import { CommandPolicy, parseSimpleCommands } from "../../extension/command/command-policy"

const ROOT = "/workspace/project"
const scope: ManagedCommandScope = { projectId: "p1", conversationId: "c1", ownerId: "o1", workspaceRoots: [ROOT], securityContextId: "sc1" }

const DEFAULTS: ManagedCommandConfig = {
  defaultSessionMode: "single", experimentalConcurrency: false, maxSessionsPerProject: 8, maxSessionsPerConversation: 4,
  maxConcurrentSessions: 1, maxConcurrentExecutionsPerProject: 4, maxForegroundExecutionsPerSession: 1,
  maxOutputCaptureBytesPerExecution: 2_000_000, maxOutputPreviewChars: 4_000,
  executionTimeoutMs: 120_000, toolCallWaitMs: 30_000, hostWaitTimeoutMs: 60_000,
  mutationConcurrency: "serialize_mutating", nativeToolPreference: "recommend",
  terminalPresentation: "tools_terminal", recovery: "host_restart_lost", platformTarget: "linux"
}

const request = (command: string): ExecutionRequest => ({
  invocationId: `inv-${command.length}` as InvocationId, scope, command, mode: "foreground",
  authorization: { ticketId: "t1", mode: "allow", scope, workspaceRoots: [ROOT], grantedAt: "2026-11-30T00:00:00.000Z" }
})

const policyFor = (mode: ManagedCommandConfig["nativeToolPreference"]) => new CommandPolicy({
  config: { ...DEFAULTS, nativeToolPreference: mode }, enabledTools: new Set(["read_file", "grep"]), roots: [ROOT]
})

test("the tokenizer reads separators, quotes and redirections rather than matching substrings", async () => {
  const parsed = parseSimpleCommands("grep -n foo 'src/a b.ts' 2>&1 | head -5")
  assert.equal(parsed.pipeline, true)
  assert.equal(parsed.commands.length, 2)
  assert.equal(parsed.commands[0].program, "grep")
  assert.deepEqual(parsed.commands[0].redirections, ["2>&1"])
  const background = parseSimpleCommands("sleep 5 & echo done")
  assert.equal(background.shellStructure.includes("background_operator"), true)
})

test("enforce soft-refuses a plain source read with usable native arguments", async () => {
  const decision = await policyFor("enforce").evaluate(request("sed -n '2,4p' src/a.ts"))
  assert.equal(decision.disposition, "soft_refuse")
  assert.equal(decision.executed, false, "a refusal never claims it ran anything")
  assert.equal(decision.suggestedTool, "read_file")
  assert.deepEqual(decision.suggestedArgs, { path: `${ROOT}/src/a.ts`, start_line: 2, end_line: 4 })
  assert.match(decision.reason ?? "", /was not run/)
})

test("recommend gives the same equivalence as guidance without refusing it", async () => {
  const decision = await policyFor("recommend").evaluate(request("cat src/a.ts"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.confidence, "high")
  assert.equal(decision.advisories.length > 0, true)
})

test("off makes no claim at all", async () => {
  const decision = await policyFor("off").evaluate(request("cat src/a.ts"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.confidence, "none")
  assert.equal(decision.advisories.length, 0)
})

test("a pipeline or a transformation is not treated as an equivalent native read", async () => {
  const decision = await policyFor("enforce").evaluate(request("grep foo src/a.ts | head -5"))
  assert.equal(decision.disposition, "allow", "the equivalence is not provable through a pipe")
  assert.ok(decision.patterns.some((pattern) => pattern.id === "pipeline_filter_or_truncation"))
  const transform = await policyFor("enforce").evaluate(request("awk '{print $1}' src/a.ts"))
  assert.equal(transform.disposition, "allow", "a real transformation is not a file read")
})

test("nothing outside the caller's roots is claimed as equivalent", async () => {
  const decision = await policyFor("enforce").evaluate(request("cat /etc/hosts"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.confidence !== "high", true)
})

test("shell programming is allowed, and its wasteful parts are reported as guidance", async () => {
  const decision = await policyFor("recommend").evaluate(request(`cd ${ROOT} && grep -R foo src 2>&1; sleep 10; cat /tmp/log`))
  assert.equal(decision.disposition, "allow")
  const ids = decision.patterns.map((pattern) => pattern.id)
  assert.ok(ids.includes("merged_streams"))
  assert.ok(ids.includes("poll_by_sleeping"))
  const exitCodeOnly = await policyFor("recommend").evaluate(request("npm test ; echo $?"))
  assert.ok(exitCodeOnly.patterns.some((pattern) => pattern.id === "printed_exit_code"))
})

test("simple trailing background work normalizes while nohup/disown remain unmanaged", async () => {
  const decision = await policyFor("enforce").evaluate(request("npm test &"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.normalization, "normalized")
  assert.equal(decision.effectiveMode, "background")
  const recommended = await policyFor("recommend").evaluate(request("nohup npm test &"))
  assert.equal(recommended.disposition, "allow", "at recommend the same pattern stays guidance")
  assert.ok(recommended.patterns.some((pattern) => pattern.id === "unmanaged_background"))
})

test("a redundant cd into the project root is guidance; a cd outside the roots is refused", async () => {
  const inside = await policyFor("enforce").evaluate(request(`cd ${ROOT} && npm run build`))
  assert.equal(inside.disposition, "allow")
  assert.ok(inside.patterns.some((pattern) => pattern.id === "redundant_cd"))
  const outside = await policyFor("enforce").evaluate(request("cd /etc && ls"))
  assert.equal(outside.disposition, "soft_refuse")
  assert.ok(outside.patterns.some((pattern) => pattern.id === "cd_outside_roots"))
})

test("the policy never rewrites the command it reports on", async () => {
  const given = "grep -n foo src/a.ts"
  const decision = await policyFor("enforce").evaluate(request(given))
  assert.equal(decision.command, given)
})

test("out-of-root parent traversal and multi-target reads are not falsely equivocated", async () => {
  const parent = await policyFor("enforce").evaluate(request("cd .. && ls"))
  assert.equal(parent.disposition, "soft_refuse")
  assert.ok(parent.patterns.some((pattern) => pattern.id === "cd_outside_roots"))
  const catMultiple = await policyFor("enforce").evaluate(request("cat src/a.ts src/b.ts"))
  assert.equal(catMultiple.disposition, "allow")
  const grepMultiple = await policyFor("enforce").evaluate(request("grep foo src/a.ts src/b.ts"))
  assert.equal(grepMultiple.disposition, "allow")
})

test("a repeated call is answered from retained evidence rather than by running it again", async () => {
  const ports = { config: { ...DEFAULTS, nativeToolPreference: "enforce" as const }, enabledTools: new Set(["read_file", "grep"]), roots: [ROOT], priorExecution: (command: string) => command === "npm test" ? ("exec-1" as ExecutionId) : undefined }
  const decision = await new CommandPolicy(ports).evaluate(request("npm test"))
  assert.equal(decision.disposition, "allow")
  assert.ok(decision.advisories.some((advisory) => advisory.includes("exec-1")))
})

test("safe structural workarounds normalize to direct managed parameters", async () => {
  const policy = policyFor("strict")
  const merged = await policy.evaluate(request("npm test 2>&1"))
  assert.equal(merged.normalization, "normalized")
  assert.equal(merged.effectiveCommand, "npm test")
  const cwd = await policy.evaluate(request("cd /workspace/project && npm test"))
  assert.equal(cwd.normalization, "normalized")
  assert.equal(cwd.effectiveCommand, "npm test")
  assert.equal(cwd.effectiveCwd, "/workspace/project")
  const background = await policy.evaluate(request("npm test &"))
  assert.equal(background.normalization, "normalized")
  assert.equal(background.effectiveCommand, "npm test")
  assert.equal(background.effectiveMode, "background")
})

test("disposable temp redirection is normalized without creating a project artifact dependency", async () => {
  const policy = policyFor("enforce")
  const decision = await policy.evaluate(request("npm test >/tmp/moriarty-test.log"))
  assert.equal(decision.normalization, "normalized")
  assert.equal(decision.effectiveCommand, "npm test")
})

test("legitimate redirection and dependent compounds remain native or are rejected in strict mode", async () => {
  const strict = policyFor("strict")
  const artifact = await strict.evaluate(request("npm test > test-output.txt"))
  assert.equal(artifact.normalization, "native")
  assert.equal(artifact.disposition, "allow")
  const dependent = await strict.evaluate(request("npm test >/tmp/a.log && cat /tmp/a.log"))
  assert.equal(dependent.disposition, "soft_refuse")
})

test("quoted shell syntax is preserved and shell substitutions are not normalized", async () => {
  const decision = await policyFor("strict").evaluate(request(`printf "%s\n" "a b" && echo done`))
  assert.equal(decision.normalization, "native")
  const substitution = await policyFor("strict").evaluate(request("npm test $(cat args.txt)"))
  assert.equal(substitution.disposition, "soft_refuse")
  assert.equal(substitution.executed, false)
})
