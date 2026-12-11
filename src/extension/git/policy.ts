/**
 * Stage 7's host-derived Git policy (§13): what one call may do, read in precedence order - an explicit task
 * restriction above the settings, the settings above the documented defaults. Nothing here reads a prompt: a
 * restriction is taken as the host recorded it for this conversation, and an approval is the host's answer to
 * one typed request, asked separately for commit and for push. What was answered for one request covers no
 * other - a commit approval never authorises a push, and a push approval never authorises force.
 *
 * The last section declares the boundary the later managed `run_command` redesign is meant to reuse. It is
 * declared only: this stage adds no shell classifier, no Git subcommand detection and no `run_command`
 * permission. A Git command run through a shell still runs outside native Git authorization, is not
 * attributed to Moriarty afterwards, and counts as external work - the accepted temporary limitation in §13.
 * Nothing here claims that native Git policy reaches beyond the operations native Git itself exposes.
 */
import type { GitStatusDisplay } from "../../common/messaging/protocol"
import { type ConfigValue,describeConfigReference } from "../todos/project-config"
import type { GitTaskRestrictions } from "../todos/types"
import type { GitHostCallDecision } from "../tools/operation-authorization"

import type { GitCredentialRequest } from "./auth"
import { type EffectiveGitConfig, type GitPlainCommitMode, type GitWorkflowMode,sanitizeRemoteForDisplay } from "./config"

/** The email source as the settings tab may name it: what it points at, never what it holds. */
const sourceOf = (reference: ConfigValue | undefined): string =>
  reference === undefined ? "not configured" : describeConfigReference(reference)

/** What the tools can be answered for: a read, or a change this call was approved to make. */
export type GitCapability = "allowed" | "denied" | "approval-required"

/** What each documented preset allows, before any restriction is read above it. */
export const GIT_CAPABILITIES_OF_MODE: Record<GitWorkflowMode, { commit: GitCapability; push: GitCapability }> = {
  "manual-approval": { commit: "approval-required", push: "approval-required" },
  "local-commits": { commit: "allowed", push: "denied" },
  "commit-and-push": { commit: "allowed", push: "approval-required" },
  autonomous: { commit: "allowed", push: "allowed" }
}

/** The host's answer for one request of this call. Asked per request; nothing carries it to another. */
export type GitApprovalAnswer = "approval-required" | "approved" | "denied"

/** A permission is not an approval: a preset that needs one is answered only by the host's answer for that request. */
const answerFor = (capability: GitCapability, restriction: boolean, approved: boolean): GitApprovalAnswer => 
{
  if (restriction) return "denied"
  if (capability === "denied") return "denied"
  if (capability === "allowed") return "approved"
  return approved ? "approved" : "approval-required"
}

/**
 * The restrictions as the host recorded them for a conversation, read exactly as they were given. A value that
 * is not a plain `true` is not turned into a restriction, and an unknown key is left alone: nothing here
 * infers a restriction from what a model wrote, and nothing overrides a restriction that was stated.
 */
export const readTaskRestrictions = (given: Record<string, unknown> | undefined): GitTaskRestrictions => 
{
  const restrictions: GitTaskRestrictions = {}
  if (given === undefined) return restrictions
  if (given.noCommit === true) restrictions.noCommit = true
  if (given.noPush === true) restrictions.noPush = true
  return restrictions
}

/** What one call may do, in the order precedence puts it, and what an ordinary commit request does with that in force. */
export interface GitCallDecision extends GitHostCallDecision {
  mode: GitWorkflowMode
  plainCommit: GitPlainCommitMode
  /** The explicit restriction the host holds for this conversation, above everything else. */
  restrictions: GitTaskRestrictions
  approval: { commit: GitApprovalAnswer; push: GitApprovalAnswer }
  destination: { remote: string; branch: string; setUpstream: boolean }
  /** Where the decision came from, so a reading can name the layer that decided it. */
  basis: string
}

/**
 * Decides one call. `approved` is what the host answered for each request of this call; a call that was never
 * asked is not treated as approved. An explicit restriction wins over every preset, and a permission is not an
 * approval.
 */
export const decideGitCall = (
  effective: EffectiveGitConfig,
  approved: { commit?: boolean; push?: boolean } = {},
  restrictions: GitTaskRestrictions = {}
): GitCallDecision => 
{
  const settings = effective.config
  const commit = answerFor(GIT_CAPABILITIES_OF_MODE[settings.workflow.mode].commit, restrictions.noCommit === true, approved.commit === true)
  const push = answerFor(GIT_CAPABILITIES_OF_MODE[settings.workflow.mode].push, restrictions.noPush === true, approved.push === true)
  const plainCommit = settings.workflow.plainCommit
  /* A plain commit publishes only when the settings decide it and no restriction stands above them. The send is still answered for as its own request: an approval for the commit covers nothing else. */
  const publishes = plainCommit === "commit-and-push" && commit !== "denied" && push !== "denied"
  return {
    mode: settings.workflow.mode,
    plainCommit,
    restrictions,
    approval: { commit, push },
    destination: { remote: settings.destination.remote, branch: settings.destination.branch, setUpstream: settings.destination.setUpstream },
    publishes,
    basis: publishes
      ? `git.workflow.plainCommit=commit-and-push in ${settings.workflow.mode}; the send was answered for on its own request`
      : `${plainCommit} in ${settings.workflow.mode}: an ordinary commit request stays local${restrictions.noPush === true ? "; the task says no push" : ""}${restrictions.noCommit === true ? "; the task says no commit" : ""}`
  }
}

/** What the settings tab may show: what is in force, and where it came from. No credential value, and not the attribution opt-out. */
export const gitStatusDisplay = (effective: EffectiveGitConfig, restrictions: GitTaskRestrictions = {}): GitStatusDisplay => 
{
  const decision = decideGitCall(effective, {}, restrictions)
  return {
    path: effective.path,
    source: effective.source,
    mode: decision.mode,
    plainCommit: decision.plainCommit,
    /* The destination as it may be shown: a URL that carries a login is printed without it (§16). */
    remote: sanitizeRemoteForDisplay(decision.destination.remote),
    branch: decision.destination.branch,
    setUpstream: decision.destination.setUpstream,
    authMode: effective.config.auth.mode,
    email: sourceOf(effective.config.identity.email),
    human: effective.config.identity.human === undefined ? "not configured" : `${effective.config.identity.human.name} (${sourceOf(effective.config.identity.human.email)})`,
    restrictions: { noCommit: restrictions.noCommit === true, noPush: restrictions.noPush === true },
    approval: { commit: decision.approval.commit, push: decision.approval.push },
    publishes: decision.publishes
  }
}

/** The report a settings read shows when the file cannot be read: what it says, with no value in it. */
export const gitProblemDisplay = (path: string, reason: string): GitStatusDisplay => ({
  path,
  source: "config.json",
  mode: "unknown",
  plainCommit: "unknown",
  remote: "",
  branch: "",
  setUpstream: false,
  authMode: "unknown",
  email: "not configured",
  human: "not configured",
  restrictions: { noCommit: false, noPush: false },
  approval: { commit: "approval-required", push: "approval-required" },
  publishes: false,
  problem: reason
})

/* -------------------------------------------------------------------------- */
/*  The boundary the later managed `run_command` redesign reuses              */
/* -------------------------------------------------------------------------- */

/** Declared, not implemented. A shell route through this boundary is a later stage; nothing here runs one, classifies a command or grants a permission for `run_command`. */
export interface GitAuthorizedRequest {
  operation: "status" | "commit" | "push" | "prepare_commit"
  repository: string
  destination?: { remote: string; branch: string }
  /** Force is never what a request can be approved for, so the field is fixed at false. */
  force: false
  taskId?: string
  conversationId?: string
}

/** A host-issued approval for one request, in the same lifecycle as the existing operation authorization: tied to the host and the call, spent by the operation, never forged by a caller. */
export interface GitApprovalRecord {
  authorizationId: string
  host: string
  request: GitAuthorizedRequest
  grantedAt: string
  /** The call that spent it. A record is spent once, so a second route cannot claim the same approval. */
  spentBy?: string
}

/** A credential answered for one process only. The value never comes back out of this boundary; `GitCredentialRequest` from Stage 1 is its input. */
export interface GitResolvedCredentialContext {
  request: GitCredentialRequest
  /** Named here so a later stage can pass them to the child process; nothing in this stage reads, stores or prints what they hold. */
  references: string[]
}
