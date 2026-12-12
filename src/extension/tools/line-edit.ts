import { sourceEol } from "../../common/source-lines"
import { diffLines } from "../edit/diff"

import { argumentFailure, registerToolArgumentNormalizer, ToolArgumentError, type ToolArguments } from "./arguments"
import { fingerprintContent, verifyContentFingerprint } from "./fingerprint"
import { staleHashGuidance } from "./response-guidance"
import { linesOf } from "./view"

export const contentHash = fingerprintContent

export type LineEditFailureCode = "stale_hash" | "hash_mismatch" | "invalid_range" | "overlapping_edits" | "document_unavailable" | "permission_denied" | "application_failed" | "save_failed" | "no_mutation" | "missing_target" | "invalid_hash" | "hash_not_found" | "ambiguous_hash" | "hash_unproven" | "malformed_arguments" | "missing_argument" | "invalid_argument_type"

/** `disk` when the saved file's bytes were read back and match; `buffer` when the text was not read from disk (left unsaved, or the bytes cannot be compared). */
export type ContentSource = "disk" | "buffer"

export interface LineEditFailure {
  code: LineEditFailureCode
  message: string
  current_hash?: string
  current_text?: string
  total_lines?: number
  refreshed_ranges?: RefreshedRange[]
  source_version?: "changed" | "unchanged"
  mutation_occurred?: boolean
  /** The argument the call was missing or sent with the wrong type. */
  required_argument?: string
  /** Paths the caller may be told about, when more than one file answers. */
  candidates?: string[]
  /** The smallest step that would make the same call work. */
  recovery?: string
}

export class LineEditError extends Error 
{
  constructor(readonly detail: LineEditFailure) 
{
    super(detail.message)
  }
}

export interface LineEditRequest {
  expected_hash: string
  edits: unknown
}

export interface LinePatch {
  start: number
  end: number
  text: string
  editIndex?: number
  kind?: "replace_text" | "replace" | "delete" | "insert"
  startLine?: number
  endLine?: number
  line?: number
  oldText?: string
  originalText?: string
  intendedText?: string
}

export interface RefreshedRange {
  startLine: number
  endLine: number
  uncertain?: boolean
}

export type EditReconciliation = "applied_exactly" | "applied_and_transformed" | "partially_applied" | "conflicted" | "unresolved"
export type RequestedEditVerification = "verified" | "partial" | "conflicted" | "unresolved"
export interface MutationVerification {
  edit: number
  operation: "replace_text" | "replace" | "delete" | "insert"
  status: "verified" | "partial" | "conflicted" | "unresolved"
  range?: RefreshedRange
  expected?: string
  observed?: string
}

const normalizedLine = (line: string): string =>
  line.replace(/\r$/, "").trim().replace(/\s+/g, " ")

const textLines = (text: string): string[] => linesOf(text)

const mappingFromLineDiff = (before: string, after: string): Array<number | undefined> => 
{
  const beforeLines = textLines(before)
  const afterLines = textLines(after)
  const mapping = new Array<number | undefined>(beforeLines.length)
  let beforeIndex = 0
  let afterIndex = 0
  for (const entry of diffLines(beforeLines, afterLines)) 
{
    if (entry.kind === "equal") 
{
      mapping[beforeIndex++] = afterIndex++ + 1
    }
 else if (entry.kind === "remove") 
{
      beforeIndex++
    }
 else 
{
      afterIndex++
    }
  }
  return mapping
}

const mappedLine = (mapping: readonly (number | undefined)[], sourceLine: number): number => 
{
  const exact = mapping[sourceLine - 1]
  if (exact !== undefined) return exact
  for (let index = sourceLine - 2; index >= 0; index--) 
{
    if (mapping[index] !== undefined) return Math.max(1, mapping[index]! + sourceLine - index - 1)
  }
  for (let index = sourceLine; index < mapping.length; index++) 
{
    if (mapping[index] !== undefined) return Math.max(1, mapping[index]! - (index - sourceLine + 1))
  }
  return sourceLine
}

const boundedRange = (line: number, radius: number, totalLines: number): { startLine: number, endLine: number } => ({
  startLine: Math.max(1, line - radius),
  endLine: Math.min(Math.max(1, totalLines), line + radius)
})

const expandAndMergeRanges = (ranges: RefreshedRange[], totalLines: number): RefreshedRange[] => 
{
  const expanded = ranges
    .filter((range) => range.endLine >= 1)
    .map((range) => ({
      startLine: Math.max(1, range.startLine - 3),
      endLine: Math.min(Math.max(1, totalLines), range.endLine + 3),
      uncertain: range.uncertain
    }))
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine)
  const merged: RefreshedRange[] = []
  for (const range of expanded) 
{
    const last = merged[merged.length - 1]
    if (last && range.startLine <= last.endLine + 1) 
{
      last.endLine = Math.max(last.endLine, range.endLine)
      last.uncertain = last.uncertain || range.uncertain
    }
 else 
{
      merged.push({ ...range })
    }
  }
  return merged
}

/** Diff regions in final line coordinates, plus the directly affected requested regions. */
export const refreshedRangesForEdit = (
  original: string,
  intended: string,
  final: string,
  patches: readonly LinePatch[]
): RefreshedRange[] => 
{
  const totalLines = textLines(final).length
  if (!totalLines) return []
  const ranges: RefreshedRange[] = []
  const mapping = mappingFromLineDiff(original, final)

  for (const patch of patches) 
{
    if (patch.kind === "replace_text" && patch.line !== undefined) 
{
      ranges.push({ startLine: mappedLine(mapping, patch.line), endLine: mappedLine(mapping, patch.line) })
    }
 else if (patch.kind === "replace" && patch.startLine !== undefined && patch.endLine !== undefined) 
{
      if (patch.startLine === 1 && patch.endLine === textLines(original).length) 
{
        ranges.push({ startLine: 1, endLine: totalLines })
      }
 else 
{
        ranges.push({
          startLine: mappedLine(mapping, patch.startLine),
          endLine: mappedLine(mapping, patch.endLine)
        })
      }
    }
 else if (patch.kind === "delete" && patch.startLine !== undefined) 
{
      if (patch.startLine === 1 && patch.endLine === textLines(original).length) 
{
        ranges.push({ startLine: 1, endLine: Math.max(1, totalLines) })
      }
 else 
{
        ranges.push({
          startLine: mappedLine(mapping, patch.startLine),
          endLine: mappedLine(mapping, patch.endLine ?? patch.startLine)
        })
      }
    }
 else if (patch.kind === "insert" && patch.line !== undefined) 
{
      ranges.push({ startLine: mappedLine(mapping, patch.line), endLine: mappedLine(mapping, patch.line) })
    }
  }

  const intendedLines = textLines(intended)
  const finalLines = textLines(final)
  let finalIndex = 0
  for (const entry of diffLines(intendedLines, finalLines)) 
{
    if (entry.kind === "equal") 
{
      finalIndex++
    }
 else if (entry.kind === "add") 
{
      ranges.push({ startLine: finalIndex + 1, endLine: finalIndex + 1 })
      finalIndex++
    }
 else 
{
      ranges.push({ startLine: Math.min(finalLines.length, finalIndex + 1), endLine: Math.min(finalLines.length, finalIndex + 1) })
    }
  }
  return expandAndMergeRanges(ranges, totalLines)
}

const windowLines = (text: string, range: { startLine: number, endLine: number }): string[] =>
  textLines(text).slice(Math.max(0, range.startLine - 1), Math.max(0, range.endLine))

const sequenceInWindow = (window: readonly string[], wanted: readonly string[]): boolean => 
{
  if (!wanted.length) return false
  const normalized = window
    .map((line) => normalizedLine(line).replace(/\s+/g, ""))
    .filter((line) => line.length > 0)
  const target = wanted.map((line) => normalizedLine(line).replace(/\s+/g, "")).filter((line) => line.length > 0)
  if (!target.length) return false
  for (let index = 0; index <= normalized.length - target.length; index++) 
{
    if (target.every((line, offset) => normalized[index + offset] === line)) return true
  }
  return false
}

type PatchVerification = "verified" | "partial" | "conflicted" | "unresolved"

const compactText = (text: string): string => 
{
  const compact = text.replace(/\s+/g, " ").trim()
  return compact.length <= 160 ? compact : compact.slice(0, 157) + "..."
}

const normalizedContentLine = (line: string): string =>
  normalizedLine(line).replace(/\s+/g, "")

const wholeReplacementSurvival = (wanted: readonly string[], final: readonly string[]): "verified" | "partial" | "conflicted" => 
{
  const targets = wanted.map(normalizedContentLine).filter((line) => line.length)
  if (!targets.length) return "conflicted"
  const available = final.map(normalizedContentLine).filter((line) => line.length)
  let matched = 0
  for (const target of targets) 
{
    if (available.includes(target)) matched++
  }
  if (matched === targets.length) return "verified"
  if (matched > 0) return "partial"
  return "conflicted"
}

const patchSurvived = (patch: LinePatch, original: string, final: string, mapping: readonly (number | undefined)[]): PatchVerification => 
{
  const totalLines = textLines(final).length
  if (patch.kind === "replace_text") 
{
    if (patch.line === undefined) return "unresolved"
    const line = mappedLine(mapping, patch.line)
    const range = boundedRange(line, 2, totalLines)
    const window = windowLines(final, range)
    if (patch.intendedText === patch.oldText) return "verified"
    if (patch.intendedText === "") 
{
      return window.some((entry) => entry.includes(patch.oldText ?? "")) ? "conflicted" : "verified"
    }
    const target = normalizedLine(patch.intendedText ?? "")
    const absent = normalizedLine(patch.oldText ?? "")
    if (!target.length) return "unresolved"
    if (window.some((entry) => normalizedLine(entry).includes(target))) return "verified"
    if (absent.length && window.some((entry) => normalizedLine(entry).includes(absent))) return "conflicted"
    if (window.some((entry) => normalizedLine(entry).length > 0)) return "conflicted"
    return "unresolved"
  }
  if (patch.kind === "replace") 
{
    if (patch.startLine === undefined) return "unresolved"
    const wanted = textLines(patch.intendedText ?? patch.text)
    if (!wanted.length) return "unresolved"
    const originalTotal = textLines(original).length
    if (patch.startLine === 1 && patch.endLine === originalTotal) 
{
      return wholeReplacementSurvival(wanted, textLines(final))
    }
    const start = mappedLine(mapping, patch.startLine)
    const end = patch.endLine === undefined ? start : mappedLine(mapping, patch.endLine)
    const originalSize = textLines(patch.originalText ?? "").length
    const finalSize = Math.max(originalSize, wanted.length)
    const range = {
      startLine: Math.max(1, Math.min(start, end) - 3),
      endLine: Math.min(Math.max(1, totalLines), Math.max(start, end) + finalSize + 3)
    }
    const window = windowLines(final, range)
    if (sequenceInWindow(window, wanted)) return "verified"
    const surviving = wanted.filter((line) =>
      sequenceInWindow(window, [line])
    ).length
    if (surviving > 0) return "partial"
    if (textLines(patch.originalText ?? "").some((line) => sequenceInWindow(window, [line]))) return "conflicted"
    if (window.some((line) => normalizedLine(line).length > 0)) return "conflicted"
    return "unresolved"
  }
  if (patch.kind === "insert") 
{
    if (patch.line === undefined) return "unresolved"
    const line = mappedLine(mapping, patch.line)
    const range = boundedRange(line, 3, totalLines)
    return sequenceInWindow(windowLines(final, range), textLines(patch.intendedText ?? patch.text))
      ? "verified"
      : "unresolved"
  }
  if (patch.kind === "delete") 
{
    if (patch.startLine === undefined) return "unresolved"
    const line = mappedLine(mapping, patch.startLine)
    const end = patch.endLine === undefined ? line : mappedLine(mapping, patch.endLine)
    const originalTotal = textLines(original).length
    if (patch.startLine === 1 && patch.endLine === originalTotal) 
{
      return textLines(final).every((entry) => normalizedLine(entry).length === 0) ? "verified" : "conflicted"
    }
    const range = boundedRange(line, Math.max(3, Math.abs(end - line) + 3), totalLines)
    const removed = textLines(patch.originalText ?? "")
      .map(normalizedLine)
      .filter((entry) => entry.length)
    if (!removed.length) return "unresolved"
    const window = windowLines(final, range).map(normalizedLine).filter((entry) => entry.length)
    if (!sequenceInWindow(window, removed)) return "verified"
    return "conflicted"
  }
  return "unresolved"
}

/** Conservative operation-associated reconciliation. Save-time formatting is allowed; removed or contradicted mutations are conflicts. */
export const reconcileLineEdits = (
  original: string,
  intended: string,
  final: string,
  patches: readonly LinePatch[]
): { reconciliation: EditReconciliation, requestedEdits: RequestedEditVerification } => 
{
  if (intended === final) return { reconciliation: "applied_exactly", requestedEdits: "verified" }
  if (original === final) return { reconciliation: "conflicted", requestedEdits: "conflicted" }
  if (!patches.length) return { reconciliation: "unresolved", requestedEdits: "unresolved" }
  const mapping = mappingFromLineDiff(original, final)
  const states = patches.map((patch) => patchSurvived(patch, original, final, mapping))
  if (states.every((state) => state === "verified")) 
{
    return { reconciliation: "applied_and_transformed", requestedEdits: "verified" }
  }
  if (states.some((state) => state === "partial")) 
{
    return { reconciliation: "partially_applied", requestedEdits: "partial" }
  }
  if (states.some((state) => state === "conflicted")) 
{
    if (states.some((state) => state === "verified")) 
{
      return { reconciliation: "partially_applied", requestedEdits: "partial" }
    }
    if (states.every((state) => state === "conflicted")) 
{
      return { reconciliation: "conflicted", requestedEdits: "conflicted" }
    }
    return { reconciliation: "unresolved", requestedEdits: "unresolved" }
  }
  return { reconciliation: "unresolved", requestedEdits: "unresolved" }
}

/** Host-side, per-request mutation diagnostics. This does not expose snapshots or ask the model to inspect the file. */
export const verifyLineEdits = (
  original: string,
  intended: string,
  final: string,
  patches: readonly LinePatch[]
): MutationVerification[] => 
{
  if (intended === final) 
{
    return patches.map((patch, index) => ({
      edit: patch.editIndex ?? index + 1,
      operation: patch.kind ?? "replace",
      status: "verified",
      range: { startLine: 1, endLine: textLines(final).length }
    }))
  }
  const mapping = mappingFromLineDiff(original, final)
  return patches.map((patch, index) => 
{
    const status = patchSurvived(patch, original, final, mapping)
    const range = refreshedRangesForEdit(original, intended, final, [patch])[0]
    const operation = patch.kind ?? "replace"
    let expected: string | undefined
    let observed: string | undefined
    if (operation === "replace" || operation === "insert") 
{
      expected = compactText(patch.intendedText ?? patch.text)
    }
 else if (operation === "replace_text") 
{
      expected = compactText(patch.intendedText ?? "")
    }
 else if (operation === "delete") 
{
      expected = patch.originalText ? `removed ${compactText(patch.originalText)}` : "removed lines"
    }
    if (range) 
{
      observed = compactText(windowLines(final, range).join("\n"))
    }
    return {
      edit: patch.editIndex ?? index + 1,
      operation,
      status,
      ...(range ? { range } : {}),
      ...(expected ? { expected } : {}),
      ...(observed ? { observed } : {})
    }
  })
}

/** The text `patches` leave when applied to `original`; offsets address `original`, end exclusive. Applying them bottom-to-top is what keeps every offset valid. */
export const patchedText = (original: string, patches: LinePatch[]): string =>
  [...patches].sort((a, b) => b.start - a.start || b.end - a.end).reduce((text, patch) => text.slice(0, patch.start) + patch.text + text.slice(patch.end), original)

/** The span `patches` cover in `original` and the lines they add, which is the same whatever order the ranges were supplied in. */
export const changedSpan = (patches: LinePatch[]): { start: number; end: number; added: number } => ({
  start: Math.min(...patches.map((patch) => patch.start)),
  end: Math.max(...patches.map((patch) => patch.end)),
  added: patches.reduce((added, patch) => added + patch.text.split("\n").length - 1, 0)
})

export const lineEditFailure = (
  code: LineEditFailureCode,
  message: string,
  current_hash?: string,
  extra: {
    required_argument?: string
    candidates?: string[]
    recovery?: string
    current_text?: string
    total_lines?: number
    refreshed_ranges?: RefreshedRange[]
    source_version?: "changed" | "unchanged"
    mutation_occurred?: boolean
  } = {}
): LineEditFailure =>
  ({ code, message, ...(current_hash ? { current_hash } : {}), ...extra })


/** The operations `edit_lines` accepts. Each names its own fields; nothing else is read as one, and no operation falls back to another. */
export const LINE_EDIT_OPERATIONS = ["replace", "delete", "insert_before", "insert_after", "replace_text"]

const operationSpellingAliases: Record<string, string> = {
  replaceText: "replace_text",
  "replace-text": "replace_text",
  insertBefore: "insert_before",
  "insert-before": "insert_before",
  insertAfter: "insert_after",
  "insert-after": "insert_after"
}

/** Shared structural normalization for edit_lines. Aliases never alter content fields. */
export const normalizeEditLinesArguments = (args: ToolArguments): ToolArguments => 
{
  if (!Array.isArray(args.edits)) return args
  const normalized = { ...args }
  normalized.edits = args.edits.map((raw, index) => 
{
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw
    const edit = { ...(raw as Record<string, unknown>) }
    const aliases = ["operation", "type", "op"].filter((key) => Object.prototype.hasOwnProperty.call(edit, key))
    const supplied = aliases.map((key) => ({ key, value: edit[key] })).filter((entry) => entry.value !== undefined)
    if (supplied.length) 
{
      const strings = supplied.filter((entry) => typeof entry.value === "string")
      if (strings.length !== supplied.length) 
{
        throw new ToolArgumentError(argumentFailure(
            "invalid_range",
          `edit_lines: edits[${index}].operation must be a string; matching alias values may also be strings.`,
          { required_argument: `edits[${index}].operation`, recovery: `Send edits[${index}].operation as one of ${LINE_EDIT_OPERATIONS.join(", ")}.` }
        ))
      }
      const first = (strings[0].value as string).trim()
      const conflicting = strings.filter((entry) => (entry.value as string).trim() !== first)
      if (conflicting.length) 
{
        throw new ToolArgumentError(argumentFailure(
          "invalid_argument_type",
          `edit_lines: conflicting operation aliases for edits[${index}]. Canonical and alias values must agree.`,
          { required_argument: `edits[${index}].operation`, recovery: `Send only edits[${index}].operation, or make operation/type/op agree.` }
        ))
      }
      const canonical = operationSpellingAliases[first] ?? first
      if (!LINE_EDIT_OPERATIONS.includes(canonical)) 
{
        throw new ToolArgumentError(argumentFailure(
          "invalid_range",
          `edit_lines: edits[${index}].operation must name one of ${LINE_EDIT_OPERATIONS.join(", ")}; received ${JSON.stringify(first)}.`,
          { required_argument: `edits[${index}].operation`, recovery: `Send edits[${index}].operation as one of ${LINE_EDIT_OPERATIONS.join(", ")}.` }
        ))
      }
      edit.operation = canonical
      delete edit.type
      delete edit.op
    }
    return edit
  })
  return normalized
}

registerToolArgumentNormalizer("edit_lines", normalizeEditLinesArguments)

/** How many times `needle` appears in `haystack`, counted left to right without overlap. */
const occurrencesOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1


/** All offsets address the original text. A terminal newline is not an extra source line. */
export const planLineEdits = async (text: string, request: LineEditRequest, eol = sourceEol(text)): Promise<LinePatch[]> => 
{
  const lines = linesOf(text)
  function invalid(message: string): never 
{
    throw new LineEditError(lineEditFailure("invalid_range", message, undefined, { total_lines: lines.length }))
  }
  const matches = await verifyContentFingerprint(text, request.expected_hash)
  if (!matches) 
{
    const hash = await contentHash(text)
    throw new LineEditError(lineEditFailure("stale_hash", "The file changed. Reread it and use the current expected_hash; no changes were applied.", hash, { total_lines: lines.length, recovery: staleHashGuidance() }))
  }
  if (!Array.isArray(request.edits) || !request.edits.length) 
{
    throw new LineEditError(lineEditFailure(
      "invalid_argument_type",
      "edits must be a nonempty JSON array of operation objects, not a string or another value.",
      undefined,
      { required_argument: "edits", recovery: "Send edits as an array; for example [{\"operation\":\"replace\",\"start_line\":1,\"end_line\":1,\"content\":[\"new\"]}]." }
    ))
  }
  const starts = [0]
  for (const match of text.matchAll(/\r\n|\r|\n/g)) starts.push(match.index! + match[0].length)
  const terminated = /(?:\r\n|\r|\n)$/.test(text)
  const integer = (value: unknown, min: number, max: number): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
  const planned = request.edits.map((raw: unknown, index: number): LinePatch => 
{
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) invalid("Each edit must be an operation object.")
    const edit = raw as Record<string, unknown>
    const operation = edit.operation
    if (!Object.prototype.hasOwnProperty.call(edit, "operation")) 
{
      invalid(`Unknown line operation (no "operation" field). Set "operation" to one of ${LINE_EDIT_OPERATIONS.join(", ")}. The "type" field is not the operation key. Received fields: ${Object.keys(edit).join(", ") || "none"}.`)
    }
    if (typeof operation !== "string") 
{
      invalid(`Edit ${index + 1}: operation must be a string; use "operation", not "type" or "op".`)
    }
    if (!LINE_EDIT_OPERATIONS.includes(operation)) 
{
      const received = operation === undefined ? "no \"operation\" field" : `"operation": ${JSON.stringify(operation)}`
      invalid(`Unknown line operation (${received}). Set "operation" to one of ${LINE_EDIT_OPERATIONS.join(", ")}; received ${JSON.stringify(operation)}. Received fields: ${Object.keys(edit).join(", ") || "none"}.`)
    }
    const insertion = operation === "insert_before" || operation === "insert_after"
    const substring = operation === "replace_text"
    const fields = substring
      ? ["line", "match_scope", "old_text", "content"]
      : insertion
        ? ["line"]
        : ["line", "start_line", "end_line"]
    const allowed = new Set(["operation", ...fields, ...(operation === "delete" || substring ? [] : ["content"])])
    const unexpected = Object.keys(edit).filter((key) => !allowed.has(key))
    if (unexpected.length) invalid(`Unexpected field${unexpected.length > 1 ? "s" : ""} for ${operation} operation: ${unexpected.join(", ")}. Allowed fields: ${[...allowed].join(", ")}.`)
    if (substring) 
{
      const name = `Edit ${index + 1}`
      const oldText = edit.old_text
      if (!Object.prototype.hasOwnProperty.call(edit, "content")) 
{
        invalid(`${name}: replace_text needs content as a string; an empty string removes old_text.`)
      }
      if (typeof edit.content !== "string") 
{
        invalid(`${name}: replace_text content must be a string; an empty string removes old_text.`)
      }
      const replacement = edit.content
      if (typeof oldText !== "string" || !oldText.length) invalid(`${name}: replace_text needs a nonempty old_text.`)
      for (const [field, value] of [["old_text", oldText], ["content", replacement]] as Array<[string, string]>) 
{
        if (/[\r\n]/.test(value)) invalid(`${name}: replace_text ${field} cannot hold a carriage return or a newline; the match must stay within one line.`)
      }
      const unique = edit.match_scope === "unique"
      if (edit.match_scope !== undefined && edit.match_scope !== "unique") 
{
        invalid(`${name}: match_scope must be "unique" or omitted.`)
      }
      if (unique && Object.prototype.hasOwnProperty.call(edit, "line")) 
{
        invalid(`${name}: conflicting replace_text targeting: use line for line-specific matching or match_scope="unique" for document-wide matching, never both.`)
      }
      if (unique) 
{
        let count = 0
        let first = -1
        const candidateLines = new Set<number>()
        let candidateLineLimit = false
        let candidateLineCursor = 1
        for (let from = 0; from <= text.length - oldText.length;) 
{
          const offset = text.indexOf(oldText, from)
          if (offset < 0) break
          count++
          if (first < 0) first = offset
          if (candidateLines.size < 20) 
{
            while (candidateLineCursor < starts.length && starts[candidateLineCursor] <= offset) candidateLineCursor++
            const line = candidateLineCursor
            candidateLines.add(line)
          }
 else 
{
            while (candidateLineCursor < starts.length && starts[candidateLineCursor] <= offset) candidateLineCursor++
            if (!candidateLines.has(candidateLineCursor)) candidateLineLimit = true
          }
          from = offset + 1
        }
        if (!count) invalid(`${name}: replace_text found no exact, case-sensitive match for old_text in the fingerprint-verified document snapshot. Nothing was changed.`)
        if (count > 1) 
{
          const candidates = [...candidateLines]
          const suffix = candidateLineLimit ? ", with additional candidate lines omitted" : ""
          invalid(`${name}: replace_text found ${count} matching occurrences on candidate line${candidates.length > 1 ? "s" : ""} ${candidates.join(", ")}${suffix}. Refine or use line-specific replace_text; nothing was changed.`)
        }
        const start = first
        let line = 1
        for (let i = 1; i < starts.length; i++) 
{
          if (starts[i] <= start) line = i + 1
          else break
        }
        return {
          start,
          end: start + oldText.length,
          text: replacement,
          kind: "replace_text",
          editIndex: index + 1,
          line,
          oldText,
          originalText: oldText,
          intendedText: replacement
        }
      }
      // Ordinary replace_text remains line-specific and never falls back to document-wide search.
      if (typeof edit.line !== "number" || !Number.isSafeInteger(edit.line)) 
{
        invalid(`${name}: replace_text line must be an integer, got ${typeof edit.line}.`)
      }
      if (!integer(edit.line, 1, lines.length)) invalid(`${name}: replace_text needs a line from 1 through ${lines.length} in the snapshot expected_hash names.`)
      const line = edit.line
      // linesOf only ever removes a line separator, so an index inside a line's content addresses
      // the same offset in text; a substring patch can never reach across a line boundary.
      const content = lines[line - 1]
      const hits = occurrencesOf(content, oldText)
      if (!hits) 
{
        const elsewhere = lines.flatMap((entry, i) => i + 1 === line || !occurrencesOf(entry, oldText) ? [] : [String(i + 1)])
        invalid(`${name}: old_text is not on line ${line}${elsewhere.length ? ` (it is on line${elsewhere.length > 1 ? "s" : ""} ${elsewhere.join(", ")})` : ""}. Matching is literal and case-sensitive, and no other line is searched. Nothing was changed.`)
      }
      if (hits > 1) invalid(`${name}: old_text occurs ${hits} times on line ${line}, so it names no single target. Use a substring that matches once; nothing was changed.`)
      const start = starts[line - 1] + content.indexOf(oldText)
      return {
        start,
        end: start + oldText.length,
        text: replacement,
        kind: "replace_text",
        editIndex: index + 1,
        line,
        oldText,
        originalText: oldText,
        intendedText: replacement
      }
    }
    let content = ""
    if (operation !== "delete") 
{
      if (!Array.isArray(edit.content) || !edit.content.length || edit.content.some((line: unknown) => typeof line !== "string" || /[\r\n]/.test(line))) 
{
        invalid("content must be a nonempty array of complete lines without newline characters; use delete to remove lines.")
      }
      content = edit.content.join(eol)
    }
    if (insertion) 
{
      const before = operation === "insert_before"
      const min = before ? 1 : lines.length ? 1 : 0
      const max = before ? lines.length + 1 : lines.length
      if (typeof edit.line !== "number" || !Number.isSafeInteger(edit.line)) 
{
        invalid(`Edit ${index + 1}: ${operation} line must be an integer.`)
      }
      if (!integer(edit.line, min, max)) invalid(`Invalid insertion line; expected ${min} through ${max}.`)
      const boundary = before ? edit.line - 1 : edit.line
      const offset = starts[boundary] ?? text.length
      if (!text.length) return { start: 0, end: 0, text: content, kind: "insert", editIndex: index + 1, line: edit.line, intendedText: content }
      return {
        start: offset,
        end: offset,
        text: boundary < lines.length || terminated ? content + eol : eol + content,
        kind: "insert",
        editIndex: index + 1,
        line: edit.line,
        intendedText: content
      }
    }
    const hasLine = Object.prototype.hasOwnProperty.call(edit, "line")
    const hasStart = Object.prototype.hasOwnProperty.call(edit, "start_line")
    const hasEnd = Object.prototype.hasOwnProperty.call(edit, "end_line")
    if (hasLine && (hasStart || hasEnd)) 
{
      invalid("Ambiguous inclusive range: use line as shorthand for start_line=end_line, or use start_line and end_line, never combine line with either range field.")
    }
    let startLine: number
    let endLine: number
    if (hasLine) 
{
      if (typeof edit.line !== "number" || !Number.isSafeInteger(edit.line)) 
{
        invalid(`Edit ${index + 1}: line must be an integer.`)
      }
      if (!integer(edit.line, 1, lines.length)) invalid(`Invalid line shorthand; expected 1 through ${lines.length}.`)
      startLine = edit.line
      endLine = edit.line
    }
 else 
{
      if (!hasStart || !hasEnd) 
{
        invalid("Invalid inclusive range: replace and delete require start_line and end_line, or line as shorthand for both.")
      }
      if (typeof edit.start_line !== "number" || !Number.isSafeInteger(edit.start_line) ||
          typeof edit.end_line !== "number" || !Number.isSafeInteger(edit.end_line)) 
{
        invalid(`Edit ${index + 1}: start_line and end_line must be integers.`)
      }
      if (!integer(edit.start_line, 1, lines.length) || !integer(edit.end_line, edit.start_line, lines.length)) 
{
        invalid(`Invalid inclusive range; expected lines 1 through ${lines.length}.`)
      }
      startLine = edit.start_line
      endLine = edit.end_line
    }
    let start = starts[startLine - 1]
    const end = starts[endLine] ?? text.length
    if (operation === "delete") 
{
      // Removing an unterminated last line also removes its preceding separator.
      if (endLine === lines.length && !terminated && start > 0) start -= text.slice(0, start).endsWith("\r\n") ? 2 : 1
      const originalText = text.slice(start, end)
      return {
        start,
        end,
        text: "",
        kind: "delete",
        editIndex: index + 1,
        startLine,
        endLine,
        originalText
      }
    }
    const intendedText = content
    return {
      start,
      end,
      text: intendedText + (endLine < lines.length || terminated ? eol : ""),
      kind: "replace",
      editIndex: index + 1,
      startLine,
      endLine,
      originalText: text.slice(start, end),
      intendedText
    }
  })
  const ordered = [...planned].sort((a: LinePatch, b: LinePatch) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < ordered.length; i++) 
{
    const a = ordered[i - 1]
    const b = ordered[i]
    if (b.start < a.end || (b.start === a.end && (a.start === a.end || b.start === b.end))) 
{
      throw new LineEditError(lineEditFailure("overlapping_edits", "Edits overlap or insert at the same/touched boundary. Combine them into one operation; nothing was changed."))
    }
  }
  // Every range addresses the snapshot expected_hash names, so the order applied is
  // normalised to bottom-to-top: a range that changes the line count cannot move a
  // range above it, and no caller is required to supply ranges in any order.
  const reversed = [...ordered].reverse()
  if (patchedText(text, reversed) === text)
  {
    throw new LineEditError(lineEditFailure(
      "no_mutation",
      "No mutation was performed because edit_lines would leave the file content unchanged.",
      await contentHash(text),
      { source_version: "unchanged", mutation_occurred: false }
    ))
  }
  return reversed
}
