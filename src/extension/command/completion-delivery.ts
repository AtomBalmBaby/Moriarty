/**
 * Stage 6's completion delivery: host events for the agent, kept apart from what the user said.
 *
 * A command completing is a fact about a process, not an instruction. Entries are typed so a host event
 * can never be read as user steering: user entries and host entries stay in separate queues, and a host
 * entry carries its own event and delivery IDs. Events are persisted before they are announced; a receipt
 * in the webview is not acknowledgement. Delivery happens at a step boundary, including before step zero
 * of a resumed turn, and acknowledgement only after the provider dispatch actually reached the model.
 *
 * Nothing here restarts an agent. Pause keeps events queued; Stop marks pending waits superseded and keeps
 * the evidence; a delivery that could not be confirmed stays unacknowledged and replayable. At-least-once
 * host-level idempotency is what this provides, not a promise of exactly-once receipt across a crash.
 */
import type {
  AgentLifecycleState, EvidenceExecutionRecord, ExecutionId, ExecutionLifecycleEvent, HostEventDeliveryAdapter,
  HostEventDeliveryId, HostEventEnvelope, HostEventId, HostGeneratedCommandCompletedEvent, HostGeneratedEvent,
  InterStepInput, ManagedCommandScope
} from "../../common/managed-command-contract"
import type { Database } from "../todos/sqlite"
import { SqliteFile } from "../todos/sqlite"

/** Where a delivery attempt is recorded. The store decides persistence; this module never claims more. */
export interface HostEventStore {
  /** Idempotent by event ID: the same event cannot create a second envelope. */
  append(envelope: HostEventEnvelope): Promise<HostEventEnvelope>
  pending(scope: ManagedCommandScope): Promise<HostEventEnvelope[]>
  get(scope: ManagedCommandScope, eventId: HostEventId): Promise<HostEventEnvelope | undefined>
  update(scope: ManagedCommandScope, eventIds: readonly HostEventId[], changes: { state?: "offered" | "delivered" | "acknowledged" | "expired"; operationId?: string; at?: string }): Promise<HostEventEnvelope[]>
}

/** The user's own queued messages. They are read here but never merged into the host queue. */
export interface SteeringSource {
  pending(scope: ManagedCommandScope): { steeringId: string; text: string }[]
}

/** A storage failure that prevented finalization is reported as itself, not worked around. */
export interface StorageFailureReport {
  scope: ManagedCommandScope
  executionId: ExecutionId
  eventId: HostEventId
  reason: string
  at: string
}

export interface DeliveryPorts {
  store: HostEventStore
  steering?: SteeringSource
  /** Finalization is the store's fact, not this module's guess. */
  evidenceFinalized?: (executionId: ExecutionId) => Promise<{ finalized: boolean; reason?: string }>
  now?: () => string
}

/** Terminal lifecycle events become completion; output arrivals become output-available. */
const TERMINAL = new Set(["exited", "cancelled", "timed_out", "failed_to_start", "lost", "unknown"])

const stableEventId = (event: ExecutionLifecycleEvent): HostEventId => 
{
  const kind = TERMINAL.has(event.type) ? "completion" : event.type
  return `evt:${kind}:${event.executionId}` as HostEventId
}

const deliveryIdOf = (eventId: HostEventId): HostEventDeliveryId => `del:${eventId}` as HostEventDeliveryId

export class CompletedDelivery implements HostEventDeliveryAdapter 
{
  private readonly ports: DeliveryPorts
  private readonly now: () => string
  private readonly states = new Map<string, AgentLifecycleState>()
  private readonly failures: StorageFailureReport[] = []
  private readonly supersededWaits: { scope: ManagedCommandScope; executionIds: ExecutionId[]; at: string }[] = []

  constructor(ports: DeliveryPorts) 
{
    this.ports = ports
    this.now = ports.now ?? (() => new Date().toISOString())
  }


  /** Persists one event, then reports the envelope. A duplicate event ID returns the original envelope. */
  async notify(event: ExecutionLifecycleEvent, evidenceReady: EvidenceExecutionRecord): Promise<HostEventEnvelope> 
{
    const at = this.now()
    const eventId = stableEventId(event)
    const existing = await this.ports.store.get(event.scope, eventId)
    if (existing) return existing
    const finalized = await this.ports.evidenceFinalized?.(event.executionId)
    if (!evidenceReady.observationId || (finalized && !finalized.finalized)) 
{
      const reason = `evidence was not finalized for ${event.executionId}: ${finalized?.reason ?? "no finalization record"}`
      this.failures.push({ scope: event.scope, executionId: event.executionId, eventId, reason, at })
      throw new Error(reason)
    }
    const hostEvent = this.hostEventFor(event, evidenceReady)
    const envelope: HostEventEnvelope = { deliveryId: deliveryIdOf(eventId), eventId, scope: event.scope, event: hostEvent, state: "queued", queuedAt: at }
    return this.ports.store.append(envelope)
  }

  /** What the next provider request can read: queued host events for this conversation, in order. */
  async offerAtStepBoundary(scope: ManagedCommandScope, operationId?: string, options?: { step?: number; resumedTurn?: boolean }): Promise<InterStepInput[]> 
{
    const state = this.states.get(keyOf(scope)) ?? "idle"
    // A paused, stopped or closed conversation is not delivered into: nothing here dispatches inference by itself, and events stay retained until an explicit continuation makes the conversation active.
    if (state === "paused" || state === "stopped" || state === "closed") return []
    // Step zero of a resumed turn still gets the pending events, as does every later boundary.
    if (options?.step === 0 && !options.resumedTurn) return []
    // An event already acknowledged or expired is not offered again; a replay covers it instead.
    const queued = (await this.ports.store.pending(scope)).filter((envelope) => envelope.state === "queued")
    const seen = new Set<HostEventId>()
    const inputs: InterStepInput[] = []
    const eventIds: HostEventId[] = []
    for (const envelope of queued) 
{
      if (seen.has(envelope.eventId)) continue
      seen.add(envelope.eventId)
      eventIds.push(envelope.eventId)
      inputs.push({ kind: "host_event", eventId: envelope.eventId, deliveryId: envelope.deliveryId, event: envelope.event })
    }
    if (eventIds.length > 0) await this.ports.store.update(scope, eventIds, { state: "offered", operationId, at: this.now() })
    return inputs
  }

  /** User entries and host entries, kept as separate queues so neither masquerades as the other. */
  async takeInterStepInputs(scope: ManagedCommandScope, operationId?: string): Promise<{ user: InterStepInput[]; host: InterStepInput[] }> 
{
    const user = (this.ports.steering?.pending(scope) ?? []).map((entry) => ({ kind: "user_steering" as const, steeringId: entry.steeringId, text: entry.text }))
    const host = await this.offerAtStepBoundary(scope, operationId)
    return { user, host }
  }

  /** Acknowledgement only for events that reached the model. A webview receipt is not acknowledgement. */
  async acknowledge(scope: ManagedCommandScope, eventIds: readonly HostEventId[]): Promise<void> 
{
    const at = this.now()
    const acknowledged: HostEventId[] = []
    for (const eventId of eventIds) 
{
      const envelope = await this.ports.store.get(scope, eventId)
      if (!envelope) continue
      // An event that was never delivered stays queued; it is not silently marked done.
      if (envelope.state !== "delivered") continue
      acknowledged.push(eventId)
    }
    if (acknowledged.length > 0) await this.ports.store.update(scope, acknowledged, { state: "acknowledged", at })
  }

  /** Replay uses the original event and delivery IDs and never enqueues a second envelope. */
  async replay(scope: ManagedCommandScope): Promise<HostEventEnvelope[]> 
{
    const pending = await this.ports.store.pending(scope)
    return pending.filter((envelope) => ["queued", "offered", "delivered"].includes(envelope.state))
  }

  /** Lifecycle changes what may be delivered, not what is remembered. */
  async lifecycle(scope: ManagedCommandScope, state: AgentLifecycleState): Promise<void> 
{
    this.states.set(keyOf(scope), state)
    if (state === "stopped") 
{
      const pending = await this.ports.store.pending(scope)
      this.supersededWaits.push({ scope, executionIds: pending.map((envelope) => envelope.event.executionId), at: this.now() })
    }
    if (state === "closed") 
{
      const pending = await this.ports.store.pending(scope)
      if (pending.length > 0) await this.ports.store.update(scope, pending.map((envelope) => envelope.eventId), { state: "expired", at: this.now() })
    }
  }

  /** A delivery that reached the model boundary; acknowledgement follows only after that. */
  async markDelivered(scope: ManagedCommandScope, eventIds: readonly HostEventId[], operationId?: string): Promise<HostEventEnvelope[]> 
{
    return this.ports.store.update(scope, eventIds, { state: "delivered", operationId, at: this.now() })
  }

  /** The storage failures this module reported, as reported. */
  reportedFailures(): StorageFailureReport[] 
{
    return this.failures.slice()
  }

  supersededWaitContinuations(): { scope: ManagedCommandScope; executionIds: ExecutionId[]; at: string }[] 
{
    return this.supersededWaits.slice()
  }

  /** Whether a completed event may start work by itself. It never does. */
  mayContinueFromEvent(state: AgentLifecycleState): boolean 
{
    return state === "active"
  }

  /** The presentation form for one host entry: typed source, event ID and delivery ID are part of it. */
  formatHostEvent(envelope: HostEventEnvelope): string 
{
    const event = envelope.event
    const head = `[host_event] source=host eventId=${envelope.eventId} deliveryId=${envelope.deliveryId} conversation=${envelope.scope.conversationId}`
    if (event.type === "command.completed") 
{
      const exit = event.exitCode !== undefined ? ` exit_code=${event.exitCode}` : event.signal ? ` signal=${event.signal}` : ""
      return `${head}\nexecution ${event.executionId} ended as ${event.state}${exit}${event.terminationReason ? ` (${event.terminationReason})` : ""}. Output is read from evidence, not by running it again.`
    }
    return `${head}\noutput for execution ${event.executionId} became available in evidence.`
  }

  private hostEventFor(event: ExecutionLifecycleEvent, evidenceReady: EvidenceExecutionRecord): HostGeneratedEvent 
{
    const refs = [...evidenceReady.evidenceRefs]
    if (TERMINAL.has(event.type)) 
{
      return {
        type: "command.completed", executionId: event.executionId, sessionId: event.sessionId, scope: event.scope,
        state: event.type as HostGeneratedCommandCompletedEvent["state"],
        ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
        ...(event.signal === undefined ? {} : { signal: event.signal }),
        ...(event.terminationReason === undefined ? {} : { terminationReason: event.terminationReason }),
        evidenceRefs: refs
      } as HostGeneratedEvent
    }
    return { type: "command.output.available", executionId: event.executionId, sessionId: event.sessionId, scope: event.scope, evidenceRefs: refs } as HostGeneratedEvent
  }
}

const keyOf = (scope: ManagedCommandScope): string => `${scope.projectId}:${scope.conversationId}`

/** The default in-memory store for tests and for a host that has not bound persistence yet. */
export const memoryHostEventStore = (): HostEventStore => 
{
  const envelopes = new Map<string, HostEventEnvelope>()
  return {
    async append(envelope) 
{
      const existing = envelopes.get(envelope.eventId)
      if (existing) return existing
      envelopes.set(envelope.eventId, envelope)
      return envelope
    },
    async pending(scope) 
{
      return [...envelopes.values()].filter((envelope) => keyOf(envelope.scope) === keyOf(scope)).sort((left, right) => left.queuedAt.localeCompare(right.queuedAt))
    },
    async get(_scope, eventId) 
{
      return envelopes.get(eventId)
    },
    async update(scope, eventIds, changes) 
{
      const updated: HostEventEnvelope[] = []
      for (const eventId of eventIds) 
{
        const envelope = envelopes.get(eventId)
        if (!envelope || keyOf(envelope.scope) !== keyOf(scope)) continue
        const next: HostEventEnvelope = { ...envelope, ...(changes.state === undefined ? {} : { state: changes.state }), ...(changes.operationId === undefined ? {} : { operationId: changes.operationId }) }
        if (changes.state === "offered") next.offeredAt = changes.at
        if (changes.state === "delivered") next.deliveredAt = changes.at
        if (changes.state === "acknowledged") next.acknowledgedAt = changes.at
        envelopes.set(eventId, next)
        updated.push(next)
      }
      return updated
    }
  }
}

/** SQLite-backed host event store using the same project database, not a second store. */
export const sqliteHostEventStore = (sqlite: SqliteFile): HostEventStore => 
{
  const ensure = (database: Database): void => 
{
    database.exec(`
      CREATE TABLE IF NOT EXISTS host_events (
        event_id TEXT PRIMARY KEY,
        delivery_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        security_context_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        state TEXT NOT NULL,
        queued_at TEXT NOT NULL,
        offered_at TEXT,
        delivered_at TEXT,
        acknowledged_at TEXT,
        expired_at TEXT,
        operation_id TEXT
      );
      CREATE INDEX IF NOT EXISTS host_events_scope ON host_events(project_id, conversation_id, owner_id, security_context_id);
    `)
  }
  const parse = (row: { envelope_json: string }): HostEventEnvelope => JSON.parse(row.envelope_json) as HostEventEnvelope
  return {
    async append(envelope) 
{
      return sqlite.write((database) => 
{
        ensure(database)
        const existing = database.prepare("SELECT envelope_json FROM host_events WHERE event_id = ?").get(envelope.eventId) as { envelope_json: string } | undefined
        if (existing) return JSON.parse(existing.envelope_json) as HostEventEnvelope
        database.prepare(
          "INSERT INTO host_events(event_id, delivery_id, project_id, conversation_id, owner_id, security_context_id, envelope_json, state, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        ).run(envelope.eventId, envelope.deliveryId, envelope.scope.projectId, envelope.scope.conversationId, envelope.scope.ownerId, envelope.scope.securityContextId, JSON.stringify(envelope), envelope.state, envelope.queuedAt)
        return envelope
      })
    },
    async pending(scope) 
{
      return sqlite.read((database) => 
{
        ensure(database)
        const rows = database.prepare(
          "SELECT envelope_json FROM host_events WHERE project_id = ? AND conversation_id = ? AND owner_id = ? AND security_context_id = ? ORDER BY queued_at"
        ).all(scope.projectId, scope.conversationId, scope.ownerId, scope.securityContextId) as { envelope_json: string }[]
        return rows.map(parse)
      })
    },
    async get(scope, eventId) 
{
      return sqlite.read((database) => 
{
        ensure(database)
        const row = database.prepare(
          "SELECT envelope_json FROM host_events WHERE event_id = ? AND project_id = ? AND conversation_id = ?"
        ).get(eventId, scope.projectId, scope.conversationId) as { envelope_json: string } | undefined
        return row ? parse(row) : undefined
      })
    },
    async update(scope, eventIds, changes) 
{
      return sqlite.write((database) => 
{
        ensure(database)
        const updated: HostEventEnvelope[] = []
        for (const eventId of eventIds) 
{
          const row = database.prepare(
            "SELECT envelope_json FROM host_events WHERE event_id = ? AND project_id = ? AND conversation_id = ?"
          ).get(eventId, scope.projectId, scope.conversationId) as { envelope_json: string } | undefined
          if (!row) continue
          const envelope = JSON.parse(row.envelope_json) as HostEventEnvelope
          if (keyOf(envelope.scope) !== keyOf(scope)) continue
          const next: HostEventEnvelope = {
            ...envelope,
            ...(changes.state === undefined ? {} : { state: changes.state }),
            ...(changes.operationId === undefined ? {} : { operationId: changes.operationId })
          }
          if (changes.state === "offered") next.offeredAt = changes.at
          if (changes.state === "delivered") next.deliveredAt = changes.at
          if (changes.state === "acknowledged") next.acknowledgedAt = changes.at
          database.prepare(
            "UPDATE host_events SET envelope_json = ?, state = ?, offered_at = ?, delivered_at = ?, acknowledged_at = ?, expired_at = ?, operation_id = ? WHERE event_id = ?"
          ).run(JSON.stringify(next), next.state, next.offeredAt ?? null, next.deliveredAt ?? null, next.acknowledgedAt ?? null, changes.state === "expired" ? changes.at ?? null : null, next.operationId ?? null, eventId)
          updated.push(next)
        }
        return updated
      })
    }
  }
}
