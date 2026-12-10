import * as os from "node:os"
import * as path from "node:path"

import type {
  EngineExecutionRecord,
ManagedCommandConfig,  ManagedCommandScope,
  SessionId,
  ShellSessionRecord,
  ShellSessionSpec } from "../../common/managed-command-contract"

import { type ChildProcessTransport,LinuxPersistentShellTransport } from "./child-process-transport"

export interface ManagedSessionManagerOptions {
  config: ManagedCommandConfig
  engineCancelCoordinator?: (sessionId: SessionId) => Promise<readonly EngineExecutionRecord[]>
  transportFactory?: (
    sessionId: SessionId,
    cwd: string,
    env: Readonly<Record<string, string>> | undefined,
    shell?: string
  ) => ChildProcessTransport
}

export class ManagedSessionManager 
{
  private readonly sessions = new Map<SessionId, ShellSessionRecord>()
  private readonly transports = new Map<SessionId, ChildProcessTransport>()
  private readonly experimentalSessionIds = new Set<SessionId>()
  private readonly config: ManagedCommandConfig
  private readonly transportFactory: ManagedSessionManagerOptions["transportFactory"]
  private engineCancelCoordinator?: ManagedSessionManagerOptions["engineCancelCoordinator"]
  private creationQueue: Promise<void> = Promise.resolve()
  private readonly failedLifecycleSessionIds = new Set<SessionId>()

  constructor(options: ManagedSessionManagerOptions) 
{
    this.config = options.config
    this.transportFactory = options.transportFactory
    this.engineCancelCoordinator = options.engineCancelCoordinator
  }

  setEngineCancelCoordinator(coordinator: (sessionId: SessionId) => Promise<readonly EngineExecutionRecord[]>): void 
{
    this.engineCancelCoordinator = coordinator
  }

  async create(spec: ShellSessionSpec): Promise<ShellSessionRecord> 
{
    let release!: () => void
    const previous = this.creationQueue
    this.creationQueue = new Promise(resolve => 
{
 release = resolve 
})
    await previous
    try 
{
    const matching = await this.list(spec.scope)
    if (!this.config.experimentalConcurrency && spec.allowExperimentalConcurrency && !spec.temporary) 
{
      throw new Error("Experimental session concurrency is disabled")
    }
    const implicit = matching.find(session =>
      (session.state === "idle" || session.state === "running") &&
      !this.experimentalSessionIds.has(session.sessionId))
    if (!spec.allowExperimentalConcurrency && implicit) return implicit
    const projectSessions = [...this.sessions.values()].filter(session =>
      session.scope.projectId === spec.scope.projectId && this.isActiveSession(session))
    const conversationSessions = projectSessions.filter(session =>
      session.scope.conversationId === spec.scope.conversationId &&
      session.scope.ownerId === spec.scope.ownerId &&
      session.scope.securityContextId === spec.scope.securityContextId)
    if (projectSessions.length >= this.config.maxSessionsPerProject ||
        conversationSessions.length >= this.config.maxSessionsPerConversation ||
        [...this.sessions.values()].filter(session => this.isActiveSession(session)).length >= this.config.maxConcurrentSessions) 
{
      throw new Error("Managed shell session limit reached")
    }
    const id = `session-${cryptoRandomId()}` as SessionId
    const now = new Date().toISOString()
    const cwd = spec.cwd ?? spec.scope.workspaceRoots[0] ?? os.tmpdir()
    const record: ShellSessionRecord = {
      sessionId: id,
      scope: spec.scope,
      cwd: path.resolve(cwd),
      state: "initializing",
      shell: spec.shell,
      temporary: spec.temporary,
      createdAt: now,
      updatedAt: now
    }
    this.sessions.set(id, record)
    if (spec.allowExperimentalConcurrency) this.experimentalSessionIds.add(id)
    const factory = this.transportFactory ?? ((sessionId, sessionCwd, env, shell) =>
      new LinuxPersistentShellTransport(sessionId, sessionCwd, env, shell))
    try 
{
      const transport = factory(id, record.cwd, spec.env, spec.shell)
      this.transports.set(id, transport)
      this.sessions.set(id, { ...record, state: "idle", updatedAt: new Date().toISOString() })
    }
 catch (error) 
{
      this.sessions.set(id, { ...record, state: "failed", updatedAt: new Date().toISOString() })
      this.experimentalSessionIds.delete(id)
      this.failedLifecycleSessionIds.delete(id)
      throw error
    }
    return this.sessions.get(id)!
    }
 finally 
{
      release()
    }
  }

  async get(sessionId: SessionId): Promise<ShellSessionRecord | undefined> 
{
    return this.sessions.get(sessionId)
  }

  async list(scope: ManagedCommandScope): Promise<ShellSessionRecord[]> 
{
    return [...this.sessions.values()].filter(session =>
      session.scope.projectId === scope.projectId &&
      session.scope.conversationId === scope.conversationId &&
      session.scope.ownerId === scope.ownerId &&
      session.scope.securityContextId === scope.securityContextId &&
      (session.state === "idle" || session.state === "running"))
  }

  async reset(sessionId: SessionId): Promise<ShellSessionRecord> 
{
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error(`Unknown session ${sessionId}`)
    if (record.state === "closed" || record.state === "closing" ||
        record.state === "failed" || record.state === "resetting") 
{
      throw new Error(`Session ${sessionId} is not resettable`)
    }
    this.sessions.set(sessionId, { ...record, state: "resetting", updatedAt: new Date().toISOString() })
    const transport = this.transports.get(sessionId)
    try 
{
      const cleanup = await transport?.close()
      if (cleanup === "unresolved") 
{
        this.failedLifecycleSessionIds.add(sessionId)
        this.sessions.set(sessionId, {
          ...record,
          state: "failed",
          activeExecutionId: undefined,
          updatedAt: new Date().toISOString()
        })
        throw new Error(`Session ${sessionId} transport cleanup is unresolved`)
      }
      if (this.sessions.get(sessionId)?.state !== "resetting") 
{
        throw new Error(`Session ${sessionId} changed during reset`)
      }
      this.transports.delete(sessionId)
      const reset: ShellSessionRecord = {
        ...record,
        cwd: record.cwd,
        state: "idle",
        activeExecutionId: undefined,
        updatedAt: new Date().toISOString()
      }
      const factory = this.transportFactory ?? ((id, cwd, env, shell) =>
        new LinuxPersistentShellTransport(id, cwd, env, shell))
      this.transports.set(sessionId, factory(sessionId, reset.cwd, undefined, record.shell))
      this.sessions.set(sessionId, reset)
      return reset
    }
 catch (error) 
{
      const current = this.sessions.get(sessionId)
      if (current?.state === "closing" || current?.state === "closed") 
{
        throw error
      }
      if (this.transports.has(sessionId) && transport) 
{
        this.failedLifecycleSessionIds.add(sessionId)
        this.sessions.set(sessionId, {
          ...record,
          state: "failed",
          activeExecutionId: undefined,
          updatedAt: new Date().toISOString()
        })
      }
 else 
{
        this.failedLifecycleSessionIds.delete(sessionId)
        this.sessions.set(sessionId, {
          ...record,
          state: "failed",
          activeExecutionId: undefined,
          updatedAt: new Date().toISOString()
        })
      }
      throw error
    }
  }

  async close(sessionId: SessionId, reason: "requested" | "conversation_closed" | "host_shutdown"): Promise<void> 
{
    void reason
    const record = this.sessions.get(sessionId)
    if (!record) return
    this.sessions.set(sessionId, { ...record, state: "closing", updatedAt: new Date().toISOString() })
    try 
{
      const cleanup = await this.transports.get(sessionId)?.close()
      if (cleanup === "unresolved") 
{
        this.failedLifecycleSessionIds.add(sessionId)
        this.sessions.set(sessionId, {
          ...record,
          state: "failed",
          activeExecutionId: undefined,
          updatedAt: new Date().toISOString()
        })
        throw new Error(`Session ${sessionId} transport cleanup is unresolved`)
      }
      this.transports.delete(sessionId)
      this.failedLifecycleSessionIds.delete(sessionId)
      this.sessions.set(sessionId, { ...record, state: "closed", activeExecutionId: undefined, updatedAt: new Date().toISOString() })
    }
 catch (error) 
{
      this.failedLifecycleSessionIds.add(sessionId)
      this.sessions.set(sessionId, {
        ...record,
        state: "failed",
        activeExecutionId: undefined,
        updatedAt: new Date().toISOString()
      })
      throw error
    }
  }

  async cancelSession(sessionId: SessionId): Promise<readonly EngineExecutionRecord[]> 
{
    const record = this.sessions.get(sessionId)
    if (!record) return []
    if (this.engineCancelCoordinator) 
{
      const cancelled = await this.engineCancelCoordinator(sessionId)
      return cancelled
    }
    await this.transports.get(sessionId)?.cancelActive("cancel")
    this.sessions.set(sessionId, { ...record, state: "idle", activeExecutionId: undefined, updatedAt: new Date().toISOString() })
    return []
  }

  transport(sessionId: SessionId): ChildProcessTransport | undefined 
{
    return this.transports.get(sessionId)
  }

  update(sessionId: SessionId, patch: Partial<ShellSessionRecord>): ShellSessionRecord 
{
    const current = this.sessions.get(sessionId)
    if (!current) throw new Error(`Unknown session ${sessionId}`)
    const updated = { ...current, ...patch, updatedAt: new Date().toISOString() }
    this.sessions.set(sessionId, updated)
    return updated
  }

  private isActiveSession(session: ShellSessionRecord): boolean 
{
    if (session.state === "closed") return false
    if (session.state === "failed") return this.failedLifecycleSessionIds.has(session.sessionId)
    return true
  }
}

function cryptoRandomId(): string 
{
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export const managedSessionKey = (scope: ManagedCommandScope, sessionId: SessionId): string =>
  `${scope.projectId}:${scope.conversationId}:${scope.ownerId}:${sessionId}`

export const managedSessionCaptureDir = (sessionId: SessionId): string =>
  path.join(os.tmpdir(), "moriarty-managed-command", sessionId)
