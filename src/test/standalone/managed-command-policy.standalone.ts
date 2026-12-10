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
  terminalPresentation: "tools_terminal", recovery: "host_restart_lost", platformTarget: "linux", synchronousWait: { allowanceMs: 0, enforce: false }, pollingBackoff: { initialMs: 1000, multiplier: 2, maxMs: 60000, enforced: false }
}

const request = (command: string): ExecutionRequest => ({
  invocationId: `inv-${command.length}` as InvocationId, scope, command, mode: "foreground",
  authorization: { ticketId: "t1", mode: "allow", scope, workspaceRoots: [ROOT], grantedAt: "2026-11-30T00:00:00.000Z" }
})

const policyFor = (mode: ManagedCommandConfig["nativeToolPreference"]) => new CommandPolicy({
  config: { ...DEFAULTS, nativeToolPreference: mode }, enabledTools: new Set(["read_file", "grep"]), roots: [ROOT]
})

test("the tokenizer reads separators, quotes and redirections rather than matching substrings", async () => 
{
  const parsed = parseSimpleCommands("grep -n foo 'src/a b.ts' 2>&1 | head -5")
  assert.equal(parsed.pipeline, true)
  assert.equal(parsed.commands.length, 2)
  assert.equal(parsed.commands[0].program, "grep")
  assert.deepEqual(parsed.commands[0].redirections, ["2>&1"])
  const background = parseSimpleCommands("sleep 5 & echo done")
  assert.equal(background.shellStructure.includes("background_operator"), true)
})

test("enforce soft-refuses a plain source read with usable native arguments", async () => 
{
  const decision = await policyFor("enforce").evaluate(request("sed -n '2,4p' src/a.ts"))
  assert.equal(decision.disposition, "soft_refuse")
  assert.equal(decision.executed, false, "a refusal never claims it ran anything")
  assert.equal(decision.suggestedTool, "read_file")
  assert.deepEqual(decision.suggestedArgs, { path: `${ROOT}/src/a.ts`, start_line: 2, end_line: 4 })
  assert.match(decision.reason ?? "", /was not run/)
})

test("recommend gives the same equivalence as guidance without refusing it", async () => 
{
  const decision = await policyFor("recommend").evaluate(request("cat src/a.ts"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.confidence, "high")
  assert.equal(decision.advisories.length > 0, true)
})

test("off makes no claim at all", async () => 
{
  const decision = await policyFor("off").evaluate(request("cat src/a.ts"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.confidence, "none")
  assert.equal(decision.advisories.length, 0)
})

test("a pipeline or a transformation is not treated as an equivalent native read", async () => 
{
  const decision = await policyFor("enforce").evaluate(request("grep foo src/a.ts | head -5"))
  assert.equal(decision.disposition, "allow", "the equivalence is not provable through a pipe")
  assert.ok(decision.patterns.some((pattern) => pattern.id === "pipeline_filter_or_truncation"))
  const transform = await policyFor("enforce").evaluate(request("awk '{print $1}' src/a.ts"))
  assert.equal(transform.disposition, "allow", "a real transformation is not a file read")
})

test("nothing outside the caller's roots is claimed as equivalent", async () => 
{
  const decision = await policyFor("enforce").evaluate(request("cat /etc/hosts"))
  assert.equal(decision.disposition, "allow")
  assert.equal(decision.confidence !== "high", true)
})

test("shell programming is allowed, and its wasteful parts are reported as guidance", async () => 
{
  const decision = await policyFor("recommend").evaluate(request(`cd ${ROOT} && grep -R foo src 2>&1; sleep 10; cat /tmp/log`))
  assert.equal(decision.disposition, "allow")
  const ids = decision.patterns.map((pattern) => pattern.id)
  assert.ok(ids.includes("merged_streams"))
  assert.ok(ids.includes("poll_by_sleeping"))
  const exitCodeOnly = await policyFor("recommend").evaluate(request("npm test ; echo $?"))
  assert.ok(exitCodeOnly.patterns.some((pattern) => pattern.id === "printed_exit_code"))
})

test("trailing background work stays guidance while nohup/disown remain unmanaged", async () => 
{
  const decision = await policyFor("enforce").evaluate(request("npm test &"))
  assert.equal(decision.disposition, "soft_refuse")
  assert.equal(decision.executed, false)
  assert.match(decision.reason ?? "", /execution ID/)
  const recommended = await policyFor("recommend").evaluate(request("nohup npm test &"))
  assert.equal(recommended.disposition, "allow", "at recommend the same pattern stays guidance")
  assert.ok(recommended.patterns.some((pattern) => pattern.id === "unmanaged_background"))
})

test("a redundant cd into the project root is guidance; a cd outside the roots is refused", async () => 
{
  const inside = await policyFor("enforce").evaluate(request(`cd ${ROOT} && npm run build`))
  assert.equal(inside.disposition, "allow")
  assert.ok(inside.patterns.some((pattern) => pattern.id === "redundant_cd"))
  const outside = await policyFor("enforce").evaluate(request("cd /etc && ls"))
  assert.equal(outside.disposition, "soft_refuse")
  assert.ok(outside.patterns.some((pattern) => pattern.id === "cd_outside_roots"))
})

test("the policy never rewrites the command it reports on", async () => 
{
  const given = "grep -n foo src/a.ts"
  const decision = await policyFor("enforce").evaluate(request(given))
  assert.equal(decision.command, given)
})

test("out-of-root parent traversal and multi-target reads are not falsely equivocated", async () => 
{
  const parent = await policyFor("enforce").evaluate(request("cd .. && ls"))
  assert.equal(parent.disposition, "soft_refuse")
  assert.ok(parent.patterns.some((pattern) => pattern.id === "cd_outside_roots"))
  const catMultiple = await policyFor("enforce").evaluate(request("cat src/a.ts src/b.ts"))
  assert.equal(catMultiple.disposition, "allow")
  const grepMultiple = await policyFor("enforce").evaluate(request("grep foo src/a.ts src/b.ts"))
  assert.equal(grepMultiple.disposition, "allow")
})

test("a repeated call is answered from retained evidence rather than by running it again", async () => 
{
  const ports = { config: { ...DEFAULTS, nativeToolPreference: "enforce" as const }, enabledTools: new Set(["read_file", "grep"]), roots: [ROOT], priorExecution: (command: string) => command === "npm test" ? ("exec-1" as ExecutionId) : undefined }
  const decision = await new CommandPolicy(ports).evaluate(request("npm test"))
  assert.equal(decision.disposition, "allow")
  assert.ok(decision.advisories.some((advisory) => advisory.includes("exec-1")))
})

test("compound, redirection and substitution commands execute as supplied", async () => 
{
  const policy = policyFor("enforce")
  assert.equal((await policy.evaluate(request("npm test 2>&1"))).disposition, "allow")
  assert.equal((await policy.evaluate(request("cd /workspace/project && npm test"))).disposition, "allow")
  assert.equal((await policy.evaluate(request("npm test >/tmp/moriarty-test.log"))).disposition, "allow")
  assert.equal((await policy.evaluate(request("printf \"%s\n\" \"a b\" && echo done"))).disposition, "allow")
  assert.equal((await policy.evaluate(request("npm test $(cat args.txt)"))).disposition, "allow")
})
