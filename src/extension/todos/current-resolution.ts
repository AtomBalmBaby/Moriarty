/**
 * Stage 5: explicit stale-to-current resolution (§4.4).
 *
 * This is the only path by which a stale record can be answered with a current fingerprint, and it runs only on an
 * explicit, authorized request. Automatic invalidation keeps naming the original hash (Rule 3): nothing here issues
 * one from a notice. A lookup grants nothing (Rule 7) - a known observation id or a matching fingerprint is lineage,
 * not permission - so it cannot satisfy `edit_lines`' `expected_hash` check, cannot widen access, and never names a
 * path the caller may not see.
 *
 * What stays fixed:
 * - identity comes from what an operation recorded: the reference, its root, and a recorded move or rename link. An
 *   index row with matching content is a hint, never proof, so no answer here is built by finding a file with the
 *   old hash;
 * - currency is decided by the repository's boundary at lookup time - existence, permission scope, disk-versus-buffer
 *   selection, current content and fingerprint. This service decides no validity of its own;
 * - an authorized observation that already covers the verified current content is returned without a repeated read;
 *   otherwise one explicit authorized read is performed and stored, with provenance to the old record, before the
 *   answer, and a small range asked for comes back in the same response so no second call is needed;
 * - a source that changed during the lookup answers `unknown`/race, never a current claim. The safe validation read is
 *   retried once, and nothing is written from a read that no longer holds.
 *
 * Stage 5 owns §4.4, so `answeredFrom` and `range` below are this stage's own reporting fields (instructions 4 and
 * 5); the states themselves are exactly as the contract defines them.
 */
import { randomUUID } from "node:crypto"

import { fingerprintContent } from "../tools/fingerprint"

import type { DependencyIndex } from "./dependency-index"
import type { ObservedSourceReference, ObservedVersion } from "./evidence"
import type { CheckedSourceReference, SourceRead, SourceValidityBoundary } from "./source-validity"
import type {
  EvidenceAccess, EvidenceAccessScope, RecordedObservation, RetrievalState, TodoToolObservationInput
} from "./types"

/** §4.4, unchanged. A current hash appears only from a verified read or a verified existing observation. */
export type CurrentResolution =
  | { state: "current"; observationId: string; contentHash: string; path: string; contentRef?: string }
  | { state: "unchanged"; observationId: string; contentHash: string; path: string }
  | { state: "deleted"; previousObservationId: string }
  | { state: "moved"; observationId: string; path: string; link: "recorded_move" | "rename_event" }
  | { state: "ambiguous"; previousObservationId: string; candidates: string[] }
  | { state: "unknown"; previousObservationId: string; reason: string }
  | { state: "not_found" | "history_unavailable"; reason: string }
  | { state: "permission_denied"; reason: string }
  | { state: "not_applicable"; reason: string; suggestedOperation?: string }

/** What the caller asked for. Identity first; content alone only with enough scope to name which record. */
export interface ResolveCurrentRequest {
  observationId?: string
  contentHash?: string
  path?: string
  root?: string
  startLine?: number
  endLine?: number
}

/** The answer as the tool reports it: §4.4 plus where the information came from and the range asked for. */
export type ResolvedLookup = CurrentResolution & {
  answeredFrom?: "recorded_observation" | "explicit_read_at_lookup_time"
  range?: { fromLine: number; toLine: number; text?: string; state?: RetrievalState }
  /** The version the lookup verified against: what the boundary actually read for this record. */
  verifiedAgainst?: ObservedVersion
}

/** A candidate list is bounded and authorized, never a claim that the whole set was seen. */
export const MAX_AMBIGUOUS_CANDIDATES = 8

/** Outcomes with no single current successor: what ran is history, not today's state. */
const NO_CURRENT_SUCCESSOR = ["bash", "run_command", "run_command_status", "run_command_wait", "run_command_cancel", "run_command_batch"]
const MULTI_FILE_SEARCH = ["grep", "find_files", "search_code"]

export interface CurrentResolutionOptions {
  /** The scope decided before any content is read: project, host and roots. It grants nothing. */
  scope: EvidenceAccessScope
  /** Stage 2's service: recorded content only, and it records each retrieval as its own event. */
  access: EvidenceAccess
  /** The repository's boundary, the one place a source's current state is decided. */
  boundary: SourceValidityBoundary
  /** What an operation established - references, recorded move links and rename events. */
  index: DependencyIndex
  /** Stores the one explicit authorized read as an observation with provenance to the old record. */
  store?: (input: TodoToolObservationInput, supersedesObservationId: string) => Promise<RecordedObservation | undefined>
  /** The lookup itself is one access event with its arguments and outcome, never a copy of the bytes it read. */
  event?: (arguments_: Record<string, unknown>, outcome: string, observationId: string) => Promise<void>
  /** The rule that forbids a path whatever is granted, in words that name no candidate. */
  refused?: (absolutePath: string) => string | undefined
  /** The project that holds a record. Identity only: it names nothing the caller cannot read. */
  projectOf?: (identity: string) => Promise<string | undefined>
  candidateLimit?: number
}

/** A resolved lookup plus the record it started from, so the lookup can be recorded against it. */
type Answer = { result: ResolvedLookup; originId?: string }

export class CurrentEvidenceResolver 
{
  constructor(private readonly options: CurrentResolutionOptions) 
{}

  async resolve(request: ResolveCurrentRequest): Promise<ResolvedLookup> 
{
    const answer = await this.answer(request)
    if (answer.originId !== undefined && this.options.event !== undefined) 
{
      await this.options.event(argumentsOf(request), answer.result.state, answer.originId)
    }
    return answer.result
  }

  private async answer(request: ResolveCurrentRequest): Promise<Answer> 
{
    const id = (request.observationId ?? "").trim()
    const hash = (request.contentHash ?? "").trim()
    if (!id && !hash) 
{
      return { result: { state: "not_found", reason: "the lookup names neither an observation id nor a recorded fingerprint" } }
    }

    let originId = id
    if (!originId) 
{
      const found = (await this.options.access.find({ contentHash: hash, ...(request.path ? { path: request.path } : {}) })).filter((match) => match.path !== undefined && this.allowed(match.path as string))
      if (found.length === 0) 
{
        return { result: { state: "not_found", reason: `nothing this project can read recorded the fingerprint ${hash}` } }
      }
      const paths = [...new Set(found.map((match) => match.path).filter((path): path is string => path !== undefined))]
      const scoped = Boolean(request.path?.trim()) || Boolean(request.root?.trim())
      if (paths.length > 1 && !scoped) 
{
        return { result: { state: "ambiguous", previousObservationId: found[0].observationId, candidates: paths.slice(0, this.limit()) }, originId: found[0].observationId }
      }
      originId = found[0].observationId
    }

    const holder = this.options.projectOf === undefined ? undefined : await this.options.projectOf(originId)
    if (holder !== undefined && holder !== this.options.scope.projectId) 
{
      return { result: { state: "permission_denied", reason: "that record belongs to another project, so nothing it holds can be read from here" }, originId }
    }

    const record = await this.options.access.get(originId)
    if (record.access === "denied") 
{
      return { result: { state: "permission_denied", reason: record.reason ?? "the lookup is outside the scope this project was given" }, originId }
    }
    if (record.access !== "found") 
{
      return { result: { state: "not_found", reason: record.reason ?? "no record with that identity is readable from this project" }, originId }
    }

    const references = this.options.index.referencesFor(originId)
    if (references.length === 0) 
{
      return { result: { state: "not_applicable", reason: `the record names no source: ${record.toolName ?? "what happened"} says what was true then, not what is true now`, suggestedOperation: suggestFor(record.toolName) }, originId }
    }
    if (record.completeness?.stored === "evicted") 
{
      return { result: { state: "history_unavailable", reason: "the content this record observed was evicted; the record stays history, and no current version of it can be claimed from it" }, originId }
    }

    const readable = references.filter((reference) => this.allowed(reference.path))
    if (readable.length === 0) 
{
      return { result: { state: "permission_denied", reason: "no source this record named is inside the roots this project was given" }, originId }
    }
    const wanted = (request.path ?? "").trim()
    const chosen = wanted === "" ? readable : readable.filter((reference) => reference.path === this.canonicalOf(wanted))
    if (chosen.length === 0) 
{
      // A path this project may read but never recorded is missing history, not a denied one (Rule 6).
      if (wanted !== "" && this.allowed(this.canonicalOf(wanted))) 
{
        return { result: { state: "not_found", reason: `nothing was recorded for ${this.canonicalOf(wanted)}, so there is no version of it to resolve from this record` }, originId }
      }
      return { result: { state: "permission_denied", reason: "the path the lookup named is not a source this project recorded inside its scope" }, originId }
    }
    if (chosen.length > 1) 
{
      if (MULTI_FILE_SEARCH.includes(record.toolName ?? "")) 
{
        return { result: { state: "not_applicable", reason: `the record read ${chosen.length} files, so no single source has a current successor here`, suggestedOperation: "read the file you need with read_file" }, originId }
      }
      return { result: { state: "ambiguous", previousObservationId: originId, candidates: chosen.map((reference) => reference.path).slice(0, this.limit()) }, originId }
    }

    const reference = chosen[0]
    const basis = this.options.refused?.(this.absoluteOf(reference.path) ?? reference.path)
    if (basis !== undefined) return { result: { state: "permission_denied", reason: `the lookup was refused before any content was read: ${basis}` }, originId }

    const first = await this.verify(reference)
    if (first.checked.validity === "invalid") return this.gone(originId, reference)
    if (first.checked.validity === "unverifiable") return { result: { state: "unknown", previousObservationId: originId, reason: first.checked.reason }, originId }
    if (reference.contentHash === undefined) return { result: { state: "unknown", previousObservationId: originId, reason: "the record carries no fingerprint, so nothing can be verified against it" }, originId }
    const verified = await fingerprintContent(first.text)

    // An authorized observation that already covers the verified content answers without another read.
    const already = await this.options.access.find({ path: reference.path, contentHash: verified, limit: this.limit() })
    if (already.length > 0) 
{
      return { result: await this.reported(already[0].observationId, verified, reference.path, request, "recorded_observation", already[0].observationId === originId, first.checked.checkedAgainst), originId }
    }
    if (first.checked.validity === "valid") 
{
      // The record itself still describes the source: its own verified id answers, and no new version is invented.
      return { result: await this.reported(originId, verified, reference.path, request, "recorded_observation", true, first.checked.checkedAgainst), originId }
    }

    // Nothing covers it, so one explicit read is stored here. The safe validation is retried once first: a source
    // that moved during this lookup answers as a race, and no current claim is made from content already gone.
    const again = await this.verify(reference)
    if (again.text !== first.text) 
{
      return { result: { state: "unknown", previousObservationId: originId, reason: "race: the source changed while this lookup was reading it, so no version of it is claimed as current" }, originId }
    }
    const stored = await this.options.store?.(lookupInput(reference, verified, first), originId)
    if (stored === undefined) 
{
      return { result: { state: "unknown", previousObservationId: originId, reason: "the read was performed but no record of it could be stored" }, originId }
    }
    return { result: await this.reported(stored.id, verified, reference.path, request, "explicit_read_at_lookup_time", false, first.checked.checkedAgainst), originId }
  }

  /** A source that is gone answers as deleted. A recorded link is the only evidence of where it went. */
  private async gone(originId: string, reference: ObservedSourceReference): Promise<Answer> 
{
    const recorded = this.options.index.recordedLinks(reference.path)[0]
    const link = recorded === undefined ? this.options.index.renamesFrom(reference.path) : recorded.to
    if (link === undefined) return { result: { state: "deleted", previousObservationId: originId }, originId }
    if (!this.mayRead(link)) return { result: { state: "permission_denied", reason: "the recorded link leads outside the scope this project was given" }, originId }
    const reading = await this.options.boundary.read(link, "disk")
    if (!("text" in reading)) return { result: { state: "deleted", previousObservationId: originId }, originId }
    return { result: { state: "moved", observationId: originId, path: link, link: recorded === undefined ? "rename_event" : "recorded_move" }, originId }
  }

  /** What the boundary read for this reference, on the version the record named, and what it decided for it. */
  private async verify(reference: ObservedSourceReference): Promise<{ checked: CheckedSourceReference; text: string }> 
{
    const cache = new Map<string, SourceRead>()
    const checked = await this.options.boundary.check(reference, cache)
    const read = await this.options.boundary.read(checked.path, checked.checkedAgainst, cache)
    return { checked, text: "text" in read ? read.text : "" }
  }

  /** The answer, with the small current range asked for carried in the same response. */
  private async reported(observationId: string, contentHash: string, path: string, request: ResolveCurrentRequest, answeredFrom: "recorded_observation" | "explicit_read_at_lookup_time", unchanged: boolean, verifiedAgainst: ObservedVersion): Promise<ResolvedLookup> 
{
    if (request.startLine === undefined || request.endLine === undefined) 
{
      return unchanged
        ? { state: "unchanged", observationId, contentHash, path, answeredFrom, verifiedAgainst }
        : { state: "current", observationId, contentHash, path, answeredFrom, verifiedAgainst }
    }
    // The range is answered from stored content, not by reading the source a second time.
    const span = await this.options.access.range(observationId, { startLine: request.startLine, endLine: request.endLine })
    const from = span.coverage.fromLine ?? request.startLine
    const to = span.coverage.toLine ?? request.endLine
    // A range the store cannot fully serve is reported as what it is, and is named as retrievable only when
    // the retained coverage actually covers it (Rule 6).
    const ref = span.state === "evicted" || span.state === "not_retrievable" ? {} : { contentRef: `query_evidence observation_id=${observationId} start_line=${from} end_line=${to}` }
    const served = span.text === undefined || span.text === "" ? {} : { range: { fromLine: from, toLine: to, text: span.text, ...(span.state === "retained" ? {} : { state: span.state }) } }
    return unchanged
      ? { state: "unchanged", observationId, contentHash, path, ...ref, ...served, answeredFrom, verifiedAgainst }
      : { state: "current", observationId, contentHash, path, ...ref, ...served, answeredFrom, verifiedAgainst }
  }

  private limit(): number 
{
    return this.options.candidateLimit ?? MAX_AMBIGUOUS_CANDIDATES
  }

  private canonicalOf(value: string): string 
{
    const roots = this.options.scope.roots
    return roots.canonicalPath(roots.fromCanonical(value))
  }
  /** The absolute path a canonical reference resolves to, through the roots this project already owns. */
  private absoluteOf(canonical: string): string | undefined 
{
    try 
{
      return this.options.scope.roots.absolutePath(this.options.scope.roots.fromCanonical(canonical))
    }
 catch 
{
      return undefined
    }
  }


  /** Whether a path may be named at all: inside the roots, and not kept by the host's rules. */
  private allowed(canonical: string): boolean 
{
    return this.mayRead(canonical) && this.options.refused?.(this.absoluteOf(canonical) ?? canonical) === undefined
  }

  /** Permission scope, decided before any content is read. A denied lookup names no candidate. */
  private mayRead(canonical: string): boolean 
{
    const roots = this.options.scope.roots
    let location
    try 
{
      location = roots.fromCanonical(canonical)
    }
 catch 
{
      return false
    }
    const root = roots.byId(location.rootId)
    if (root === undefined) return false
    if (this.options.scope.authorized !== undefined) return this.options.scope.authorized(root)
    return root.kind === "home"
  }
}

const lookupInput = (reference: ObservedSourceReference, verified: string, first: { checked: CheckedSourceReference; text: string }): TodoToolObservationInput => ({
  toolName: "resolve_current_evidence",
  arguments: { path: reference.path, content_hash: reference.contentHash ?? "" },
  output: `verified the current content of ${reference.path} against the ${first.checked.checkedAgainst}`,
  evidenceOutput: first.text,
  failed: false,
  requestId: randomUUID(),
  sources: [{ path: reference.path, role: "read", observedVersion: first.checked.checkedAgainst, contentHash: verified, ...(first.checked.editorVersion === undefined ? {} : { editorVersion: first.checked.editorVersion }) }]
})

const suggestFor = (toolName?: string): string =>
  NO_CURRENT_SUCCESSOR.includes(toolName ?? "")
    ? "run the command again as its own authorized call; a stored run is history and nothing here reruns it"
    : "read the file you need with read_file, inside the roots this project was given"

const argumentsOf = (request: ResolveCurrentRequest): Record<string, unknown> => 
{
  const entries: Record<string, unknown> = {}
  for (const [key, value] of Object.entries({
    observation_id: request.observationId, content_hash: request.contentHash, path: request.path, root: request.root, start_line: request.startLine, end_line: request.endLine
  })) 
{
    if (value !== undefined) entries[key] = value
  }
  return entries
}
