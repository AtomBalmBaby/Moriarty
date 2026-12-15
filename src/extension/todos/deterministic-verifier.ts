import { createHash, randomUUID } from "node:crypto"

import { logger, redact } from "../../common/logger"
import { sourceLineCount } from "../../common/source-lines"
import type { CriterionFailureReason, SourceIdentity, TodoCriterionReconciliation, TypedCriterion, WorkspaceMutationOperation } from "../../common/types"

import { codeIdentifiers, commandDigest, type ObservedVersion, samePath } from "./evidence"
import { analyzeSource, isAnalysableSource, type RegistrationImplementation, type SourceAnalysis } from "./source-analysis"
import { aggregateValidity, type CheckedSourceReference, type ClassificationContext, type ClassifiedSourceReference, type RecordedSourceReference, type SourceRead, type SourceValidity, SourceValidityBoundary, type StaleNotice, type ValidityClass } from "./source-validity"
import { type AcceptedFact, type CriterionVerification, type RequirementActivation, type RetainedObservationEvidence } from "./types"
import { capabilityOf } from "./verification-capabilities"

/** A task needs a successful workspace change only when its typed contract says so. Wording is never read. */
export const taskRequiresWorkspaceChanges = (criteria: readonly TypedCriterion[]): boolean =>
  criteria.some((criterion) => criterion.verification.kind === "workspace_mutation")

const FILE_CREATE_TOOLS = ["create_file"]
const FILE_EDIT_TOOLS = ["edit_lines", "edit_file", "rename_symbol"]
const FILE_DELETE_TOOLS = ["delete_file"]
const FILE_MOVE_TOOLS = ["move_file"]
const MUTATING_TOOLS = [...FILE_CREATE_TOOLS, ...FILE_EDIT_TOOLS, ...FILE_DELETE_TOOLS, ...FILE_MOVE_TOOLS]
const OPERATION_TOOLS: Record<WorkspaceMutationOperation, readonly string[]> = { create: FILE_CREATE_TOOLS, edit: FILE_EDIT_TOOLS, delete: FILE_DELETE_TOOLS }

/** Host-recorded tool facts usable as evidence, whether captured for this task or a sibling. */
export interface TrustedObservationRef {
  id: string
  toolName: string
  arguments: Record<string, string>
  failed: boolean
  exitCode?: number
}

/**
 * Whether the host proved a criterion from trusted observations it cites. Keyed by the reconciliation's
 * criterion outcome and cited observation IDs, never by the criterion's wording.
 */
export const criterionProvenBy = (
  reconciliation: TodoCriterionReconciliation | undefined,
  observations: TrustedObservationRef[]
): boolean => reconciliation?.outcome === "proven"
  && reconciliation.supportingObservationIds.length > 0
  && reconciliation.supportingObservationIds.every((id) => observations.some((observation) => observation.id === id && !observation.failed))

/** Returns the current text of a workspace file, or undefined when it cannot be read. */
export type CurrentSourceReader = (path: string) => Promise<string | undefined>

/** The source a consumer reads through: the repository's boundary, or the host's own reader for it. */
export type CurrentSource = CurrentSourceReader | SourceValidityBoundary

/** Bumped when the deterministic rules change, so stored outcomes can be told apart. */
export const RECONCILIATION_VERSION = 1

/** A criterion's outcome before the host attaches the criterion ID it answers. */
type CriterionOutcome = Omit<TodoCriterionReconciliation, "criterionId">

export interface AcceptedFactStatus {
  fact: AcceptedFact
  /** A superseded fact, or one whose stored hash no longer matches, is historical. */
  freshness: "current" | "historical" | "unverifiable" | "invalid"
  /** The state the boundary gave the fact's own reference. `unverifiable` is the existing error path, not one of §2.6's states. */
  validity: SourceValidity
  reference: CheckedSourceReference
  reason?: string
  /** The class the boundary gave this fact: its own reference plus what the dependency index recorded for it. */
  class?: ValidityClass
  /** The notice for a stale fact, with the hash as it was observed and never a new one (Rule 3). */
  notice?: StaleNotice
}

const reconciled = (
  outcome: TodoCriterionReconciliation["outcome"],
  supportingObservationIds: string[],
  missing: string[],
  failureReason?: CriterionFailureReason
): CriterionOutcome => ({
  outcome,
  supportingObservationIds: [...new Set(supportingObservationIds)],
  missing,
  version: RECONCILIATION_VERSION,
  ...(failureReason ? { failureReason } : {})
})

/** Names the identity type in a gap message, so the implementer sees which entity a missing fact is about. */
const identityLabel = (identity: SourceIdentity | undefined): string => identity === "registered_tool" ? "a registered tool" : identity === "implementation_symbol" ? "an implementation symbol" : "a registered tool or implementation"

const NUMBERED_SOURCE_LINE = /^(\d+): (.*)$/

/**
 * Whether an accepted fact is about a name a request mentions: its implementation symbol or its registered tool name.
 * This is retrieval only. Proof is decided by the criterion's declared identity in `acceptedFactOutcome` and
 * `sourceContractOutcome`, never by this helper.
 */
export const factMatchesSymbol = (candidate: AcceptedFact, symbol: string): boolean =>
  candidate.symbol === symbol || candidate.registeredTool === symbol

/** What a consumer reads through: the boundary decides the state, and a host that reads through its own view supplies the text. */
export interface SourceReader {
  read: (path: string) => Promise<string | undefined>
  check: (reference: RecordedSourceReference) => Promise<CheckedSourceReference>
  /** Stage 4: the same decision as a class, from what an operation recorded for that reference. */
  classify?: (reference: RecordedSourceReference, context?: ClassificationContext) => Promise<ClassifiedSourceReference>
}

/** The boundary a consumer reads through: the one the repository owns, or one built from the host's own source. One authoritative read is shared per path, so a file is not read twice. */
export const sourceReaderFor = (source?: CurrentSource): SourceReader => 
{
  const boundary = source instanceof SourceValidityBoundary ? source : new SourceValidityBoundary({ readText: source })
  const cache = new Map<string, SourceRead>()
  return {
    read: (path: string) => boundary.read(path, "buffer", cache).then((read) => "text" in read ? read.text : undefined),
    check: (reference: RecordedSourceReference) => boundary.check(reference, cache),
    classify: boundary.recorded() === undefined ? undefined : async (reference: RecordedSourceReference, context: ClassificationContext = {}) => boundary.classify(reference, context, cache)
  }
}

/**
 * Whether a set of matching facts names one current location. Several distinct locations are
 * ambiguous and never resolved by picking one. A single location that is historical is reported
 * as historical so the caller re-reads it rather than citing it as proof.
 */
export type AcceptedResolution = "unique" | "ambiguous" | "historical" | "none"

export const resolveAcceptedFacts = (statuses: AcceptedFactStatus[]): AcceptedResolution => 
{
  const live = statuses.filter((status) => !status.fact.supersededBy)
  const locations = new Set(live.map(({ fact }) => `${fact.path}:${fact.startLine}-${fact.endLine}`))
  if (locations.size === 0) return "none"
  if (locations.size > 1) return "ambiguous"
  return live.some((status) => status.freshness === "current") ? "unique" : "historical"
}

/**
 * Classifies accepted facts without changing them, through the boundary the repository owns.
 * Superseded and source-changed facts stay in the repository as historical evidence with an
 * explanation. A caller that supplies no source does not opt out of correctness: the boundary reads
 * the authoritative source itself, and an override stays for hosts that read through their own view.
 */
export const assessAcceptedFacts = async (
  facts: AcceptedFact[],
  source?: CurrentSource
): Promise<AcceptedFactStatus[]> => 
{
  const reader = source === undefined ? undefined : sourceReaderFor(source)
  return Promise.all(facts.map(async (fact): Promise<AcceptedFactStatus> => 
{
    // The boundary decides the state and, from what the index recorded for it, the class. One read answers both.
    const classified = reader?.classify ? await reader.classify(recordedReference(fact), contextForFact(fact)) : undefined
    const reference = classified ?? (reader ? await reader.check(recordedReference(fact)) : decidedReference(fact))
    const reason = factReason(fact, reference)
    return { fact, freshness: fact.supersededBy ? "historical" : FRESHNESS_OF[reference.validity], validity: reference.validity, reference, ...(reason ? { reason } : {}), ...(classified === undefined ? {} : { class: classified.class }), ...(classified?.notice === undefined ? {} : { notice: classified.notice }) }
  }))
}

/** What the index recorded for one fact: its own record and the decision that replaced it, when there was one. */
const contextForFact = (fact: AcceptedFact): ClassificationContext => ({ observationId: fact.observationId, ...(fact.supersededBy === undefined ? {} : { supersededBy: fact.supersededBy }) })

/** The reference an accepted fact records: the read it was proven from. */
const recordedReference = (fact: AcceptedFact): RecordedSourceReference => ({ path: fact.path, role: "read", contentHash: fact.sourceHash, observedVersion: fact.observedVersion ?? "disk", ...(fact.editorVersion === undefined ? {} : { editorVersion: fact.editorVersion }) })

/** With no source supplied, the state the repository's own boundary decided for that reference stands. */
const decidedReference = (fact: AcceptedFact): CheckedSourceReference => 
{
  const validity = fact.validity ?? "unverifiable"
  const observedVersion = fact.observedVersion ?? "disk"
  return { ...recordedReference(fact), checkedAgainst: observedVersion, persistedSource: observedVersion === "disk", validity, decidedBy: "source-boundary", reason: validity === "unverifiable" ? `${fact.path} was not read by a boundary that could resolve it` : "the state the repository's boundary decided for the fact's own reference" }
}

/** The fact-level explanation, in the words callers already show. */
const factReason = (fact: AcceptedFact, reference: CheckedSourceReference): string | undefined => 
{
  if (fact.supersededBy) return `superseded by accepted fact ${fact.supersededBy}`
  if (reference.validity === "stale") return `${fact.path} changed after this fact was accepted`
  if (reference.validity === "invalid") return `${fact.path} no longer exists, so the accepted fact names a file that is gone`
  if (reference.validity === "unverifiable") return `${fact.path} could not be read to confirm its fingerprint`
  return undefined
}

const RELEVANCE_SYMBOL = 4
const RELEVANCE_PATH = 3
const RELEVANCE_PLAN = 2
const FRESHNESS_ORDER: Record<AcceptedFactStatus["freshness"], number> = { current: 0, historical: 1, invalid: 2, unverifiable: 3 }
/** The state the boundary decided, shown through the existing freshness field. */
const FRESHNESS_OF: Record<SourceValidity, AcceptedFactStatus["freshness"]> = { valid: "current", stale: "historical", invalid: "invalid", unverifiable: "unverifiable" }

/**
 * Chooses the accepted facts shown for this request, within a fixed budget. Relevance decides what is kept: an exact
 * symbol or alias named by the request, then a source path it names, then a task of the active plan. Freshness and
 * recency only order facts with equal relevance, so a stale exact match is kept over an unrelated current fact.
 */
export const selectAcceptedFacts = async (
  request: { text: string; planItemIds: string[] },
  facts: AcceptedFact[],
  readCurrent: CurrentSource,
  budget: number
): Promise<{ selected: AcceptedFactStatus[]; omitted: number }> => 
{
  const live = facts.filter((fact) => !fact.supersededBy)
  const subjects = [...new Set(codeIdentifiers(request.text))]
  const planItems = new Set(request.planItemIds)
  const relevance = (fact: AcceptedFact): number =>
    (subjects.some((subject) => factMatchesSymbol(fact, subject)) ? RELEVANCE_SYMBOL : 0)
    + (request.text.includes(fact.path) ? RELEVANCE_PATH : 0)
    + (fact.itemId !== undefined && planItems.has(fact.itemId) ? RELEVANCE_PLAN : 0)
  const ranked = (await assessAcceptedFacts(live, readCurrent))
    .map((status) => ({ status, score: relevance(status.fact) }))
    .sort((left, right) => right.score - left.score
      || FRESHNESS_ORDER[left.status.freshness] - FRESHNESS_ORDER[right.status.freshness]
      || right.status.fact.acceptedAt.localeCompare(left.status.fact.acceptedAt)
      || left.status.fact.id.localeCompare(right.status.fact.id))
  const selected = ranked.slice(0, budget).map(({ status }) => status)
  return { selected, omitted: ranked.length - selected.length }
}

/** An explicit request to reuse existing accepted evidence before searching or reading. Other messages never trigger the preflight. */
const EVIDENCE_FIRST_REQUEST = /\b(accepted|existing|prior|previous|persisted|recorded|project[- ]wide)\s+(source\s+)?(evidence|facts?)\b|\bevidence[- ]first\b|\b(check|reuse|consult|look\s+up)\b[^.\n]{0,60}\b(evidence|accepted facts?)\b/i

export const isEvidenceFirstRequest = (text: string): boolean => EVIDENCE_FIRST_REQUEST.test(text)

export type EvidencePreflightStatus = "fresh" | "stale" | "ambiguous" | "missing" | "unverifiable"

export interface EvidencePreflightFact {
  symbol: string
  registeredTool?: string
  toolName: string
  path: string
  startLine: number
  endLine: number
  sourceHash: string
  observationId: string
  itemId?: string
  conversationId?: string
  planRevision: number
  verification: "verified" | "changed" | "unreadable"
  /** The state the boundary gave this fact's own reference. */
  validity: SourceValidity
}

export interface EvidencePreflight {
  status: EvidencePreflightStatus
  /** The aggregate the boundary gave the facts' references, invalid over stale over valid. */
  validity?: SourceValidity
  reason: string
  subjects: string[]
  facts: EvidencePreflightFact[]
}

/**
 * Host-side evidence preflight for an explicit evidence-first request. It resolves the request's symbols and paths
 * against live project facts, then verifies each source fingerprint. A record alone never establishes freshness.
 */
export const evidencePreflight = async (
  text: string,
  facts: AcceptedFact[],
  source?: CurrentSource
): Promise<EvidencePreflight> => 
{
  const subjects = [...new Set(codeIdentifiers(text))].slice(0, 12)
  const matched = facts.filter((fact) => !fact.supersededBy && (subjects.some((subject) => factMatchesSymbol(fact, subject)) || text.includes(fact.path)))
  if (!matched.length) return { status: "missing", reason: "no live accepted fact names this request's symbols or paths", subjects, facts: [] }
  const statuses = await assessAcceptedFacts(matched, source)
  const projected = statuses.map(({ fact, freshness, validity }): EvidencePreflightFact => ({
    symbol: fact.symbol,
    ...(fact.registeredTool ? { registeredTool: fact.registeredTool } : {}),
    toolName: fact.toolName,
    path: fact.path,
    startLine: fact.startLine,
    endLine: fact.endLine,
    sourceHash: fact.sourceHash,
    observationId: fact.observationId,
    itemId: fact.itemId,
    conversationId: fact.conversationId,
    planRevision: fact.planRevision,
    verification: freshness === "current" ? "verified" : freshness === "unverifiable" ? "unreadable" : "changed",
    validity
  }))
  const resolution = resolveAcceptedFacts(statuses)
  const validity = aggregateValidity(statuses.map((status) => status.reference))
  if (resolution === "ambiguous") 
{
    const locations = new Set(matched.map((fact) => `${fact.path}:${fact.startLine}-${fact.endLine}`)).size
    return { validity, status: "ambiguous", reason: `${locations} accepted source locations match; the request does not select one`, subjects, facts: projected }
  }
  if (resolution === "unique" && statuses.some((status) => status.freshness === "current")) 
{
    return { validity, status: "fresh", reason: "the accepted source fingerprint matches the current source", subjects, facts: projected }
  }
  const unreadable = statuses.find((status) => status.freshness === "unverifiable")
  if (unreadable) return { validity, status: "unverifiable", reason: unreadable.reason ?? "source could not be read", subjects, facts: projected }
  return { validity, status: "stale", reason: statuses.find((status) => status.reason)?.reason ?? "accepted source changed", subjects, facts: projected }
}

const PREFLIGHT_GUIDANCE: Record<EvidencePreflightStatus, string> = {
  fresh: "These accepted facts appear to satisfy the request, but the task is not finished until you submit. Cite their observation_id values in your completion claim, or challenge them with the reason and do the remaining work. Do not re-read this source unless you challenge the facts.",
  stale: "The accepted source changed. Read only the listed lines again before claiming them.",
  ambiguous: "Several accepted locations match. Do not choose one silently; state the ambiguity or resolve it from the request.",
  missing: "No accepted fact exists yet. Search and read as needed, then complete the task with observation IDs.",
  unverifiable: "The source could not be read, so freshness is unknown. Do not describe these facts as current."
}

/**
 * The preflight as compact structured context for the implementer. itemId and conversationId identify where each fact
 * was recorded; they are provenance, not TODOs in the active conversation.
 */
export const renderEvidencePreflight = (preflight: EvidencePreflight): string => [
  "Host evidence preflight (deterministic, from persisted accepted facts; the host ran it before your first request):",
  JSON.stringify({ status: preflight.status, reason: preflight.reason, subjects: preflight.subjects, facts: preflight.facts }),
  "Provenance: each fact's itemId and conversationId name the TODO that originally recorded it. Do not pass them to twinny_todo_get or twinny_todo_update.",
  PREFLIGHT_GUIDANCE[preflight.status]
].join("\n")

/**
 * Host record of a project-wide accepted-evidence lookup. It is a record the host wrote, not a tool the model can call,
 * so its name carries no tool prefix.
 */
export const EVIDENCE_CHECK_TOOL = "host_evidence_check"

/** Tool name of the model-callable accepted-evidence lookup. Successful results are retained observations. */
export const EVIDENCE_LOOKUP_TOOL = "twinny_evidence_lookup"

/**
 * The structured fields the host records for a successful lookup. The lookup is always project-scoped: a symbol or path
 * narrows which facts it returns and is recorded as such, so only an unnarrowed lookup can speak for the whole project.
 */
export const evidenceLookupArguments = (lookup: { symbol?: string; path?: string; resolution: string; factCount: number }): Record<string, string> => ({
  scope: "project",
  ...(lookup.symbol === undefined ? {} : { symbol: lookup.symbol }),
  ...(lookup.path === undefined ? {} : { path: lookup.path }),
  resolution: lookup.resolution,
  factCount: String(lookup.factCount)
})

/** The arguments and output of the host's project-wide accepted-evidence lookup, built from the live facts it found. */
export const evidenceCheckRecord = (live: AcceptedFact[]): { arguments: Record<string, string>; output: string } => 
{
  const resolution = live.length ? "found" : "none"
  return {
    arguments: {
      scope: "project",
      query: "all live accepted facts of this project",
      resolution,
      factCount: String(live.length),
      factIds: live.slice(0, 20).map((fact) => fact.id).join(",")
    },
    output: `Accepted-evidence lookup (project-wide, unfiltered): resolution=${resolution}, ${live.length} live accepted fact(s).`
  }
}

/** Scope of the prohibition outcome. The host records only operations Moriarty itself executes, so the claim stops there. */
const PROHIBITION_SCOPE = "Covers file operations Moriarty controls (create_file, edit_lines, edit_file, rename_symbol, delete_file, move_file). Writes made by other mechanisms, including shell commands, are not audited."

/**
 * Proves a required workspace change from a relevant host-recorded mutation. Relevance is the operation the
 * criterion names: a mutation of another operation is not its evidence. Sufficiency is the outcome, and a failed
 * mutation changed nothing, so only a successful one counts. Which task recorded the mutation is provenance only.
 */
const mutationOutcome = (verification: Extract<CriterionVerification, { kind: "workspace_mutation" }>, records: RetainedObservationEvidence[]): CriterionOutcome => 
{
  const allowed = verification.operation ? OPERATION_TOOLS[verification.operation] : MUTATING_TOOLS
  const mutations = records.filter((record) => allowed.includes(record.toolName))
  const succeeded = mutations.filter((record) => !record.failed)
  if (succeeded.length) return reconciled("proven", succeeded.map((record) => record.observationId), [])
  return reconciled("unknown", [], [mutations.length ? "every file-mutation observation recorded in this plan failed" : `no successful file-mutation observation (${allowed.join(", ")}) is recorded in this plan`])
}

/**
 * Decides a command result from the latest host-recorded run of the exact command the criterion names, among the
 * plan's records. The exact command is the relevance test: another run is not this criterion's evidence. A run only
 * proves the current workspace if no successful Moriarty-recorded mutation followed it. A `historical` result is
 * diagnostic: it proves the recorded run, labelled as not validated against the current workspace. An
 * `after_activation` result also needs the run to be recorded after the task's requirement activation, by causal
 * list revision.
 */
const commandOutcome = (
  verification: Extract<CriterionVerification, { kind: "command_exit_status" }>,
  records: RetainedObservationEvidence[],
  activation: RequirementActivation | undefined
): CriterionOutcome => 
{
  const digest = commandDigest(verification.command)
  const latest = records.filter((record) => (record.toolName === "bash" || record.toolName === "run_command") && record.arguments.command_sha256 === digest).at(-1)
  if (verification.execution === "after_activation") 
{
    if (!activation) return reconciled("unknown", [], [`the requirement to run ${verification.command} is not activated for this task yet; it is activated when a reply starts`])
    const eligible = latest !== undefined && latest.listRevision !== undefined && latest.listRevision > activation.listRevision
    if (!eligible) 
{
      const predates = latest ? `the latest run of ${verification.command} (observation ${latest.observationId}) predates` : `no run of ${verification.command} has been recorded since`
      return reconciled("unknown", [], [`${predates} the requirement activation at ${new Date(activation.activatedAt).toISOString()}; run it again to satisfy the requirement`])
    }
  }
  if (!latest) return reconciled("unknown", [], ["no recorded run of " + verification.command])
  if (latest.failed || latest.exitCode === undefined) return reconciled("unknown", [], ["the latest run of " + verification.command + " did not complete"])
  const historical = verification.scope === "historical"
  if (!historical) 
{
    const position = records.findIndex((record) => record.observationId === latest.observationId)
    const later = records.slice(position + 1).filter((record) => !record.failed && MUTATING_TOOLS.includes(record.toolName))
    if (later.length) 
{
      return reconciled("unknown", [], [`the workspace changed after the latest run of ${verification.command} (observation ${later[0].observationId}); run it again to test the current revision`])
    }
  }
  const outcome = latest.exitCode === verification.exitCode
    ? reconciled("proven", [latest.observationId], [])
    : reconciled("disproven", [latest.observationId], [verification.command + " exited with " + latest.exitCode + " in observation " + latest.observationId + ", not " + verification.exitCode])
  return historical ? { ...outcome, scope: `a historical run of ${verification.command}, not validated against the current workspace` } : outcome
}

/**
 * Decides a prohibition from the host's operation record for the plan. A prohibition describes the whole
 * process, so the record is the list-shared set of retained observations, which dependent TODOs reuse. A
 * successful mutation Moriarty executed violates it. Failed mutations did not change anything, and a plan with
 * no recorded operations gives the host nothing to test against.
 */
const prohibitionOutcome = (records: RetainedObservationEvidence[]): CriterionOutcome => 
{
  if (!records.length) return reconciled("unknown", [], ["no trusted operation record in this plan to test the prohibition against"])
  const violations = records.filter((record) => !record.failed && MUTATING_TOOLS.includes(record.toolName))
  if (violations.length) 
{
    return {
      ...reconciled("disproven", violations.map((record) => record.observationId), violations.map((record) => `${record.toolName} succeeded in observation ${record.observationId}, which the criterion prohibits`)),
      scope: PROHIBITION_SCOPE
    }
  }
  return { ...reconciled("proven", records.map((record) => record.observationId), []), scope: PROHIBITION_SCOPE }
}

/** Whether a retained read captured the given line of the path, so its content is actually shown and not merely in an unread range. */
const showsLine = (record: RetainedObservationEvidence, path: string, line: number): boolean =>
  record.sources.some((source) => samePath(source.path, path) && source.startLine !== undefined && source.endLine !== undefined
    && source.startLine <= line && line <= source.endLine)
  && !!record.content?.split("\n").some((text) => NUMBERED_SOURCE_LINE.exec(text)?.[1] === String(line))

/** Source content authenticated against the current document, with its structural analysis. */
interface AuthenticatedSource {
  analysis: SourceAnalysis
  /** Retained reads whose fingerprint and captured lines match the whole current document. */
  reads: RetainedObservationEvidence[]
  /** Accepted facts for this path whose fingerprint matches the whole current document. */
  facts: AcceptedFact[]
  sourceHash: string
  /** Line count of the current document, used to decide whether retained reads cover all of it. */
  lineCount: number
  /** Retained reads of this path that were taken before the current text, so no longer describe it. */
  staleObservationIds: string[]
}

type SourceAuthentication =
  | ({ status: "authenticated" } & AuthenticatedSource)
  | { status: "unobserved" }
  | { status: "unreadable" }
  | { status: "changed"; observationIds: string[] }
  | { status: "unanalysed"; reason: string; reads: RetainedObservationEvidence[] }

/**
 * Whether every numbered line of a retained read equals the authenticated line it names. A matching whole-document hash
 * shows which file was read; this shows that the captured lines really came from it.
 */
const readMatchesText = (content: string, text: string): boolean => 
{
  const lines = text.split("\n")
  const numbered = content.split("\n").map((line) => NUMBERED_SOURCE_LINE.exec(line)).filter((match): match is RegExpExecArray => match !== null)
  return numbered.length > 0 && numbered.every(([, line, captured]) => 
{
    const expected = lines[Number(line) - 1]
    return expected !== undefined && expected.replace(/\r$/, "") === (captured ?? "").replace(/\r$/, "")
  })
}

/** The version a stored reference names, so the boundary checks the buffer or the saved file as the read took it. */
const originOf = (record: RetainedObservationEvidence, path: string): ObservedVersion =>
  record.validity?.references.find((reference) => samePath(reference.path, path))?.observedVersion ?? "disk"

/**
 * Authenticates the current document at a path. A retained read or accepted fact counts only when its whole-document
 * fingerprint matches the current text, and a read's captured lines match that text. Analysis then runs over that complete
 * text, so absence is decided over the whole file, not over the window the model happened to read.
 */
const authenticateSource = async (
  path: string,
  records: RetainedObservationEvidence[],
  accepted: AcceptedFact[],
  current: SourceReader
): Promise<SourceAuthentication> => 
{
  const reads: Array<{ record: RetainedObservationEvidence; hash: string }> = []
  for (const record of records) 
{
    if (record.failed || !record.retained || record.toolName !== "read_file" || record.content === undefined) continue
    const hash = record.sources.find((source) => samePath(source.path, path) && source.contentHash)?.contentHash
    if (hash) reads.push({ record, hash })
  }
  const facts = accepted.filter((fact) => !fact.supersededBy && samePath(fact.path, path))
  if (!reads.length && !facts.length) return { status: "unobserved" }
  const text = await current.read(path)
  if (text === undefined) return { status: "unreadable" }
  const matchedReads: Array<{ record: RetainedObservationEvidence; hash: string }> = []
  const staleObservationIds: string[] = []
  for (const read of reads) 
{
    const state = await current.check({ path, role: "read", contentHash: read.hash, observedVersion: originOf(read.record, path) })
    if (state.validity === "valid") 
{
      if (readMatchesText(read.record.content ?? "", text)) matchedReads.push(read)
      continue
    }
    if (state.validity === "stale") 
{
      staleObservationIds.push(read.record.observationId)
      continue
    }
    return { status: "unreadable" }
  }
  const matchedFacts: AcceptedFact[] = []
  for (const fact of facts) 
{
    const state = await current.check(recordedReference(fact))
    if (state.validity === "valid") 
{
      matchedFacts.push(fact)
      continue
    }
    if (state.validity !== "stale") return { status: "unreadable" }
  }
  const sourceHash = matchedReads[0]?.hash ?? matchedFacts[0]?.sourceHash
  if (sourceHash === undefined) return { status: "changed", observationIds: reads.map(({ record }) => record.observationId) }
  const analysis = analyzeSource(path, text)
  if (analysis.status === "unanalysed") return { status: "unanalysed", reason: analysis.reason, reads: matchedReads.map(({ record }) => record) }
  const lineCount = sourceLineCount(text)
  return { status: "authenticated", analysis, reads: matchedReads.map(({ record }) => record), facts: matchedFacts, sourceHash, lineCount, staleObservationIds }
}

/**
 * Whether the authenticated reads of a path together show every line of the current document. Only then does a missing
 * declaration prove absence; a partial read can show that a name is not in its window, but not that it is not in the file.
 */
const coversWholeFile = (auth: AuthenticatedSource, path: string): boolean => 
{
  const ranges = auth.reads
    .flatMap((record) => record.sources)
    .filter((source): source is typeof source & { startLine: number; endLine: number } =>
      samePath(source.path, path) && source.startLine !== undefined && source.endLine !== undefined)
    .sort((left, right) => left.startLine - right.startLine)
  let reached = 0
  for (const range of ranges) 
{
    if (range.startLine > reached + 1) break
    reached = Math.max(reached, range.endLine)
  }
  return reached >= auth.lineCount
}

const absenceNotEstablished = (symbol: string, path: string, auth: AuthenticatedSource): CriterionOutcome =>
  reconciled("unknown", [], [`no retained successful read shows ${symbol} in ${path}, and the retained reads do not cover all ${auth.lineCount} lines, so its absence is not established; read the remaining lines of ${path}`], "missing_evidence")

/** Observations among the authenticated reads whose captured content shows the given line. */
const shownBy = (auth: AuthenticatedSource, path: string, line: number): string[] =>
  auth.reads.filter((record) => showsLine(record, path, line)).map((record) => record.observationId)

/** The one retained read that shows every line from start through end of the path. A fact cites one read, so a span split across reads has none. */
const readShowingRange = (auth: AuthenticatedSource, path: string, start: number, end: number): string | undefined =>
  auth.reads.find((record) => 
{
    for (let line = start; line <= end; line++) if (!showsLine(record, path, line)) return false
    return true
  })?.observationId

/**
 * Whether a persisted fact still describes the current analysis. A link fact needs its registration and declaration unchanged.
 * A registration fact needs exactly one registration of its tool with the same object span. A legacy single-line registration
 * fact holds only where its line is the registration's name, and so cannot prove a range.
 */
const factHolds = (fact: AcceptedFact, analysis: SourceAnalysis, needsRange: boolean): boolean => 
{
  if (fact.registeredTool !== undefined) 
{
    return analysis.registrations.some((registration) => 
{
      if (registration.toolName !== fact.registeredTool || registration.implementation.status !== "declared") return false
      const declaration = registration.implementation.declaration
      return declaration.name === fact.symbol && declaration.startLine === fact.startLine && declaration.endLine === fact.endLine
    })
  }
  const named = analysis.registrations.filter((registration) => registration.toolName === fact.symbol)
  if (named.length !== 1) return false
  const [registration] = named
  if (registration.startLine === fact.startLine && registration.endLine === fact.endLine) return true
  return !needsRange && fact.startLine === fact.endLine && registration.nameLine === fact.startLine
}

/**
 * Analysable paths a path-less source criterion may be grounded in: paths of retained source reads and of accepted facts
 * for the identity. Being a candidate proves nothing; each one must still satisfy the criterion.
 */
const candidatePaths = (records: RetainedObservationEvidence[], accepted: AcceptedFact[], identity: SourceIdentity | undefined, symbol: string): string[] => 
{
  const paths = [...new Set([
    ...records.filter((record) => !record.failed && record.retained && record.toolName === "read_file")
      .flatMap((record) => record.sources.filter((source) => source.contentHash).map((source) => source.path)),
    ...accepted.filter((fact) => !fact.supersededBy && factNamedBy(identity, symbol, fact)).map((fact) => fact.path)
  ])]
  return identity === undefined ? paths : paths.filter(isAnalysableSource)
}

const describeImplementation = (implementation: RegistrationImplementation): string =>
  implementation.status === "declared"
    ? `its implementation is declared as ${implementation.declaration.name} at lines ${implementation.declaration.startLine}-${implementation.declaration.endLine}`
    : implementation.status === "anonymous"
      ? `its implementation is inline at lines ${implementation.startLine}-${implementation.endLine} and has no declared name`
      : `its implementation cannot be resolved: ${implementation.reason}`

/** Resolutions the native lookup reports for the facts it matched. The host check reports only found or none. */
const NATIVE_RESOLUTIONS = ["unique", "ambiguous", "historical", "none"]

/**
 * Whether a record is a successful project-scoped lookup whose resolution agrees with its count. Failed and subject-scoped
 * lookups are never project lookups. The host check derives found or none from its live count. The native lookup reports
 * the resolution of the facts it matched, so a lookup that matched no facts is always none.
 */
const projectLookupRecord = (record: RetainedObservationEvidence): boolean => 
{
  if (record.failed || record.arguments.scope !== "project") return false
  const count = Number(record.arguments.factCount)
  if (!Number.isInteger(count) || count < 0) return false
  if (record.toolName === EVIDENCE_CHECK_TOOL) return record.arguments.resolution === (count > 0 ? "found" : "none")
  if (record.toolName === EVIDENCE_LOOKUP_TOOL) return count === 0 ? record.arguments.resolution === "none" : NATIVE_RESOLUTIONS.includes(record.arguments.resolution)
  return false
}

/**
 * The latest completed project-scoped lookup. Completing a lookup proves only that it ran: a lookup that matched no facts
 * completes it just as a lookup that matched some, and a symbol or path narrows which facts it returns, not whether it ran.
 */
const completedProjectLookup = (records: RetainedObservationEvidence[]): RetainedObservationEvidence | undefined => 
{
  const valid = records.filter(projectLookupRecord)
  return valid[valid.length - 1]
}

/**
 * The latest host check of every live accepted fact in the project. Only it can prove absence: a lookup narrowed by a symbol
 * or path cannot establish that no fact exists anywhere.
 */
const absenceCheck = (records: RetainedObservationEvidence[]): RetainedObservationEvidence | undefined => 
{
  const valid = records.filter((record) => record.toolName === EVIDENCE_CHECK_TOOL && record.arguments.symbol === undefined && record.arguments.path === undefined && projectLookupRecord(record))
  return valid[valid.length - 1]
}

/**
 * Whether a criterion's name denotes an accepted fact under the criterion's identity. A registered-tool name matches the fact's
 * registered tool, or a registration-only fact's tool name. An implementation name matches only an alias fact's own declaration
 * symbol, never a registration-only fact, so a tool name cannot prove a declaration. Neither is inferred from spelling.
 */
export const factNamedBy = (identity: SourceIdentity | undefined, name: string, fact: AcceptedFact): boolean => 
{
  if (identity === undefined) return fact.registeredTool === name || fact.symbol === name
  return identity === "registered_tool"
    ? fact.registeredTool === name || (fact.registeredTool === undefined && fact.symbol === name)
    : fact.registeredTool !== undefined && fact.symbol === name
}

/**
 * `accepted_fact_exists` is proven by a current accepted fact. A host check of the whole project that found no facts, with no
 * fact accepted since, is an authoritative counterexample. A narrowed, subject-scoped, or failed lookup decides nothing.
 */
const acceptedFactOutcome = async (
  subject: { identity?: SourceIdentity; symbol: string; path?: string },
  records: RetainedObservationEvidence[],
  accepted: AcceptedFact[],
  current: SourceReader
): Promise<CriterionOutcome> => 
{
  const matching = accepted.filter((fact) => !fact.supersededBy && factNamedBy(subject.identity, subject.symbol, fact) && (subject.path === undefined || samePath(fact.path, subject.path)))
  const live: AcceptedFact[] = []
  for (const path of new Set(matching.map((fact) => fact.path))) 
{
    const auth = await authenticateSource(path, records, accepted, current)
    if (auth.status !== "authenticated") continue
    live.push(...matching.filter((fact) => fact.path === path && auth.facts.includes(fact) && factHolds(fact, auth.analysis, false)))
  }
  const livePaths = new Set(live.map((fact) => fact.path))
  if (livePaths.size > 1) return reconciled("unknown", [], [`${subject.symbol} is recorded at ${livePaths.size} locations; the criterion must name the file`], "invalid_identity")
  if (live.length) return { ...reconciled("proven", [live[0].observationId], []), reuse: "accepted" }
  if (subject.path === undefined) 
{
    const located: CriterionOutcome[] = []
    for (const path of candidatePaths(records, accepted, subject.identity, subject.symbol)) 
{
      const outcome = await sourceContractOutcome({ kind: "source_location", identity: subject.identity, symbol: subject.symbol, path }, records, accepted, current)
      if (outcome.outcome === "proven") located.push(outcome)
    }
    if (located.length === 1) return located[0]
    if (located.length > 1) return reconciled("unknown", located.flatMap((outcome) => outcome.supportingObservationIds), [`${subject.symbol} is declared in ${located.length} files; the criterion must name the file`], "invalid_identity")
  }
  const check = absenceCheck(records)
  if (check?.arguments.resolution === "none" && !accepted.some((fact) => fact.acceptedAt > check.observedAt)) 
{
    return reconciled("disproven", [check.observationId], [`no accepted fact for ${subject.symbol} existed at the project-wide check`], "contradicted_evidence")
  }
  return reconciled("unknown", [], [matching.length
    ? `the accepted fact for ${subject.symbol} no longer matches the current source`
    : `no current accepted fact for ${subject.symbol} is recorded`], matching.length ? "stale_evidence" : "missing_evidence")
}

/** A source predicate's subject: its identity type and requested name, at one path. */
type SourceSubject = { kind: "source_location" | "source_range" | "source_fingerprint"; identity?: SourceIdentity; symbol: string; path: string }

/** Retained observations that were fingerprint-authenticated for the path, whether through a read or an accepted fact. */
const authenticatedObservations = (auth: AuthenticatedSource): string[] =>
  [...new Set([...auth.reads.map((read) => read.observationId), ...auth.facts.map((fact) => fact.observationId)])]

/** Nothing retained for the path matches the current document, so the criterion can only be answered by reading it. */
const unobservedOutcome = (subject: SourceSubject, records: RetainedObservationEvidence[]): CriterionOutcome => 
{
  const evicted = records.filter((record) => !record.failed && !record.retained && record.toolName === "read_file" && samePath(record.arguments.path ?? "", subject.path))
  const missing = evicted.map((record) => `the read of ${subject.path} in observation ${record.observationId} was evicted from retained storage; read it again`)
  return reconciled("unknown", [], missing.length ? missing : [`no retained successful read shows ${subject.symbol} in ${subject.path}`], "missing_evidence")
}

/**
 * A registered tool is proven by its exact `name` registration in the authenticated file. Its registration object is the
 * evidence; no declaration with the same name is consulted, so a tool name is never reinterpreted as a symbol. When the
 * read also shows the declaration the registration invokes, the verified relationship is recorded as a link fact.
 */
const registeredToolOutcome = (subject: SourceSubject, auth: AuthenticatedSource, needsRange: boolean): CriterionOutcome => 
{
  const { path, symbol } = subject
  const matches = auth.analysis.registrations.filter((registration) => registration.toolName === symbol)
  if (matches.length > 1) 
{
    return reconciled("unknown", [], [`${symbol} is registered ${matches.length} times in ${path}, at lines ${matches.map((match) => match.nameLine).join(", ")}; the criterion cannot tell which registration it means`], "invalid_identity")
  }
  if (!matches.length) 
{
    const dynamic = auth.analysis.dynamicRegistrations[0]
    if (dynamic) 
{
      return reconciled("unknown", [], [`${path} builds tool registrations with a computed name (line ${dynamic.line}: ${dynamic.reason}), so the verifier cannot establish that ${symbol} is absent`], "unsupported_operation")
    }
    if (!coversWholeFile(auth, path)) return absenceNotEstablished(symbol, path, auth)
    return reconciled("disproven", authenticatedObservations(auth), [`${path} does not register ${symbol}; the authenticated read of the current file shows no such registration`], "contradicted_evidence")
  }
  const [registration] = matches
  const nameShown = shownBy(auth, path, registration.nameLine)
  const startShown = shownBy(auth, path, registration.startLine)
  const endShown = shownBy(auth, path, registration.endLine)
  const spanShown = startShown.length > 0 && endShown.length > 0
  const spanRead = spanShown ? readShowingRange(auth, path, registration.startLine, registration.endLine) : undefined
  if (needsRange && !spanRead) 
{
    return reconciled("unknown", [], [`the registration of ${symbol} in ${path} spans lines ${registration.startLine}-${registration.endLine}, which no single retained read that matches the current file shows; read lines ${registration.startLine}-${registration.endLine} in one read`], "missing_evidence")
  }
  if (!needsRange && !nameShown.length) 
{
    return reconciled("unknown", [], [`${symbol} is registered at line ${registration.nameLine} of ${path}, which no retained read that matches the current file shows; read through line ${registration.nameLine}`], "missing_evidence")
  }
  const observed = [...new Set([...nameShown, ...startShown, ...endShown])]
  const { implementation } = registration
  if (implementation.status === "declared" && nameShown.length && endShown.length) 
{
    const { declaration } = implementation
    const declarationRead = readShowingRange(auth, path, declaration.startLine, declaration.endLine)
    if (declarationRead) 
{
      return {
        ...reconciled("proven", observed, []),
        facts: [{ symbol: declaration.name, registeredTool: symbol, path, startLine: declaration.startLine, endLine: declaration.endLine, observationId: declarationRead, sourceHash: auth.sourceHash }]
      }
    }
  }
  const span = spanRead ? { startLine: registration.startLine, endLine: registration.endLine } : { startLine: registration.nameLine, endLine: registration.nameLine }
  const observationId = spanRead ?? nameShown[0]
  return { ...reconciled("proven", observed, []), facts: [{ symbol, path, ...span, observationId, sourceHash: auth.sourceHash }] }
}

/**
 * An implementation symbol is proven only by a declaration that exists in the authenticated file. A registered tool name is
 * not a declaration, and an identifier that merely appears in a registration is never accepted as one.
 */
const implementationOutcome = (subject: SourceSubject, auth: AuthenticatedSource, needsRange: boolean): CriterionOutcome => 
{
  const { path, symbol } = subject
  const { analysis } = auth
  const declared = analysis.declarations.filter((declaration) => declaration.name === symbol)
  if (declared.length > 1) 
{
    return reconciled("unknown", [], [`${symbol} is declared ${declared.length} times in ${path}, at lines ${declared.map((declaration) => `${declaration.startLine}-${declaration.endLine}`).join(", ")}; the criterion cannot tell which declaration it means`], "invalid_identity")
  }
  const [declaration] = declared
  if (declaration) 
{
    const startShown = shownBy(auth, path, declaration.startLine)
    const endShown = shownBy(auth, path, declaration.endLine)
    if (!startShown.length || (needsRange && !endShown.length)) 
{
      const through = needsRange ? declaration.endLine : declaration.startLine
      return reconciled("unknown", [], [`${symbol} is declared at lines ${declaration.startLine}-${declaration.endLine} of ${path}, which no retained read that matches the current file shows; read through line ${through}`], "missing_evidence")
    }
    const declarationRead = readShowingRange(auth, path, declaration.startLine, declaration.endLine)
    const links = analysis.registrations.filter((registration) =>
      registration.implementation.status === "declared"
      && registration.implementation.declaration.startLine === declaration.startLine
      && registration.implementation.declaration.endLine === declaration.endLine)
    const link = links.length === 1 ? links[0] : undefined
    const linkRecorded = !!link && shownBy(auth, path, link.nameLine).length > 0 && shownBy(auth, path, link.endLine).length > 0
    const facts = link && linkRecorded && declarationRead
      ? [{ symbol, registeredTool: link.toolName, path, startLine: declaration.startLine, endLine: declaration.endLine, observationId: declarationRead, sourceHash: auth.sourceHash }]
      : []
    return { ...reconciled("proven", [...new Set([...startShown, ...endShown])], []), facts }
  }
  const [registration] = analysis.registrations.filter((candidate) => candidate.toolName === symbol)
  if (registration) 
{
    return reconciled("unknown", [], [`${symbol} is the registered tool name at line ${registration.nameLine} of ${path}, not a declaration, so identity implementation_symbol cannot prove it; ${describeImplementation(registration.implementation)}. Corrective: restate the criterion for ${symbol} without identity, which proves the registration-to-implementation link from the registration and implementation lines, or with identity registered_tool for the registration alone.`], "invalid_identity")
  }
  if (analysis.opaqueNames.includes(symbol)) 
{
    return reconciled("unknown", [], [`${symbol} is bound by a re-export, CommonJS export, or shorthand property in ${path}, which the verifier does not resolve`], "unsupported_operation")
  }
  if (!coversWholeFile(auth, path)) return absenceNotEstablished(symbol, path, auth)
  return reconciled("disproven", authenticatedObservations(auth), [`${path} does not declare ${symbol}; the authenticated read of the current file shows no such declaration`], "contradicted_evidence")
}

/**
 * Source predicates for one path. The decision is made on the authenticated document: the current text whose fingerprint
 * matches a retained read or accepted fact. Each identity type has its own structural rule, so a registration and a
 * declaration are never interchangeable. A range needs both boundary lines shown by a fresh read.
 */
const implementationRegistrationOutcome = (subject: SourceSubject, auth: AuthenticatedSource, needsRange: boolean): CriterionOutcome => 
{
  const { path, symbol } = subject
  const registrations = auth.analysis.registrations.filter((registration) => registration.toolName === symbol)
  if (registrations.length > 1) return registeredToolOutcome(subject, auth, needsRange)
  const [registration] = registrations
  const { implementation } = registration
  if (implementation.status === "unresolved") 
{
    return reconciled("unknown", [], [`${symbol} is registered at line ${registration.nameLine} of ${path}, but ${describeImplementation(implementation)}`], "unsupported_operation")
  }
  const nameShown = shownBy(auth, path, registration.nameLine).length > 0
  const registrationEndShown = shownBy(auth, path, registration.endLine).length > 0
  if (!nameShown || !registrationEndShown) 
{
    return reconciled("unknown", [], [`${symbol} is registered at lines ${registration.nameLine}-${registration.endLine} of ${path}, which no retained read that matches the current file shows; read through line ${registration.endLine}`], "missing_evidence")
  }
  if (implementation.status === "declared") return implementationOutcome({ ...subject, symbol: implementation.declaration.name }, auth, needsRange)
  const startShown = shownBy(auth, path, implementation.startLine)
  const endShown = shownBy(auth, path, implementation.endLine)
  if (!startShown.length || (needsRange && !endShown.length)) 
{
    return reconciled("unknown", [], [`${symbol} is implemented inline at lines ${implementation.startLine}-${implementation.endLine} of ${path}, which no retained read that matches the current file shows; read through line ${needsRange ? implementation.endLine : implementation.startLine}`], "missing_evidence")
  }
  return reconciled("proven", [...new Set([...startShown, ...endShown])], [])
}

/**
 * An identity-free criterion names only its target. A registered tool resolves to the implementation its registration
 * declares, and a name with no registration resolves as a declaration. When neither structural form is found but a read
 * names the target, the finding remains unresolved because structural evidence is required.
 */
const targetOutcome = (subject: SourceSubject, auth: AuthenticatedSource, needsRange: boolean): CriterionOutcome => 
{
  const { path, symbol } = subject
  const hasRegistration = auth.analysis.registrations.some((registration) => registration.toolName === symbol)
  const outcome = hasRegistration
    ? implementationRegistrationOutcome(subject, auth, needsRange)
    : implementationOutcome(subject, auth, needsRange)
  if (outcome.outcome !== "disproven" || !mentionedIn(auth.reads, symbol)) return outcome
  return reconciled("unknown", authenticatedObservations(auth), [`${path} names ${symbol}, but no registration or declaration of it is structurally recognised`], "unsupported_operation")
}

const mentionedIn = (reads: RetainedObservationEvidence[], symbol: string): boolean => 
{
  const word = new RegExp(`(^|[^A-Za-z0-9_])${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`)
  return reads.some((record) => word.test(record.content ?? ""))
}

const sourceContractOutcome = async (
  subject: SourceSubject,
  records: RetainedObservationEvidence[],
  accepted: AcceptedFact[],
  current: SourceReader
): Promise<CriterionOutcome> => 
{
  const needsRange = subject.kind === "source_range"
  const auth = await authenticateSource(subject.path, records, accepted, current)
  if (auth.status === "unobserved") return unobservedOutcome(subject, records)
  if (auth.status === "unreadable") return reconciled("unknown", [], [`cannot read the current ${subject.path} to check ${subject.symbol}`], "missing_evidence")
  if (auth.status === "changed") 
{
    const observed = auth.observationIds.length ? ` after observation ${auth.observationIds.join(", ")} was read` : " since its accepted facts were recorded"
    return reconciled("unknown", [], [`${subject.path} changed${observed}; read it again`], "stale_evidence")
  }
  if (auth.status === "unanalysed") 
{
    if (subject.identity === undefined && mentionedIn(auth.reads, subject.symbol)) 
{
      return reconciled("unknown", auth.reads.map((record) => record.observationId), [`${subject.path} is not in a language the structural analyser reads, but an authenticated read names ${subject.symbol}`], "unsupported_operation")
    }
    if (subject.identity === undefined) 
{
      return reconciled("unknown", [], [`${subject.path} is not in a language the structural analyser reads, and no authenticated read of it names ${subject.symbol}`], "missing_evidence")
    }
    return reconciled("unknown", [], [auth.reason], "unsupported_operation")
  }
  const holding = auth.facts.find((fact) => factNamedBy(subject.identity, subject.symbol, fact) && factHolds(fact, auth.analysis, needsRange))
  if (holding) return { ...reconciled("proven", [holding.observationId], []), reuse: "accepted" }
  if (subject.identity === undefined) return targetOutcome(subject, auth, needsRange)
  const outcome = subject.identity === "registered_tool"
    ? registeredToolOutcome(subject, auth, needsRange)
    : implementationOutcome(subject, auth, needsRange)
  if (outcome.outcome === "proven" || !auth.staleObservationIds.length) return outcome
  return { ...outcome, missing: [...outcome.missing, `${subject.path} changed after observation ${auth.staleObservationIds.join(", ")} was read; read it again`] }
}

/** Decides one typed criterion. The descriptor's kind selects the rule; the criterion's wording is never read. */
/**
 * A source predicate without a path is decided by the single file the host observed declaring the symbol, found in retained
 * registration reads and accepted facts. Several proven files, or none, leave the criterion unknown and say what is missing.
 */
const sourceOutcome = async (
  subject: { kind: "source_location" | "source_range" | "source_fingerprint"; identity?: SourceIdentity; symbol: string; path?: string },
  records: RetainedObservationEvidence[],
  accepted: AcceptedFact[],
  current: SourceReader
): Promise<CriterionOutcome> => 
{
  if (subject.path !== undefined) return sourceContractOutcome({ ...subject, path: subject.path }, records, accepted, current)
  const proven: CriterionOutcome[] = []
  const blocking: CriterionOutcome[] = []
  const missing: string[] = []
  let stale = false
  for (const path of candidatePaths(records, accepted, subject.identity, subject.symbol)) 
{
    const outcome = await sourceContractOutcome({ ...subject, path }, records, accepted, current)
    if (outcome.outcome === "proven") proven.push(outcome)
    else 
{
      missing.push(...outcome.missing)
      stale ||= outcome.failureReason === "stale_evidence"
      if (outcome.failureReason === "invalid_identity" || outcome.failureReason === "unsupported_operation") blocking.push(outcome)
    }
  }
  if (proven.length === 1) return proven[0]
  if (proven.length > 1) return reconciled("unknown", proven.flatMap((outcome) => outcome.supportingObservationIds), [`${subject.symbol} is declared in ${proven.length} files; the criterion must name the file`], "invalid_identity")
  const decisive = blocking.find((outcome) => outcome.failureReason === "invalid_identity") ?? blocking[0]
  if (decisive) return decisive
  const readPaths = [...new Set(records.filter((record) => !record.failed && record.retained && record.toolName === "read_file").map((record) => record.arguments.path).filter((path): path is string => !!path))]
  const gap = readPaths.length
    ? `no retained successful read shows ${subject.symbol} as ${identityLabel(subject.identity)}; retained reads of ${readPaths.join(", ")} show no such declaration, so read the declaring file or correct the criterion's identifier`
    : `no retained successful read shows ${subject.symbol} as ${identityLabel(subject.identity)}; read the file that declares it`
  return reconciled("unknown", [], missing.length ? missing : [gap], stale ? "stale_evidence" : "missing_evidence")
}

/**
 * Which records a criterion may be proven from, and whether one of them is sufficient, are two separate questions.
 * Relevance is what the criterion's typed contract names: the file a source predicate matches its records against,
 * the operation a mutation criterion names, the exact command a command criterion names. Sufficiency is the outcome
 * the criterion asks for — a successful persisted mutation, the exact exit code, a source fingerprint that still
 * matches the current document. A record's task id is provenance only: no task owns evidence, and no dependency edge
 * or declared handoff makes a record count. Proximity between tasks proves nothing.
 */
const typedOutcome = async (
  verification: CriterionVerification,
  records: RetainedObservationEvidence[],
  accepted: AcceptedFact[],
  current: SourceReader,
  activation: RequirementActivation | undefined
): Promise<CriterionOutcome> => 
{
  const capability = capabilityOf(verification.kind)
  if (!capability) return reconciled("unknown", [], [`the verifier does not implement ${verification.kind}; the plan criterion must be corrected`], "unsupported_operation")
  if ("identity" in verification && verification.identity !== undefined && !capability.identities.includes(verification.identity)) 
{
    return reconciled("unknown", [], [`${verification.kind} cannot be proven for identity ${String(verification.identity)}; the plan criterion must be corrected`], "invalid_identity")
  }
  switch (verification.kind) 
{
    case "execution_invariant":
      return prohibitionOutcome(records)
    case "workspace_mutation":
      return mutationOutcome(verification, records)
    case "command_exit_status":
      return commandOutcome(verification, records, activation)
    case "evidence_lookup_completed": {
      const check = completedProjectLookup(records)
      return check
        ? { ...reconciled("proven", [check.observationId], []), scope: `the completed project-scoped lookup of accepted facts (resolution: ${check.arguments.resolution})` }
        : reconciled("unknown", [], ["no completed project-wide lookup of accepted facts is recorded in this plan"])
    }
    case "accepted_fact_exists":
      return acceptedFactOutcome(verification, records, accepted, current)
    case "source_location":
    case "source_range":
    case "source_fingerprint":
      return sourceOutcome(verification, records, accepted, current)
  }
}

/** Candidate observations returned by the project evidence lookup. Showing a candidate is not a TODO verdict. */
export const projectCandidateEntries = (records: readonly RetainedObservationEvidence[]): Record<string, unknown>[] =>
  records.map((record) => ({
    observation_id: record.observationId,
    ...(record.itemId ? { recorded_by_task: record.itemId } : {}),
    tool_name: record.toolName,
    ...(record.failed ? { failed: true } : {}),
    recorded_at: record.observedAt,
    retained: record.retained,
    complete: record.complete,
    ...(record.integrity ? { integrity: record.integrity } : {}),
    ...(record.rawIntegrity ? { raw_integrity: record.rawIntegrity } : {}),
    ...(record.validity === undefined ? {} : {
      validity: record.validity.validity,
      references: record.validity.references.map((reference) => ({ path: reference.path, role: reference.role, validity: reference.validity, checked_against: reference.checkedAgainst }))
    })
  }))
