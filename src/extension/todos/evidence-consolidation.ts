/**
 * Stage 11: lazy consolidation of compatible retained observations of one source version.
 *
 * A consolidated record is a derived view, not an execution: it never enters `todo_tool_observations`, is never
 * presented as a tool run, and never becomes an accepted fact. It names the contributing observations, the
 * source identity and content hash they share, the digest of the bytes each holds, and the ranges those bytes
 * cover. The contributors keep their own byte objects, so merging stores no duplicate bytes and the originals
 * stay exactly as they were written.
 *
 * What is fixed here:
 * - grouping happens only inside the project this service was given, only for one source identity, and only for
 *   one content hash; different versions are never combined;
 * - every component is verified against the digest its own byte object claims, and a line counts as covered only
 *   when that byte object's recorded coverage still holds it;
 * - a line claimed by two contributors is merged once, and only after their bytes agree; a conflict refuses the
 *   whole request instead of choosing a winner;
 * - adjacent pieces merge without duplicate bytes;
 * - content that is evicted, unreadable or no longer verifies is excluded and reported, never reconstructed;
 * - completeness is stated as `complete`, `partial` or `gap` from what the store holds, never as an assumption;
 * - a repeated equivalent request reuses the same record by its content/provenance key, and reuse is refused
 *   once a component no longer matches; the stored row is immutable, so a reuse cannot change coverage.
 */
import { createHash, randomUUID } from "node:crypto"

import type { ResultStream } from "../../common/types"

import { redactEvidence } from "./evidence"
import type { SqliteFile } from "./sqlite"
import type {
  ByteRange, ConsolidatedRecord, ConsolidatedSegment, ConsolidationCompleteness, ConsolidationExclusion,
  ConsolidationRefusal, ConsolidationRequest, DerivedRangeRequest, DerivedReference, DerivedSpan,
  EvidenceAccessScope, RetrievalPlan, RetrievalPlanRequest, RetrievalState, StaleReason, ValidityClass
} from "./types"

/** The contributors one request may name, so a consolidation stays bounded. */
export const MAX_CONSOLIDATION_COMPONENTS = 32

/** One component as the byte store can prove it: its own bytes, its own digest, its own coverage. */
export interface ConsolidationComponent {
  observationId: string
  rootId: string
  path: string
  contentHash: string
  stream: ResultStream
  blobDigest: string
  storageComplete: string
  capturedComplete: string
  /** Half-open stored-byte ranges the store holds for this stream. */
  coverage: ByteRange[]
  /** Stored lines the store can still serve, mapped to the source line each carries. */
  lines: { sourceLine: number; fromByte: number; toByte: number }[]
}


/** What the access service hands this module: the same scope decision, the same bytes, read-only. */
export interface ConsolidationReader {
  /** A component, or why this record cannot take part in a consolidation. */
  componentOf(observationId: string, stream?: ResultStream): Promise<ConsolidationComponent | ConsolidationExclusion>
  /** The stored text for a half-open byte range inside one contributor, exactly as the bytes hold it. */
  storedText(observationId: string, fromByte: number, toByte: number, stream?: ResultStream): Promise<string>
  /** Whether this record's source still matches what the boundary reads now, unsaved buffer included. */
  matchesCurrentSource(observationId: string): Promise<boolean>
    /** Whether this record's source still matches what the boundary reads now, unsaved buffer included. */
    freshnessOf?(observationId: string): Promise<{ class: ValidityClass; reason?: StaleReason }>
}

interface StoredRecordRow {
  id: string
  project_id: string
  source_root_id: string
  source_path: string
  source_hash: string
  stream: string
  request_key: string
  completeness: string
  segments_json: string
  gaps_json: string
  excluded_json: string | null
  created_at: string
}

const hashText = (value: string): string => createHash("sha256").update(value).digest("hex")

/** The content/provenance key: the same contributors, the same source version, the same stream. */
const requestKeyOf = (project: string, rootId: string, path: string, contentHash: string, stream: ResultStream, contributors: string[]): string =>
  hashText([project, rootId, path, contentHash, stream, [...contributors].sort().join(",")].join("|"))

const asJson = (value: string | null): unknown[] => 
{
  try 
{
    return JSON.parse(value ?? "[]") as unknown[]
  }
 catch 
{
    return []
  }
}

/** The contiguous runs the store actually holds, in order. */
export const runsOf = (covered: number[]): { fromLine: number; toLine: number }[] => 
{
  const lines = [...covered].sort((left, right) => left - right)
  const runs: { fromLine: number; toLine: number }[] = []
  for (const line of lines) 
{
    const last = runs[runs.length - 1]
    if (last !== undefined && last.toLine + 1 === line) last.toLine = line
    else runs.push({ fromLine: line, toLine: line })
  }
  return runs
}

/** What no contributor holds between the runs it does hold. A gap is never written as covered. */
export const gapsOf = (covered: number[]): { fromLine: number; toLine: number }[] => 
{
  const lines = [...covered].sort((left, right) => left - right)
  const gaps: { fromLine: number; toLine: number }[] = []
  for (let index = 1; index < lines.length; index += 1) 
{
    if (lines[index] > lines[index - 1] + 1) gaps.push({ fromLine: lines[index - 1] + 1, toLine: lines[index] - 1 })
  }
  return gaps
}

/** A stored line can be answered only while the byte object's own coverage holds it. */
export const heldBy = (coverage: ByteRange[], fromByte: number, toByte: number): boolean =>
  coverage.some((range) => fromByte >= range.fromByte && toByte <= range.toByte)

/** The source line a stored line carries, as `read_file` writes it. Content without that shape is not placed in a shared version. */
export const sourceLineOf = (text: string): number | undefined => 
{
  const match = /^(\d+): /.exec(text)
  if (match === null) return undefined
  const line = Number(match[1])
  return Number.isSafeInteger(line) && line >= 1 ? line : undefined
}

const completenessOf = (components: ConsolidationComponent[], excluded: ConsolidationExclusion[], gaps: { fromLine: number; toLine: number }[]): ConsolidationCompleteness => 
{
  if (gaps.length > 0) return "gap"
  if (excluded.length > 0 || components.some((component) => component.storageComplete !== "complete")) return "partial"
  return "complete"
}

const covers = (component: ConsolidationComponent, from: number, to: number): boolean => 
{
  const held = new Set(component.lines.map((line) => line.sourceLine))
  for (let line = from; line <= to; line += 1) if (!held.has(line)) return false
  return true
}

const coversTogether = (components: ConsolidationComponent[], from: number, to: number): boolean => 
{
  const held = new Set(components.flatMap((component) => component.lines.map((line) => line.sourceLine)))
  for (let line = from; line <= to; line += 1) if (!held.has(line)) return false
  return true
}

const uniqueIds = (ids: readonly string[]): string[] => [...new Set((ids ?? []).map((id) => (id ?? "").trim()).filter(Boolean))].slice(0, MAX_CONSOLIDATION_COMPONENTS)

export class EvidenceConsolidator 
{
  private readonly sqlite: SqliteFile
  private readonly scope: EvidenceAccessScope
  private readonly reader: ConsolidationReader

  constructor(deps: { sqlite: SqliteFile; scope: EvidenceAccessScope; reader: ConsolidationReader }) 
{
    this.sqlite = deps.sqlite
    this.scope = deps.scope
    this.reader = deps.reader
  }

  /** Group, verify and merge. The first equivalent request writes one immutable record; a repeat reuses it. */
  async consolidate(request: ConsolidationRequest): Promise<ConsolidatedRecord | ConsolidationRefusal> 
{
    const unique = uniqueIds(request.observationIds)
    if (unique.length === 0) 
{
      return { state: "refused", reason: "the request names no observation this project recorded, so nothing can be consolidated", components: [] }
    }

    const wanted = request.stream
    const components: ConsolidationComponent[] = []
    const excluded: ConsolidationExclusion[] = []
    for (const id of unique) 
{
      const view = await this.reader.componentOf(id, wanted)
      if ("reason" in view) excluded.push(view)
      else components.push(view)
    }

    // A single record is not merged with itself; it stands on its own and the request says so.
    if (components.length < 2) 
{
      return {
        state: "refused",
        reason: `one observation is not a consolidation${components.length === 1 ? `; ${components[0].observationId} already stands on its own` : ""}${excluded.length === 0 ? "" : `, and the others were excluded: ${excluded.map((entry) => entry.reason).join("; ")}`}`,
        components: excluded
      }
    }

    const anchor = components[0]
    for (const component of components) 
{
      if (component.rootId !== anchor.rootId || component.path !== anchor.path) 
{
        return { state: "refused", reason: `these records name different sources (${anchor.path} against ${component.path}), so nothing is merged across them`, components: [] }
      }
      if (component.contentHash !== anchor.contentHash) 
{
        return { state: "refused", reason: `these records describe different content versions of ${anchor.path} (${anchor.contentHash} against ${component.contentHash}); consolidation never combines source versions`, components: [] }
      }
    }

    // A line claimed by two contributors is merged once, and only after their bytes agree. A conflict refuses the
    // request rather than choosing a winner.
    const holderOf = new Map<number, ConsolidationComponent>()
    for (const component of components) 
{
      for (const row of component.lines) 
{
        const holder = holderOf.get(row.sourceLine)
        if (holder === undefined) 
{
          holderOf.set(row.sourceLine, component)
          continue
        }
        if (holder.observationId === component.observationId) continue
        const holderRow = holder.lines.find((line) => line.sourceLine === row.sourceLine)
        if (holderRow === undefined) continue
        const left = await this.reader.storedText(holder.observationId, holderRow.fromByte, holderRow.toByte, wanted)
        const right = await this.reader.storedText(component.observationId, row.fromByte, row.toByte, wanted)
        if (left.replace(/\n$/, "") !== right.replace(/\n$/, "")) 
{
          return {
            state: "refused",
            reason: `line ${row.sourceLine} of ${anchor.path} is held by ${holder.observationId} as content that does not match the same line held by ${component.observationId}, so this request is refused rather than resolved by choosing one`,
            components: []
          }
        }
      }
    }

    // One contiguous run per contributor, pointing at bytes that already exist. Nothing is copied here.
    const segments: ConsolidatedSegment[] = []
    const covered = [...holderOf.keys()].sort((left, right) => left - right)
    for (const sourceLine of covered) 
{
      const component = holderOf.get(sourceLine) as ConsolidationComponent
      const row = component.lines.find((line) => line.sourceLine === sourceLine)
      if (row === undefined) continue
      const last = segments[segments.length - 1]
      if (last !== undefined && last.holderObservationId === component.observationId && last.toLine + 1 === sourceLine && last.toByte === row.fromByte) 
{
        last.toLine = sourceLine
        last.toByte = row.toByte
        continue
      }
      segments.push({ fromLine: sourceLine, toLine: sourceLine, holderObservationId: component.observationId, blobDigest: component.blobDigest, fromByte: row.fromByte, toByte: row.toByte })
    }

    const gaps = gapsOf(covered)
    const completeness = completenessOf(components, excluded, gaps)
    const contributors = components.map((component) => component.observationId).sort()
    const key = requestKeyOf(this.scope.projectId, anchor.rootId, anchor.path, anchor.contentHash, anchor.stream, contributors)

    const existing = await this.sqlite.read((database) => (database.prepare(
      "SELECT * FROM evidence_derived_records WHERE project_id = ? AND request_key = ?"
    ).get(this.scope.projectId, key) as StoredRecordRow | undefined))

    if (existing !== undefined) 
{
      const stored = await this.sqlite.read((database) => (database.prepare(
        "SELECT observation_id FROM evidence_derived_contributors WHERE derived_id = ? ORDER BY observation_id"
      ).all(existing.id) as { observation_id: string }[])).then((rows) => rows.map((row) => row.observation_id))
      // Reuse is allowed only while every stored contributor still verifies against its own byte object. A
      // component that has been evicted or no longer matches cannot lend its coverage to a reuse.
      for (const id of stored) 
{
        const view = await this.reader.componentOf(id, wanted)
        if ("reason" in view) 
{
          return { state: "refused", reason: `the derived record ${existing.id} cannot be reused as it stands: ${view.reason}`, components: [view] }
        }
      }
      // What this call could not take part is reported even when the record itself is reused.
      const reported = [...(asJson(existing.excluded_json) as ConsolidationExclusion[]), ...excluded]
      return {
        derivedRecordId: existing.id,
        reused: true,
        project: existing.project_id,
        source: { rootId: existing.source_root_id, path: existing.source_path, contentHash: existing.source_hash },
        stream: existing.stream as ResultStream,
        contributors: stored,
        segments: asJson(existing.segments_json) as ConsolidatedSegment[],
        gaps: asJson(existing.gaps_json) as { fromLine: number; toLine: number }[],
        completeness: existing.completeness as ConsolidationCompleteness,
        ...(reported.length === 0 ? {} : { excluded: reported }),
        createdAt: existing.created_at
      }
    }

    const id = randomUUID()
    const created = new Date().toISOString()
    await this.sqlite.write((database) => 
{
      database.prepare(
        "INSERT INTO evidence_derived_records(id, project_id, source_root_id, source_path, source_hash, stream, request_key, completeness, segments_json, gaps_json, excluded_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(id, this.scope.projectId, anchor.rootId, anchor.path, anchor.contentHash, anchor.stream, key, completeness, JSON.stringify(segments), JSON.stringify(gaps), excluded.length === 0 ? null : JSON.stringify(excluded), created)
      for (const contributor of contributors) 
{
        database.prepare("INSERT INTO evidence_derived_contributors(derived_id, observation_id) VALUES (?, ?)").run(id, contributor)
      }
    })

    return {
      derivedRecordId: id,
      reused: false,
      project: this.scope.projectId,
      source: { rootId: anchor.rootId, path: anchor.path, contentHash: anchor.contentHash },
      stream: anchor.stream,
      contributors,
      segments,
      gaps,
      completeness,
      ...(excluded.length === 0 ? {} : { excluded }),
      createdAt: created
    }
  }

  /** The compact reference a projection may carry: one derived record instead of several contributor ids. Read-only. */
  async referenceFor(observationIds: readonly string[]): Promise<DerivedReference | undefined> 
{
    const contributors = uniqueIds(observationIds).sort()
    if (contributors.length < 2) return undefined
    // The record is found by the contributor set it was written for, not by a guess about which file this is.
    const rows = await this.sqlite.read((database) => (database.prepare(
      "SELECT r.id, r.segments_json, r.gaps_json, r.completeness, c.observation_id FROM evidence_derived_records AS r JOIN evidence_derived_contributors AS c ON c.derived_id = r.id WHERE r.project_id = ? ORDER BY r.created_at, r.id"
    ).all(this.scope.projectId) as { id: string; segments_json: string; gaps_json: string; completeness: string; observation_id: string }[]))
    const grouped = new Map<string, { id: string; segments_json: string; gaps_json: string; completeness: string; contributors: string[] }>()
    for (const row of rows) grouped.set(row.id, { id: row.id, segments_json: row.segments_json, gaps_json: row.gaps_json, completeness: row.completeness, contributors: [] })
    for (const row of rows) grouped.get(row.id)!.contributors.push(row.observation_id)
    const row = [...grouped.values()].find((record) => [...record.contributors].sort().join(",") === contributors.join(","))
    if (row === undefined) return undefined
    const segments = asJson(row.segments_json) as ConsolidatedSegment[]
    return {
      derivedRecordId: row.id,
      contributors,
      coverage: runsOf(segments.map((segment) => segment.fromLine)),
      gaps: asJson(row.gaps_json) as { fromLine: number; toLine: number }[],
      completeness: row.completeness as ConsolidationCompleteness
    }
  }

  /** The record already written for one contributor, if any. Read-only: a projection carries its id and the runs it proved, not the graph. */
  async recordContaining(observationId: string): Promise<DerivedReference | undefined> 
{
    const row = await this.sqlite.read((database) => (database.prepare(
      "SELECT r.id, r.segments_json, r.gaps_json, r.completeness FROM evidence_derived_records AS r JOIN evidence_derived_contributors AS c ON c.derived_id = r.id WHERE r.project_id = ? AND c.observation_id = ? ORDER BY r.created_at, r.id LIMIT 1"
    ).get(this.scope.projectId, observationId.trim()) as { id: string; segments_json: string; gaps_json: string; completeness: string } | undefined))
    if (row === undefined) return undefined
    const contributors = await this.sqlite.read((database) => (database.prepare(
      "SELECT observation_id FROM evidence_derived_contributors WHERE derived_id = ? ORDER BY observation_id"
    ).all(row.id) as { observation_id: string }[])).then((rows) => rows.map((entry) => entry.observation_id))
    const segments = asJson(row.segments_json) as ConsolidatedSegment[]
    return {
      derivedRecordId: row.id,
      contributors,
      coverage: runsOf(segments.map((segment) => segment.fromLine)),
      gaps: asJson(row.gaps_json) as { fromLine: number; toLine: number }[],
      completeness: row.completeness as ConsolidationCompleteness
    }
  }

  /** Read a range of the shared version through the contributors that hold it. What no one holds is not invented. */
  async readDerived(derivedRecordId: string, request: DerivedRangeRequest): Promise<DerivedSpan> 
{
    const record = await this.sqlite.read((database) => (database.prepare(
      "SELECT * FROM evidence_derived_records WHERE project_id = ? AND id = ?"
    ).get(this.scope.projectId, derivedRecordId) as StoredRecordRow | undefined))
    const from = Number.isSafeInteger(request.startLine) && (request.startLine as number) >= 1 ? request.startLine as number : 1
    const to = Number.isSafeInteger(request.endLine) && (request.endLine as number) >= from ? request.endLine as number : from
    if (record === undefined) 
{
      return { derivedRecordId, requested: { fromLine: from, toLine: to }, served: [], gaps: [], state: "not_retrievable", reason: "no derived record with that identity is held for this project" }
    }

    const segments = asJson(record.segments_json) as ConsolidatedSegment[]
    const served: DerivedSpan["served"] = []
    const gaps: { fromLine: number; toLine: number }[] = []
    const unreadable: string[] = []
    const lines: string[] = []

    for (let line = from; line <= to; line += 1) 
{
      const segment = segments.find((candidate) => line >= candidate.fromLine && line <= candidate.toLine)
      if (segment === undefined) 
{
        const last = gaps[gaps.length - 1]
        if (last !== undefined && last.toLine + 1 === line) last.toLine = line
        else gaps.push({ fromLine: line, toLine: line })
        continue
      }
      const view = await this.reader.componentOf(segment.holderObservationId, record.stream as ResultStream)
      if ("reason" in view) 
{
        unreadable.push(`line ${line} is recorded through ${segment.holderObservationId}, which cannot be read now: ${view.reason}`)
        continue
      }
      const row = view.lines.find((candidate) => candidate.sourceLine === line)
      if (row === undefined) 
{
        unreadable.push(`line ${line} is no longer inside what ${segment.holderObservationId} stores`)
        continue
      }
      served.push({ fromLine: line, toLine: line, throughObservationId: segment.holderObservationId })
      lines.push(await this.reader.storedText(segment.holderObservationId, row.fromByte, row.toByte, record.stream as ResultStream))
    }

    const redacted = lines.map((line) => redactEvidence(line))
    const servedRuns = served.map((piece) => piece.fromLine)
    const evicted = unreadable.some((note) => note.includes("evicted"))
    const state: RetrievalState = evicted ? "evicted" : gaps.length > 0 ? "missing_tail" : servedRuns.length === 0 ? "unknown_content" : servedRuns.length === to - from + 1 ? "retained" : "partial_prefix"
    return {
      derivedRecordId: record.id,
      requested: { fromLine: from, toLine: to },
      served,
      gaps,
      ...(lines.length === 0 ? {} : { text: redacted.join("\n") }),
      state,
      ...(lines.length === 0 || redacted.join("\n") === lines.join("\n") ? {} : { redactionApplied: true }),
      reason: gaps.length > 0
        ? `the record covers ${segments.map((segment) => `${segment.fromLine}-${segment.toLine}`).join(", ")}; lines ${gaps.map((gap) => `${gap.fromLine}-${gap.toLine}`).join(", ")} are held by no contributor, so they cannot be answered from this record`
        : unreadable.length > 0
          ? `the provenance stands, but the content cannot be served: ${unreadable.slice(0, 3).join("; ")}`
          : "answered through the contributors that hold it; their original records are unchanged"
    }
  }

  /** The cheapest honest way to answer: reuse what already covers it, consolidate compatible contributors, or acquire current state. */
  async plan(request: RetrievalPlanRequest): Promise<RetrievalPlan> 
{
    const ids = uniqueIds(request.observationIds)
    if (ids.length === 0) return { action: "acquire", reason: "the request names no observation this project recorded" }

    const components: ConsolidationComponent[] = []
    const refused: string[] = []
    for (const id of ids) 
{
      const view = await this.reader.componentOf(id, request.stream)
      if ("reason" in view) refused.push(`${id}: ${view.reason}`)
      else components.push(view)
    }
    if (components.length === 0) return { action: "acquire", reason: `nothing named here can be answered from stored content${refused.length === 0 ? "" : ` (${refused.join("; ")})`}` }

    const numbers = components.flatMap((component) => component.lines.map((line) => line.sourceLine))
    const from = Number.isSafeInteger(request.startLine) && (request.startLine as number) >= 1 ? request.startLine as number : Math.min(...numbers)
    const to = Number.isSafeInteger(request.endLine) && (request.endLine as number) >= from ? request.endLine as number : Math.max(...numbers)

    const freshOf = async (id: string): Promise<{ class?: ValidityClass; reason?: StaleReason }> =>
      this.reader.freshnessOf === undefined ? {} : await this.reader.freshnessOf(id)

    // A caller that needs the source as it is now is not answered from history when history no longer matches.
    if (request.wantsCurrent) 
{
      const stale: ConsolidationComponent[] = []
      for (const component of components) 
{
        if (!(await this.reader.matchesCurrentSource(component.observationId))) stale.push(component)
      }
      if (stale.length > 0) 
{
        const decided = await freshOf(stale[0].observationId)
        return {
          action: "acquire",
          ...(decided.class === undefined ? {} : { freshness: decided.class }),
          ...(decided.reason === undefined ? {} : { freshnessReason: decided.reason }),
          reason: `lines ${from}-${to} are held by records that no longer match the source (${stale.map((component) => component.observationId).join(", ")}), so current state needs one fresh authorized read`
        }
      }
    }
    for (const component of components) 
{
      if (covers(component, from, to)) 
{
        const decided = await freshOf(component.observationId)
        return {
          action: "reuse",
          throughObservationId: component.observationId,
          ...(decided.class === undefined ? {} : { freshness: decided.class }),
          reason: `observation ${component.observationId} already holds lines ${from}-${to}, so nothing is merged or re-read`
        }
      }
    }

    const anchor = components[0]
    const compatible = components.length >= 2 && components.every((component) => component.rootId === anchor.rootId && component.path === anchor.path && component.contentHash === anchor.contentHash)
    if (compatible && coversTogether(components, from, to)) 
{
      const already = await this.referenceFor(components.map((component) => component.observationId))
      return {
        action: "consolidate",
        ...(already === undefined ? {} : { derivedRecordId: already.derivedRecordId }),
        reason: already === undefined
          ? `lines ${from}-${to} of ${anchor.path} come from ${components.length} contributors that share one source identity and one content hash, so one derived record answers the request without duplicating bytes`
          : `the derived record ${already.derivedRecordId} was already written for these contributors on the same source version, so the same immutable record answers lines ${from}-${to}`
      }
    }
    for (const component of components) 
{
      if (!(await this.reader.matchesCurrentSource(component.observationId))) 
{
        const decided = await freshOf(component.observationId)
        return {
          action: "acquire",
          ...(decided.class === undefined ? {} : { freshness: decided.class }),
          ...(decided.reason === undefined ? {} : { freshnessReason: decided.reason }),
          reason: `${component.observationId} is ${decided.class ?? "historical"}, so current state needs one fresh authorized read rather than a reconstruction from history`
        }
      }
    }
    return {
      action: "consolidate",
      reason: `lines ${from}-${to} of ${anchor.path} remain compatible with stored history, but this request needs no current-source acquisition`
    }
  }
}
