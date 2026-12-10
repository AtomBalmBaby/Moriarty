import { createHash } from "node:crypto"

export type CheckpointText = string | null

export interface CheckpointFile {
  path: string
  before: CheckpointText
  expectedHash?: string
}

export interface CheckpointAdapter {
  read(path: string): Promise<CheckpointText | undefined>
  restore(files: CheckpointFile[]): Promise<boolean>
  persist(files: CheckpointFile[]): Promise<void>
  clear(): Promise<void>
}

export type DiagnosticVerificationStatus =
  | "verified"
  | "baseline-mismatch"
  | "remaining-diagnostics"
  | "timeout"
  | "stale"
  | "version-changed"
  | "unavailable"

export interface DiagnosticObservation {
  status: Exclude<DiagnosticVerificationStatus, "verified" | "baseline-mismatch" | "remaining-diagnostics">
  errors: string[]
  version?: number
  reason: string
}

export interface DiagnosticVerification {
  status: DiagnosticVerificationStatus
  verified: boolean
  reason: string
  evidence: string
}

export interface DiagnosticWatchSource {
  currentVersion(): number | undefined
  errors(): string[]
  onChange(listener: () => void): { dispose(): void }
}

export const createDiagnosticObserver = (
  source: DiagnosticWatchSource,
  quietMs: number,
  maxWaitMs: number
): { wait(expectedVersion: number, requireEvent?: boolean): Promise<DiagnosticObservation | { errors: string[]; version: number }>; dispose(): void } => 
{
  let eventSeen = false
  let eventVersion: number | undefined
  let expectedVersion: number | undefined
  let waiting: ((observation: DiagnosticObservation | { errors: string[]; version: number }) => void) | undefined
  let quiet: NodeJS.Timeout | undefined
  let timeout: NodeJS.Timeout | undefined
  const complete = (expectedVersion: number, requireEvent: boolean) => 
{
    if (!waiting) return
    clearTimeout(quiet)
    clearTimeout(timeout)
    const resolve = waiting
    waiting = undefined
    const version = source.currentVersion()
    if (version === undefined) 
{
      resolve({ status: "unavailable", errors: source.errors(), reason: "The editor document is no longer available." })
    }
 else if (version !== expectedVersion) 
{
      resolve({ status: "version-changed", version, errors: source.errors(), reason: "The document version changed while diagnostics were settling (expected " + expectedVersion + ", observed " + version + ")." })
    }
 else if (requireEvent && !eventSeen) 
{
      resolve({ status: "timeout", version, errors: source.errors(), reason: "No diagnostic update arrived for document version " + version + " within " + maxWaitMs + "ms." })
    }
 else if (requireEvent && eventVersion !== expectedVersion) 
{
      resolve({ status: "stale", version, errors: source.errors(), reason: "The latest diagnostic update was observed at document version " + (eventVersion ?? "unknown") + ", not the restored or edited version " + expectedVersion + "." })
    }
 else 
{
      resolve({ version, errors: source.errors() })
    }
  }
  const listener = source.onChange(() => 
{
    eventSeen = true
    eventVersion = source.currentVersion()
    if (waiting) 
{
      clearTimeout(quiet)
      quiet = setTimeout(() => complete(expectedVersion ?? -1, true), quietMs)
    }
  })
  return {
    wait(expectedVersionArg, requireEvent = true) 
{
      if (waiting) throw new Error("A diagnostic observer can only wait for one snapshot.")
      return new Promise((resolve) => 
{
        waiting = resolve
        expectedVersion = expectedVersionArg
        timeout = setTimeout(() => complete(expectedVersionArg, requireEvent), maxWaitMs)
        if (eventSeen) quiet = setTimeout(() => complete(expectedVersionArg, requireEvent), quietMs)
        else if (!requireEvent) quiet = setTimeout(() => complete(expectedVersionArg, false), quietMs)
      })
    },
    dispose() 
{
      listener.dispose()
      clearTimeout(quiet)
      clearTimeout(timeout)
      if (waiting) 
{
        const resolve = waiting
        waiting = undefined
        resolve({ status: "unavailable", errors: source.errors(), reason: "Diagnostic observation was cancelled." })
      }
    }
  }
}

export const verifyDiagnosticBaseline = (
  baseline: string[],
  observation: DiagnosticObservation | { errors: string[]; version?: number }
): DiagnosticVerification => 
{
  if ("status" in observation) 
{
    return {
      status: observation.status,
      verified: false,
      reason: observation.reason,
      evidence: "Diagnostic observation at document version " + (observation.version ?? "unknown") + ": " + observation.errors.length + " errors; " + observation.reason
    }
  }
  const expected = [...baseline].sort()
  const actual = [...observation.errors].sort()
  if (JSON.stringify(actual) === JSON.stringify(expected)) 
{
    return {
      status: "verified",
      verified: true,
      reason: "Restored diagnostics match the pre-edit baseline.",
      evidence: "Diagnostics verified at document version " + (observation.version ?? "unknown") + "; " + actual.length + " baseline errors remain."
    }
  }
  const remaining = [...actual]
  for (const error of expected) 
{
    const index = remaining.indexOf(error)
    if (index >= 0) remaining.splice(index, 1)
  }
  const status = remaining.length ? "remaining-diagnostics" : "baseline-mismatch"
  const detail = remaining.length
    ? "Restored document still has " + remaining.length + " diagnostic" + (remaining.length === 1 ? "" : "s") + " not present in the baseline."
    : "Restored diagnostics differ from the baseline (" + expected.length + " expected, " + actual.length + " observed)."
  return {
    status,
    verified: false,
    reason: detail,
    evidence: "Diagnostics at document version " + (observation.version ?? "unknown") + ": " + actual.length + " observed; " + detail + (remaining.length ? " New diagnostics: " + remaining.slice(0, 5).join("; ") : "")
  }
}

export const checkpointHash = (text: CheckpointText): string =>
  text === null ? "missing" : createHash("sha256").update(text).digest("hex")

export const MAX_CHECKPOINT_FILES = 32
export const MAX_CHECKPOINT_BYTES = 5 * 1024 * 1024
const MAX_FILE_BYTES = 1024 * 1024

export interface SafeEditCheckpointOptions {
  enabled?: boolean
  maxBytes?: number
  maxFiles?: number
  maxFileBytes?: number
}

export interface CheckpointCaptureResult {
  captured: boolean
  unavailable: readonly string[]
}

export class SafeEditCheckpoints 
{
  private readonly _files = new Map<string, CheckpointFile>()
  private _bytes = 0
  private readonly _unavailable = new Map<string, string>()
  private readonly _enabled: boolean
  private readonly _maxBytes: number
  private readonly _maxFiles: number
  private readonly _maxFileBytes: number

  constructor(private readonly _adapter: CheckpointAdapter, options: SafeEditCheckpointOptions = {}) 
{
    this._enabled = options.enabled !== false
    this._maxBytes = options.maxBytes && options.maxBytes > 0 ? options.maxBytes : MAX_CHECKPOINT_BYTES
    this._maxFiles = options.maxFiles && options.maxFiles > 0 ? options.maxFiles : MAX_CHECKPOINT_FILES
    this._maxFileBytes = options.maxFileBytes && options.maxFileBytes > 0 ? options.maxFileBytes : MAX_FILE_BYTES
  }

  async capture(paths: string[]): Promise<CheckpointCaptureResult> 
{
    if (!this._enabled) 
{
      const unavailable = [...new Set(paths)].filter(path => !!path)
      for (const path of unavailable) this._unavailable.set(path, "Safe edit checkpoints are disabled.")
      return { captured: false, unavailable }
    }
    const unavailable: string[] = []
    for (const path of [...new Set(paths)]) 
{
      if (this._files.has(path)) continue
      const before = await this._adapter.read(path)
      if (before === undefined) throw new Error(`Cannot safely checkpoint ${path}; refusing the workspace change.`)
      const bytes = before === null ? 0 : Buffer.byteLength(before, "utf8")
      if (bytes > this._maxFileBytes) 
{
        const reason = `Safe edit checkpoint unavailable for ${path}: file exceeds the checkpoint size limit.`
        this._unavailable.set(path, reason)
        unavailable.push(reason)
        continue
      }
      while (this._files.size >= this._maxFiles || this._bytes + bytes > this._maxBytes) 
{
        const reclaimed = this._files.keys().next().value as string | undefined
        if (reclaimed === undefined) break
        this.reclaim(reclaimed)
      }
      if (this._bytes + bytes > this._maxBytes) 
{
        const reason = `Safe edit checkpoint unavailable for ${path}: storage capacity cannot fit the file.`
        this._unavailable.set(path, reason)
        unavailable.push(reason)
        continue
      }
      this._bytes += bytes
      this._files.set(path, { path, before, expectedHash: checkpointHash(before) })
      this._unavailable.delete(path)
    }
    try 
{
      await this.persistSafely()
    }
 catch (error) 
{
      const reason = `Safe edit checkpoint persistence unavailable: ${error instanceof Error ? error.message : String(error)}`
      for (const path of [...new Set(paths)]) 
{
        if (this._files.has(path)) this.reclaim(path)
        this._unavailable.set(path, reason)
        unavailable.push(reason)
      }
    }
    return { captured: unavailable.length === 0, unavailable }
  }

  async commit(paths: string[]): Promise<void> 
{
    for (const path of [...new Set(paths)]) 
{
      const checkpoint = this._files.get(path)
      if (!checkpoint) continue
      const current = await this._adapter.read(path)
      if (current === undefined) continue
      const previousBytes = checkpoint.before === null ? 0 : Buffer.byteLength(checkpoint.before, "utf8")
      const currentBytes = current === null ? 0 : Buffer.byteLength(current, "utf8")
      if (currentBytes > this._maxFileBytes) 
{
        await this.release([path])
        const reason = `Safe edit checkpoint unavailable for ${path}: file exceeds the checkpoint size limit.`
        this._unavailable.set(path, reason)
        continue
      }
      const nextBytes = this._bytes - previousBytes + currentBytes
      if (nextBytes > this._maxBytes) 
{
        while (this._bytes - previousBytes + currentBytes > this._maxBytes) 
{
          const reclaimable = [...this._files.keys()].find(candidate => candidate !== path)
          if (reclaimable === undefined) break
          this.reclaim(reclaimable)
        }
      }
      if (this._bytes - previousBytes + currentBytes > this._maxBytes) 
{
        await this.release([path])
        const reason = `Safe edit checkpoint unavailable for ${path}: storage capacity cannot fit the file.`
        this._unavailable.set(path, reason)
        continue
      }
      this._bytes = nextBytes
      checkpoint.before = current
      checkpoint.expectedHash = checkpointHash(current)
    }
    await this.persist()
  }

  async markChanged(paths: string[]): Promise<void> 
{
    for (const path of [...new Set(paths)]) 
{
      const checkpoint = this._files.get(path)
      if (!checkpoint) continue
      const current = await this._adapter.read(path)
      if (current !== undefined) checkpoint.expectedHash = checkpointHash(current)
    }
    await this.persist()
  }

  async rollback(paths?: string[]): Promise<{ restored: boolean; contentVerified: boolean; reason?: string; expectedHash?: string; observedHash?: string }> 
{
    const scope = paths ? new Set(paths) : undefined
    const files = [...this._files.values()].filter((file) => !scope || scope.has(file.path))
    if (!files.length) return { restored: false, contentVerified: false, reason: "No safe file checkpoint is available." }
    for (const file of files) 
{
      if (file.expectedHash === undefined) return { restored: false, contentVerified: false, reason: `The current version of ${file.path} was not recorded after the agent operation.` }
      const current = await this._adapter.read(file.path)
      if (current === undefined || checkpointHash(current) !== file.expectedHash) 
{
        const observedHash = current === undefined ? "missing" : checkpointHash(current)
        return {
          restored: false,
          contentVerified: false,
          reason: `${file.path} changed after the agent operation; rollback would overwrite a concurrent edit. Expected content hash ${file.expectedHash}; observed ${observedHash}.`,
          expectedHash: file.expectedHash,
          observedHash
        }
      }
    }
    if (!(await this._adapter.restore(files))) 
{
      const expectedHash = checkpointHash(files[0].before)
      const observedHash = await this._adapter.read(files[0].path)
      return {
        restored: false,
        contentVerified: false,
        reason: "The editor refused to restore the safe checkpoint.",
        expectedHash,
        observedHash: observedHash === undefined ? "missing" : checkpointHash(observedHash)
      }
    }
    for (const file of files) 
{
      const restored = await this._adapter.read(file.path)
      const expectedHash = checkpointHash(file.before)
      const observedHash = restored === undefined ? "missing" : checkpointHash(restored)
      if (restored !== file.before) return {
        restored: false,
        contentVerified: false,
        reason: `Checkpoint verification failed for ${file.path}. Expected content hash ${expectedHash}; observed ${observedHash}.`,
        expectedHash,
        observedHash
      }
    }
    for (const file of files) 
{
      this._files.delete(file.path)
      this._bytes -= file.before === null ? 0 : Buffer.byteLength(file.before, "utf8")
    }
    if (this._files.size) await this.persist()
    else 
{
      await this._adapter.clear()
      this._bytes = 0
    }
    return { restored: true, contentVerified: true }
  }

  async clear(): Promise<void> 
{
    await this._adapter.clear()
    this._files.clear()
    this._bytes = 0
    this._unavailable.clear()
  }

  /** Reclaim checkpoints no longer needed after Keep or Keep All. */
  async release(paths?: string[]): Promise<void> 
{
    const scope = paths ? new Set(paths) : undefined
    for (const file of [...this._files.values()].filter(file => !scope || scope.has(file.path))) 
{
      this._files.delete(file.path)
      this._bytes -= file.before === null ? 0 : Buffer.byteLength(file.before, "utf8")
      if (this._bytes < 0) this._bytes = 0
    }
    if (scope) for (const path of scope) this._unavailable.delete(path)
    else this._unavailable.clear()
    if (this._files.size) await this.persist()
    else await this._adapter.clear()
  }

  checkpointAvailable(path: string): boolean 
{
    return this._files.has(path)
  }

  unavailableReason(path: string): string | undefined 
{
    return this._unavailable.get(path)
  }

  unavailableReasons(): ReadonlyMap<string, string> 
{
    return new Map(this._unavailable)
  }

  private async persistSafely(): Promise<void> 
{
    await this.persist()
  }

  private reclaim(path: string): void 
{
    const file = this._files.get(path)
    if (!file) return
    this._files.delete(path)
    this._bytes -= file.before === null ? 0 : Buffer.byteLength(file.before, "utf8")
    if (this._bytes < 0) this._bytes = 0
  }

  private persist(): Promise<void> 
{
    return this._adapter.persist([...this._files.values()].map((file) => ({ ...file })))
  }
}

export interface SignificantEditRecoveryInput {
  file: string
  introducedErrors: number
  diagnosticsObserved: boolean
  diagnosticCheckAvailable: boolean
  /** Set only by an explicit non-diagnostic recovery trigger. Diagnostics alone never request a rollback. */
  rollbackRequested?: boolean
  baseline?: string[]
  diagnosticFailure?: DiagnosticObservation
  checkpoints?: SafeEditCheckpoints
  /** When set, only this file's checkpoint is restored; other files keep their verified edits. */
  checkpointPath?: string
  monitor?: DiagnosticRegressionMonitor
  errorSpikeThreshold?: number
  observeRestoredDiagnostics?(): Promise<DiagnosticObservation | { errors: string[]; version?: number }>
  blockMutations?(files: string[], reconcileOnFreshBaseline: boolean): void
  clearMutations?(files: string[]): void
}

export interface SignificantEditRecoveryResult {
  catastrophic: true
  restored: boolean
  fileVerified: boolean
  diagnosticsVerified: boolean
  diagnosticsStatus: DiagnosticVerificationStatus
  reason: string
  diagnosticEvidence: string
}

export const recoverSignificantEdit = async (input: SignificantEditRecoveryInput): Promise<SignificantEditRecoveryResult | undefined> => 
{
  if (!input.rollbackRequested) return undefined
  let rollback: { restored: boolean; contentVerified: boolean; reason?: string }
  try 
{
    rollback = input.checkpoints
      ? await input.checkpoints.rollback(input.checkpointPath ? [input.checkpointPath] : undefined)
      : { restored: false, contentVerified: false, reason: "No safe checkpoint service is available." }
  }
 catch (error) 
{
    rollback = { restored: false, contentVerified: false, reason: "Rollback failed: " + (error instanceof Error ? error.message : String(error)) }
  }
  let verification = input.diagnosticFailure
    ? verifyDiagnosticBaseline(input.baseline ?? [], input.diagnosticFailure)
    : verifyDiagnosticBaseline(input.baseline ?? [], {
        status: "unavailable",
        errors: [],
        reason: input.diagnosticCheckAvailable
          ? "Rollback diagnostics were not observed."
          : "A stable pre-edit diagnostic baseline was unavailable."
      })
  if (rollback.restored && input.baseline && input.diagnosticCheckAvailable && input.observeRestoredDiagnostics) 
{
    try 
{
      verification = verifyDiagnosticBaseline(input.baseline, await input.observeRestoredDiagnostics())
    }
 catch (error) 
{
      verification = verifyDiagnosticBaseline(input.baseline, {
        status: "unavailable",
        errors: [],
        reason: "Rollback diagnostic observation failed: " + (error instanceof Error ? error.message : String(error))
      })
    }
  }
  const fileVerified = rollback.contentVerified
  if (!fileVerified) 
{
    input.blockMutations?.([input.checkpointPath ?? input.file], false)
  }
 else 
{
    // Restored content is authoritative. A language-server diagnostic snapshot
    // may be stale or asynchronous and is not file-integrity evidence.
    input.clearMutations?.([input.checkpointPath ?? input.file])
  }
  const reason = !fileVerified
    ? "Could not safely restore file contents: " + rollback.reason
    : "Restored and verified the authoritative safe checkpoint by content hash." +
      (verification.verified
        ? " Diagnostics match the pre-edit baseline."
        : " Diagnostic verification " + verification.status + " is not file-integrity evidence: " + verification.reason)
  return {
    catastrophic: true,
    restored: rollback.restored,
    fileVerified,
    diagnosticsVerified: verification.verified,
    diagnosticsStatus: verification.status,
    reason,
    diagnosticEvidence: verification.evidence
  }
}
export class DiagnosticRegressionMonitor 
{
  private readonly _totals = new Map<string, { errors: number; edits: number }>()
  private readonly _transactionEdits = 8

  constructor(
    readonly errorSpikeThreshold = 20,
    readonly cumulativeErrorThreshold = 40
  ) 
{}

  reset(file: string): void 
{
    this._totals.delete(file)
  }

  record(file: string, introducedErrors: number): boolean 
{
    if (introducedErrors <= 0) 
{
      this._totals.delete(file)
      return false
    }
    if (introducedErrors >= this.errorSpikeThreshold) return true
    const previous = this._totals.get(file)
    const transaction = !previous || previous.edits >= this._transactionEdits
      ? { errors: introducedErrors, edits: 1 }
      : { errors: previous.errors + introducedErrors, edits: previous.edits + 1 }
    this._totals.set(file, transaction)
    return introducedErrors >= 8 && transaction.errors >= this.cumulativeErrorThreshold
  }
}
