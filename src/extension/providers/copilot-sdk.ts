import * as os from "os"
import * as path from "path"
import { env, Uri } from "vscode"

import { logger } from "../../common/logger"
import { CopilotSdkStatus } from "../../common/messaging/protocol"
import {
  COPILOT_SDK_VERSION,
  CopilotSdkClient,
  CopilotSdkSession,
  OptionalComponentInstaller
} from "../optional/component-installer"

const statusWithComponent = (
  connected: boolean,
  installer: OptionalComponentInstaller,
  extra: Partial<CopilotSdkStatus> = {}
): CopilotSdkStatus => 
{
  const component = installer.status()
  return {
    connected,
    sdkInstalled: component.installed,
    sdkInstalledVersion: component.installedVersion,
    sdkPinnedVersion: COPILOT_SDK_VERSION,
    sdkState: component.state,
    sdkProgress: component.progress,
    sdkPhase: component.phase,
    statusMessage: extra.statusMessage ?? component.message,
    ...extra
  }
}

export class CopilotSdkAuth 
{
  private readonly flows = new Map<
    string,
    { client: CopilotSdkClient; session: CopilotSdkSession; browserOpened: boolean }
  >()

  constructor(
    private readonly _installer: OptionalComponentInstaller =
      new OptionalComponentInstaller()
  ) 
{}

  public status(): Promise<CopilotSdkStatus> 
{
    const component = this._installer.status()
    if (!component.installed) 
{
      return Promise.resolve(statusWithComponent(false, this._installer))
    }
    return this.withClient(async (client) => 
{
      const auth = await client.getAuthStatus()
      return statusWithComponent(auth.isAuthenticated, this._installer, {
        authType: auth.authType,
        login: auth.login,
        statusMessage: auth.statusMessage
      })
    }).catch((error) => statusWithComponent(false, this._installer, {
      signInStep: "error",
      statusMessage: error instanceof Error ? error.message : String(error)
    }))
  }

  public install(): Promise<CopilotSdkStatus> 
{
    return this._installer.install(false).then(() =>
      statusWithComponent(false, this._installer)
    )
  }

  public update(): Promise<CopilotSdkStatus> 
{
    return this._installer.install(true).then(() =>
      statusWithComponent(false, this._installer)
    )
  }

  public uninstall(): Promise<CopilotSdkStatus> 
{
    return this._installer.uninstall().then(() =>
      statusWithComponent(false, this._installer)
    )
  }

  private async withClient<T>(run: (client: CopilotSdkClient) => Promise<T>): Promise<T> 
{
    const sdk = this._installer.loadSdk()
    const runtimePath = await this._installer.ensureRuntimePath()
    const client = new sdk.CopilotClient({
      mode: "empty",
      runtime: sdk.RuntimeConnection.forSpawnedStdio({
        path: runtimePath,
        baseDirectory: path.join(os.homedir(), ".copilot")
      })
    })
    if (!client.start) throw new Error("The optional Copilot SDK client cannot start.")
    await client.start()
    try 
{
      return await run(client)
    }
 finally 
{
      await client.stop?.().catch(() => undefined)
    }
  }

  public async signIn(): Promise<CopilotSdkStatus> 
{
    const component = this._installer.status()
    if (!component.installed) 
{
      return statusWithComponent(false, this._installer, {
        signInStep: "error",
        statusMessage: "Install the Copilot SDK before starting authentication."
      })
    }
    logger.info("[Copilot SDK] Starting GitHub browser sign-in")
    const sdk = this._installer.loadSdk()
    const runtimePath = await this._installer.ensureRuntimePath()
    const client = new sdk.CopilotClient({
      mode: "empty",
      runtime: sdk.RuntimeConnection.forSpawnedStdio({
        path: runtimePath,
        baseDirectory: path.join(os.homedir(), ".copilot")
      })
    })
    if (!client.start) throw new Error("The optional Copilot SDK client cannot start.")
    await client.start()
    try 
{
      const auth = await client.getAuthStatus()
      if (auth.isAuthenticated) 
{
        await client.stop?.().catch(() => undefined)
        return statusWithComponent(true, this._installer, {
          authType: auth.authType,
          login: auth.login,
          signInStep: "connected",
          statusMessage: "GitHub Copilot authentication completed."
        })
      }
      if (!client.createSession) throw new Error("The optional Copilot SDK client cannot create sessions.")
      const session = await client.createSession({
        tools: { availableTools: [], excludedTools: ["builtin:*", "mcp:*"] },
        permissions: { mode: "allow-all" },
        state: { infiniteSessions: { enabled: false } }
      })
      const begun = await session.rpc.accounts.login.begin({
        kind: "gitHub",
        method: "web"
      })
      this.flows.set(begun.flowId, {
        client,
        session,
        browserOpened: begun.step.kind === "open-url"
      })
      if (begun.step.kind === "open-url") 
{
        logger.info("[Copilot SDK] Opening GitHub authorization URL")
        await env.openExternal(Uri.parse(begun.step.url))
        return statusWithComponent(false, this._installer, {
          signInFlowId: begun.flowId,
          signInStep: "open-url",
          signInUrl: begun.step.url,
          statusMessage: "Complete GitHub authorization in your browser."
        })
      }
      return statusWithComponent(false, this._installer, {
        signInFlowId: begun.flowId,
        signInStep: begun.step.kind === "awaiting" ? "awaiting" : "awaiting",
        statusMessage: "Complete the Copilot SDK authorization flow."
      })
    }
 catch (error) 
{
      logger.error(`[Copilot SDK] Sign-in failed: ${error instanceof Error ? error.message : String(error)}`)
      await client.stop?.().catch(() => undefined)
      throw error
    }
  }

  public async poll(flowId: string): Promise<CopilotSdkStatus> 
{
    const entry = this.flows.get(flowId)
    if (!entry) 
{
      return statusWithComponent(false, this._installer, {
        signInStep: "cancelled",
        statusMessage: "Sign-in flow is not active."
      })
    }
    const { client, session } = entry
    try 
{
      const auth = await client.getAuthStatus()
      if (auth.isAuthenticated) 
{
        this.flows.delete(flowId)
        await session.disconnect().catch(() => undefined)
        await client.stop?.().catch(() => undefined)
        return statusWithComponent(true, this._installer, {
          signInFlowId: flowId,
          signInStep: "connected",
          authType: auth.authType,
          login: auth.login,
          statusMessage: "GitHub Copilot authentication completed."
        })
      }
      const step = await session.rpc.accounts.login.advance({ flowId })
      logger.info(`[Copilot SDK] Login advance step: ${step.kind}`)
      if (step.kind === "completed") 
{
        if (step.result?.status === "needs-plaintext-consent") 
{
          return statusWithComponent(false, this._installer, {
            signInFlowId: flowId,
            signInStep: "awaiting",
            needsPlaintextConsent: true,
            statusMessage: "Allow Moriarty to store the Copilot SDK credential?"
          })
        }
        if (step.result?.status === "needs-account-selection") 
{
          return statusWithComponent(false, this._installer, {
            signInFlowId: flowId,
            signInStep: "awaiting",
            statusMessage: "The SDK received credentials but needs account selection."
          })
        }
        if (step.result?.status === "completed") 
{
          const refreshed = await client.getAuthStatus()
          if (refreshed.isAuthenticated) 
{
            this.flows.delete(flowId)
            await session.disconnect().catch(() => undefined)
            await client.stop?.().catch(() => undefined)
            return statusWithComponent(true, this._installer, {
              signInFlowId: flowId,
              signInStep: "connected",
              authType: refreshed.authType,
              login: refreshed.login
            })
          }
        }
      }
      return statusWithComponent(false, this._installer, {
        signInFlowId: flowId,
        signInStep: "awaiting",
        statusMessage: "Waiting for GitHub authorization."
      })
    }
 catch (error) 
{
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`[Copilot SDK] Login polling failed: ${message}`)
      return statusWithComponent(false, this._installer, {
        signInFlowId: flowId,
        signInStep: "error",
        statusMessage: message
      })
    }
  }

  public async respondConsent(flowId: string, allow: boolean): Promise<CopilotSdkStatus> 
{
    const entry = this.flows.get(flowId)
    if (!entry) 
{
      return statusWithComponent(false, this._installer, {
        signInFlowId: flowId,
        signInStep: "cancelled"
      })
    }
    const step = await entry.session.rpc.accounts.login.advance({
      flowId,
      input: allow ? "allow" : "decline"
    })
    if (step.kind === "completed" && step.result?.status === "completed") 
{
      const auth = await entry.client.getAuthStatus()
      if (auth.isAuthenticated) 
{
        this.flows.delete(flowId)
        await entry.session.disconnect().catch(() => undefined)
        await entry.client.stop?.().catch(() => undefined)
        return statusWithComponent(true, this._installer, {
          signInFlowId: flowId,
          signInStep: "connected",
          authType: auth.authType,
          login: auth.login
        })
      }
    }
    if (step.kind === "completed" && step.result?.status === "declined") 
{
      return statusWithComponent(false, this._installer, {
        signInFlowId: flowId,
        signInStep: "cancelled",
        statusMessage: "Plaintext credential storage was declined."
      })
    }
    return statusWithComponent(false, this._installer, {
      signInFlowId: flowId,
      signInStep: "awaiting",
      needsPlaintextConsent: allow === false,
      statusMessage: allow
        ? "Waiting for the SDK to finish authentication."
        : "Plaintext credential storage was declined."
    })
  }

  public async cancel(flowId: string): Promise<CopilotSdkStatus> 
{
    const entry = this.flows.get(flowId)
    if (entry) 
{
      await entry.session.rpc.accounts.login.cancel({ flowId }).catch(() => undefined)
      await entry.session.disconnect().catch(() => undefined)
      this.flows.delete(flowId)
      await entry.client.stop?.().catch(() => undefined)
    }
    return statusWithComponent(false, this._installer, {
      signInFlowId: flowId,
      signInStep: "cancelled"
    })
  }
}
