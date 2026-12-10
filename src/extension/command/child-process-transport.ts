import { ChildProcess,spawn,spawnSync } from "node:child_process"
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
  close(): Promise<"verified" | "unresolved">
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
  stdoutOffset: number
  stderrOffset: number
  watchStarted: boolean
  stdoutFifo: string
  stderrFifo: string
  captureHelpers: ChildProcess[]
  cleanupState: "verified" | "unresolved"
  settlementPromise?: Promise<TransportCompletion>
  reuseBoundaryPromise: Promise<boolean>
  resolveReuseBoundary: (established: boolean) => void
  reuseEstablished: boolean
  readyReceived: boolean
}

type ProcessIdentityObservation =
  | { kind: "absent" }
  | { kind: "present"; state: string; startTicks: number }
  | { kind: "inaccessible"; errorCode: string }
  | { kind: "malformed" }

type ProcessVerificationOutcome =
  | "verified"
  | "unresolved"
  | "deadline"
  | "inaccessible"
  | "malformed"
  | "pid_reused"

function requireMkfifo(fifo: string): void 
{
  const result = spawnSync("mkfifo", [fifo], { stdio: "ignore" })
  if (result.status !== 0) throw new Error(`Unable to create capture FIFO ${fifo}`)
}

function spawnCaptureHelper(fifo: string, outputFile: string, truncatedFile: string, maxBytes: number): ChildProcess 
{
  const script = [
    "const fs=require(\"node:fs\")",
    "const fifo=process.argv[1]",
    "const output=process.argv[2]",
    "const truncated=process.argv[3]",
    "const max=Number(process.argv[4])",
    "const fd=fs.openSync(fifo,\"r\")",
    "const buf=Buffer.alloc(65536)",
    "let total=0",
    "while(true){const n=fs.readSync(fd,buf,0,buf.length,null); if(n===0)break; const remaining=max-total; if(remaining>0){const length=Math.min(n,remaining);fs.appendFileSync(output,buf.subarray(0,length));total+=length;if(n>length){try{fs.writeFileSync(truncated,\"1\")}catch{}}}else{try{fs.writeFileSync(truncated,\"1\")}catch{}}}",
    "fs.closeSync(fd)"
  ].join(";")
  return spawn(process.execPath, ["-e", script, fifo, outputFile, truncatedFile, String(maxBytes)], {
    stdio: "ignore"
  })
}

export class LinuxPersistentShellTransport implements ChildProcessTransport 
{
  readonly pid: number
  private readonly child: ChildProcess
  private readonly controlBuffer: string[] = []
  private readonly control: NodeJS.ReadableStream
  private pending?: PendingDispatch
  private closed = false
  private cwdState = ""
  private exportsState = ""
  private readonly ownedProcessStartTicks = new Map<number, number>()
  private lastCleanupOutcome: "verified" | "unresolved" = "unresolved"
  private closePromise?: Promise<"verified" | "unresolved">
  private closeInProgress = false
  private readonly unresolvedDescendantPids = new Set<number>()
  private readonly unresolvedCaptureHelpers = new Set<ChildProcess>()
  private readonly captureFifoPaths = new Set<string>()

  constructor(
    private readonly sessionId: SessionId,
    cwd: string,
    env: Readonly<Record<string, string>> | undefined,
    shell = process.env.SHELL || "/bin/bash"
  ) 
{
    if (process.platform !== "linux") throw new Error("Managed persistent shell transport supports Linux only")
    const resolvedShell = fs.existsSync(shell) ? shell : "/bin/bash"
    this.child = spawn(resolvedShell, ["--noprofile", "--norc", "-s"], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      detached: true
    })
    this.pid = this.child.pid ?? 0
    const rootObservation = this.observeProcessIdentity(this.pid)
    if (rootObservation.kind === "present") 
{
      this.ownedProcessStartTicks.set(this.pid, rootObservation.startTicks)
    }
    this.child.stdin?.on("error", error => 
{
      if ((error as NodeJS.ErrnoException).code === "EPIPE") this.onShellExit(undefined, null)
    })
    this.control = this.child.stdio[3] as NodeJS.ReadableStream
    this.control.on("data", chunk => this.onControl(chunk))
    this.child.on("exit", (code, signal) => this.onShellExit(code, signal))
  }

  private onShellExit(code?: number | null, signal?: NodeJS.Signals | null): void 
{
    this.closed = true
    if (this.pending && !this.pending.settled) 
{
      const pending = this.pending
      clearTimeout(pending.timeout)
      pending.cleanupState = "unresolved"
      pending.resolveReuseBoundary(false)
      const completion: TransportCompletion = {
        exitCode: code ?? undefined,
        signal: signal ?? undefined,
        terminationReason: signal ? "signal" : code === undefined || code === null ? "lost" : "lost",
        cwd: pending.request.cwd,
        exportedShellState: "",
        capturedComplete: "partial",
        stdoutFile: pending.request.stdoutFile,
        stderrFile: pending.request.stderrFile,
        stdoutBytes: this.safeFileSize(pending.request.stdoutFile),
        stderrBytes: this.safeFileSize(pending.request.stderrFile),
        reuseEstablished: false
      }
      void (pending.settlementPromise
        ? pending.settlementPromise
        : this.authoritativeSettle(pending, completion))
    }
  }

  private onControl(chunk: Buffer): void 
{
    const text = chunk.toString("utf8")
    const combined = this.controlBuffer.length ? this.controlBuffer.pop()! + text : text
    const lines = combined.split(/\r?\n/)
    if (combined.endsWith("\n")) this.controlBuffer.length = 0
    else this.controlBuffer.push(lines.pop() ?? "")
    for (const line of lines) this.parseControlLine(line)
  }

  private parseControlLine(line: string): void 
{
    if (!line.startsWith("MI1 ")) return
    const pending = this.pending
    if (!pending) return
    const fields = line.trim().split(/\s+/)
    if (fields[2] !== pending.nonce) return
    if (fields[1] === "READY") 
{
      pending.readyReceived = true
      this.establishReuseBoundary(pending)
      if (!pending.completion) return
      clearTimeout(pending.timeout)
      const completion = pending.completion
      if (pending.hostTerminationReason) 
{
        void this.cancelActive(pending.hostTerminationReason)
        return
      }
      void this.authoritativeSettle(pending, completion)
      return
    }
    if (fields[1] !== "DONE") return
    const status = Number(fields[3])
    const cwd = decodeShellArgument(fields[4] ?? "")
    const exports = decodeShellArgument(fields[5] ?? "")
    this.cwdState = cwd
    this.exportsState = exports
    if (this.child.stdin) 
{
      const cwdRestore = `builtin cd -- "$(printf %s ${encodeShellArgument(cwd)} | base64 --decode)" >/dev/null 2>&1`
      const exportsRestore = `eval "$(printf %s ${encodeShellArgument(exports)} | base64 --decode)"`
      this.child.stdin.write(`${cwdRestore}; ${exportsRestore}; printf 'MI1 READY ${pending.nonce}\\n' >&3\n`)
    }
    const capturedComplete = fields[6] === "partial" ? "partial" : "complete"
    const request = pending.request
    const stdoutBytes = this.safeFileSize(request.stdoutFile)
    const stderrBytes = this.safeFileSize(request.stderrFile)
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
      reuseEstablished: true
    }
    this.establishReuseBoundary(pending)
    if (pending.hostTerminationReason) 
{
      void this.cancelActive(pending.hostTerminationReason)
    }
  }

  private establishReuseBoundary(pending: PendingDispatch): void 
{
    if (!pending.readyReceived || !pending.completion) return
    pending.reuseEstablished = true
    pending.resolveReuseBoundary(true)
  }

  private drainPendingOutput(pending: PendingDispatch): void 
{
    for (const stream of ["stdout", "stderr"] as const) 
{
      const file = stream === "stdout" ? pending.request.stdoutFile : pending.request.stderrFile
      let offset = stream === "stdout" ? pending.stdoutOffset : pending.stderrOffset
      try 
{
        const fd = fs.openSync(file, "r")
        const stat = fs.fstatSync(fd)
        const remaining = pending.request.maxBytes - offset
        if (remaining > 0 && stat.size > offset) 
{
          const length = Math.min(stat.size - offset, remaining)
          const bytes = Buffer.alloc(length)
          fs.readSync(fd, bytes, 0, length, offset)
          pending.request.onOutput?.(stream, bytes)
          offset += length
          if (stream === "stdout") pending.stdoutOffset = offset
          else pending.stderrOffset = offset
        }
        fs.closeSync(fd)
      }
 catch 
{
        // Output file may already be unavailable.
      }
    }
  }

  private startOutputWatcher(pending: PendingDispatch): void 
{
    const pump = () => 
{
      if (pending.settled) return
      for (const stream of ["stdout", "stderr"] as const) 
{
        const file = stream === "stdout" ? pending.request.stdoutFile : pending.request.stderrFile
        let offset = stream === "stdout" ? pending.stdoutOffset : pending.stderrOffset
        try 
{
          const fd = fs.openSync(file, "r")
          const stat = fs.fstatSync(fd)
          if (stat.size > offset) 
{
            const remaining = pending.request.maxBytes - offset
            if (remaining > 0) 
{
              const length = Math.min(stat.size - offset, remaining)
              const bytes = Buffer.alloc(length)
              fs.readSync(fd, bytes, 0, length, offset)
              pending.request.onOutput?.(stream, bytes)
              offset += length
              if (stream === "stdout") pending.stdoutOffset = offset
              else pending.stderrOffset = offset
            }
          }
          fs.closeSync(fd)
        }
 catch 
{
          // File may not exist between dispatch and shell redirection setup.
        }
      }
      setTimeout(pump, 10)
    }
    pump()
  }

  dispatch(request: TransportDispatchRequest): Promise<TransportCompletion> 
{
    if (this.closed) return Promise.resolve(this.readLostCompletion(request))
    if (this.pending) return Promise.reject(new Error(`Session ${this.sessionId} already has an active execution`))
    fs.mkdirSync(path.dirname(request.stdoutFile), { recursive: true })
    fs.writeFileSync(request.stdoutFile, "")
    fs.writeFileSync(request.stderrFile, "")
    for (const sidecar of [`${request.stdoutFile}.truncated`, `${request.stderrFile}.truncated`]) 
{
      try 
{
 fs.unlinkSync(sidecar) 
}
 catch 
{ /* sidecar may not exist */ }
    }
    const stdoutFifo = `${request.stdoutFile}.fifo`
    const stderrFifo = `${request.stderrFile}.fifo`
    for (const fifo of [stdoutFifo, stderrFifo]) 
{
      try 
{
 fs.unlinkSync(fifo) 
}
 catch 
{ /* FIFO may not exist */ }
      requireMkfifo(fifo)
      this.captureFifoPaths.add(fifo)
    }
    const nonce = encodeShellArgument(`${request.executionId}:${Date.now()}:${Math.random()}`)
    return new Promise(resolve => 
{
      let resolveReuseBoundary!: (established: boolean) => void
      const reuseBoundaryPromise = new Promise<boolean>(resolve => 
{
 resolveReuseBoundary = resolve 
})
      const pending: PendingDispatch = {
        executionId: request.executionId,
        nonce,
        request,
        resolve,
        settled: false,
        timeout: setTimeout(() => this.onTimeout(pending), request.timeoutMs),
        stdoutOffset: 0,
        stderrOffset: 0,
        watchStarted: true,
        stdoutFifo,
        stderrFifo,
        captureHelpers: [],
        cleanupState: "verified",
        reuseBoundaryPromise,
        resolveReuseBoundary,
        reuseEstablished: false,
        readyReceived: false
      }
      this.pending = pending
      pending.captureHelpers.push(
        spawnCaptureHelper(stdoutFifo, request.stdoutFile, `${request.stdoutFile}.truncated`, request.maxBytes),
        spawnCaptureHelper(stderrFifo, request.stderrFile, `${request.stderrFile}.truncated`, request.maxBytes)
      )
      this.startOutputWatcher(pending)
      const stdout = encodeShellArgument(stdoutFifo)
      const stderr = encodeShellArgument(stderrFifo)
      const replay = [
        this.cwdState ? `builtin cd -- "$(printf %s ${encodeShellArgument(this.cwdState)} | base64 --decode)" >/dev/null 2>&1` : "",
        this.exportsState ? `eval "$(printf %s ${encodeShellArgument(this.exportsState)} | base64 --decode)"` : ""
      ].filter(Boolean).join("; ")
      const replayCommand = replay ? `${replay}; ${request.command}` : request.command
      const replayEncoded = encodeShellArgument(replayCommand)
      const shellLine = buildBashDispatch(replayEncoded, stdout, stderr, nonce)
      const stdin = this.child.stdin
      if (!stdin) 
{
        pending.settled = true
        resolve(this.readLostCompletion(request))
        return
      }
      stdin.write(`${shellLine}\n`)
    })
  }

  private onTimeout(pending: PendingDispatch): void 
{
    if (pending.settled) return
    pending.hostTerminationReason = "timeout"
    void this.cancelActive("timeout")
  }

  private async authoritativeSettle(pending: PendingDispatch, completion: TransportCompletion): Promise<TransportCompletion> 
{
    return this.beginSettlement(pending, () => completion)
  }

  private beginSettlement(
    pending: PendingDispatch,
    completionProvider: () => TransportCompletion | Promise<TransportCompletion>
  ): Promise<TransportCompletion> 
{
    if (pending.settlementPromise) return pending.settlementPromise
    pending.settled = true
    const settlement = (async () => 
{
      let completion = await completionProvider()
      clearTimeout(pending.timeout)
      const helperVerified = await this.waitForCaptureHelpers(pending.captureHelpers, 500)
      if (!helperVerified) pending.cleanupState = "unresolved"
      this.drainPendingOutput(pending)
      if (completion.capturedComplete === "complete" && (!helperVerified || this.captureWriterPresent(pending))) 
{
        completion = { ...completion, capturedComplete: "partial" }
      }
      if (fs.existsSync(`${pending.request.stdoutFile}.truncated`) ||
          fs.existsSync(`${pending.request.stderrFile}.truncated`)) 
{
        completion = { ...completion, capturedComplete: "partial" }
      }
      const finalCompletion = {
        ...completion,
        stdoutBytes: this.safeFileSize(pending.request.stdoutFile),
        stderrBytes: this.safeFileSize(pending.request.stderrFile),
        stdoutTruncated: fs.existsSync(`${pending.request.stdoutFile}.truncated`),
        stderrTruncated: fs.existsSync(`${pending.request.stderrFile}.truncated`),
        cleanupState: pending.cleanupState,
        reuseEstablished: completion.reuseEstablished ?? pending.reuseEstablished
      }
      this.cleanupCaptureFifos([pending.stdoutFifo, pending.stderrFifo])
      pending.resolve(finalCompletion)
      this.pending = undefined
      return finalCompletion
    })()
    pending.settlementPromise = settlement
    return settlement
  }

  async cancelActive(reason: "cancel" | "timeout"): Promise<TransportCompletion> 
{
    if (!this.pending) throw new Error("No active execution")
    const pending = this.pending
    if (pending.settlementPromise) return pending.settlementPromise
    pending.hostTerminationReason = reason
    clearTimeout(pending.timeout)
    return this.beginSettlement(pending, async () => 
{
      pending.cleanupState = await this.killOwnedDescendants()
      const reuseEstablished = await this.waitForReuseBoundary(pending, 2000)
      if (!reuseEstablished) 
{
        this.closed = true
        if (this.canSignalOwnedProcess(this.pid)) 
{
          try 
{
 process.kill(this.pid, "SIGKILL") 
}
 catch 
{ /* already exited */ }
        }
        const rootOutcome = await this.waitForOwnedProcesses([this.pid], 500)
        if (rootOutcome !== "verified" && rootOutcome !== "pid_reused") 
{
          pending.cleanupState = "unresolved"
        }
      }
      return {
        terminationReason: reason,
        cwd: pending.request.cwd,
        exportedShellState: "",
        capturedComplete: "partial",
        stdoutFile: pending.request.stdoutFile,
        stderrFile: pending.request.stderrFile,
        stdoutBytes: this.safeFileSize(pending.request.stdoutFile),
        stderrBytes: this.safeFileSize(pending.request.stderrFile),
        reuseEstablished
      }
    })
  }

  private async waitForReuseBoundary(pending: PendingDispatch, timeoutMs: number): Promise<boolean> 
{
    if (pending.reuseEstablished && pending.completion) return true
    let timeout: NodeJS.Timeout | undefined
    const deadline = new Promise<boolean>(resolve => 
{
      timeout = setTimeout(() => resolve(false), timeoutMs)
    })
    try 
{
      const established = await Promise.race([pending.reuseBoundaryPromise, deadline])
      if (established) pending.reuseEstablished = true
      return established
    }
 finally 
{
      if (timeout) clearTimeout(timeout)
    }
  }

  private observeProcessIdentity(pid: number): ProcessIdentityObservation 
{
    try 
{
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8")
      const close = stat.lastIndexOf(")")
      if (close < 0) return { kind: "malformed" }
      const fields = stat.slice(close + 2).trim().split(/\s+/)
      if (fields.length < 20) return { kind: "malformed" }
      const startTicks = Number(fields[19])
      if (!Number.isFinite(startTicks)) return { kind: "malformed" }
      return { kind: "present", state: fields[0], startTicks }
    }
 catch (error) 
{
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return { kind: "absent" }
      return { kind: "inaccessible", errorCode: code ?? "UNKNOWN" }
    }
  }

  private verifyOwnedProcesses(pids: readonly number[]): ProcessVerificationOutcome 
{
    let running = false
    let inaccessible = false
    let malformed = false
    let reused = false
    for (const pid of pids) 
{
      const expected = this.ownedProcessStartTicks.get(pid)
      const observation = this.observeProcessIdentity(pid)
      if (observation.kind === "absent") continue
      if (observation.kind === "inaccessible") 
{
 inaccessible = true; continue 
}
      if (observation.kind === "malformed") 
{
 malformed = true; continue 
}
      if (observation.state === "Z") continue
      if (expected !== undefined && observation.startTicks !== expected) 
{
 reused = true; continue 
}
      running = true
    }
    if (inaccessible) return "inaccessible"
    if (malformed) return "malformed"
    if (running) return "unresolved"
    if (reused) return "pid_reused"
    return "verified"
  }

  private async waitForOwnedProcesses(pids: readonly number[], timeoutMs: number): Promise<ProcessVerificationOutcome> 
{
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) 
{
      const outcome = this.verifyOwnedProcesses(pids)
      if (outcome !== "unresolved") return outcome
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const outcome = this.verifyOwnedProcesses(pids)
    return outcome === "unresolved" ? "deadline" : outcome
  }

  private async waitForCaptureHelpers(processes: readonly ChildProcess[], timeoutMs: number): Promise<boolean> 
{
    if (!processes.length) return true
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) 
{
      if (processes.some(process =>
        process.signalCode !== null ||
        process.exitCode !== null && process.exitCode !== 0
      )) 
{
        for (const process of processes) 
{
          if (process.exitCode === null && process.signalCode === null) this.unresolvedCaptureHelpers.add(process)
          else this.unresolvedCaptureHelpers.delete(process)
        }
        await this.terminateCaptureHelpers(processes, 500)
        for (const process of processes) 
{
          if (process.exitCode !== null || process.signalCode !== null) this.unresolvedCaptureHelpers.delete(process)
        }
        return false
      }
      if (processes.every(process => process.exitCode === 0 && process.signalCode === null)) 
{
        return true
      }
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    for (const process of processes) 
{
      if (process.exitCode === null && process.signalCode === null) this.unresolvedCaptureHelpers.add(process)
      else this.unresolvedCaptureHelpers.delete(process)
    }
    await this.terminateCaptureHelpers(processes, 500)
    for (const process of processes) 
{
      if (process.exitCode !== null || process.signalCode !== null) this.unresolvedCaptureHelpers.delete(process)
    }
    return false
  }

  private async terminateCaptureHelpers(processes: readonly ChildProcess[], timeoutMs: number): Promise<void> 
{
    for (const process of processes) 
{
      if (process.exitCode === null && process.signalCode === null && process.pid) 
{
        try 
{
 process.kill("SIGKILL") 
}
 catch 
{ /* process already exited */ }
      }
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) 
{
      if (processes.every(process =>
        process.exitCode !== null || process.signalCode !== null
      )) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  private captureWriterPresent(pending: PendingDispatch): boolean 
{
    const targets = [
      pending.request.stdoutFile,
      pending.request.stderrFile,
      pending.stdoutFifo,
      pending.stderrFifo
    ]
    for (const target of targets) 
{
      try 
{
        const targetStat = fs.statSync(target)
        for (const name of fs.readdirSync("/proc")) 
{
          if (!/^\\d+$/.test(name)) continue
          const fdDir = `/proc/${name}/fd`
          try 
{
            for (const fd of fs.readdirSync(fdDir)) 
{
              try 
{
                const stat = fs.statSync(`${fdDir}/${fd}`)
                if (stat.dev === targetStat.dev && stat.ino === targetStat.ino) return true
              }
 catch 
{ /* fd may disappear */ }
            }
          }
 catch 
{ /* process may disappear */ }
        }
      }
 catch 
{ /* target may disappear */ }
    }
    return false
  }

  private async killOwnedDescendants(): Promise<"verified" | "unresolved"> 
{
    if (!this.pid) return "verified"
    const descendants = this.descendantPids(this.pid)
    descendants.sort((a, b) => b - a)
    for (const pid of descendants) 
{
      if (this.canSignalOwnedProcess(pid)) 
{
        try 
{
 process.kill(pid, "SIGTERM") 
}
 catch 
{ /* already exited */ }
      }
    }
    const termOutcome = await this.waitForOwnedProcesses(descendants, 500)
    for (const pid of descendants) 
{
      if (termOutcome === "inaccessible" || termOutcome === "malformed") continue
      if (this.canSignalOwnedProcess(pid)) 
{
        try 
{
 process.kill(pid, "SIGKILL") 
}
 catch 
{ /* still owned process */ }
      }
    }
    const killOutcome = await this.waitForOwnedProcesses(descendants, 500)
    for (const pid of descendants) 
{
      const outcome = this.verifyOwnedProcesses([pid])
      if (outcome === "verified" || outcome === "pid_reused") this.unresolvedDescendantPids.delete(pid)
      else this.unresolvedDescendantPids.add(pid)
    }
    if (killOutcome === "verified" || killOutcome === "pid_reused") return "verified"
    return "unresolved"
  }

  private canSignalOwnedProcess(pid: number): boolean 
{
    const expected = this.ownedProcessStartTicks.get(pid)
    if (expected === undefined) return false
    const observation = this.observeProcessIdentity(pid)
    return observation.kind === "present" &&
      observation.state !== "Z" &&
      observation.startTicks === expected
  }

  private descendantPids(rootPid: number): number[] 
{
    const result: number[] = []
    const proc = "/proc"
    if (!fs.existsSync(proc)) return result
    const ppidByPid = new Map<number, number>()
    for (const name of fs.readdirSync(proc)) 
{
      if (!/^\d+$/.test(name)) continue
      try 
{
        const stat = fs.readFileSync(path.join(proc, name, "stat"), "utf8")
        const close = stat.lastIndexOf(")")
        if (close < 0) continue
        const fields = stat.slice(close + 2).trim().split(/\s+/)
        ppidByPid.set(Number(name), Number(fields[1]))
      }
 catch 
{ /* process exited */ }
    }
    const queue = [rootPid]
    while (queue.length) 
{
      const parent = queue.shift()!
      for (const [pid, ppid] of ppidByPid) 
{
        if (ppid === parent) 
{
          result.push(pid)
          const observation = this.observeProcessIdentity(pid)
          if (observation.kind === "present") 
{
            this.ownedProcessStartTicks.set(pid, observation.startTicks)
          }
          queue.push(pid)
        }
      }
    }
    return result
  }

  private safeFileSize(file: string): number 
{
    try 
{
 return fs.statSync(file).size 
}
 catch 
{
 return 0 
}
  }

  private readLostCompletion(request: TransportDispatchRequest): TransportCompletion 
{
    return {
      terminationReason: "lost",
      cwd: request.cwd,
      exportedShellState: "",
      capturedComplete: "partial",
      stdoutFile: request.stdoutFile,
      stderrFile: request.stderrFile,
      stdoutBytes: this.safeFileSize(request.stdoutFile),
      stderrBytes: this.safeFileSize(request.stderrFile),
      reuseEstablished: false
    }
  }

  private cleanupCaptureFifos(paths?: readonly string[]): void 
{
    const selected = paths ?? [...this.captureFifoPaths]
    for (const fifo of selected) 
{
      try 
{
 fs.unlinkSync(fifo) 
}
 catch 
{ /* FIFO may already be removed */ }
      this.captureFifoPaths.delete(fifo)
    }
  }

  async reset(): Promise<void> 
{
    await this.close()
  }

  private async reverifyUnresolvedCleanup(): Promise<boolean> 
{
    for (const pid of [...this.unresolvedDescendantPids]) 
{
      const outcome = this.verifyOwnedProcesses([pid])
      if (outcome === "verified" || outcome === "pid_reused") 
{
        this.unresolvedDescendantPids.delete(pid)
      }
    }
    for (const helper of [...this.unresolvedCaptureHelpers]) 
{
      if (helper.exitCode !== null || helper.signalCode !== null) 
{
        this.unresolvedCaptureHelpers.delete(helper)
        continue
      }
      try 
{
 helper.kill("SIGKILL") 
}
 catch 
{ /* already exited */ }
    }
    const deadline = Date.now() + 500
    while (Date.now() < deadline) 
{
      for (const helper of [...this.unresolvedCaptureHelpers]) 
{
        if (helper.exitCode !== null || helper.signalCode !== null) 
{
          this.unresolvedCaptureHelpers.delete(helper)
        }
      }
      if (this.unresolvedCaptureHelpers.size === 0) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    return this.unresolvedDescendantPids.size === 0 &&
      this.unresolvedCaptureHelpers.size === 0
  }

  async close(): Promise<"verified" | "unresolved"> 
{
    if (this.closeInProgress) return this.closePromise!
    if (this.closed && this.lastCleanupOutcome === "verified") return "verified"
    this.closeInProgress = true
    this.closePromise = this.performClose()
    try 
{
      return await this.closePromise
    }
 finally 
{
      this.closeInProgress = false
    }
  }

  private async performClose(): Promise<"verified" | "unresolved"> 
{
    this.closed = true
    if (this.pending) 
{
      const pending = this.pending
      clearTimeout(pending.timeout)
      if (pending.settlementPromise) 
{
        const settlement = await pending.settlementPromise
        if (this.canSignalOwnedProcess(this.pid)) 
{
          try 
{
 process.kill(this.pid, "SIGKILL") 
}
 catch 
{ /* already exited */ }
        }
        const rootOutcome = await this.waitForOwnedProcesses([this.pid], 500)
        const rootVerified = rootOutcome === "verified" || rootOutcome === "pid_reused"
        this.lastCleanupOutcome = settlement.cleanupState === "verified" &&
          rootVerified && await this.reverifyUnresolvedCleanup()
          ? "verified"
          : "unresolved"
      }
 else 
{
        const settlement = await this.beginSettlement(pending, async () => 
{
          pending.resolveReuseBoundary(false)
          const descendantCleanup = await this.killOwnedDescendants()
          if (this.canSignalOwnedProcess(this.pid)) 
{
            try 
{
 process.kill(this.pid, "SIGKILL") 
}
 catch 
{ /* already exited */ }
          }
          await this.waitForOwnedProcesses([this.pid], 500)
          const rootOutcome = this.verifyOwnedProcesses([this.pid])
          const rootVerified = rootOutcome === "verified" || rootOutcome === "pid_reused"
          pending.cleanupState = descendantCleanup === "verified" && rootVerified ? "verified" : "unresolved"
          return this.readLostCompletion(pending.request)
        })
        this.lastCleanupOutcome = settlement.cleanupState === "verified" &&
          await this.reverifyUnresolvedCleanup()
          ? "verified"
          : "unresolved"
      }
    }
 else 
{
      const descendantCleanup = await this.killOwnedDescendants()
      if (this.canSignalOwnedProcess(this.pid)) 
{
        try 
{
 process.kill(this.pid, "SIGKILL") 
}
 catch 
{ /* already exited */ }
      }
      const rootOutcome = await this.waitForOwnedProcesses([this.pid], 500)
      this.lastCleanupOutcome = descendantCleanup === "verified" &&
        (rootOutcome === "verified" || rootOutcome === "pid_reused")
        && await this.reverifyUnresolvedCleanup()
        ? "verified"
        : "unresolved"
    }
    this.cleanupCaptureFifos()
    return this.lastCleanupOutcome
  }

  isClosed(): boolean 
{
    return this.closed
  }
}
