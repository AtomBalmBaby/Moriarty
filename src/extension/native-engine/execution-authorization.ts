/**
 * Remote execution authorization for the capability bridge (Week52 Assignment 5, D8).
 *
 * Engine-originated Bash invocations were originally unconditionally authorized through an
 * authorization snapshot built with mode "allow" and a ticket invented per invocation.
 * Assignment 3 replaced that with a blanket refusal of every engine-originated Bash
 * invocation. This module replaces the blanket refusal with real authorization handling.
 *
 * Three facts are kept distinct and are never conflated:
 *
 *  - Capability availability. A capability is declared and answerable through the universal
 *    contract. Declaring Bash does not authorize executing it, and an unauthorized
 *    namespace remains declared exactly as before.
 *  - Execution authorization. The explicitly configured policy decides whether bridged
 *    execution runs at all. The refusal is reported before execution, so nothing is claimed
 *    to have run and no cause is invented.
 *  - Authorization provenance. The ticket names a recorded grant that the configured policy
 *    produced, with the identity and time that grant was actually recorded at. A ticket is
 *    never fabricated per invocation to fill an absence.
 *
 * The policy is explicitly configured and persistent: it is read from the single native
 * engine configuration authority, and the grant it produces is recorded through the
 * established memento pattern, so the authorization is observable and survives the host's
 * life rather than being reconstructed silently. Nothing here depends on an active legacy
 * chat session: the scope names the connected participant, never a conversation.
 *
 * Authorization is never weakened to accommodate a protocol limitation. Where the policy
 * authorizes nothing, the invocation is refused before dispatch with its actual reason.
 */

import { randomUUID } from "node:crypto"

import {
  DEFAULT_REMOTE_EXECUTION_AUTHORIZATION,
  type RemoteExecutionAuthorizationPolicy
} from "../../common/native-engine-settings"
import type { AuthorizationSnapshot, ManagedCommandScope } from "../../common/managed-command-contract"
import type { InvocationRequest, ProtocolFailure } from "../../native-protocol"

/** The persisted key the recorded authorization grant is kept under. */
export const REMOTE_EXECUTION_GRANT_KEY = "moriartyRemoteExecutionAuthorization"

/**
 * Namespaces whose engine-originated execution requires operator authorization. A namespace
 * outside this set needs no bridged execution authorization: it is dispatched as before.
 */
export const EXECUTION_AUTHORIZED_NAMESPACES: readonly string[] = ["bash"]

/**
 * One recorded authorization grant. Its identity is allocated once, when the configured
 * policy authorizes execution, and is retained: it is never invented per invocation.
 */
export interface RemoteExecutionGrant {
  grantId: string
  policy: RemoteExecutionAuthorizationPolicy
  workspaceRoot: string
  participant: string
  grantedAt: string
}

/** The part of a `Memento` the store needs, so verification can hand it a plain object. */
export interface AuthorizationMemento {
  get<T>(key: string): T | undefined
  update(key: string, value: unknown): PromiseLike<void>
}

const isGrant = (value: unknown): value is RemoteExecutionGrant => {
  const grant = value as Partial<RemoteExecutionGrant> | null

  return !!grant &&
    typeof grant.grantId === "string" && grant.grantId.length > 0 &&
    (grant.policy === "refuse" || grant.policy === "allow") &&
    typeof grant.workspaceRoot === "string" &&
    typeof grant.grantedAt === "string"
}

export interface RemoteExecutionAuthorizationOptions {
  /**
   * The explicitly configured policy, read fresh from the single configuration authority so
   * an operator change takes effect without a restart. Defaults to the configured default.
   */
  policy?: () => RemoteExecutionAuthorizationPolicy
  /** The participant's own canonical workspace root. Nothing extends beyond it. */
  workspaceRoot: string
  /** The connected participant identity. Execution provenance, never a chat conversation. */
  participant: string
  /** The established persistence mechanism. Absent when none is supplied. */
  memento?: AuthorizationMemento
}

/** The current authorization state, for operator observation and reporting. */
export interface RemoteExecutionAuthorizationState {
  policy: RemoteExecutionAuthorizationPolicy
  /** Whether the configured policy authorizes engine-originated bridged execution. */
  authorized: boolean
  /** The recorded ticket identity, or null when nothing is authorized. */
  ticketId: string | null
  /** When that grant was recorded, or null when none exists. */
  grantedAt: string | null
}

export class RemoteExecutionAuthorizationStore {
  private readonly options: RemoteExecutionAuthorizationOptions
  private stored: RemoteExecutionGrant | null

  public constructor(options: RemoteExecutionAuthorizationOptions) {
    this.options = options

    const saved = options.memento?.get<unknown>(REMOTE_EXECUTION_GRANT_KEY)
    // A persisted value that is not an actual grant is reported as absent rather than
    // treated as an authorization.
    this.stored = isGrant(saved) ? saved : null
  }

  /** The explicitly configured policy, read fresh so an operator change applies at once. */
  public policy(): RemoteExecutionAuthorizationPolicy {
    return this.options.policy?.() ?? DEFAULT_REMOTE_EXECUTION_AUTHORIZATION
  }

  /**
   * The recorded grant behind the configured policy, or null when nothing is authorized.
   * When the policy authorizes execution, a grant is recorded through the established
   * persistence mechanism rather than invented: it names a real decision, its own identity
   * and the time it was recorded. When the policy authorizes nothing, no grant exists and
   * none is fabricated to fill the absence.
   */
  public grant(): RemoteExecutionGrant | null {
    if (this.policy() !== "allow") return null

    if (this.stored !== null && this.stored.workspaceRoot === this.options.workspaceRoot)
      return this.stored

    const granted: RemoteExecutionGrant = {
      grantId: randomUUID(),
      policy: "allow",
      workspaceRoot: this.options.workspaceRoot,
      participant: this.options.participant,
      grantedAt: new Date().toISOString()
    }

    this.stored = granted
    void this.options.memento?.update(REMOTE_EXECUTION_GRANT_KEY, granted)

    return granted
  }

  /**
   * The authorization snapshot the managed execution consumes, or null when the configured
   * policy authorizes nothing. The ticket is the recorded grant's identity, so it is
   * traceable to an actual authorization decision and never fabricated per invocation.
   */
  public snapshot(scope: ManagedCommandScope): AuthorizationSnapshot | null {
    const granted = this.grant()
    if (granted === null) return null

    return {
      ticketId: granted.grantId,
      scope,
      mode: "allow",
      workspaceRoots: scope.workspaceRoots,
      grantedAt: granted.grantedAt
    }
  }

  /** The structured refusal for one engine-originated invocation, reported before execution. */
  public refusal(operation: string, namespace: string): ProtocolFailure {
    return {
      code: "UNAUTHORIZED",
      message:
        `engine-originated ${operation} is refused: the configured remote execution authorization policy is ` +
        `"${this.policy()}", which authorizes no bridged ${namespace} execution. Nothing was executed. ` +
        `Set moriarty.nativeEngine.remoteExecutionAuthorization to "allow" to authorize it.`,
      retryable: false,
      executed: false
    }
  }

  /**
   * The bridge authorization gate: null to allow the invocation, a structured refusal to
   * refuse it before execution. Capability availability is not consulted here, so an
   * unauthorized namespace stays declared and discoverable exactly as before.
   */
  public gate(request: InvocationRequest): ProtocolFailure | null {
    const namespace = request.operation.split(".")[0] ?? ""

    if (!EXECUTION_AUTHORIZED_NAMESPACES.includes(namespace)) return null

    return this.grant() === null ? this.refusal(request.operation, namespace) : null
  }

  /** The current authorization state for operator reporting. */
  public state(): RemoteExecutionAuthorizationState {
    const granted = this.grant()

    return {
      policy: this.policy(),
      authorized: granted !== null,
      ticketId: granted?.grantId ?? null,
      grantedAt: granted?.grantedAt ?? null
    }
  }
}