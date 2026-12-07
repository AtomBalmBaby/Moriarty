import * as os from "os"
import * as path from "path"

import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk"
import { env, Uri } from "vscode"
import type { CopilotSession } from "@microsoft/copilot-sdk"

import { CopilotSdkStatus } from "../../common/messaging/protocol"
import { logger } from "../../common/logger"

const clientForSdk = () =>
  new CopilotClient({
    mode: "empty",
    runtime: RuntimeConnection.forInProcess({
      baseDirectory: path.join(os.homedir(), ".copilot")
    })
  })

export class CopilotSdkAuth {
  private readonly flows = new Map<
    string,
    { client: CopilotClient; session: CopilotSession; browserOpened: boolean }
  >()

  public async status(): Promise<CopilotSdkStatus> {
    logger.info("[Copilot SDK] Checking authentication status")
    const client = clientForSdk()
    try {
      await client.start()
      const auth = await client.getAuthStatus()
      let quota: unknown
      if (auth.isAuthenticated) {
        quota = await client.rpc.account.getQuota({}).catch(() => undefined)
      }
      logger.info(`[Copilot SDK] Authentication status: ${auth.isAuthenticated ? "connected" : "not connected"}${auth.login ? ` (${auth.login})` : ""}`)
      return {
        connected: auth.isAuthenticated,
        authType: auth.authType,
        login: auth.login,
        statusMessage: auth.statusMessage,
        ...(quota !== undefined ? { quota } : {})
      }
    } finally {
      await client.stop().catch(() => undefined)
    }
  }

  public async signIn(): Promise<CopilotSdkStatus> {
    logger.info("[Copilot SDK] Starting GitHub browser sign-in")
    const client = clientForSdk()
    await client.start()
    try {
      const status = await client.getAuthStatus()
      if (status.isAuthenticated) {
        await client.stop().catch(() => undefined)
        return {
          connected: true,
          authType: status.authType,
          login: status.login,
          statusMessage: status.statusMessage,
          signInStep: "connected"
        }
      }
      const session = await client.createSession({
        tools: { availableTools: [], excludedTools: ["builtin:*", "mcp:*"] },
        permissions: { mode: "allow-all" },
        state: { infiniteSessions: { enabled: false } }
      })
      const begun = await session.rpc.accounts.login.begin({
        kind: "gitHub",
        method: "web"
      })
      logger.info(`[Copilot SDK] Login flow started: ${begun.step.kind}`)
      this.flows.set(begun.flowId, {
        client,
        session,
        browserOpened: begun.step.kind === "open-url"
      })
      if (begun.step.kind === "open-url") {
        logger.info("[Copilot SDK] Opening GitHub authorization URL")
        await env.openExternal(Uri.parse(begun.step.url))
        return {
          connected: false,
          signInFlowId: begun.flowId,
          signInStep: "open-url",
          signInUrl: begun.step.url,
          statusMessage: "Complete GitHub authorization in your browser."
        }
      }
      if (begun.step.kind === "completed") {
        const auth = await client.getAuthStatus()
        if (auth.isAuthenticated) {
          this.flows.delete(begun.flowId)
          await session.disconnect().catch(() => undefined)
          await client.stop().catch(() => undefined)
          return {
            connected: true,
            authType: auth.authType,
            login: auth.login,
            signInFlowId: begun.flowId,
            signInStep: "connected"
          }
        }
      }
      return {
        connected: false,
        signInFlowId: begun.flowId,
        signInStep: begun.step.kind === "awaiting" ? "awaiting" : "awaiting",
        statusMessage: "Complete the Copilot SDK authorization flow."
      }
    } catch (error) {
      logger.error(`[Copilot SDK] Sign-in failed: ${error instanceof Error ? error.message : String(error)}`)
      await client.stop().catch(() => undefined)
      throw error
    }
  }

  public async poll(flowId: string): Promise<CopilotSdkStatus> {
    const entry = this.flows.get(flowId)
    if (!entry) {
      return { connected: false, signInStep: "cancelled", statusMessage: "Sign-in flow is not active." }
    }
    const { client, session } = entry
    try {
      const initialAuth = await client.getAuthStatus()
      if (initialAuth.isAuthenticated) {
        this.flows.delete(flowId)
        await session.disconnect().catch(() => undefined)
        await client.stop().catch(() => undefined)
        return {
          connected: true,
          authType: initialAuth.authType,
          login: initialAuth.login,
          signInFlowId: flowId,
          signInStep: "connected",
          statusMessage: "GitHub Copilot authentication completed."
        }
      }
      const step = await session.rpc.accounts.login.advance({ flowId })
      logger.info(`[Copilot SDK] Login advance step: ${step.kind}`)
      if (step.kind === "open-url") {
        await env.openExternal(Uri.parse(step.url))
        return {
          connected: false,
          signInFlowId: flowId,
          signInStep: "open-url",
          signInUrl: step.url
        }
      }
      if (step.kind === "awaiting") {
        return { connected: false, signInFlowId: flowId, signInStep: "awaiting" }
      }
      if (step.kind === "completed") {
        const auth = await client.getAuthStatus()
        if (auth.isAuthenticated) {
          this.flows.delete(flowId)
          await session.disconnect().catch(() => undefined)
          await client.stop().catch(() => undefined)
          return {
            connected: true,
            authType: auth.authType,
            login: auth.login,
            signInFlowId: flowId,
            signInStep: "connected"
          }
        }
        if (step.result.status === "needs-plaintext-consent") {
          logger.info("[Copilot SDK] Plaintext credential-storage consent is required")
          return {
            connected: false,
            signInFlowId: flowId,
            signInStep: "awaiting",
            needsPlaintextConsent: true,
            statusMessage: "Allow Moriarty to store the Copilot SDK credential in plaintext?"
          }
        }
        if (step.result.status === "needs-account-selection") {
          return {
            connected: false,
            signInFlowId: flowId,
            signInStep: "awaiting",
            statusMessage: "The SDK received credentials but needs account selection."
          }
        }
      }
      return {
        connected: false,
        signInFlowId: flowId,
        signInStep: "awaiting",
        statusMessage: "Waiting for GitHub authorization."
      }
    } catch (error) {
      logger.error(`[Copilot SDK] Login polling failed: ${error instanceof Error ? error.message : String(error)}`)
      const auth = await client.getAuthStatus().catch(() => undefined)
      if (auth?.isAuthenticated) {
        this.flows.delete(flowId)
        await session.disconnect().catch(() => undefined)
        await client.stop().catch(() => undefined)
        return {
          connected: true,
          authType: auth.authType,
          login: auth.login,
          signInFlowId: flowId,
          signInStep: "connected",
          statusMessage: "GitHub Copilot authentication completed."
        }
      }
      if (
        error instanceof Error &&
        /unknown|completed login flow/i.test(error.message)
      ) {
        entry.browserOpened = true
        return {
          connected: false,
          signInFlowId: flowId,
          signInStep: "awaiting",
          statusMessage: "Waiting for the SDK to finish storing GitHub authorization."
        }
      }
      return {
        connected: false,
        signInFlowId: flowId,
        signInStep: "error",
        statusMessage: error instanceof Error ? error.message : String(error)
      }
    }
  }

  public async respondConsent(
    flowId: string,
    allow: boolean
  ): Promise<CopilotSdkStatus> {
    const entry = this.flows.get(flowId)
    if (!entry) {
      return {
        connected: false,
        signInFlowId: flowId,
        signInStep: "cancelled",
        statusMessage: "Sign-in flow is no longer active."
      }
    }
    try {
      logger.info(`[Copilot SDK] Plaintext credential-storage consent: ${allow ? "allowed" : "declined"}`)
      const step = await entry.session.rpc.accounts.login.advance({
        flowId,
        input: allow ? "allow" : "decline"
      })
      if (step.kind === "completed" && step.result.status === "completed") {
        const auth = await entry.client.getAuthStatus()
        if (auth.isAuthenticated) {
          this.flows.delete(flowId)
          await entry.session.disconnect().catch(() => undefined)
          await entry.client.stop().catch(() => undefined)
          return {
            connected: true,
            authType: auth.authType,
            login: auth.login,
            signInFlowId: flowId,
            signInStep: "connected",
            statusMessage: "GitHub Copilot authentication completed."
          }
        }
      }
      if (step.kind === "completed" && step.result.status === "declined") {
        return {
          connected: false,
          signInFlowId: flowId,
          signInStep: "cancelled",
          statusMessage: "Plaintext credential storage was declined."
        }
      }
      return {
        connected: false,
        signInFlowId: flowId,
        signInStep: "awaiting",
        needsPlaintextConsent: allow === false,
        statusMessage: allow
          ? "Waiting for the SDK to finish authentication."
          : "Plaintext credential storage was declined."
      }
    } catch (error) {
      logger.error(`[Copilot SDK] Consent response failed: ${error instanceof Error ? error.message : String(error)}`)
      return {
        connected: false,
        signInFlowId: flowId,
        signInStep: "error",
        statusMessage: error instanceof Error ? error.message : String(error)
      }
    }
  }

  public async cancel(flowId: string): Promise<CopilotSdkStatus> {
    const entry = this.flows.get(flowId)
    if (entry) {
      await entry.session.rpc.accounts.login.cancel({ flowId }).catch(() => undefined)
      await entry.session.disconnect().catch(() => undefined)
      this.flows.delete(flowId)
      await entry.client.stop().catch(() => undefined)
    }
    return { connected: false, signInFlowId: flowId, signInStep: "cancelled" }
  }
}
