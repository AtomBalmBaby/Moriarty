import { ChildProcess,spawn } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

import type {
  ExecutionId,
  SessionId
} from "../../common/managed-command-contract"

import { buildBashDispatch, decodeShellArgument, encodeShellArgument, type TransportCompletion,type TransportDispatchRequest } from "./transport-protocol"

export interface ChildProcessTransport {
  readonly pid: number
  dispatch(request: TransportDispatchRequest): Promise<TransportCompletion>
  cancelActive(reason: "cancel" | "timeout"): Promise<TransportCompletion>
  reset(): Promise<void>
  close(): Promise<void>
}

interface PendingDispatch {
  executionId: ExecutionId
  nonce: string
  request: TransportDispatchRequest
  resolve: (completion: TransportCompletion) => void
  settled: boolean
  timeout: NodeJS.Timeout
  hostTerminationReason?: "cancel" | "timeout"
  completion?: TransportCompletion
}

export class LinuxPersistentShellTransport implements ChildProcessTransport {
  readonly pid: number
  private readonly child: ChildProcess
  private readonly controlBuffer: string[] = []
  private readonly control: NodeJS.ReadableStream
  private pending?: PendingDispatch
  private closed = false
  private cwdState = ""
  private exportsState = ""

  constructor(
    private readonly sessionId: SessionId,
    cwd: string,
    env: Readonly<Record<string, string>> | undefined,
    shell = process.env.SHELL || "/bin/bash"
  ) {
    if (process.platform !== "linux") throw new Error("Managed persistent shell transport supports Linux only")
    const resolvedShell = fs.existsSync(shell) ? shell : "/bin/bash"
    this.child = spawn(resolvedShell, ["--noprofile", "--norc", "-s"], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true
    })
    this.pid = this.child.pid ?? 0
    this.control = this.child.stdio[3] as NodeJS.ReadableStream
    this.control.on("data", chunk => this.onControl(chunk))
    this.child.on("exit", () => this.onShellExit())
  }

  private onShellExit(): void {
    this.closed = true
    if (this.pending && !this.pending.settled) {
      this.pending.settled = true
      clearTimeout(this.pending.timeout)
      const request = this.pending.request
      this.pending.resolve(this.readLostCompletion(request))
      this.pending = undefined
    }
  }

  private onControl(chunk: Buffer): void {
    const text = chunk.toString("utf8")
    const combined = this.controlBuffer.length ? this.controlBuffer.pop()! + text : text
    const lines = combined.split(/\r?\n/)
    if (combined.endsWith("\n")) this.controlBuffer.length = 0
    else this.controlBuffer.push(lines.pop() ?? "")
    for (const line of lines) this.parseControlLine(line)
  }

  private parseControlLine(line: string): void {
    if (!line.startsWith("MI1 ")) return
    const pending = this.pending
    if (!pending) return
    const fields = line.trim().split(/\s+/)
    if (fields[2] !== pending.nonce) return
    if (fields[1] === "READY") {
      if (!pending.completion) return
      clearTimeout(pending.timeout)
      pending.settled = true
      const completion = pending.completion
      const readyCompletion: TransportCompletion = {
        ...completion,
        stdoutSnapshot: fs.existsSync(completion.stdoutFile) ? new Uint8Array(fs.readFileSync(completion.stdoutFile)) : undefined,
        stderrSnapshot: fs.existsSync(completion.stderrFile) ? new Uint8Array(fs.readFileSync(completion.stderrFile)) : undefined
      }
      setImmediate(() => pending.resolve(readyCompletion))
      this.pending = undefined
      return
    }
    if (fields[1] !== "DONE") return
    const status = Number(fields[3])
    const cwd = decodeShellArgument(fields[4] ?? "")
    const exports = decodeShellArgument(fields[5] ?? "")
    this.cwdState = cwd
    this.exportsState = exports
    if (this.child.stdin) {
      const cwdRestore = `builtin cd -- "$(printf %s ${encodeShellArgument(cwd)} | base64 --decode)" >/dev/null 2>&1`
      const exportsRestore = `eval "$(printf %s ${encodeShellArgument(exports)} | base64 --decode)"`
      this.child.stdin.write(`${cwdRestore}; ${exportsRestore}; printf 'MI1 READY ${pending.nonce}\\n' >&3\n`)
    }
    const capturedComplete = fields[6] === "partial" ? "partial" : "complete"
    const request = pending.request
    const stdoutBytes = this.safeFileSize(request.stdoutFile)
    const stderrBytes = this.safeFileSize(request.stderrFile)
    clearTimeout(pending.timeout)
    if (pending.hostTerminationReason) {
      pending.settled = true
      pending.resolve({
        terminationReason: pending.hostTerminationReason,
        cwd: request.cwd,
        exportedShellState: exports,
        capturedComplete: "partial",
        stdoutFile: request.stdoutFile,
        stderrFile: request.stderrFile,
        stdoutBytes: this.safeFileSize(request.stdoutFile),
        stderrBytes: this.safeFileSize(request.stderrFile)
      })
      this.pending = undefined
      return
    }
    pending.completion = {
      exitCode: Number.isInteger(status) ? status : undefined,
      terminationReason: status === 0 ? "exit" : "exit",
      cwd: cwd || request.cwd,
      exportedShellState: exports,
      capturedComplete,
      stdoutFile: request.stdoutFile,
      stderrFile: request.stderrFile,
      stdoutBytes,
      stderrBytes,
      stdoutSnapshot: fs.existsSync(request.stdoutFile) ? new Uint8Array(fs.readFileSync(request.stdoutFile)) : undefined,
      stderrSnapshot: fs.existsSync(request.stderrFile) ? new Uint8Array(fs.readFileSync(request.stderrFile)) : undefined
    }
  }

  dispatch(request: TransportDispatchRequest): Promise<TransportCompletion> {
    if (this.closed) return Promise.resolve(this.readLostCompletion(request))
    if (this.pending) return Promise.reject(new Error(`Session ${this.sessionId} already has an active execution`))
    fs.mkdirSync(path.dirname(request.stdoutFile), { recursive: true })
    fs.writeFileSync(request.stdoutFile, "")
    fs.writeFileSync(request.stderrFile, "")
    const nonce = encodeShellArgument(`${request.executionId}:${Date.now()}:${Math.random()}`)
    return new Promise(resolve => {
      const pending: PendingDispatch = {
        executionId: request.executionId,
        nonce,
        request,
        resolve,
        settled: false,
        timeout: setTimeout(() => this.onTimeout(pending), request.timeoutMs)
      }
      this.pending = pending
      const command = encodeShellArgument(request.command)
      const stdout = encodeShellArgument(request.stdoutFile)
      const stderr = encodeShellArgument(request.stderrFile)
      const isolated = /(?:^|[;&|]\s*)(?:exit(?:\s|$)|exec(?:\s|$))/m.test(request.command)
      const shellLine = buildBashDispatch(command, stdout, stderr, nonce, isolated)
      const stdin = this.child.stdin
      if (!stdin) {
        pending.settled = true
        resolve(this.readLostCompletion(request))
        return
      }
      stdin.write(`${shellLine}\n`)
    })
  }

  private onTimeout(pending: PendingDispatch): void {
    if (pending.settled) return
    pending.hostTerminationReason = "timeout"
    void this.cancelActive("timeout")
  }

  async cancelActive(reason: "cancel" | "timeout"): Promise<TransportCompletion> {
    if (!this.pending) throw new Error("No active execution")
    const pending = this.pending
    pending.hostTerminationReason = reason
    clearTimeout(pending.timeout)
    if (!pending.settled) {
      pending.settled = true
      const immediate: TransportCompletion = {
        terminationReason: reason,
        cwd: pending.request.cwd,
        exportedShellState: "",
        capturedComplete: "partial",
        stdoutFile: pending.request.stdoutFile,
        stderrFile: pending.request.stderrFile,
        stdoutBytes: this.safeFileSize(pending.request.stdoutFile),
        stderrBytes: this.safeFileSize(pending.request.stderrFile)
      }
      pending.resolve(immediate)
      this.pending = undefined
    }
    await this.killOwnedDescendants()
    return {
      terminationReason: reason,
      cwd: pending.request.cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: pending.request.stdoutFile,
      stderrFile: pending.request.stderrFile,
      stdoutBytes: this.safeFileSize(pending.request.stdoutFile),
      stderrBytes: this.safeFileSize(pending.request.stderrFile)
    }
  }

  private async killOwnedDescendants(): Promise<void> {
    if (!this.pid) return
    const descendants = this.descendantPids(this.pid)
    descendants.sort((a, b) => b - a)
    for (const pid of descendants) {
      try { process.kill(pid, "SIGTERM") } catch { /* already exited */ }
    }
    await new Promise(resolve => setTimeout(resolve, 30))
    for (const pid of descendants) {
      try { process.kill(pid, "SIGKILL") } catch { /* already exited */ }
    }
  }

  private descendantPids(rootPid: number): number[] {
    const result: number[] = []
    const proc = "/proc"
    if (!fs.existsSync(proc)) return result
    const ppidByPid = new Map<number, number>()
    for (const name of fs.readdirSync(proc)) {
      if (!/^\d+$/.test(name)) continue
      try {
        const stat = fs.readFileSync(path.join(proc, name, "stat"), "utf8")
        const close = stat.lastIndexOf(")")
        if (close < 0) continue
        const fields = stat.slice(close + 2).trim().split(/\s+/)
        ppidByPid.set(Number(name), Number(fields[1]))
      } catch { /* process exited */ }
    }
    const queue = [rootPid]
    while (queue.length) {
      const parent = queue.shift()!
      for (const [pid, ppid] of ppidByPid) {
        if (ppid === parent) {
          result.push(pid)
          queue.push(pid)
        }
      }
    }
    return result
  }

  private safeFileSize(file: string): number {
    try { return fs.statSync(file).size } catch { return 0 }
  }

  private readLostCompletion(request: TransportDispatchRequest): TransportCompletion {
    return {
      terminationReason: "lost",
      cwd: request.cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: request.stdoutFile,
      stderrFile: request.stderrFile,
      stdoutBytes: this.safeFileSize(request.stdoutFile),
      stderrBytes: this.safeFileSize(request.stderrFile)
    }
  }

  async reset(): Promise<void> {
    await this.close()
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.pending && !this.pending.settled) {
      clearTimeout(this.pending.timeout)
      const pending = this.pending
      pending.settled = true
      pending.resolve(this.readLostCompletion(pending.request))
      this.pending = undefined
    }
    await this.killOwnedDescendants()
    try { process.kill(this.pid, "SIGKILL") } catch { /* already exited */ }
  }

  isClosed(): boolean {
    return this.closed
  }
}
