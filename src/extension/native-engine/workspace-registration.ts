/**
 * Client workspace registration (Week52 Assignment 3).
 *
 * A connected Moriarty workspace is associated with its Alice project
 * automatically, through the existing protocol only: the participant identity
 * and the declared workspace root are the ones the connection already carries
 * (Mission 11.8 hello/register), and the association is resolved or registered
 * through the engine's existing `projects` capability. There is no separate
 * project selector, no second registry and no new chat interface: the engine's
 * project registry remains the single authority for project identity.
 *
 * Resolution order for one connection:
 *
 *  1. `projects.list` is consulted and a project whose workspace root matches
 *     the declared root is resolved. The authoritative project identifier it
 *     returned is retained.
 *  2. Otherwise `projects.register` registers the declared workspace. The
 *     engine's registration is idempotent: an already-registered workspace is
 *     reported as the existing registration (`alreadyExisted`), so a
 *     reconnection never creates a duplicate project even when the listing
 *     could not match it (for example when the engine canonicalized the root
 *     through symlinks the client cannot see).
 *
 * Every outcome is truthful: a failure reports the engine's own structured
 * failure with its `executed` fact retained, and no project identifier is ever
 * invented when none was returned or resolved. Connection closure establishes
 * nothing about an association, so no outcome is inferred from a lost
 * connection; re-establishment simply runs the resolution again.
 */

import path from "node:path"

import type { NativeProtocolClient, ProtocolFailure } from "../../native-protocol"

/** What the association currently is, named distinctly from the last attempt. */
export type WorkspaceAssociationState = "idle" | "resolved" | "registered" | "failed"

export interface WorkspaceAssociation {
  state: WorkspaceAssociationState
  /**
   * The authoritative project identifier resolved or returned by the engine.
   * Empty until one is established; never invented.
   */
  projectId: string
  /** The project's human-readable name, as the engine reports it. Empty until established. */
  projectName: string
  /** The declared workspace root this association is for. */
  workspaceRoot: string
  /** True when the project already existed and was resolved rather than newly registered. */
  alreadyExisted: boolean
  /** Registration attempts made, counted rather than inferred. */
  attemptCount: number
  /** When the last attempt was made, in milliseconds since the epoch. 0 when none ran. */
  lastAttemptAtMs: number
  /** The engine's structured failure of the last attempt. Absent when it succeeded or none ran. */
  failure?: ProtocolFailure
}

const idleAssociation = (workspaceRoot: string): WorkspaceAssociation => ({
  state: "idle",
  projectId: "",
  projectName: "",
  workspaceRoot,
  alreadyExisted: false,
  attemptCount: 0,
  lastAttemptAtMs: 0
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const asString = (value: unknown): string => (typeof value === "string" ? value : "")

/**
 * The declared root and a reported workspace root name the same project when
 * they resolve to the same path. The engine canonicalizes further (symlinks
 * resolve there); a mismatch is never treated as a different project — the
 * registration itself remains the idempotent authority.
 */
const sameWorkspace = (declared: string, reported: string): boolean => {
  if (reported.length === 0) return false
  if (declared === reported) return true
  try {
    return path.resolve(declared) === path.resolve(reported)
  } catch {
    return declared === reported
  }
}

export class WorkspaceProjectRegistrar {
  private client: NativeProtocolClient | null = null
  private workspaceRoot = ""
  private association: WorkspaceAssociation = idleAssociation("")
  private inFlight: Promise<WorkspaceAssociation> | null = null

  /** Bind this registrar to the connection it resolves through. */
  public attach(client: NativeProtocolClient): void {
    this.client = client
  }

  /** Release the connection. The retained association survives: it is a fact
   *  about the workspace, not about the connection. */
  public detach(): void {
    this.client = null
  }

  /**
   * A workspace change retires the association for the previous root rather
   * than reusing it for another workspace. The new association is established
   * by the next registration attempt through the existing connection
   * lifecycle; nothing about the previous project is discarded from the engine.
   */
  public setWorkspaceRoot(workspaceRoot: string): void {
    const next = workspaceRoot.trim()
    if (next === this.workspaceRoot) return

    this.workspaceRoot = next
    this.association = idleAssociation(next)
  }

  /** The current association snapshot. A copy: callers cannot mutate it. */
  public associationSnapshot(): WorkspaceAssociation {
    return { ...this.association }
  }

  /**
   * Resolve or register the project for the declared workspace root over the
   * established connection. Concurrent attempts share one in-flight resolution,
   * so a repeated call never races a second registration. Every outcome is
   * reported truthfully: an unestablished connection, an absent declared root
   * or an engine refusal each produce an honest `failed` state with the cause
   * retained and no identifier invented.
   */
  public async register(): Promise<WorkspaceAssociation> {
    if (this.inFlight !== null) return this.inFlight

    this.inFlight = this.resolve()

    try {
      return await this.inFlight
    } finally {
      this.inFlight = null
    }
  }

  private async resolve(): Promise<WorkspaceAssociation> {
    const client = this.client
    const root = this.workspaceRoot
    const attemptAt = Date.now()

    // A connection that is not established establishes nothing about the
    // association. The failure is reported, not inferred from the loss.
    if (client === null || !client.isConnected())
      return this.settle(root, attemptAt, {
        state: "failed",
        projectId: "",
        projectName: "",
        workspaceRoot: root,
        alreadyExisted: false,
        failure: {
          code: "PARTICIPANT_GONE",
          message: "the connection is not established; no association outcome is known",
          retryable: true,
          executed: false
        }
      })

    // A participant that declares no workspace has no project association.
    // The absence stays absence; it is never resolved into one.
    if (root.length === 0)
      return this.settle(root, attemptAt, {
        state: "failed",
        projectId: "",
        projectName: "",
        workspaceRoot: "",
        alreadyExisted: false,
        failure: {
          code: "INVALID_ARGUMENT",
          message: "the participant declares no workspace root; no project association is invented",
          retryable: false,
          executed: false
        }
      })

    // 1. Resolve the project already associated with this workspace.
    const listed = await client.invoke("projects.list", {})

    if (!listed.succeeded) {
      // The engine's own structured failure is reported unchanged. Nothing is
      // registered on a listing that failed, and that is stated.
      return this.settle(root, attemptAt, {
        state: "failed",
        projectId: "",
        projectName: "",
        workspaceRoot: root,
        alreadyExisted: false,
        failure: listed.error ?? {
          code: "INTERNAL",
          message: "the project listing failed without a reported cause",
          retryable: false,
          executed: false
        }
      })
    }

    const existing = findProjectFor(listed.result, root)

    if (existing !== null)
      return this.settle(root, attemptAt, {
        state: "resolved",
        projectId: existing.id,
        projectName: existing.name,
        workspaceRoot: root,
        alreadyExisted: true
      })

    // 2. Register the declared workspace through the existing capability. The
    // engine's registration is idempotent: an already-registered workspace is
    // reported as the existing registration, so reconnection never duplicates.
    const registered = await client.invoke("projects.register", { workspace: root })

    if (!registered.succeeded)
      return this.settle(root, attemptAt, {
        state: "failed",
        projectId: "",
        projectName: "",
        workspaceRoot: root,
        alreadyExisted: false,
        failure: registered.error ?? {
          code: "INTERNAL",
          message: "the project registration failed without a reported cause",
          retryable: false,
          executed: false
        }
      })

    // The authoritative identifier is the one the engine returned. A result
    // without one is reported truthfully rather than accommodated.
    if (!isRecord(registered.result))
      return this.settle(root, attemptAt, {
        state: "failed",
        projectId: "",
        projectName: "",
        workspaceRoot: root,
        alreadyExisted: false,
        failure: {
          code: "INTERNAL",
          message: "the project registration returned no project record",
          retryable: false,
          executed: false
        }
      })

    const projectId = asString(registered.result.id)

    if (projectId.length === 0)
      return this.settle(root, attemptAt, {
        state: "failed",
        projectId: "",
        projectName: "",
        workspaceRoot: root,
        alreadyExisted: false,
        failure: {
          code: "INTERNAL",
          message: "the project registration returned no authoritative project identifier",
          retryable: false,
          executed: false
        }
      })

    return this.settle(root, attemptAt, {
      state: registered.result.alreadyExisted === true ? "resolved" : "registered",
      projectId,
      projectName: asString(registered.result.name),
      workspaceRoot: root,
      alreadyExisted: registered.result.alreadyExisted === true
    })
  }

  private settle(workspaceRoot: string, attemptAt: number, association: Omit<WorkspaceAssociation, "attemptCount" | "lastAttemptAtMs">): WorkspaceAssociation {
    const previous = this.association.workspaceRoot === workspaceRoot ? this.association : idleAssociation(workspaceRoot)

    this.association = {
      ...association,
      attemptCount: previous.attemptCount + 1,
      lastAttemptAtMs: attemptAt
    }

    return { ...this.association }
  }
}

/** The registered project whose workspace root matches the declared root. */
const findProjectFor = (listing: unknown, declared: string): { id: string; name: string } | null => {
  if (!isRecord(listing)) return null

  const projects = listing.projects

  if (!Array.isArray(projects)) return null

  for (const entry of projects) {
    if (!isRecord(entry)) continue

    const workspaceRoot = asString(entry.workspaceRoot)
    const id = asString(entry.id)

    if (id.length > 0 && sameWorkspace(declared, workspaceRoot))
      return { id, name: asString(entry.name) }
  }

  return null
}