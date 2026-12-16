import { minimatch } from "minimatch"
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import * as vscode from "vscode"

import { logger } from "../../common/logger"
import type { SourceEvent } from "../todos/dependency-index"
import { currentProjectTodoStorage } from "../todos/project-storage"
import { toPosixPath } from "../todos/source-roots"
import { type Database, SqliteFile, type SqliteLocation } from "../todos/sqlite"
import { ContentHashAlgorithm, fingerprintContent } from "../tools/fingerprint"
import type { GrepRow, GrepRows, IndexChange, IndexRefreshOutcome } from "../tools/workspace"

import { eachRow, get, rows, run, type SqlValue, transaction } from "./sql"

type IndexStatus = "disabled" | "not-initialized" | "scanning" | "indexing" | "ready" | "paused" | "error"
type SearchMode = "auto" | "path" | "symbol" | "literal" | "regex"
type IndexFileStatus = "indexed" | "skipped" | "failed" | "cancelled"

export interface WorkspaceIndexState {
  status: IndexStatus
  filesDiscovered: number
  filesIndexed: number
  symbolsIndexed: number
  filesPending: number
  filesSkipped: number
  filesFailed: number
  storageBytes: number
  sqliteCacheLimitBytes: number
  activeSourceBytes: number
  peakSourceBytes: number
  activeWorkers: number
  queueDepth: number
  lastIndexDurationMs?: number
  currentIndexDurationMs?: number
  symbolProviderCalls: number
  discoveryComplete: boolean
  lastSynchronized?: string
  fts5: boolean
  error?: string
  syncRequests: number
  syncCoalesced: number
  syncScanPasses: number
}

export interface WorkspaceSearchRequest {
  query: string
  mode?: SearchMode
  scope?: string
  path?: string
  limit?: number
  offset?: number
}

export interface WorkspaceSearchHit {
  uri?: string
  path: string
  line?: number
  column?: number
  category: "path" | "symbol" | "content"
  symbol?: string
  kind?: string
  preview: string
  source: "index" | "live"
}

interface DocRow {
  uri: string
  workspace_uri: string
  relative_path: string
  filename: string
  language_id: string
  fingerprint: string
  hash_algorithm: string
  size: number
  mtime_ms: number | null
  text: string
  indexed_at: string
  skip_reason: string | null
  error: string | null
}

interface SymbolRow {
  uri: string
  name: string
  kind: string
  line: number
  column_no: number
  end_line: number
  end_column: number
  container: string | null
  path: string
}

const DEFAULT_EXCLUDES = [
  "**/.git/**", "**/node_modules/**", "**/vendor/**", "**/dist/**", "**/build/**",
  "**/out/**", "**/coverage/**", "**/.next/**", "**/target/**", "**/.venv/**",
  "**/venv/**", "**/.vscode-test/**", "**/.cache/**", "**/.turbo/**", "**/.moriarty/**", "**/.parcel-cache/**",
  "**/*.min.js", "**/*.map", "**/*.lockb", "**/.env", "**/.env.*",
  "**/*.pem", "**/*.key", "**/*credentials*", "**/*secret*"
]

const globRegex = (glob: string): RegExp => 
{
  let source = "^"
  for (let index = 0; index < glob.length; index += 1) 
{
    const character = glob[index]
    if (character === "*" && glob[index + 1] === "*") 
{
      if (glob[index + 2] === "/") 
{
        source += "(?:.*/)?"
        index += 2
      }
 else 
{
        source += ".*"
        index += 1
      }
    }
 else if (character === "*") source += "[^/]*"
    else if (character === "?") source += "[^/]"
    else source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`${source}$`, "i")
}
const matches = (value: string, filter: string | undefined): boolean => !filter || minimatch(value, filter, { dot: true, nocase: true })
const pathFilterMatches = (value: string, filter: string | undefined): boolean => 
{
  const wanted = filter?.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "") ?? ""
  if (!wanted) return true
  if (/[*?[\]{}]/.test(wanted)) return minimatch(value, wanted, { dot: true, nocase: true, matchBase: !wanted.includes("/") })
  const lowerValue = value.toLowerCase()
  const lowerWanted = wanted.toLowerCase()
  return lowerValue === lowerWanted || lowerValue.startsWith(`${lowerWanted}/`)
}
const NON_SOURCE_PATH = /(^|\/)(tests?|__tests__|docs?)\/|\.(test|spec)\.|\.md$/i
const contentRank = (query: string, relativePath: string, text: string, offset: number): { offset: number; rank: number } => 
{
  let rank = 0
  let position = offset
  if (/^[A-Za-z_$][\w$]*$/.test(query)) 
{
    const name = query.replace(/\$/g, "\\$")
    const definition = new RegExp(`\\b(?:function|class|interface|type|enum|const|let|var|def|fn)\\s+${name}\\b|\\b${name}\\s*[:=]\\s*(?:async\\s+)?(?:function\\b|\\(|\\[)`).exec(text)
    const registration = definition ? null : new RegExp(`\\bname\\s*:\\s*["'\`]${name}["'\`]`).exec(text)
    if (definition) 
{
      position = definition.index
      rank = 2
    }
 else if (registration) 
{
      position = registration.index
      rank = 1
    }
  }
  return { offset: position, rank: rank * 2 + (NON_SOURCE_PATH.test(relativePath) ? 0 : 1) }
}
interface GitIgnoreRule {
  /** Directory the rule was declared in, relative to the workspace folder; empty for the root. */
  base: string
  /** Glob body with its leading and trailing separators removed. */
  pattern: string
  /** A slash outside the trailing separator anchors the rule to the directory that declared it. */
  rooted: boolean
  /** A trailing separator restricts the rule to directories. */
  directoryOnly: boolean
  negate: boolean
}

/** Characters a regular expression would otherwise read as syntax. */
const REGEX_METACHARACTERS = new Set([".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"])

const escapeRegexCharacter = (character: string): string => (REGEX_METACHARACTERS.has(character) ? `\\${character}` : character)

// Translates one Git ignore glob into an anchored, case-sensitive expression the way Git fnmatch does:
// a single star stops at a separator, a double star spans separators, and a leading double-star
// prefix repeats a name in every directory instead of anchoring it.
//
// An escaped character quotes the next one instead of acting as a wildcard of its own.
const gitGlobRegex = (glob: string): RegExp =>
{
  let source = ""
  for (let index = 0; index < glob.length; index += 1)
  {
    const character = glob[index]
    if (character === "\\" && index + 1 < glob.length)
    {
      // A backslash quotes the next character instead of acting as a wildcard of its own.
      source += escapeRegexCharacter(glob[index + 1])
      index += 1
      continue
    }
    if (character === "*")
    {
      if (glob[index + 1] === "*")
      {
        if (glob[index + 2] === "/")
        {
          source += "(?:[^/]+/)*"
          index += 2
        }
        else
        {
          source += ".*"
          index += 1
        }
      }
      else source += "[^/]*"
      continue
    }
    if (character === "?")
    {
      source += "[^/]"
      continue
    }
    if (character === "[")
    {
      const close = glob.indexOf("]", index + 1)
      if (close > index)
      {
        source += glob.slice(index, close + 1)
        index = close
        continue
      }
      source += escapeRegexCharacter("[")
      continue
    }
    source += escapeRegexCharacter(character)
  }
  return new RegExp(`^${source}$`)
}

/** Parses one .gitignore line; blank lines and comments declare nothing. */
const parseGitIgnoreRule = (rawLine: string, base: string): GitIgnoreRule | undefined =>
{
  let line = rawLine.trim()
  if (!line || line.startsWith("#")) return undefined
  const negate = line.startsWith("!")
  if (negate) line = line.slice(1)
  // An escaped marker quotes a leading hash or bang rather than declaring one.
  line = line.replace(/\\([#!])/g, "$1")
  const directoryOnly = line.endsWith("/")
  if (directoryOnly) line = line.slice(0, -1)
  let rooted = false
  if (line.startsWith("/"))
  {
    rooted = true
    line = line.slice(1)
  }
  else if (line.includes("/")) rooted = true
  // "**/name" matches the name in every directory, so it is not anchored.
  if (rooted && line.startsWith("**/"))
  {
    rooted = false
    line = line.slice(3)
  }
  if (!line) return undefined
  return { base, pattern: line, rooted, directoryOnly, negate }
}

const parseGitIgnore = (text: string, base: string): GitIgnoreRule[] =>
  text.split(/\r?\n/).map((line) => parseGitIgnoreRule(line, base)).filter((rule): rule is GitIgnoreRule => !!rule)

const ruleDepth = (base: string): number => (base ? base.split("/").length - 1 : 0)

/** Shallow first, so the deepest rule that covers a path is the one that decides it. */
const sortGitIgnoreRules = (rules: GitIgnoreRule[]): GitIgnoreRule[] =>
  [...rules].sort((left, right) => ruleDepth(left.base) - ruleDepth(right.base))

/** The path below the directory that declared a rule, or undefined when the rule does not cover it. */
const belowRule = (relativePath: string, base: string): string | undefined =>
{
  if (!base) return relativePath
  if (!relativePath.startsWith(base) || relativePath.length === base.length) return undefined
  return relativePath.slice(base.length)
}

/** An unanchored rule may match at any level, so every tail of the path is tried. */
const matchesBelow = (candidate: string, matcher: RegExp): boolean =>
{
  if (matcher.test(candidate)) return true
  let slash = candidate.indexOf("/")
  while (slash >= 0)
  {
    if (matcher.test(candidate.slice(slash + 1))) return true
    slash = candidate.indexOf("/", slash + 1)
  }
  return false
}

/**
 * Whether one rule covers a path. Git excludes a whole directory once its name matches, so every
 * directory above the path is tested too, and a directory-only rule never covers a file.
 */
const gitIgnoreMatches = (candidate: string, rule: GitIgnoreRule, isDirectory: boolean): boolean =>
{
  const matcher = gitGlobRegex(rule.pattern)
  const candidates: Array<{ path: string; directory: boolean }> = [{ path: candidate, directory: isDirectory }]
  let slash = candidate.indexOf("/")
  while (slash >= 0)
  {
    candidates.push({ path: candidate.slice(0, slash), directory: true })
    slash = candidate.indexOf("/", slash + 1)
  }
  for (const item of candidates)
  {
    if (rule.directoryOnly && !item.directory) continue
    if (rule.rooted ? matcher.test(item.path) : matchesBelow(item.path, matcher)) return true
  }
  return false
}

/** Git semantics: every covering rule is weighed shallow to deep and the last match decides. */
const isGitIgnored = (relativePath: string, rules: readonly GitIgnoreRule[], isDirectory = false): boolean =>
{
  let ignored = false
  for (const rule of rules)
  {
    const candidate = belowRule(relativePath, rule.base)
    if (candidate === undefined) continue
    if (gitIgnoreMatches(candidate, rule, isDirectory)) ignored = !rule.negate
  }
  return ignored
}

const vscodeExcludePatterns = (): string[] =>
{
  const files = vscode.workspace.getConfiguration("files").get<Record<string, boolean>>("exclude", {})
  const search = vscode.workspace.getConfiguration("search").get<Record<string, boolean>>("exclude", {})
  return [...Object.entries(files), ...Object.entries(search)].filter(([, enabled]) => enabled).map(([pattern]) => pattern)
}

const lineColumn = (text: string, offset: number) => 
{
  const preceding = text.slice(0, offset)
  const newline = preceding.lastIndexOf("\n")
  return { line: preceding.split("\n").length, column: offset - newline }
}

export class WorkspaceIntelligenceIndex implements vscode.Disposable 
{
  private database?: Database
    private readonly file: SqliteFile
  private initializing?: Promise<void>
  private scanning?: Promise<void>
  private scanController?: AbortController
  private activeScanId?: string
  private synchronizing?: Promise<void>
  private activeOperationId?: string
  private repeatAfterCurrent = false
  private clearAfterCurrent = false
  private syncRequests = 0
  private syncCoalesced = 0
  private syncScanPasses = 0
  private readonly syncRequestSources = new Set<string>()
  private operationSyncSources = new Set<string>()
  private paused = false
  private disposed = false
  private projectHome?: string
  private readonly dirtyUris = new Set<string>()
  private readonly ignoredRules = new Map<string, GitIgnoreRule[]>()
  private readonly pendingUris = new Map<string, vscode.Uri>()
  private readonly pendingDeletes = new Set<string>()
  private readonly fileWatchers: vscode.FileSystemWatcher[] = []
  private deletionTimer?: ReturnType<typeof setTimeout>
  private deletionController?: AbortController
  private readonly watcherListeners: vscode.Disposable[] = []
  private deletionWorker?: Promise<void>
  private updateTimer?: ReturnType<typeof setTimeout>
  private writer: Promise<void> = Promise.resolve()
  private updateWorker?: Promise<void>
  private updateController?: AbortController
  private activeSourceBytes = 0
  private symbolProviderCalls = 0
  private readonly listeners: vscode.Disposable[] = []
  /** Stage 4: the host watches the source changes this index sees; reporting one decides no state. */
  private readonly sourceEventListeners = new Set<(event: SourceEvent) => void>()
  private readonly emitter = new vscode.EventEmitter<WorkspaceIndexState>()
  readonly onDidChange = this.emitter.event
  private state: WorkspaceIndexState = {
    status: "not-initialized", filesDiscovered: 0, filesIndexed: 0,
    symbolsIndexed: 0, filesPending: 0, filesSkipped: 0, filesFailed: 0,
    storageBytes: 0, sqliteCacheLimitBytes: 16 * 1024 * 1024,
    activeSourceBytes: 0, peakSourceBytes: 0, activeWorkers: 0, queueDepth: 0,
    symbolProviderCalls: 0, discoveryComplete: false, fts5: false,
    syncRequests: 0, syncCoalesced: 0, syncScanPasses: 0
  }

  constructor(location: SqliteLocation) 
{
    this.file = new SqliteFile(location)
    this.listeners.push(
      vscode.workspace.onDidSaveTextDocument((document) => 
{
        this.dirtyUris.delete(document.uri.toString())
        this.handleFileChange(document.uri, "text-document-save")
      }),
      vscode.workspace.onDidChangeTextDocument((event) => 
{
        if (this.isEligibleUri(event.document.uri)) this.dirtyUris.add(event.document.uri.toString())
      }),
      vscode.workspace.onDidCloseTextDocument((document) => 
{
        this.dirtyUris.delete(document.uri.toString())
        if (this.automaticSyncEnabled()) this.scheduleUris([document.uri], "text-document-close")
      }),
      vscode.workspace.onDidRenameFiles((event) => 
{
        for (const file of event.files) 
{
          if (!this.isEligibleUri(file.oldUri) && !this.isEligibleUri(file.newUri)) continue
          this.reportSourceEvent({ path: toPosixPath(file.newUri.fsPath || file.newUri.path), reason: "rename", origin: "recorded_operation", from: toPosixPath(file.oldUri.fsPath || file.oldUri.path) })
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => 
{
        this.resetFileWatchers()
        if (this.automaticSyncEnabled()) void this.synchronize(false, true, "workspace-folders")
      }),
      vscode.workspace.onDidChangeConfiguration((event) => 
{
        const watcherConfigurationChanged = event.affectsConfiguration("moriarty.indexing.enabled") ||
          event.affectsConfiguration("moriarty.indexing.auto") || event.affectsConfiguration("moriarty.indexing.include")
        if (watcherConfigurationChanged) this.resetFileWatchers()
        const config = vscode.workspace.getConfiguration("moriarty")
        const enabled = config.get<boolean>("indexing.enabled", true)
        const automatic = config.get<boolean>("indexing.auto", true)
        if (!enabled || !automatic) 
{
          this.cancelQueuedWork(!enabled ? "disabled" : "paused")
          return
        }
        if (watcherConfigurationChanged || event.affectsConfiguration("moriarty.contentHash.algorithm") ||
          event.affectsConfiguration("moriarty.indexing.exclude") || event.affectsConfiguration("moriarty.indexing.maxFileSize") ||
          event.affectsConfiguration("files.exclude") || event.affectsConfiguration("search.exclude")) 
{
          void this.synchronize(false, true, "configuration")
        }
      })
    )
    this.resetFileWatchers()
  }

  get snapshot(): WorkspaceIndexState 
{
    return { ...this.state }
  }

  /** Registers a listener for source events. The index reports what it saw; the dependency index decides nothing. */
  observeSourceEvents(listener: (event: SourceEvent) => void): void 
{
    this.sourceEventListeners.add(listener)
  }

  /** Reports one event to every listener the host registered. A reported event claims no state. */
  private reportSourceEvent(event: SourceEvent): void 
{
    for (const listener of this.sourceEventListeners) listener(event)
  }

  /** Fingerprint candidates for hash-first source resolution. */
  async candidatesFor(fingerprint: string): Promise<string[]> 
{
    if (this.disposed) return []
    await this.initialize()
    if (!this.database || !this.projectAvailable()) return []
    const activeWorkspaceUris = [...(vscode.workspace.workspaceFolders ?? [])].map((folder) => folder.uri.toString())
    if (!activeWorkspaceUris.length) return []
    const workspacePredicate = `workspace_uri IN (${activeWorkspaceUris.map(() => "?").join(",")})`
    const values: SqlValue[] = [...activeWorkspaceUris]
    const separator = fingerprint.indexOf(":")
    const digest = separator < 0 ? fingerprint : fingerprint.slice(separator + 1)
    const legacy = /^[0-9a-f]{64}$/i.test(digest) ? digest : undefined
    const found = legacy
      ? await rows<{ uri: string }>(
          this.database,
          `SELECT uri FROM documents WHERE ${workspacePredicate} AND (fingerprint=? OR fingerprint=?) AND skip_reason IS NULL AND error IS NULL`,
          [...values, fingerprint, legacy]
        )
      : await rows<{ uri: string }>(
          this.database,
          `SELECT uri FROM documents WHERE ${workspacePredicate} AND fingerprint=? AND skip_reason IS NULL AND error IS NULL`,
          [...values, fingerprint]
        )
    return found.flatMap((row) => 
{
      try 
{
        return [vscode.Uri.parse(row.uri).fsPath]
      }
 catch 
{
        return []
      }
    })
  }

  /** Whether the index covers and is current for every eligible file. */
  async coverage(shown: string[]): Promise<{ complete: boolean; fresh: boolean; unexamined?: number; reason?: string; eligibleRecords?: number; excludedRecords?: number; unknownPaths?: string[] }> 
{
    void shown
    if (this.disposed) return { complete: false, fresh: false, reason: "The workspace index has been disposed." }
    await this.initialize()
    if (!this.database || !this.projectAvailable()) return { complete: false, fresh: false, reason: "The unified project index is unavailable." }
    const activeWorkspaceUris = [...(vscode.workspace.workspaceFolders ?? [])].map((folder) => folder.uri.toString())
    if (!activeWorkspaceUris.length) return { complete: false, fresh: false, reason: "No active project workspace is available." }
    const workspacePredicate = `workspace_uri IN (${activeWorkspaceUris.map(() => "?").join(",")})`
    const values: SqlValue[] = [...activeWorkspaceUris]
    const eligible = await get<{ count: number }>(
      this.database,
      `SELECT COUNT(*) AS count FROM documents WHERE ${workspacePredicate} AND skip_reason IS NULL AND error IS NULL`,
      values
    )
    const excluded = await get<{ count: number }>(
      this.database,
      `SELECT COUNT(*) AS count FROM documents WHERE ${workspacePredicate} AND skip_reason IS NOT NULL`,
      values
    )
    const failedRows = await rows<{ uri: string }>(
      this.database,
      `SELECT uri FROM documents WHERE ${workspacePredicate} AND error IS NOT NULL`,
      values
    )
    const unknownPaths = new Set<string>()
    for (const uri of [...this.dirtyUris, ...this.pendingUris.keys(), ...this.pendingDeletes]) 
{
      try 
{
        const parsed = vscode.Uri.parse(uri)
        const folderUri = vscode.workspace.getWorkspaceFolder(parsed)?.uri.toString()
        if (folderUri && activeWorkspaceUris.includes(folderUri)) unknownPaths.add(parsed.fsPath)
      }
 catch 
{
        // An invalid affected URI is not usable coverage and is omitted rather than guessed.
      }
    }
    for (const row of failedRows) 
{
      try 
{
        unknownPaths.add(vscode.Uri.parse(row.uri).fsPath)
      }
 catch 
{
        // A malformed historical URI cannot contribute to usable coverage.
      }
    }
    let unexamined = unknownPaths.size
    let reason: string | undefined
    if (this.scanning && !this.snapshot.discoveryComplete) 
{
      const snapshot = this.snapshot
      unexamined = Math.max(unexamined, Math.max(0, snapshot.filesDiscovered - snapshot.filesIndexed - snapshot.filesSkipped - snapshot.filesFailed))
      reason = "The full project scan is still discovering eligible project records."
    }
 else if (unknownPaths.size) 
{
      reason = `${unknownPaths.size} affected project record${unknownPaths.size === 1 ? "" : "s"} need live or targeted fingerprint reconciliation.`
    }
    const complete = unexamined === 0
    const fresh = complete
    const result: { complete: boolean; fresh: boolean; unexamined?: number; reason?: string; eligibleRecords?: number; excludedRecords?: number; unknownPaths?: string[] } = {
      complete,
      fresh,
      eligibleRecords: eligible?.count ?? 0,
      excludedRecords: excluded?.count ?? 0,
      ...(unknownPaths.size ? { unknownPaths: [...unknownPaths].sort() } : {}),
      ...(unexamined ? { unexamined } : {}),
      ...(reason ? { reason } : {})
    }
    return result
  }

  async start(): Promise<void> 
{
    if (!vscode.workspace.getConfiguration("moriarty").get<boolean>("indexing.enabled", true)) 
{
      this.update({ status: "disabled" })
      return
    }
    if (!this.projectAvailable()) 
{
      this.update({ status: "not-initialized" })
      return
    }
    await this.initialize()
    if (vscode.workspace.getConfiguration("moriarty").get<boolean>("indexing.auto", true)) void this.synchronize(false, false, "startup")
    else this.update({ status: this.state.lastSynchronized ? "paused" : "not-initialized" })
  }

  async pause(): Promise<void> 
{
    this.paused = true
    this.cancelQueuedWork("paused")
  }

  async resume(): Promise<void> 
{
    this.paused = false
    if (this.synchronizing) 
{
      this.repeatAfterCurrent = true
      this.update({ status: "indexing" })
      return
    }
    void this.synchronize(false, false, "resume")
  }

  async rebuild(): Promise<void> 
{
    if (this.disposed || !vscode.workspace.getConfiguration("moriarty").get<boolean>("indexing.enabled", true)) 
{
      this.update({ status: "disabled" })
      return
    }
    await this.synchronize(true, false, "explicit-rebuild")
  }

  async clearAndRebuild(): Promise<void> 
{
    await this.rebuild()
  }

  /**
   * Catch the index up with a file a dedicated native mutation just saved.
   * The path is absolute, the row is written from the bytes on disk, and the call
   * never waits for a running scan: the rows it writes carry that scan's id, so
   * its end-of-scan sweep keeps them. Watcher events for the same files keep
   * working and become no-ops through the fingerprint fast path.
   */
  async refresh(changes: readonly IndexChange[]): Promise<IndexRefreshOutcome> 
{
    try 
{
      if (this.disposed) return { status: "failed", reason: "the workspace index has been disposed" }
      const config = vscode.workspace.getConfiguration("moriarty")
      if (!config.get<boolean>("indexing.enabled", true)) return { status: "skipped", reason: "indexing is disabled" }
      if (!this.projectAvailable()) return { status: "skipped", reason: "no project database" }
      await this.initialize()
      const algorithm = config.get<ContentHashAlgorithm>("contentHash.algorithm", "xxh64")
      const controller = new AbortController()
      const results: Array<{ path: string; status: "synced" | "skipped" | "failed"; reason?: string }> = []
      const seen = new Set<string>()
      const drop = async (identity: string): Promise<void> => 
{
        await this.withWrite(async () => 
{
          transaction(this.database!, () => 
{
            this.removeDocument(identity)
          })
        })
      }
      for (const change of changes) 
{
        if (seen.has(change.path)) continue
        seen.add(change.path)
        this.reportSourceEvent({ path: toPosixPath(change.path), reason: change.kind === "delete" ? "source_deleted" : "source_modified", origin: "native_edit" })
        const uri = vscode.Uri.file(change.path)
        if (!this.folderFor(uri)) 
{
          results.push({ path: change.path, status: "skipped", reason: "outside the indexed workspace folders" })
          continue
        }
        const identity = uri.toString()
        if (change.kind === "delete") 
{
          await drop(identity)
          results.push({ path: change.path, status: "synced" })
          continue
        }
        if (!this.isEligibleUri(uri)) 
{
          await drop(identity)
          results.push({ path: change.path, status: "skipped", reason: "excluded from the index" })
          continue
        }
        const status = await this.indexFile(uri, algorithm, controller.signal, this.activeScanId)
        if (status === "indexed" || status === "skipped") 
{
          results.push({ path: change.path, status: "synced" })
          continue
        }
        if (status === "cancelled") 
{
          results.push({ path: change.path, status: "failed", reason: "the refresh was cancelled" })
          continue
        }
        const failure = await get<{ error: string | null }>(this.database!, "SELECT error FROM documents WHERE uri=?", [identity])
        results.push({ path: change.path, status: "failed", reason: failure?.error ?? "could not be indexed" })
      }
      if (!results.length) return { status: "skipped", reason: "no file was named" }
      await this.refreshCounts()
      const failed = results.filter((entry) => entry.status === "failed")
      if (failed.length) return { status: "failed", reason: failed.map((entry) => `${entry.path}: ${entry.reason ?? "could not be indexed"}`).join("; ") }
      if (results.some((entry) => entry.status === "synced")) return { status: "synced" }
      return { status: "skipped", reason: results[0]?.reason ?? "nothing was refreshed" }
    }
 catch (error) 
{
      return { status: "failed", reason: error instanceof Error ? error.message : String(error) }
    }
  }

  private synchronize(clear = false, repeatAfterCurrent = false, source = "unknown", eventPath = "none"): Promise<void> 
{
    if (this.disposed) return Promise.resolve()
    if (!this.projectAvailable()) 
{
      this.update({ status: "not-initialized" })
      return Promise.resolve()
    }
    const operationRequestStart = this.syncRequests
    const operationCoalescedStart = this.syncCoalesced
    this.syncRequests += 1
    this.syncRequestSources.add(source)
    this.update({ syncRequests: this.syncRequests, syncCoalesced: this.syncCoalesced, syncScanPasses: this.syncScanPasses })
    if (this.synchronizing) 
{
      this.syncCoalesced += 1
      this.update({ syncRequests: this.syncRequests, syncCoalesced: this.syncCoalesced, syncScanPasses: this.syncScanPasses })
      this.operationSyncSources.add(source)
      this.workspaceIndexDebug(`[WorkspaceIndex] operation=${this.activeOperationId ?? "unknown"} coalesced request clear=${clear} followup=${repeatAfterCurrent} source=${source} event_path=${eventPath}`)
      if (clear) 
{
        this.clearAfterCurrent = true
      }
 else if (repeatAfterCurrent && this.scanning) 
{
        this.repeatAfterCurrent = true
      }
      return this.synchronizing
    }
    const operationId = randomUUID()
    const operationStartedAt = Date.now()
    let operationPassCount = 0
    this.activeOperationId = operationId
    this.operationSyncSources = new Set([source])
    this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} start clear=${clear} source=${source} active_operations=1 inference_requests=0`)
    const operation = (async () => 
{
      let clearNext = clear
      let pass = 0
      let clearTaken = clear
      let followupTaken = false
      let followupPassCount = 0
      let anotherPass = false
      do 
{
        pass += 1
        operationPassCount = pass
        this.repeatAfterCurrent = false
        this.clearAfterCurrent = false
        const controller = new AbortController()
        this.scanController = controller
        const scanId = randomUUID()
        this.syncScanPasses += 1
        this.update({ syncRequests: this.syncRequests, syncCoalesced: this.syncCoalesced, syncScanPasses: this.syncScanPasses })
        this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} scan=${scanId} pass=${pass} start source=${source}`)
        const clearThisPass = clearNext
        const scan = this.scan(clearThisPass, controller.signal, operationId, scanId)
        this.scanning = scan
        try 
{
          await scan
          this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} scan=${scanId} terminal=${controller.signal.aborted ? "cancelled" : this.state.status} duration_ms=${Date.now() - operationStartedAt}`)
        }
 finally 
{
          if (this.scanning === scan) this.scanning = undefined
          if (this.scanController === controller) this.scanController = undefined
        }
        const clearRequested = this.clearAfterCurrent
        const followupRequested = this.repeatAfterCurrent
        if (clearRequested && !clearTaken) 
{
          clearTaken = true
          clearNext = true
          anotherPass = true
        }
 else if (followupRequested && !followupTaken) 
{
          followupTaken = true
          followupPassCount += 1
          clearNext = false
          anotherPass = true
        }
 else if (followupRequested && followupPassCount < 1) 
{
          followupPassCount += 1
          clearNext = false
          anotherPass = true
        }
 else 
{
          clearNext = false
          anotherPass = false
        }
      } while (!this.disposed && !this.paused && this.automaticSyncEnabled() && anotherPass)
    })().finally(() => 
{
      if (this.synchronizing === operation) this.synchronizing = undefined
      if (this.activeOperationId === operationId) this.activeOperationId = undefined
      this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} terminal=${this.disposed ? "disposed" : this.state.status} duration_ms=${Date.now() - operationStartedAt} requests=${this.syncRequests - operationRequestStart} coalesced=${this.syncCoalesced - operationCoalescedStart} scan_passes=${operationPassCount} sources=${[...this.operationSyncSources].join(",")} active_operations=0 inference_requests=0`)
    })
    this.synchronizing = operation
    return operation
  }

  private cancelQueuedWork(status: "disabled" | "paused"): void 
{
    this.scanController?.abort()
    this.updateController?.abort()
    this.deletionController?.abort()
    if (this.deletionTimer) clearTimeout(this.deletionTimer)
    this.deletionTimer = undefined
    this.pendingDeletes.clear()
    this.repeatAfterCurrent = false
    this.clearAfterCurrent = false
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = undefined
    this.pendingUris.clear()
    this.update({ status, filesPending: 0, queueDepth: 0 })
    this.workspaceIndexDebug(`Workspace indexing ${status}; queued file work cancelled`)
  }

  private automaticSyncEnabled(): boolean 
{
    const config = vscode.workspace.getConfiguration("moriarty")
    return !this.disposed && !this.paused && config.get<boolean>("indexing.enabled", true) && config.get<boolean>("indexing.auto", true)
  }

  private workspaceIndexDebug(message: string): void 
{
    if (vscode.workspace.getConfiguration("moriarty").get<boolean>("debug.workspaceindex", false)) 
{
      logger.debug(message)
    }
  }

  private resetFileWatchers(): void 
{
    for (const subscription of this.watcherListeners) subscription.dispose()
    this.watcherListeners.length = 0
    for (const watcher of this.fileWatchers) watcher.dispose()
    this.fileWatchers.length = 0
    const config = vscode.workspace.getConfiguration("moriarty")
    if (this.disposed || !config.get<boolean>("indexing.enabled", true) || !config.get<boolean>("indexing.auto", true)) return
    const patterns = new Set([...config.get<string[]>("indexing.include", ["**/*"]), "**/.gitignore"])
    for (const folder of vscode.workspace.workspaceFolders ?? []) 
{
      for (const pattern of patterns) 
{
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern))
        this.fileWatchers.push(watcher)
        this.watcherListeners.push(
          watcher.onDidCreate((uri) => this.handleFileChange(uri)),
          watcher.onDidChange((uri) => this.handleFileChange(uri)),
          watcher.onDidDelete((uri) => this.handleFileDelete(uri))
        )
      }
    }
  }

  private handleFileChange(uri: vscode.Uri, source = "file-watcher"): void 
{
    if (!this.automaticSyncEnabled()) return
    if (uri.scheme !== "file" || !this.isEligibleUri(uri)) 
{
      this.workspaceIndexDebug(`[WorkspaceIndex] ignored non-file or excluded URI path=${uri.fsPath || uri.path} scheme=${uri.scheme}`)
      return
    }
    if (this.isInternalStorageArtifact(uri)) 
{
      this.workspaceIndexDebug(`[WorkspaceIndex] ignored internal storage file event path=${uri.fsPath || uri.path} type=change`)
      return
    }
    if (uri.path.endsWith("/.gitignore"))
{
      void this.reconcileGitignore(uri).catch((error) => this.reportError("Workspace index gitignore reconciliation failed", error))
      return
    }
    this.reportSourceEvent({ path: toPosixPath(uri.fsPath || uri.path), reason: "source_modified", origin: "file_watcher" })
    void vscode.workspace.fs.stat(uri).then((stat) => 
{
      if (!this.automaticSyncEnabled()) return
      if (this.isInternalStorageArtifact(uri)) return
      if (stat.type & vscode.FileType.Directory) 
{
        this.workspaceIndexDebug(`[WorkspaceIndex] ignored directory file event path=${uri.fsPath || uri.path} type=directory`)
        return
      }
      else this.scheduleUris([uri], source)
    }, (error) => 
{
      const message = error instanceof Error ? error.message : String(error)
      if (/FileNotFound|ENOENT|EntryNotFound/i.test(message)) this.workspaceIndexDebug(`Workspace file changed then disappeared; no baseline required: ${uri.toString()}`)
      else this.reportError(`Could not stat changed workspace file ${uri.toString()}`, error)
    })
  }

  private handleFileDelete(uri: vscode.Uri): void 
{
    if (!this.automaticSyncEnabled()) return
    if (this.isInternalStorageArtifact(uri)) 
{
      this.workspaceIndexDebug(`[WorkspaceIndex] ignored internal storage file event path=${uri.fsPath || uri.path} type=delete`)
      return
    }
    this.reportSourceEvent({ path: toPosixPath(uri.fsPath || uri.path), reason: "source_deleted", origin: "file_watcher" })
    if (uri.path.endsWith("/.gitignore")) void this.reconcileGitignore(uri).catch((error) => this.reportError("Workspace index gitignore reconciliation failed", error))
    else void this.deleteUris([uri.toString()]).catch((error) => this.reportError("Workspace index deletion failed", error))
  }

  private scheduleUris(uris: readonly vscode.Uri[], source = "file-watcher"): void 
{
    if (!this.automaticSyncEnabled()) return
    let added = 0
    for (const uri of uris) 
{
      if (!this.isEligibleUri(uri)) continue
      const key = uri.toString()
      if (this.pendingUris.has(key)) continue
      this.pendingUris.set(key, uri)
      added += 1
    }
    if (!added) return
    this.workspaceIndexDebug(`[WorkspaceIndex] queued targeted file updates source=${source} count=${added} unique_pending=${this.pendingUris.size}`)
    this.update({ queueDepth: this.pendingUris.size, filesPending: this.pendingUris.size })
    if (this.pendingUris.size === added || this.pendingUris.size % 100 === 0) this.workspaceIndexDebug(`Workspace index change queue: ${this.pendingUris.size} unique files`)
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = setTimeout(() => 
{
      this.updateTimer = undefined
      void this.flushPendingUris()
    }, 250)
  }

  private async flushPendingUris(): Promise<void> 
{
    if (this.updateWorker || !this.automaticSyncEnabled() || !this.pendingUris.size) return
    const worker = (async () => 
{
      await this.synchronizing?.catch(() => undefined)
      await this.initialize()
      const controller = new AbortController()
      this.updateController = controller
      const startedAt = Date.now()
      let processed = 0
      try 
{
        while (this.pendingUris.size && this.automaticSyncEnabled() && !controller.signal.aborted) 
{
          const first = this.pendingUris.entries().next().value as [string, vscode.Uri] | undefined
          if (!first) break
          const [key, uri] = first
          this.pendingUris.delete(key)
          this.update({ status: "indexing", discoveryComplete: false, queueDepth: this.pendingUris.size, filesPending: this.pendingUris.size, activeWorkers: 1 })
          // A rule that appeared after this file was queued removes its row instead of refreshing it.
          if (!this.isEligibleUri(uri))
          {
            const identity = uri.toString()
            await this.withWrite(async () =>
            {
              transaction(this.database!, () =>
              {
                this.removeDocument(identity)
              })
            })
            continue
          }
          const algorithm = vscode.workspace.getConfiguration("moriarty").get<ContentHashAlgorithm>("contentHash.algorithm", "xxh64")
          await this.indexFile(uri, algorithm, controller.signal)
          processed += 1
          this.update({ activeWorkers: 0, queueDepth: this.pendingUris.size, filesPending: this.pendingUris.size })
        }
        if (processed && !controller.signal.aborted) 
{
          const synchronizedAt = new Date().toISOString()
          await this.withWrite(async () => 
{
            await run(this.database!, "INSERT OR REPLACE INTO index_meta(key,value) VALUES('last_synchronized',?)", [synchronizedAt])
            await run(this.database!, "PRAGMA wal_checkpoint(PASSIVE)")
          })
          await this.refreshCounts()
          const duration = Date.now() - startedAt
          this.update({ status: "ready", discoveryComplete: true, lastSynchronized: synchronizedAt, lastIndexDurationMs: duration, storageBytes: await this.measureDatabaseSize() })
          this.workspaceIndexDebug(`Workspace incremental sync completed: ${processed} coalesced file updates in ${duration}ms`)
        }
      }
 catch (error) 
{
        if (!controller.signal.aborted) this.reportError("Workspace incremental synchronization failed", error)
      }
 finally 
{
        if (this.updateController === controller) this.updateController = undefined
        this.update({ activeWorkers: 0, activeSourceBytes: 0, queueDepth: this.pendingUris.size, filesPending: this.pendingUris.size })
      }
    })()
    this.updateWorker = worker
    try 
{
      await worker
    }
 finally 
{
      if (this.updateWorker === worker) this.updateWorker = undefined
      if (this.pendingUris.size && this.automaticSyncEnabled()) void this.flushPendingUris()
    }
  }

  /**
   * A .gitignore change is reconciled without discarding the index: the rules are reloaded from disk,
   * rows the new rules exclude are removed, and only files the new rules let back in are queued.
   * Files already indexed keep their fingerprint fast path, so no rescan is needed.
   */
  private async reconcileGitignore(uri: vscode.Uri): Promise<void>
  {
    if (this.disposed || !this.automaticSyncEnabled()) return
    const folder = this.folderFor(uri)
    if (!folder) return
    await this.initialize()
    const config = vscode.workspace.getConfiguration("moriarty")
    const include = config.get<string[]>("indexing.include", ["**/*"])
    const exclude = [...DEFAULT_EXCLUDES, ...config.get<string[]>("indexing.exclude", []), ...vscodeExcludePatterns()]
    const controller = new AbortController()
    try
    {
      const eligible: vscode.Uri[] = []
      for await (const item of this.discoverFiles(folder, include, exclude, controller.signal))
      {
        if (item.ignored || item.skipReason || !this.isEligibleUri(item.uri)) continue
        eligible.push(item.uri)
      }
      const indexed = await this.indexedUris(folder.uri.toString())
      const algorithm = config.get<ContentHashAlgorithm>("contentHash.algorithm", "xxh64")
      for (const target of eligible)
      {
        if (indexed.has(target.toString())) continue
        await this.indexFile(target, algorithm, controller.signal)
      }
      await this.refreshCounts()
      const removed = await this.reconcileIgnoredDocuments(controller.signal)
      this.workspaceIndexDebug(`[WorkspaceIndex] gitignore reconciled folder=${folder.uri.toString()} eligible=${eligible.length} removed_ignored=${removed}`)
    }
    catch (error)
    {
      if (controller.signal.aborted || this.disposed) return
      this.reportError("Workspace index gitignore reconciliation failed", error)
    }
  }

  /** Removes every row a reloaded ignore rule now excludes, across the active folders. */
  private async reconcileIgnoredDocuments(signal?: AbortSignal): Promise<number>
  {
    if (!this.database) return 0
    let removed = 0
    for (const folder of vscode.workspace.workspaceFolders ?? [])
    {
      const rules = this.ignoredRules.get(folder.uri.toString())
      if (!rules?.length) continue
      const documents = await rows<{ uri: string }>(this.database, "SELECT uri FROM documents WHERE workspace_uri=?", [folder.uri.toString()])
      for (const document of documents)
      {
        this.throwIfSignalAborted(signal)
        let uri: vscode.Uri
        try
        {
          uri = vscode.Uri.parse(document.uri)
        }
        catch
        {
          continue
        }
        const relative = path.posix.relative(folder.uri.path, uri.path)
        if (!relative || relative.startsWith("..") || path.posix.isAbsolute(relative)) continue
        if (!isGitIgnored(relative, rules)) continue
        const identity = document.uri
        await this.withWrite(async () =>
        {
          transaction(this.database!, () =>
          {
            this.removeDocument(identity)
          })
        })
        removed += 1
      }
    }
    if (removed) await this.refreshCounts()
    return removed
  }

  /** The rows a folder already holds as indexed content, so reconciliation queues only what is new. */
  private async indexedUris(workspaceUri: string): Promise<Set<string>>
  {
    const found = await rows<{ uri: string }>(this.database!, "SELECT uri FROM documents WHERE workspace_uri=? AND skip_reason IS NULL AND error IS NULL", [workspaceUri])
    return new Set(found.map((row) => row.uri))
  }

  private async deleteUris(uris: string[]): Promise<void> 
{
    for (const uri of uris) this.pendingDeletes.add(uri)
    if (!this.pendingDeletes.size) return
    this.update({ queueDepth: this.pendingUris.size + this.pendingDeletes.size, filesPending: this.pendingUris.size + this.pendingDeletes.size })
    if (this.deletionTimer) clearTimeout(this.deletionTimer)
    this.deletionTimer = setTimeout(() => 
{
      this.deletionTimer = undefined
      void this.flushPendingDeletes().catch((error) => this.reportError("Workspace index deletion failed", error))
    }, 250)
  }

  private async flushPendingDeletes(): Promise<void> 
{
    if (this.deletionWorker || !this.pendingDeletes.size || !this.automaticSyncEnabled()) return
    const worker = (async () => 
{
      await this.synchronizing?.catch(() => undefined)
      await this.updateWorker?.catch(() => undefined)
      if (!this.automaticSyncEnabled() || !this.pendingDeletes.size) return
      await this.initialize()
      const controller = new AbortController()
      this.deletionController = controller
      let removed = 0
      try 
{
        while (this.pendingDeletes.size && this.automaticSyncEnabled() && !controller.signal.aborted) 
{
          const batch = [...this.pendingDeletes].slice(0, 64)
          let batchRemoved = 0
          await this.withWrite(async () => 
{
            transaction(this.database!, () => 
{
              for (const uri of batch) 
{
                this.throwIfSignalAborted(controller.signal)
                if (this.removeDocument(uri)) batchRemoved += 1
              }
            })
          })
          for (const uri of batch) this.pendingDeletes.delete(uri)
          removed += batchRemoved
        }
        if (removed && !controller.signal.aborted) 
{
          const synchronizedAt = new Date().toISOString()
          await this.withWrite(async () => 
{
            await run(this.database!, "INSERT OR REPLACE INTO index_meta(key,value) VALUES('last_synchronized',?)", [synchronizedAt])
            await run(this.database!, "PRAGMA wal_checkpoint(PASSIVE)")
          })
          await this.refreshCounts()
          this.update({ status: "ready", lastSynchronized: synchronizedAt, storageBytes: await this.measureDatabaseSize() })
        }
      }
 finally 
{
        if (this.deletionController === controller) this.deletionController = undefined
      }
    })()
    this.deletionWorker = worker
    try 
{
      await worker
    }
 finally 
{
      if (this.deletionWorker === worker) this.deletionWorker = undefined
      this.update({ queueDepth: this.pendingUris.size + this.pendingDeletes.size, filesPending: this.pendingUris.size + this.pendingDeletes.size })
      if (this.pendingDeletes.size && this.automaticSyncEnabled()) void this.flushPendingDeletes().catch((error) => this.reportError("Workspace index deletion failed", error))
    }
  }

  async search(request: WorkspaceSearchRequest, scope?: string, signal?: AbortSignal): Promise<{ results: WorkspaceSearchHit[]; total: number }> 
{
    if (this.disposed) throw new Error("Workspace index has been disposed.")
    if (!vscode.workspace.getConfiguration("moriarty").get<boolean>("indexing.enabled", true)) throw new Error("Workspace indexing is disabled in Moriarty settings.")
    if (!this.projectAvailable()) return { results: [], total: 0 }
    await this.initialize()
    const query = request.query.trim()
    if (!query) return { results: [], total: 0 }
    this.throwIfSignalAborted(signal)
    const mode = request.mode ?? "auto"
    const database = this.database!
    const all = await rows<DocRow>(database, "SELECT uri,workspace_uri,relative_path,filename,language_id,fingerprint,hash_algorithm,size,mtime_ms,'' AS text,indexed_at,skip_reason,error FROM documents WHERE skip_reason IS NULL AND error IS NULL")
    const config = vscode.workspace.getConfiguration("moriarty")
    const include = config.get<string[]>("indexing.include", ["**/*"])
    const exclude = [...DEFAULT_EXCLUDES, ...config.get<string[]>("indexing.exclude", []), ...vscodeExcludePatterns()]
    const documents = all.filter((doc) => 
{
      const uri = vscode.Uri.parse(doc.uri)
      const folder = this.folderFor(uri)
      const localPath = folder ? path.posix.relative(folder.uri.path, uri.path) : doc.relative_path
      const selectedScope = request.scope ?? scope
      const scoped = !selectedScope || folder?.uri.toString() === selectedScope || doc.workspace_uri === selectedScope || folder?.uri.fsPath === selectedScope
      const included = include.some((pattern) => matches(localPath, pattern) || matches(doc.relative_path, pattern))
      const excluded = exclude.some((pattern) => matches(localPath, pattern) || matches(doc.relative_path, pattern))
      return scoped && included && !excluded && (pathFilterMatches(localPath, request.path) || pathFilterMatches(doc.relative_path, request.path))
    })
    const documentsByUri = new Map(documents.map((doc) => [doc.uri, doc]))
    const offset = Math.max(0, Math.floor(request.offset ?? 0))
    const limit = Math.max(1, Math.min(100, Math.floor(request.limit ?? 20)))
    const hits: WorkspaceSearchHit[] = []
    let total = 0
    const add = (hit: WorkspaceSearchHit) => 
{
      total += 1
      if (total > offset && total <= offset + limit) hits.push(hit)
    }
    const pathMatches = (doc: DocRow) => query.includes("*") || query.includes("?")
      ? globRegex(query).test(doc.relative_path)
      : doc.relative_path.toLowerCase().includes(query.toLowerCase()) || doc.filename.toLowerCase().includes(query.toLowerCase())
    if (mode === "path" || mode === "auto") 
{
      for (const doc of documents) if (pathMatches(doc)) add({ uri: doc.uri, path: doc.relative_path, category: "path", preview: doc.relative_path, source: "index" })
    }
    if (mode === "symbol" || mode === "auto") 
{
      const searchedLive = new Set<string>()
      const cached = await rows<SymbolRow>(database, "SELECT d.uri AS uri,s.name,s.kind,s.line,s.column_no,s.end_line,s.end_column,s.container,d.relative_path AS path FROM symbols s JOIN documents d ON d.uri=s.document_uri WHERE d.skip_reason IS NULL AND d.error IS NULL AND d.symbols_fingerprint=d.fingerprint AND instr(lower(s.name),lower(?))>0", [query])
      for (const symbol of cached) 
{
        if (!documentsByUri.has(symbol.uri) || this.dirtyUris.has(symbol.uri)) continue
        add({ uri: symbol.uri, path: symbol.path, line: symbol.line + 1, column: symbol.column_no + 1, category: "symbol", symbol: symbol.name, kind: symbol.kind, preview: `${symbol.kind} ${symbol.name}${symbol.container ? ` (${symbol.container})` : ""}`, source: "index" })
      }
      if (mode === "symbol") 
{
        const candidates = await rows<{ uri: string; fingerprint: string }>(database, "SELECT uri,fingerprint FROM documents WHERE skip_reason IS NULL AND error IS NULL AND instr(lower(text),lower(?))>0 AND (symbols_fingerprint IS NULL OR symbols_fingerprint<>fingerprint)", [query])
        for (const candidate of candidates) 
{
          this.throwIfSignalAborted(signal)
          const doc = documentsByUri.get(candidate.uri)
          if (!doc) continue
          const startedAt = Date.now()
          const openDocument = vscode.workspace.textDocuments.find((item) => item.uri.toString() === candidate.uri)
          const symbols = await this.collectSymbols(vscode.Uri.parse(candidate.uri), signal)
          const source = openDocument?.isDirty || this.dirtyUris.has(candidate.uri) ? "live" : "index"
          if (source === "live") searchedLive.add(candidate.uri)
          for (const symbol of symbols) 
{
            if (!symbol.name.toLowerCase().includes(query.toLowerCase())) continue
            add({ uri: candidate.uri, path: doc.relative_path, line: symbol.range.start.line + 1, column: symbol.range.start.character + 1, category: "symbol", symbol: symbol.name, kind: symbol.kind, preview: `${symbol.kind} ${symbol.name}${symbol.container ? ` (${symbol.container})` : ""}`, source })
          }
          if (source === "index") await this.cacheSymbols(candidate.uri, candidate.fingerprint, symbols)
          const elapsed = Date.now() - startedAt
          if (elapsed >= 1000) this.workspaceIndexDebug(`Workspace symbol lookup took ${elapsed}ms for ${doc.relative_path}`)
        }
      }
      for (const document of vscode.workspace.textDocuments) 
{
        const uri = document.uri.toString()
        const indexed = documentsByUri.get(uri)
        if (!indexed || !document.isDirty || !this.dirtyUris.has(uri) || mode !== "symbol" || searchedLive.has(uri)) continue
        if (!document.getText().toLowerCase().includes(query.toLowerCase())) continue
        for (const symbol of await this.collectSymbols(document.uri, signal)) 
{
          if (!symbol.name.toLowerCase().includes(query.toLowerCase())) continue
          add({ uri, path: indexed.relative_path, line: symbol.range.start.line + 1, column: symbol.range.start.character + 1, category: "symbol", symbol: symbol.name, kind: symbol.kind, preview: `${symbol.kind} ${symbol.name}${symbol.container ? ` (${symbol.container})` : ""}`, source: "live" })
        }
      }
    }
    const contentHits: Array<{ rank: number; hit: WorkspaceSearchHit }> = []
    if (mode === "literal" || mode === "regex" || mode === "auto") 
{
      let regex: RegExp | undefined
      if (mode === "regex") regex = new RegExp(query, "g")
      const firstTerm = query.split(/\s+/).find(Boolean) ?? query
      const sql = mode === "regex"
        ? "SELECT uri,text FROM documents WHERE skip_reason IS NULL AND error IS NULL"
        : mode === "literal"
          ? "SELECT uri,text FROM documents WHERE skip_reason IS NULL AND error IS NULL AND instr(text,?)>0"
          : this.state.fts5
            ? "SELECT uri,text FROM documents WHERE skip_reason IS NULL AND error IS NULL AND (instr(lower(text),lower(?))>0 OR uri IN (SELECT uri FROM documents_fts WHERE documents_fts MATCH ?))"
            : "SELECT uri,text FROM documents WHERE skip_reason IS NULL AND error IS NULL AND instr(lower(text),lower(?))>0"
      const terms = query.split(/\s+/).filter(Boolean).map((term) => `"${term.replace(/"/g, "\"\"")}"`).join(" AND ")
      const values: SqlValue[] = mode === "literal" ? [query] : mode === "regex" ? [] : this.state.fts5 ? [firstTerm, terms] : [firstTerm]
      const visitContent = (row: { uri: string; text: string }) => 
{
        if (signal?.aborted || this.dirtyUris.has(row.uri)) return
        const doc = documentsByUri.get(row.uri)
        if (!doc) return
        if (regex) regex.lastIndex = 0
        let offset = regex ? regex.exec(row.text)?.index ?? -1 : row.text.indexOf(query)
        if (offset < 0 && mode === "auto") offset = row.text.toLowerCase().indexOf(firstTerm.toLowerCase())
        if (offset < 0) return
        const ranked = contentRank(query, doc.relative_path, row.text, offset)
        offset = ranked.offset
        const position = lineColumn(row.text, offset)
        const lineStart = row.text.lastIndexOf("\n", offset - 1) + 1
        const lineEnd = row.text.indexOf("\n", offset)
        const preview = row.text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 240)
        contentHits.push({ rank: ranked.rank, hit: { uri: row.uri, path: doc.relative_path, line: position.line, column: position.column, category: "content", preview, source: "index" } })
      }
      try 
{
        await eachRow<{ uri: string; text: string }>(database, sql, values, visitContent)
      }
 catch (error) 
{
        if (mode !== "auto" || !this.state.fts5) throw error
        this.workspaceIndexDebug(`Workspace FTS query fell back to literal matching: ${error instanceof Error ? error.message : String(error)}`)
        await eachRow<{ uri: string; text: string }>(database, "SELECT uri,text FROM documents WHERE skip_reason IS NULL AND error IS NULL AND instr(lower(text),lower(?))>0", [firstTerm], visitContent)
      }
      for (const document of vscode.workspace.textDocuments) 
{
        const uri = document.uri.toString()
        const indexed = documentsByUri.get(uri)
        if (!indexed || !document.isDirty || !this.dirtyUris.has(uri)) continue
        const text = document.getText()
        if (regex) regex.lastIndex = 0
        let offset = regex ? regex.exec(text)?.index ?? -1 : text.indexOf(query)
        if (offset < 0 && mode === "auto") offset = text.toLowerCase().indexOf(firstTerm.toLowerCase())
        if (offset < 0) continue
        const ranked = contentRank(query, indexed.relative_path, text, offset)
        offset = ranked.offset
        const position = lineColumn(text, offset)
        const lineStart = text.lastIndexOf("\n", offset - 1) + 1
        const lineEnd = text.indexOf("\n", offset)
        const preview = text.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 240)
        contentHits.push({ rank: ranked.rank, hit: { uri, path: indexed.relative_path, line: position.line, column: position.column, category: "content", preview, source: "live" } })
      }
      contentHits
        .sort((a, b) => b.rank - a.rank || a.hit.path.localeCompare(b.hit.path) || (a.hit.line ?? 0) - (b.hit.line ?? 0))
        .forEach(({ hit }) => add(hit))
    }
    this.throwIfSignalAborted(signal)
    return { results: hits, total }
  }

  /**
   * What this index already holds for a search scope, so a native grep over a
   * directory or the workspace need not read every file from disk. It reuses the
   * rows this index already keeps: no second index, no second walk, and no matching
   * of its own, so grep keeps its exact literal and expression semantics.
   *
   * `complete` is claimed only when this index's own coverage says every eligible
   * record is current, so a scope the index may not hold in full is never claimed
   * as complete; the caller then searches the filesystem instead.
   */
  async grepRows(scope: { kind: "workspace" | "directory"; absolute: string }, signal?: AbortSignal): Promise<GrepRows>
  {
    const held = new Map<string, GrepRow>()
    if (this.disposed) return { complete: false, reason: "the workspace index has been disposed", rows: held }
    const config = vscode.workspace.getConfiguration("moriarty")
    if (!config.get<boolean>("indexing.enabled", true)) return { complete: false, reason: "workspace indexing is disabled", rows: held }
    if (!this.projectAvailable()) return { complete: false, reason: "there is no project database", rows: held }
    await this.initialize()
    this.throwIfSignalAborted(signal)
    const database = this.database!
    const folderUris = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.toString())
    if (!folderUris.length) return { complete: false, reason: "no active project workspace is available", rows: held }
    const documents = await rows<DocRow>(
      database,
      `SELECT uri,workspace_uri,size,mtime_ms,text,skip_reason FROM documents WHERE workspace_uri IN (${folderUris.map(() => "?").join(",")})`,
      folderUris
    )
    const coverage = await this.coverage([])
    const target = scope.kind === "directory" ? scope.absolute : undefined
    for (const document of documents)
    {
      this.throwIfSignalAborted(signal)
      let uri: vscode.Uri
      try
      {
        uri = vscode.Uri.parse(document.uri)
      }
      catch
      {
        // A malformed historical URI cannot contribute to a search.
        continue
      }
      const absolute = uri.fsPath
      if (target && absolute !== target && !absolute.startsWith(target + path.sep)) continue
      held.set(absolute, {
        text: document.text || undefined,
        size: document.size ?? undefined,
        mtimeMs: document.mtime_ms ?? null,
        dirty: this.dirtyUris.has(document.uri),
        ...(document.skip_reason ? { skipReason: document.skip_reason } : {})
      })
    }
    return {
      complete: coverage.complete,
      ...(coverage.reason ? { reason: coverage.reason } : {}),
      rows: held
    }
  }

  async openHit(hit: WorkspaceSearchHit): Promise<void> 
{
    if (!hit.uri) throw new Error("This workspace search result has no source URI")
    const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(hit.uri))
    const editor = await vscode.window.showTextDocument(document)
    if (hit.line === undefined) return
    const line = Math.max(0, Math.min(document.lineCount - 1, hit.line - 1))
    const character = Math.max(0, Math.min(document.lineAt(line).text.length, (hit.column ?? 1) - 1))
    const position = new vscode.Position(line, character)
    editor.selection = new vscode.Selection(position, position)
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter)
  }

  dispose(): void 
{
    if (this.disposed) return
    this.disposed = true
    this.scanController?.abort()
    this.updateController?.abort()
    this.deletionController?.abort()
    if (this.deletionTimer) clearTimeout(this.deletionTimer)
    this.deletionTimer = undefined
    this.pendingDeletes.clear()
    if (this.updateTimer) clearTimeout(this.updateTimer)
    this.updateTimer = undefined
    this.pendingUris.clear()
    for (const listener of this.listeners) listener.dispose()
    this.resetFileWatchers()
    this.emitter.dispose()
    void Promise.allSettled([this.synchronizing, this.updateWorker, this.deletionWorker, this.writer, this.initializing].filter((value): value is Promise<void> => !!value))
      .then(() => 
{
        this.database = undefined
        this.file.close()
      })
      .catch((error) => logger.error(`Workspace index database close failed: ${error instanceof Error ? error.message : String(error)}`))
  }

  private async initialize(): Promise<void> 
{
    if (this.database) return
    if (!this.initializing) this.initializing = this.open().catch((error) => 
{
      this.initializing = undefined
      this.file.close()
      this.reportError("Workspace index initialization failed", error)
      throw error
    })
    await this.initializing
    if (!this.database) throw new Error("Workspace index database did not finish initializing.")
  }

  private reportError(context: string, error: unknown): void 
{
    const message = error instanceof Error ? error.message : String(error)
    logger.error(`${context}: ${message}`)
    this.update({ status: "error", error: message })
  }

  private async open(): Promise<void> 
{
    // The home is the project identity, resolved once per process like the database path.
    this.projectHome = currentProjectTodoStorage().home
    const database = await this.file.read((connection) => connection)
    if (this.disposed) return
    // The shared project connection runs synchronous=FULL; this one is a rebuildable cache.
    database.pragma("synchronous = NORMAL")
    database.pragma("cache_size = -8192")
    database.pragma("mmap_size = 0")
    database.pragma("temp_store = FILE")
    this.state.fts5 = true
    this.database = database
    const algorithm = vscode.workspace.getConfiguration("moriarty").get<ContentHashAlgorithm>("contentHash.algorithm", "xxh64")
    const stored = (await get<{ value: string }>(database, "SELECT value FROM index_meta WHERE key='hash_algorithm'"))?.value
    if (stored && stored !== algorithm) await this.migrateFingerprints(database, algorithm)
    await run(database, "INSERT OR REPLACE INTO index_meta(key,value) VALUES('hash_algorithm',?)", [algorithm])
    const lastSynchronized = (await get<{ value: string }>(database, "SELECT value FROM index_meta WHERE key='last_synchronized'"))?.value
    const indexingConfiguration = JSON.stringify({
      include: vscode.workspace.getConfiguration("moriarty").get<string[]>("indexing.include", ["**/*"]),
      exclude: [...DEFAULT_EXCLUDES, ...vscode.workspace.getConfiguration("moriarty").get<string[]>("indexing.exclude", []), ...vscodeExcludePatterns()],
      maxFileSize: vscode.workspace.getConfiguration("moriarty").get<number>("indexing.maxFileSize", 1048576)
    })
    const previousConfiguration = (await get<{ value: string }>(database, "SELECT value FROM index_meta WHERE key='indexing_configuration'"))?.value
    if (this.disposed) return
    const stats = await get<{ indexed: number; symbols: number; skipped: number; failed: number }>(database, "SELECT SUM(skip_reason IS NULL AND error IS NULL) AS indexed, (SELECT COUNT(*) FROM symbols) AS symbols, SUM(skip_reason IS NOT NULL) AS skipped, SUM(error IS NOT NULL) AS failed FROM documents")
    const storageBytes = await this.measureDatabaseSize()
    this.update({ status: lastSynchronized && previousConfiguration === indexingConfiguration ? "ready" : "not-initialized", lastSynchronized, filesIndexed: stats?.indexed ?? 0, symbolsIndexed: stats?.symbols ?? 0, filesSkipped: stats?.skipped ?? 0, filesFailed: stats?.failed ?? 0, storageBytes })
  }

  private async migrateFingerprints(database: Database, algorithm: ContentHashAlgorithm): Promise<void> 
{
    let lastUri = ""
    while (!this.disposed) 
{
      const doc = await get<{ uri: string; text: string }>(database, "SELECT uri,text FROM documents WHERE uri>? ORDER BY uri LIMIT 1", [lastUri])
      if (!doc) break
      const digest = await fingerprintContent(doc.text, algorithm)
      await run(database, "UPDATE documents SET fingerprint=?,hash_algorithm=?,symbols_fingerprint=NULL WHERE uri=?", [digest, algorithm, doc.uri])
      await run(database, "DELETE FROM symbols WHERE document_uri=?", [doc.uri])
      lastUri = doc.uri
    }
  }

  /**
   * Walks a folder once. Each directory's own .gitignore is read on entry and applies to everything
   * below it, so an ignored directory is never descended into: it costs one directory read rather
   * than a stat and a database row for every file inside it. Rules are published as they are read so
   * the incremental paths see them while a scan is still running.
   */
  private async *discoverFiles(
    folder: vscode.WorkspaceFolder,
    include: string[],
    exclude: string[],
    signal: AbortSignal
  ): AsyncGenerator<{ uri: vscode.Uri; ignored: boolean; skipReason?: string }>
  {
    // One entry per declaring directory, rebuilt by every walk, so a .gitignore that shrinks
    // takes its rules with it instead of leaving them behind.
    const byDirectory: Map<string, GitIgnoreRule[]> = new Map()
    const publish = (): void =>
    {
      const rules: GitIgnoreRule[] = []
      for (const own of byDirectory.values()) rules.push(...own)
      this.ignoredRules.set(folder.uri.toString(), sortGitIgnoreRules(rules))
    }
    const directories: Array<{ uri: vscode.Uri; base: string; rules: GitIgnoreRule[] }> = [{ uri: folder.uri, base: "", rules: [] }]
    while (directories.length && !this.isCancelled(signal))
    {
      const directory = directories.pop()!
      const entries = await vscode.workspace.fs.readDirectory(directory.uri)
      this.throwIfCancelled(signal)
      const declared = entries.find(([name]) => name === ".gitignore")
      let rules = directory.rules
      if (declared)
      {
        const text = new TextDecoder("utf-8").decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(directory.uri, ".gitignore")))
        this.throwIfCancelled(signal)
        const own = parseGitIgnore(text, directory.base)
        byDirectory.set(directory.base, own)
        publish()
        // A copy keeps the inherited rules intact for the siblings of this directory.
        rules = [...directory.rules, ...own]
      }
      for (const [name, type] of entries)
      {
        const uri = vscode.Uri.joinPath(directory.uri, name)
        const relative = path.posix.relative(folder.uri.path, uri.path)
        if ((type & vscode.FileType.Directory) && !(type & vscode.FileType.SymbolicLink))
        {
          const directoryPath = `${relative}/`
          if (exclude.some((pattern) => matches(relative, pattern) || matches(directoryPath, pattern))) continue
          // The rule is decided before descending, so nothing below it is stat'd or written.
          if (isGitIgnored(relative, rules, true)) continue
          directories.push({ uri, base: `${relative}/`, rules })
          continue
        }
        if (!include.some((pattern) => matches(relative, pattern)) || exclude.some((pattern) => matches(relative, pattern))) continue
        if (type & vscode.FileType.SymbolicLink)
        {
          yield { uri, ignored: false, skipReason: "symbolic link not traversed" }
          continue
        }
        yield { uri, ignored: isGitIgnored(relative, rules) }
        this.throwIfCancelled(signal)
      }
    }
    this.throwIfCancelled(signal)
  }

  private async scan(_clear: boolean, signal: AbortSignal, operationId: string, scanId: string): Promise<void> 
{
    const startedAt = Date.now()
    try 
{
      await this.initialize()
      this.throwIfCancelled(signal)
      if (_clear) 
{
        await this.withWrite(async () => 
{
          transaction(this.database!, () => 
{
            if (this.state.fts5) run(this.database!, "DELETE FROM documents_fts")
            run(this.database!, "DELETE FROM symbols")
            run(this.database!, "DELETE FROM documents")
          })
        })
      }
      const config = vscode.workspace.getConfiguration("moriarty")
      const include = config.get<string[]>("indexing.include", ["**/*"])
      const exclude = [...DEFAULT_EXCLUDES, ...config.get<string[]>("indexing.exclude", []), ...vscodeExcludePatterns()]
      this.symbolProviderCalls = 0
      const scanId = randomUUID()
      this.activeScanId = scanId
      this.update({ status: "scanning", error: undefined, filesDiscovered: 0, filesPending: 0, filesSkipped: 0, filesFailed: 0, queueDepth: 0, activeWorkers: 0, activeSourceBytes: 0, peakSourceBytes: 0, currentIndexDurationMs: 0, symbolProviderCalls: 0, discoveryComplete: false })
      const folders = vscode.workspace.workspaceFolders ?? []
      // Ignore rules arrive from the traversal itself, so the tree is walked once instead of a
      // separate findFiles pass followed by a second full walk of the same folders.
      for (const folder of folders) this.ignoredRules.set(folder.uri.toString(), [])
      const currentAlgorithm = config.get<ContentHashAlgorithm>("contentHash.algorithm", "xxh64")
      let discovered = 0
      let completed = 0
      let indexed = 0
      let lastProgressUpdate = 0
      this.update({ status: "indexing", filesIndexed: 0, filesPending: 0, queueDepth: 0 })
      this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} scan=${scanId} discovered workspace_folders=${folders.length}`)
      const work = (async function* (index: WorkspaceIntelligenceIndex): AsyncGenerator<{ uri: vscode.Uri; folder: vscode.WorkspaceFolder; ignored: boolean; skipReason?: string }> 
{
        for (const folder of folders) 
{
          for await (const item of index.discoverFiles(folder, include, exclude, signal)) yield { ...item, folder }
        }
      })(this)
      const workers = Array.from({ length: 2 }, async () => 
{
        while (!this.isCancelled(signal)) 
{
          const next = await work.next()
          if (next.done) return
          const { uri, folder, ignored: isIgnored, skipReason } = next.value
          discovered += 1
          if (discovered - lastProgressUpdate >= 16) 
{
            lastProgressUpdate = discovered
            this.update({ filesDiscovered: discovered })
          }
          this.update({ activeWorkers: this.state.activeWorkers + 1 })
          try 
{
            if (isIgnored || skipReason) 
{
              const displayPath = this.canonicalDisplayPath(uri)
              const stat = await vscode.workspace.fs.stat(uri).then((stat) => stat, () => undefined)
              this.throwIfCancelled(signal)
              await this.storeSkipped(uri, folder.uri.toString(), displayPath, stat?.size ?? 0, skipReason ?? "ignored by .gitignore", signal, scanId)
            }
 else if (await this.indexFile(uri, currentAlgorithm, signal, scanId) === "indexed") indexed += 1
          }
 finally 
{
            completed += 1
            this.update({ activeWorkers: Math.max(0, this.state.activeWorkers - 1), filesDiscovered: discovered, filesIndexed: indexed, currentIndexDurationMs: Date.now() - startedAt })
          }
        }
      })
      try 
{
        await Promise.all(workers)
      }
 catch (error) 
{
        this.scanController?.abort()
        await Promise.allSettled(workers)
        throw error
      }
      if (this.isCancelled(signal)) 
{
        this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} scan=${scanId} cancelled completed_files=${completed} queued_work=stopped`)
        return
      }
      const activeWorkspaceUris = [...(vscode.workspace.workspaceFolders ?? [])].map((folder) => folder.uri.toString())
      await this.withWrite(async () => 
{
        transaction(this.database!, () => 
{
          const stalePredicate = activeWorkspaceUris.length
            ? `(workspace_uri NOT IN (${activeWorkspaceUris.map(() => "?").join(",")}) OR (workspace_uri IN (${activeWorkspaceUris.map(() => "?").join(",")}) AND (scan_id IS NULL OR scan_id<>?)))`
            : "1=1"
          const staleValues: SqlValue[] = activeWorkspaceUris.length ? [...activeWorkspaceUris, ...activeWorkspaceUris, scanId] : []
          if (this.state.fts5) run(this.database!, `DELETE FROM documents_fts WHERE uri IN (SELECT uri FROM documents WHERE ${stalePredicate})`, staleValues)
          run(this.database!, `DELETE FROM documents WHERE ${stalePredicate}`, staleValues)
        })
      })
      const synchronizedAt = new Date().toISOString()
      await this.withWrite(async () => 
{
        await run(this.database!, "INSERT OR REPLACE INTO index_meta(key,value) VALUES('hash_algorithm',?)", [currentAlgorithm])
        await run(this.database!, "INSERT OR REPLACE INTO index_meta(key,value) VALUES('last_synchronized',?)", [synchronizedAt])
        await run(this.database!, "INSERT OR REPLACE INTO index_meta(key,value) VALUES('indexing_configuration',?)", [JSON.stringify({
          include: config.get<string[]>("indexing.include", ["**/*"]),
          exclude: [...DEFAULT_EXCLUDES, ...config.get<string[]>("indexing.exclude", []), ...vscodeExcludePatterns()],
          maxFileSize: config.get<number>("indexing.maxFileSize", 1048576)
        })])
        await run(this.database!, "PRAGMA wal_checkpoint(PASSIVE)")
      })
      await this.refreshCounts()
      const duration = Date.now() - startedAt
      this.update({ status: this.paused ? "paused" : "ready", filesPending: 0, queueDepth: 0, activeWorkers: 0, activeSourceBytes: 0, currentIndexDurationMs: undefined, lastIndexDurationMs: duration, storageBytes: await this.measureDatabaseSize(), lastSynchronized: synchronizedAt, discoveryComplete: true, filesDiscovered: discovered })
      this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} scan=${scanId} completed indexed=${indexed} discovered=${discovered} duration_ms=${duration} database_bytes=${this.state.storageBytes} peak_source_bytes=${this.state.peakSourceBytes} inference_requests=0`)
    }
 catch (error) 
{
      if (this.isCancelled(signal)) 
{
        this.workspaceIndexDebug(`[WorkspaceIndex] operation=${operationId} scan=${scanId} cancelled before completion`)
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`[WorkspaceIndex] operation=${operationId} scan=${scanId} failed: ${message}`)
      this.update({ status: "error", error: message, activeWorkers: 0, activeSourceBytes: 0, currentIndexDurationMs: undefined })
    }
 finally 
{
      this.activeScanId = undefined
    }
  }

  private async indexFile(uri: vscode.Uri, algorithm: ContentHashAlgorithm, signal: AbortSignal, scanId?: string): Promise<IndexFileStatus> 
{
    const folder = this.folderFor(uri)
    if (!folder || this.isCancelled(signal)) return "cancelled"
    const identity = uri.toString()
    const displayPath = this.canonicalDisplayPath(uri)
    try 
{
      const stat = await vscode.workspace.fs.stat(uri)
      this.throwIfCancelled(signal)
      const maxBytes = vscode.workspace.getConfiguration("moriarty").get<number>("indexing.maxFileSize", 1048576)
      if (stat.size > maxBytes) 
{
        await this.storeSkipped(uri, folder.uri.toString(), displayPath, stat.size, "file exceeds configured size limit", signal, scanId)
        return "skipped"
      }
      const openDocument = vscode.workspace.textDocuments.find((document) => document.uri.toString() === identity)
      if (openDocument?.isDirty) this.dirtyUris.add(identity)
      const bytes = await vscode.workspace.fs.readFile(uri)
      this.throwIfCancelled(signal)
      this.activeSourceBytes += bytes.byteLength
      this.update({ activeSourceBytes: this.activeSourceBytes, peakSourceBytes: Math.max(this.state.peakSourceBytes, this.activeSourceBytes) })
      try 
{
        let text: string
        try 
{
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        }
 catch 
{
          await this.storeSkipped(uri, folder.uri.toString(), displayPath, stat.size, "file is not valid UTF-8 text", signal, scanId)
          return "skipped"
        }
        if (text.includes("\0")) 
{
          await this.storeSkipped(uri, folder.uri.toString(), displayPath, stat.size, "binary content", signal, scanId)
          return "skipped"
        }
        const fingerprint = await fingerprintContent(text, algorithm)
        this.throwIfCancelled(signal)
        const previous = await get<{ fingerprint: string; size: number; mtime_ms: number | null }>(this.database!, "SELECT fingerprint,size,mtime_ms FROM documents WHERE uri=?", [identity])
        if (previous?.fingerprint === fingerprint && previous.size === stat.size && previous.mtime_ms === stat.mtime) 
{
          if (scanId) await run(this.database!, "UPDATE documents SET scan_id=? WHERE uri=?", [scanId, identity])
          if (!openDocument?.isDirty) this.dirtyUris.delete(identity)
          return "indexed"
        }
        const indexedAt = new Date().toISOString()
        await this.withWrite(async () => 
{
          this.throwIfCancelled(signal)
          transaction(this.database!, () => 
{
            // A slower scan must not overwrite a fresher refresh: the newer row wins.
            const row = get<{ mtime_ms: number | null }>(this.database!, "SELECT mtime_ms FROM documents WHERE uri=?", [identity])
            if (row && row.mtime_ms !== null && row.mtime_ms > stat.mtime) return
            run(this.database!, "INSERT OR REPLACE INTO documents(uri,workspace_uri,relative_path,filename,language_id,fingerprint,hash_algorithm,size,mtime_ms,text,indexed_at,skip_reason,error,symbols_fingerprint,scan_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?)", [identity, folder.uri.toString(), displayPath, path.posix.basename(uri.path), openDocument?.languageId || path.extname(uri.path).slice(1), fingerprint, algorithm, stat.size, stat.mtime, text, indexedAt, null, scanId ?? null])
            run(this.database!, "DELETE FROM symbols WHERE document_uri=?", [identity])
            if (this.state.fts5) 
{
              run(this.database!, "DELETE FROM documents_fts WHERE uri=?", [identity])
              run(this.database!, "INSERT INTO documents_fts(uri,relative_path,text) VALUES(?,?,?)", [identity, displayPath, text])
            }
          })
        })
        if (!openDocument?.isDirty) this.dirtyUris.delete(identity)
        return "indexed"
      }
 finally 
{
        this.activeSourceBytes = Math.max(0, this.activeSourceBytes - bytes.byteLength)
        this.update({ activeSourceBytes: this.activeSourceBytes })
      }
    }
 catch (error) 
{
      if (this.isCancelled(signal)) return "cancelled"
      const message = error instanceof Error ? error.message : String(error)
      await this.recordFailure(uri, folder.uri.toString(), displayPath, message, scanId)
      logger.warn(`Could not index ${displayPath}: ${message}`)
      return "failed"
    }
  }

  private async collectSymbols(uri: vscode.Uri, signal?: AbortSignal): Promise<Array<{ name: string; kind: string; range: vscode.Range; container?: string }>> 
{
    this.throwIfSignalAborted(signal)
    this.symbolProviderCalls += 1
    this.update({ symbolProviderCalls: this.symbolProviderCalls })
    const startedAt = Date.now()
    try 
{
      const symbols = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>("vscode.executeDocumentSymbolProvider", uri)
      this.throwIfSignalAborted(signal)
      if (!symbols) return []
      const result: Array<{ name: string; kind: string; range: vscode.Range; container?: string }> = []
      const walk = (items: (vscode.DocumentSymbol | vscode.SymbolInformation)[], container?: string) => 
{
        for (const symbol of items) 
{
          if ("location" in symbol) 
{
            result.push({ name: symbol.name, kind: vscode.SymbolKind[symbol.kind], range: symbol.location.range, container: symbol.containerName })
          }
 else 
{
            result.push({ name: symbol.name, kind: vscode.SymbolKind[symbol.kind], range: symbol.range, container })
            walk(symbol.children, symbol.name)
          }
        }
      }
      walk(symbols)
      const elapsed = Date.now() - startedAt
      if (elapsed >= 1000) this.workspaceIndexDebug(`Workspace symbol provider took ${elapsed}ms for ${uri.toString()}`)
      return result
    }
 catch (error) 
{
      if (signal?.aborted || this.disposed) throw error
      logger.warn(`Language-service symbols unavailable for ${uri.toString()}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  private async cacheSymbols(uri: string, fingerprint: string, symbols: Array<{ name: string; kind: string; range: vscode.Range; container?: string }>): Promise<void> 
{
    if (this.dirtyUris.has(uri) || this.disposed) return
    await this.withWrite(async () => 
{
      const current = await get<{ fingerprint: string }>(this.database!, "SELECT fingerprint FROM documents WHERE uri=?", [uri])
      if (current?.fingerprint !== fingerprint || this.dirtyUris.has(uri)) return
      transaction(this.database!, () => 
{
        run(this.database!, "DELETE FROM symbols WHERE document_uri=?", [uri])
        this.storeSymbols(uri, symbols)
        run(this.database!, "UPDATE documents SET symbols_fingerprint=? WHERE uri=? AND fingerprint=?", [fingerprint, uri, fingerprint])
      })
    })
    await this.refreshCounts()
  }

  private storeSymbols(uri: string, symbols: Array<{ name: string; kind: string; range: vscode.Range; container?: string }>): void 
{
    for (const symbol of symbols) 
{
      run(this.database!, "INSERT OR IGNORE INTO symbols(document_uri,name,kind,line,column_no,end_line,end_column,container) VALUES(?,?,?,?,?,?,?,?)", [uri, symbol.name, symbol.kind, symbol.range.start.line, symbol.range.start.character, symbol.range.end.line, symbol.range.end.character, symbol.container ?? null])
    }
  }

  private async storeSkipped(uri: vscode.Uri, workspaceUri: string, relative: string, size: number, reason: string, signal?: AbortSignal, scanId?: string): Promise<void> 
{
    const identity = uri.toString()
    if (signal && this.isCancelled(signal)) return
    this.dirtyUris.delete(identity)
    await this.withWrite(async () => 
{
      if (signal && this.isCancelled(signal)) return
      transaction(this.database!, () => 
{
        run(this.database!, "DELETE FROM symbols WHERE document_uri=?", [identity])
        if (this.state.fts5) run(this.database!, "DELETE FROM documents_fts WHERE uri=?", [identity])
        run(this.database!, "INSERT OR REPLACE INTO documents(uri,workspace_uri,relative_path,filename,language_id,fingerprint,hash_algorithm,size,mtime_ms,text,indexed_at,skip_reason,error,symbols_fingerprint,scan_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?)", [identity, workspaceUri, relative, path.posix.basename(uri.path), path.extname(uri.path).slice(1), "", "", size, null, "", new Date().toISOString(), reason, scanId ?? null])
      })
    })
    if (!signal || !this.isCancelled(signal)) this.update({ filesSkipped: this.state.filesSkipped + 1 })
  }

  private async recordFailure(uri: vscode.Uri, workspaceUri: string, relative: string, message: string, scanId?: string): Promise<void> 
{
    await this.withWrite(async () => 
{
      await run(this.database!, "INSERT OR REPLACE INTO documents(uri,workspace_uri,relative_path,filename,language_id,fingerprint,hash_algorithm,size,mtime_ms,text,indexed_at,skip_reason,error,symbols_fingerprint,scan_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)", [uri.toString(), workspaceUri, relative, path.posix.basename(uri.path), path.extname(uri.path).slice(1), "", "", 0, null, "", new Date().toISOString(), null, message, scanId ?? null])
    })
    await this.refreshCounts()
  }

  private removeDocument(uri: string): boolean 
{
    const prefix = uri.endsWith("/") ? uri : `${uri}/`
    const matchesTree = "uri=? OR substr(uri,1,length(?))=?"
    const values = [uri, prefix, prefix]
    const existing = get(this.database!, `SELECT uri FROM documents WHERE ${matchesTree} LIMIT 1`, values)
    if (!existing) return false
    for (const dirtyUri of this.dirtyUris) if (dirtyUri === uri || dirtyUri.startsWith(prefix)) this.dirtyUris.delete(dirtyUri)
    if (this.state.fts5) run(this.database!, `DELETE FROM documents_fts WHERE ${matchesTree}`, values)
    run(this.database!, `DELETE FROM symbols WHERE document_uri IN (SELECT uri FROM documents WHERE ${matchesTree})`, values)
    run(this.database!, `DELETE FROM documents WHERE ${matchesTree}`, values)
    return true
  }

  private isEligibleUri(uri: vscode.Uri): boolean 
{
    const folder = this.folderFor(uri)
    if (!folder) return false
    const localPath = path.posix.relative(folder.uri.path, uri.path)
    const config = vscode.workspace.getConfiguration("moriarty")
    const include = config.get<string[]>("indexing.include", ["**/*"])
    const exclude = [...DEFAULT_EXCLUDES, ...config.get<string[]>("indexing.exclude", []), ...vscodeExcludePatterns()]
    return !this.isInternalStorageArtifact(uri) &&
      include.some((pattern) => matches(localPath, pattern)) &&
      !exclude.some((pattern) => matches(localPath, pattern)) &&
      !isGitIgnored(localPath, this.ignoredRules.get(folder.uri.toString()) ?? [])
  }

  private isInternalStorageArtifact(uri: vscode.Uri): boolean 
{
    const fsPath = path.resolve(uri.fsPath)
    const databasePath = this.file.filePath ? path.resolve(this.file.filePath) : ""
    if (databasePath) 
{
      if (fsPath === databasePath || fsPath.startsWith(databasePath + "-") ||
        fsPath === `${databasePath}-journal` || fsPath.endsWith(".tmp") || fsPath.endsWith(".bak")) return true
      const storageDirectory = path.dirname(databasePath)
      if (path.dirname(fsPath) === storageDirectory) 
{
        const basename = path.basename(fsPath)
        if (/^(?:project\.sqlite|[^/]+\.sqlite)(?:-(?:wal|shm|journal)|\.tmp|\.bak)?$/i.test(basename)) return true
      }
    }
    const normalized = fsPath.replace(/\\/g, "/")
    return /\/\.moriarty\/project\.sqlite(?:-(?:wal|shm|journal)|\.tmp|\.bak)?$/i.test(normalized)
  }

  private folderFor(uri: vscode.Uri): vscode.WorkspaceFolder | undefined 
{
    return vscode.workspace.getWorkspaceFolder(uri)
  }

  /** A window whose first workspace folder is not a local folder has no project database, so the index stays quiet. */
  private projectAvailable(): boolean 
{
    return vscode.workspace.workspaceFolders?.[0]?.uri.scheme === "file"
  }

  /**
   * The path a hit is shown with: home-relative inside the project home, absolute POSIX in
   * every other root, so a hit from any root is a path read_file and the edit tools can take
   * without guessing. A window with no local folder has no home, so its paths stay absolute.
   */
  private canonicalDisplayPath(uri: vscode.Uri): string 
{
    const target = toPosixPath(uri.path)
    if (!this.projectHome) return target
    const relative = path.posix.relative(this.projectHome, target)
    return relative && !relative.startsWith("..") ? relative : target
  }

  private async refreshCounts(): Promise<void> 
{
    const stats = await get<{ indexed: number; symbols: number; skipped: number; failed: number }>(this.database!, "SELECT SUM(skip_reason IS NULL AND error IS NULL) AS indexed, (SELECT COUNT(*) FROM symbols) AS symbols, SUM(skip_reason IS NOT NULL) AS skipped, SUM(error IS NOT NULL) AS failed FROM documents")
    this.update({ filesIndexed: stats?.indexed ?? 0, symbolsIndexed: stats?.symbols ?? 0, filesSkipped: stats?.skipped ?? 0, filesFailed: stats?.failed ?? 0, storageBytes: await this.measureDatabaseSize() })
  }

  private async measureDatabaseSize(): Promise<number> 
{
    let total = 0
    for (const suffix of ["", "-wal", "-shm"]) 
{
      const file = `${this.file.filePath}${suffix}`
      const stat = await fs.stat(file).catch((error: NodeJS.ErrnoException) => 
{
        if (error.code === "ENOENT") return undefined
        throw error
      })
      total += stat?.size ?? 0
    }
    return total
  }

  private withWrite<T>(operation: () => Promise<T>): Promise<T> 
{
    const result = this.writer.then(operation)
    this.writer = result.then(() => undefined, () => undefined)
    return result
  }

  private throwIfCancelled(signal: AbortSignal): void 
{
    if (this.isCancelled(signal)) throw new Error("Workspace indexing cancelled")
  }

  private throwIfSignalAborted(signal?: AbortSignal): void 
{
    if (signal?.aborted || this.disposed) throw new Error("Workspace search cancelled")
  }

  private isCancelled(signal: AbortSignal): boolean 
{
    return signal.aborted || this.disposed
  }

  private update(patch: Partial<WorkspaceIndexState>): void 
{
    if (this.disposed || Object.entries(patch).every(([key, value]) => Object.is(this.state[key as keyof WorkspaceIndexState], value))) return
    this.state = { ...this.state, ...patch }
    this.emitter.fire(this.snapshot)
  }
}
