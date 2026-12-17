/**
 * Interim native engine diagnostic host.
 *
 * This hosts the native development executable as a subprocess and consumes
 * its framed standard-output diagnostic stream through the presentation-
 * independent diagnostic model. The transport is deliberately isolated from
 * the diagnostic data contract: when the production engine transport exists,
 * only this adapter is replaced — the model, the records and the diagnostic
 * widget remain unchanged.
 *
 * The host never drives engine execution and never paces it: stdout chunks are
 * fed into the bounded parser as they arrive, engine shutdown is requested
 * through the executable's own graceful-stop semantics (SIGTERM), and no
 * consumer's speed influences the subprocess. Disconnecting or removing a
 * diagnostic widget does not stop the engine.
 */

import { spawn, type ChildProcess } from "node:child_process"

import {
  NATIVE_DIAGNOSTIC_LINE_PREFIX,
  NativeEngineDiagnosticModel,
  type NativeEngineConnection,
  type NativeEngineDiagnosticView
} from "../../common/native-engine-diagnostics"

export interface NativeEngineHostOptions {
  /** Path of the native development executable. */
  executablePath: string
  /** Argument list, e.g. ["--diagnostics-demo"]. */
  arguments?: string[]
}

export const NATIVE_ENGINE_DIAGNOSTICS_DEMO_ARGUMENT = "--diagnostics-demo"

export class NativeEngineDiagnosticHost {
  private readonly model = new NativeEngineDiagnosticModel()
  private child: ChildProcess | null = null
  private disposed = false

  public constructor(private readonly options: NativeEngineHostOptions) {}

  /** Start the engine in diagnostics demonstration mode. Returns false when already running or disposed. */
  public start(): boolean {
    if (this.disposed || this.child) return false

    let child: ChildProcess
    try {
      child = spawn(this.options.executablePath, this.options.arguments ?? [NATIVE_ENGINE_DIAGNOSTICS_DEMO_ARGUMENT], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false
      })
    } catch {
      this.model.setConnection("spawn-failed")
      return false
    }

    this.child = child
    this.model.setConnection("connected")

    // Incremental consumption: chunks feed the bounded parser directly.
    child.stdout?.on("data", (chunk: Buffer) => this.model.feed(chunk.toString("utf8")))
    child.stderr?.on("data", (chunk: Buffer) => this.model.feed(chunk.toString("utf8")))

    child.on("error", () => {
      if (this.child === child) this.child = null
      this.model.setConnection("spawn-failed")
    })

    child.on("exit", () => {
      if (this.child === child) this.child = null
      this.model.setConnection("disconnected")
    })

    return true
  }

  /** Request graceful shutdown through the executable's own stop semantics. */
  public stop(): void {
    if (!this.child) return
    this.child.kill("SIGTERM")
  }

  public running(): boolean {
    return this.child !== null
  }

  public view(): NativeEngineDiagnosticView {
    return this.model.view()
  }

  public subscribe(listener: (view: NativeEngineDiagnosticView) => void): () => void {
    return this.model.subscribe(listener)
  }

  public connectionState(): NativeEngineConnection {
    return this.model.connectionState()
  }

  public dispose(): void {
    this.disposed = true
    if (this.child) {
      this.child.kill("SIGTERM")
      this.child = null
    }
    this.model.setConnection("disconnected")
  }
}

export { NATIVE_DIAGNOSTIC_LINE_PREFIX }