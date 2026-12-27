/**
 * Production capability-provider initialization (Mission 11.8 completion).
 *
 * The extension's capability inventory must not depend on the legacy chat
 * lifecycle. The native engine has to be able to use a connected VS Code
 * instance as a capability provider without that instance ever opening,
 * initializing or submitting a prompt through the legacy chat interface.
 *
 * One authoritative inventory is preserved: declarations are registered into
 * the existing hierarchical registry — the same registry the legacy toolset
 * consumes — so no duplicate tool implementations and no parallel registry
 * exist. Each capability namespace is declared at activation independently of
 * the legacy chat lifecycle; its implementation binds lazily upon invocation
 * where a chat-independent implementation exists, or through a supplied
 * production binder. Existing consumers keep binding implementations exactly
 * as before, and the registry's contract conflict rules keep the two paths
 * from ever disagreeing about a declaration.
 *
 * Registration updates are event-driven: the authoritative registry announces
 * its own inventory changes, so consumers re-register when the inventory
 * changes rather than polling it. Declarations are available when the
 * participant connects; implementations initialize on first invocation.
 */

import path from "node:path"

import { moriartyHierarchy, type MoriartyHierarchyRegistry } from "../hierarchical/registry"
import { declareBashCapabilities, bindBashHandlers, type BashToolManagedOptions } from "../bash/tool"
import { declareGitCapabilities, bindGitHandlers } from "../git/v2"
import { declareBootstrapCapabilities, bindBootstrapHandlers } from "../bootstrap/tool"
import { declareBrowserCapabilities, bindBrowserHandlers } from "../browser/tool"
import { DEFAULT_COMMAND_CONFIG } from "../command/config"
import { ManagedExecutionEngine } from "../command/managed-execution"
import { WorkspaceView } from "../tools/view"
import { createHierarchicalGitExecutionService } from "../git/hierarchical-service"
import type { AuthorizationSnapshot, ManagedCommandScope } from "../../common/managed-command-contract"
import type { InvocationRequest, ProtocolFailure } from "../../native-protocol"

/**
 * Week52 Assignment 3 capability safety.
 *
 * The chat-independent bash binding below builds an authorization snapshot with
 * mode "allow" unconditionally: until appropriate operator authorization
 * handling exists, that path must not silently expose bridged execution to the
 * engine. These namespaces are therefore refused for engine-originated
 * invocations by the tool bridge's authorization gate, without executing, and
 * the refusal states that nothing ran. The legacy chat path binds its own
 * authorization and is unaffected; nothing here repairs the legacy capability
 * hierarchy.
 */
export const REFUSED_ENGINE_ORIGIN_NAMESPACES: readonly string[] = ["bash"]

/**
 * The bridge authorization gate: refuses engine-originated invocations of the
 * guarded namespaces with an honest structured failure. The refusal is reported
 * before execution, so `executed` stays false and no cause is invented.
 */
export const engineOriginAuthorizationGate = (request: InvocationRequest): ProtocolFailure | null =>
{
  const namespace = request.operation.split(".")[0] ?? ""

  if (!REFUSED_ENGINE_ORIGIN_NAMESPACES.includes(namespace)) return null

  return {
    code: "UNAUTHORIZED",
    message: `engine-originated ${request.operation} is refused: no operator authorization handling exists for bridged ${namespace} execution`,
    retryable: false,
    executed: false
  }
}

export interface ProductionCapabilityProviderOptions {
  /**
   * The canonical workspace root this participant acts against. Execution is
   * confined to it; nothing extends beyond the participant's own workspace.
   */
  workspaceRoot: string
  /**
   * The participant identity, so execution provenance names the participant
   * that executes on its behalf. Never inferred from a chat conversation.
   */
  participant: string
  /**
   * Lazy binder for the bootstrap implementation, supplied only when the
   * availability setting holds Bootstrap. It binds the handlers upon the first
   * invocation; `enable` without a conversation reports its own absence.
   */
  bindBootstrap?: () => Promise<void>
  /**
   * Lazy binder for the browser implementation, supplied only when the host
   * exposes the browser capability. Mutations without approval wiring are
   * refused truthfully; reads need none.
   */
  bindBrowser?: () => Promise<void>
}

/**
 * Establish the capability declarations independently of the legacy chat
 * lifecycle, and register the lazy implementation initializers. Returns the
 * namespaces declared, in a deterministic order.
 */
export const initializeProductionCapabilityProvider = (
  options: ProductionCapabilityProviderOptions,
  hierarchy: MoriartyHierarchyRegistry = moriartyHierarchy
): string[] => {
  const declared: string[] = []

  // Bash: declared unconditionally for the shared inventory; engine-originated
  // execution through the bridge is refused by the authorization gate above
  // until operator authorization handling exists (Week52 Assignment 3).
  declareBashCapabilities(hierarchy)
  hierarchy.registerImplementationInitializer("bash", async () => {
    bindChatIndependentBash(options, hierarchy)
  })
  declared.push("bash")

  // Git: declared when a workspace root exists; its implementation binds lazily
  // upon invocation against the participant's own workspace. Mutations without
  // host authorization are refused truthfully; readings need none.
  if (options.workspaceRoot.length > 0)
  {
    declareGitCapabilities(hierarchy)
    hierarchy.registerImplementationInitializer("git", async () => {
      const view = new WorkspaceView(options.workspaceRoot)
      const service = createHierarchicalGitExecutionService({ view })
      bindGitHandlers(service, view, undefined, "", hierarchy)
    })
    declared.push("git")
  }

  // Bootstrap and browser are declared only when the host holds them, so a
  // disabled Bootstrap or an absent browser capability stays absent from the
  // inventory, exactly as the legacy offering rule states.
  if (options.bindBootstrap !== undefined)
  {
    declareBootstrapCapabilities(hierarchy)
    hierarchy.registerImplementationInitializer("bootstrap", options.bindBootstrap)
    declared.push("bootstrap")
  }

  if (options.bindBrowser !== undefined)
  {
    declareBrowserCapabilities(hierarchy)
    hierarchy.registerImplementationInitializer("browser", options.bindBrowser)
    declared.push("browser")
  }

  return declared
}

/**
 * The chat-independent bash implementation: a managed execution engine with
 * the documented defaults, scoped and authorized to the participant's own
 * workspace roots. The scope's conversation identity is the connected
 * participant, so execution provenance is observable and never fabricated as
 * a chat conversation.
 */
const bindChatIndependentBash = (
  options: ProductionCapabilityProviderOptions,
  hierarchy: MoriartyHierarchyRegistry
): void => {
  const config = DEFAULT_COMMAND_CONFIG
  const engine = new ManagedExecutionEngine({ config })

  const scope = (): ManagedCommandScope => ({
    projectId: path.basename(options.workspaceRoot) || options.workspaceRoot,
    conversationId: options.participant,
    ownerId: options.participant,
    securityContextId: options.participant,
    workspaceRoots: [options.workspaceRoot]
  })

  const authorization = (): AuthorizationSnapshot => ({
    ticketId: `participant-${options.participant}`,
    scope: scope(),
    mode: "allow",
    workspaceRoots: [options.workspaceRoot],
    grantedAt: new Date().toISOString()
  })

  const managed: BashToolManagedOptions = { engine, config, scope, authorization }

  bindBashHandlers(managed, hierarchy)
}