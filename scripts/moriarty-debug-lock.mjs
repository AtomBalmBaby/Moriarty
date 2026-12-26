import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import process from "node:process"
import { spawnSync } from "node:child_process"

export const MORIARTY_DEBUG_LOCK_FILENAME = "moriarty_debug.pid"

export const sharedLockPath = () =>
  path.join(os.tmpdir(), MORIARTY_DEBUG_LOCK_FILENAME)

const readLock = (file) => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"))
    return value && typeof value === "object" ? value : undefined
  } catch {
    return undefined
  }
}

export const processIdentity = (pid = process.pid) => {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
      const closeParen = stat.lastIndexOf(")")
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/)
      const startTicks = fields[19]
      if (startTicks) return `linux:${startTicks}`
    } catch {}
  }
  if (process.platform === "darwin") {
    try {
      const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" })
      const start = result.stdout?.trim()
      if (start) return `darwin:${start}`
    } catch {}
  }
  if (process.platform === "win32") {
    try {
      const result = spawnSync("powershell.exe", [
        "-NoProfile", "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}")?.CreationDate.ToString("O")`
      ], { encoding: "utf8" })
      const start = result.stdout?.trim()
      if (start) return `win32:${start}`
    } catch {}
  }
  return undefined
}

export const isActiveLockOwner = (lock) => {
  if (!lock || !Number.isInteger(lock.pid) || lock.pid < 1) return false
  try {
    process.kill(lock.pid, 0)
  } catch (error) {
    if (error?.code === "EPERM") return true
    return false
  }
  if (typeof lock.processIdentity === "string") {
    const current = processIdentity(lock.pid)
    return current === undefined ? true : current === lock.processIdentity
  }
  return true
}

const projectName = (repositoryRoot) =>
  path.basename(repositoryRoot) || "moriarty"

export class MoriartyDebugLock {
  constructor({ repositoryRoot, operation, lockPath }) {
    this.file = lockPath ?? sharedLockPath()
    this.repositoryRoot = repositoryRoot
    this.operation = operation
    this.ownerToken = `${process.pid}:${processIdentity() ?? "unknown"}:${Date.now()}:${Math.random().toString(16).slice(2)}`
    this.held = false
  }

  acquire() {
    if (this.held) return { ok: true, lock: this.heldLock }
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const claim = {
      schemaVersion: 1,
      pid: process.pid,
      processIdentity: processIdentity() ?? null,
      ownerToken: this.ownerToken,
      projectName: projectName(this.repositoryRoot),
      worktree: this.repositoryRoot,
      operation: this.operation,
      startedAt: new Date().toISOString()
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const handle = fs.openSync(this.file, "wx", 0o600)
        try {
          fs.writeFileSync(handle, JSON.stringify(claim, null, 2))
        } finally {
          fs.closeSync(handle)
        }
        this.held = true
        this.heldLock = claim
        return { ok: true, lock: claim }
      } catch (error) {
        if (error?.code !== "EEXIST") {
          return { ok: false, error: `Could not acquire Moriarty debug lock: ${error?.message ?? error}` }
        }
        const existing = readLock(this.file)
        if (existing && isActiveLockOwner(existing) && existing.pid !== process.pid) {
          return {
            ok: false,
            locked: true,
            lock: existing,
            message: `Moriarty debug operation already active: PID ${existing.pid}, ${existing.projectName ?? "unknown project"}, operation "${existing.operation ?? "unknown operation"}" must complete before another test or debug harness starts.`
          }
        }
        if (existing?.pid === process.pid) {
          if (existing.ownerToken === this.ownerToken || existing.processIdentity === processIdentity()) {
            this.held = true
            this.heldLock = existing
            return { ok: true, lock: existing }
          }
        }
        try {
          fs.unlinkSync(this.file)
        } catch (unlinkError) {
          if (unlinkError?.code !== "ENOENT") {
            return { ok: false, error: `Could not safely recover the Moriarty debug lock: ${unlinkError?.message ?? unlinkError}` }
          }
        }
      }
    }
    return { ok: false, error: "Could not acquire the Moriarty debug lock atomically; retry outside the active operation." }
  }

  release() {
    if (!this.held) return true
    try {
      const existing = readLock(this.file)
      if (
        existing?.pid === process.pid &&
        existing.ownerToken === this.ownerToken &&
        existing.processIdentity === processIdentity()
      ) {
        fs.unlinkSync(this.file)
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return false
    }
    this.held = false
    this.heldLock = undefined
    return true
  }
}
