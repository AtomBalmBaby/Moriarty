import type { NativeProtocolClient, InvocationSettlement } from "../../native-protocol"
import { emptyNativeAgentChatView, type NativeAgentChatView, type NativeAgentProviderOption } from "../../common/native-agent-chat"

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object"
const asString = (value: unknown, fallback = "") => typeof value === "string" ? value : fallback
const asNumber = (value: unknown, fallback = 0) => typeof value === "number" && Number.isFinite(value) ? value : fallback

export class NativeAgentChatService {
  private client: NativeProtocolClient | null = null
  private view = emptyNativeAgentChatView()
  private readonly listeners = new Set<(view: NativeAgentChatView) => void>()

  public attach(client: NativeProtocolClient): void {
    this.client = client
    this.view.connected = client.isConnected()
    this.publish()
  }

  public detach(): void { this.client = null }
  public viewSnapshot(): NativeAgentChatView {
    return { ...this.view, sessions: [...this.view.sessions], history: [...this.view.history], models: [...this.view.models], pendingResultIds: [...this.view.pendingResultIds], pendingInvocationIds: [...this.view.pendingInvocationIds], providers: [...this.view.providers] }
  }
  public subscribe(listener: (view: NativeAgentChatView) => void): () => void {
    this.listeners.add(listener)
    listener(this.viewSnapshot())
    return () => this.listeners.delete(listener)
  }
  private publish(): void {
    const snapshot = this.viewSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }

  public setProviderCatalog(providers: NativeAgentProviderOption[]): void {
    this.view.providers = providers
    if (!this.view.provider && providers.length > 0)
    {
      this.view.provider = providers[0].id
      this.view.model = providers[0].model
    }
    this.publish()
  }

  public async refresh(): Promise<void> {
    const client = this.client
    if (!client || !client.isConnected()) {
      this.view.connected = false
      this.view.lastError = "the engine connection is not established"
      this.publish()
      return
    }
    this.view.connected = true
    await this.refreshSessions(client)
    if (this.view.sessionId) await this.refreshSession(client)
    this.publish()
  }

  private async refreshSessions(client: NativeProtocolClient): Promise<void> {
    const result = await client.invoke("session.list", {})
    if (!result.succeeded || !isRecord(result.result)) {
      this.view.lastError = result.error?.message ?? "sessions could not be listed"
      return
    }
    const sessions = result.result.sessions
    this.view.sessions = Array.isArray(sessions)
      ? sessions.filter(isRecord).map((entry) => ({ id: asString(entry.id), title: asString(entry.title), status: asString(entry.status) })).filter((entry) => entry.id)
      : []
    if (!this.view.sessionId && this.view.sessions.length > 0)
      this.view.sessionId = this.view.sessions[0].id
  }

  private async refreshSession(client: NativeProtocolClient): Promise<void> {
    const sessionId = this.view.sessionId
    const [history, status] = await Promise.all([
      client.invoke("session.history", { sessionId, limit: 256 }),
      client.invoke("session.agent.status", { sessionId })
    ])
    if (this.view.sessionId !== sessionId) return
    this.applyHistory(history)
    this.applyStatus(status)
  }

  private applyHistory(settlement: InvocationSettlement): void {
    if (!settlement.succeeded || !isRecord(settlement.result)) {
      this.view.lastError = settlement.error?.message ?? "history could not be retrieved"
      return
    }
    const records = settlement.result.records
    this.view.history = Array.isArray(records)
      ? records.filter(isRecord).map((entry) => ({
        seq: asNumber(entry.seq), id: asString(entry.id), kind: asString(entry.kind),
        role: asString(entry.role), content: asString(entry.content), recordedAt: asString(entry.recordedAt)
      }))
      : []
  }

  private applyStatus(settlement: InvocationSettlement): void {
    if (!settlement.succeeded || !isRecord(settlement.result)) {
      this.view.lastError = settlement.error?.message ?? "agent status could not be retrieved"
      return
    }
    this.view.paused = settlement.result.paused === true
    this.view.stopped = settlement.result.stopped === true
    this.view.state = asString(settlement.result.state)
    this.view.deliveredRequestCount = asNumber(settlement.result.deliveredRequestCount)
    const pendingResultIds = settlement.result.pendingResultIds
    this.view.pendingResultIds = Array.isArray(pendingResultIds)
      ? pendingResultIds.filter((entry): entry is string => typeof entry === "string")
      : []
    this.view.pendingResultCount = asNumber(settlement.result.pendingResultCount)
    const pendingInvocationIds = settlement.result.pendingInvocationIds
    this.view.pendingInvocationIds = Array.isArray(pendingInvocationIds)
      ? pendingInvocationIds.filter((entry): entry is string => typeof entry === "string")
      : []
    this.view.interventionReason = asString(settlement.result.interventionReason)
  }
  public async createSession(title: string): Promise<boolean> {
    const client = this.client
    if (!client || !client.isConnected()) return false
    const settlement = await client.invoke("session.create", { title: title.trim(), projectScope: "native-chat" })
    if (!settlement.succeeded || !isRecord(settlement.result) || typeof settlement.result.id !== "string") {
      this.view.lastError = settlement.error?.message ?? "session could not be created"
      this.publish()
      return false
    }
    this.view.sessionId = settlement.result.id
    await this.refresh()
    return true
  }

  public async selectSession(sessionId: string): Promise<void> {
    this.view.sessionId = sessionId.trim()
    await this.refresh()
  }

  public async submit(content: string): Promise<boolean> {
    const client = this.client
    const text = content.trim()
    if (!client || !this.view.sessionId || !text) return false
    const settlement = await client.invoke("session.agent.submit", {
      sessionId: this.view.sessionId,
      content: text,
      provider: this.view.provider,
      model: this.view.model
    })
    if (!settlement.succeeded) {
      this.view.lastError = settlement.error?.message ?? "message could not be submitted"
      this.publish()
      return false
    }
    await this.refreshSession(client)
    this.publish()
    return true
  }

  public async setProvider(provider: string, model: string): Promise<void> {
    this.view.provider = provider.trim()
    this.view.model = model.trim()
    this.view.models = []
    const client = this.client
    if (!client || !this.view.provider) {
      this.publish()
      return
    }
    const settlement = await client.invoke("inference.models", { provider: this.view.provider })
    if (settlement.succeeded && isRecord(settlement.result) && Array.isArray(settlement.result.models)) {
      this.view.models = settlement.result.models.filter(isRecord).map((entry) => asString(entry.id)).filter((entry) => entry)
    } else {
      this.view.lastError = settlement.error?.message ?? "provider models could not be discovered"
    }
    this.publish()
  }

  private async control(operation: string, extra: Record<string, unknown> = {}): Promise<void> {
    const client = this.client
    if (!client || !this.view.sessionId) return
    const settlement = await client.invoke(operation, { sessionId: this.view.sessionId, ...extra })
    if (!settlement.succeeded) this.view.lastError = settlement.error?.message ?? "control request failed"
    await this.refreshSession(client)
    this.publish()
  }

  public pause(): Promise<void> { return this.control("session.agent.pause") }
  public resume(): Promise<void> { return this.control("session.agent.resume") }
  public stop(): Promise<void> { return this.control("session.agent.stop") }
  public cancel(): Promise<void> { return this.control("session.agent.cancel") }
  public pendingSend(invocationId: string): Promise<void> { return this.control("session.agent.pending.send", { invocationId }) }
  public pendingWithhold(invocationId: string): Promise<void> { return this.control("session.agent.pending.withhold", { invocationId }) }
  public pendingDelete(invocationId: string): Promise<void> { return this.control("session.agent.pending.delete", { invocationId }) }
  public pendingDeleteAll(): Promise<void> { return this.control("session.agent.pending.delete_all") }
}
