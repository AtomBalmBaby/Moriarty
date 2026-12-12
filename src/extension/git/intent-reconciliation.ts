/**
 * Moriarty's evidence-based reconciliation of obsolete or conflicting commit-intent claims.
 *
 * A prepared commit intent claims its fingerprint, and a second operation with the same scope and
 * message is refused while another operation holds that claim. That refusal must not leave
 * authorized Moriarty work unable to commit indefinitely: a claim whose intent ended without
 * producing a commit, or whose owner is no longer live while Rule 0 proves the staged work is
 * still Moriarty's, is obsolete and is reconciled internally. A claim that already committed, is
 * actively running, or belongs to a live conversation is a genuine concurrent claim and remains
 * protected.
 *
 * Rule 0 holds throughout: a current file content hash matching a recorded successful Moriarty
 * mutation establishes Moriarty attribution, and historical host, session, conversation and
 * operation identities cannot invalidate that attribution. Nothing here deletes a record, replays
 * a mutation, or requires the model to prepare replacement transactions; reconciliation names its
 * basis and the store preserves the historical record.
 */
import type { GitCommitRecord } from "./transaction"

/** One staged path as the host reads it now: what the file holds, and the post-mutation hash a recorded successful Moriarty mutation left for it (Rule 0). */
export interface CommitIntentPathEvidence {
  path: string
  /** The digest the file holds now, or undefined when it cannot be read. */
  currentDigest: string | undefined
  /** The hash a recorded successful Moriarty mutation left for this path, or undefined when no such record exists. */
  recordedSuccessDigest: string | undefined
}

/** What the host can prove about one claimed commit intent. Every field is host-derived; nothing here infers an owner. */
export interface CommitIntentClaimEvidence {
  /** The record that holds the claim. */
  claimed: GitCommitRecord
  /** Every path the claimed record staged, as the host reads it now. */
  paths: CommitIntentPathEvidence[]
  /** Whether the host still considers the claiming conversation live for this call. */
  claimOwnerLive: boolean
}

export type CommitIntentReconciliation =
  | { reconciled: true; basis: string }
  | { reconciled: false; reason: string }

/** States in which a claim ended without committing, so its intent is obsolete. */
const OBSOLETE_TERMINAL_STATES = ["failed", "refused", "rejected"] as const

/**
 * Whether one claimed intent is obsolete enough to reconcile internally. A claim that committed,
 * is running, or belongs to a live conversation stays protected; a claim that ended without a
 * commit, or whose owner is gone while Rule 0 proves the staged work is still Moriarty's, is
 * reconciled with the basis it was proved by.
 */
export const reconcileCommitIntentClaim = (evidence: CommitIntentClaimEvidence): CommitIntentReconciliation => 
{
  const { claimed, paths, claimOwnerLive } = evidence
  if ((OBSOLETE_TERMINAL_STATES as readonly string[]).includes(claimed.state))
    return { reconciled: true, basis: `the claim ${claimed.id} ended ${claimed.state} without a commit, so its intent is obsolete` }
  if (claimed.state === "succeeded")
    return { reconciled: false, reason: `the claim ${claimed.id} already committed; its intent produced a commit and is not obsolete` }
  if (claimed.state === "running")
    return { reconciled: false, reason: `the claim ${claimed.id} is running; an active transaction is not reconciled` }
  if (claimOwnerLive)
    return { reconciled: false, reason: `the claim ${claimed.id} belongs to a live conversation; the concurrent protection holds` }
  // Rule 0: the current content hash of every staged path matches a recorded successful Moriarty
  // mutation. That establishes Moriarty attribution regardless of the historical host, session,
  // conversation or operation identities the claim carries, and explicit user authorization for the
  // commit remains decided by the ordinary approval path, never here.
  const proven = paths.length > 0 && paths.every((entry) =>
    entry.recordedSuccessDigest !== undefined && entry.currentDigest === entry.recordedSuccessDigest)
  if (proven)
    return { reconciled: true, basis: `Rule 0: every path the claim ${claimed.id} staged holds the hash a recorded successful Moriarty mutation left, and the claiming owner is no longer live, so the obsolete claim is reconciled` }
  return { reconciled: false, reason: `no sufficient evidence that the claim ${claimed.id} is obsolete; the concurrent protection holds` }
}