import React from "react"
import { useTranslation } from "react-i18next"
import {
  VSCodeDropdown,
  VSCodeOption,
  VSCodeTextField} from "@vscode/webview-ui-toolkit/react"

import { EVENT_NAME } from "../../common/constants"
import {
  copilotCompactCost,
  copilotPricingTooltip,
  sortCopilotModels
} from "../../common/copilot-model-pricing"
import { ContextUsageStatus, ContextWindowStatus } from "../../common/messaging/protocol"
import { reconcileSelectedModel, usesEndpoint } from "../../common/provider-validation"
import type { CopilotModelBilling } from "../../extension/inference/types"
import { useModels } from "../hooks/useModels"
import { useProviders } from "../hooks/useProviders"
import { emit } from "../messaging"
import { compactCount } from "../utils"

import styles from "../styles/providers.module.css"

export const ProviderSelect = ({
  contextWindow,
  conversationModelName,
  contextUsage,
}: {
  contextWindow?: ContextWindowStatus | null
  conversationModelName?: string
    contextUsage?: ContextUsageStatus | null
}) => 
{
  const { t } = useTranslation()
  const { models } = useModels()
  const {
    getProvidersByType,
    setActiveChatProvider,
    providers,
    chatProvider,
    listModels
  } = useProviders()

  const chatProviders = Object.values(getProvidersByType("chat"))
    .sort((a, b) => a.modelName.localeCompare(b.modelName))

  const isActiveProviderInList = chatProvider && chatProviders.some(p => p.id === chatProvider.id)
  // Preserve an unavailable or pending active provider; discovery must not
  // silently substitute a different provider.
  const effectiveProvider = chatProvider || null
  const providerOptions = chatProvider && !isActiveProviderInList
    ? [chatProvider, ...chatProviders]
    : chatProviders

  // A provider's own model comes first; the catalogue only fills a blank.
  const modelFor = (provider: { provider: string; modelName: string }) =>
    provider.modelName ||
    models[provider.provider as keyof typeof models]?.models?.[0] ||
    ""



  // A server (local, or a paired device) is asked what it has; a hosted
  // API's models come from the catalogue.
  const servesModels =
    !!effectiveProvider &&
    (effectiveProvider.provider === "copilot" ||
      usesEndpoint(effectiveProvider.provider, "chat"))
  const [endpointModels, setEndpointModels] = React.useState<string[]>([])
  const [endpointLabels, setEndpointLabels] = React.useState<Record<string, string>>({})
  const [endpointBilling, setEndpointBilling] = React.useState<Record<string, CopilotModelBilling>>({})
  const [endpointContextWindows, setEndpointContextWindows] = React.useState<Record<string, { total?: number; prompt?: number; output?: number }>>({})
  const endpointKey = effectiveProvider
    ? [
        effectiveProvider.id,
        effectiveProvider.provider,
        effectiveProvider.apiProtocol,
        effectiveProvider.apiHostname,
        effectiveProvider.apiPort,
        effectiveProvider.apiPath,
        effectiveProvider.deviceId,
        effectiveProvider.copilotTransport,
        effectiveProvider.copilotContextTier,
        effectiveProvider.copilotAutoLowestCost ? "auto" : "manual",
        effectiveProvider.modelName || ""
      ].join("|")
    : ""
  const reconciliationKey = React.useRef("")
  React.useEffect(() => 
{
    if (!effectiveProvider || !servesModels) 
{
      setEndpointModels([])
      setEndpointLabels({})
      setEndpointBilling({})
      setEndpointContextWindows({})
      return
    }
    let cancelled = false
    listModels(effectiveProvider).then((result) => 
{
      if (cancelled) return
      setEndpointLabels(result.labels || {})
      setEndpointBilling(result.billing || {})
      setEndpointContextWindows(result.contextWindows || {})
      const nextModels = effectiveProvider.provider === "copilot"
        ? sortCopilotModels(
            result.models.map((id) => ({
              id,
              name: result.labels?.[id] || id,
              contextWindow: result.contextWindows?.[id]?.total,
              promptContextWindow: result.contextWindows?.[id]?.prompt,
              totalContextWindow: result.contextWindows?.[id]?.total,
              billing: result.billing?.[id]
            })),
            result.contextWindows
          ).map((model) => model.id)
        : result.models
      const reconciliation = reconcileSelectedModel(effectiveProvider.modelName, {
        models: nextModels,
        error: result.error
      })
      setEndpointModels(nextModels)
      const reconciliationIdentity = `${endpointKey}|${effectiveProvider.modelName || ""}|${reconciliation.state}`
      if (reconciliation.state === "replace" && reconciliationKey.current !== reconciliationIdentity)
      {
        reconciliationKey.current = reconciliationIdentity
        setActiveChatProvider({
          ...effectiveProvider,
          modelName: reconciliation.modelName
        })
      }
    })
    return () => 
    {
      cancelled = true
    }
  }, [endpointKey])

  const providerModels = servesModels
    ? endpointModels
    : models[effectiveProvider?.provider as keyof typeof models]?.models || []

  // The active provider is the one source of truth for the model, so this
  // dropdown, the providers tab and a device's chips always agree.
  const selectedModel =
    (effectiveProvider?.copilotAutoLowestCost === true
      ? conversationModelName
      : undefined) ||
    effectiveProvider?.modelName ||
    ""

  const handleChangeChatProvider = (e: unknown): void => 
{
    const event = e as React.ChangeEvent<HTMLSelectElement>
    const value = event.target.value
    const provider = providers[value]
    setActiveChatProvider({
      ...provider,
      modelName: modelFor(provider)
    })
  }

  // The line shows the size planning uses; the tooltip says what that number is a claim about.
  const contextSizeText = contextWindow
    ? t(contextWindow.basis === "assumed-default" ? "context-size-approx-value" : "context-size-value", {
        size: compactCount(contextWindow.tokens)
      })
    : undefined
  const contextSizeTitle = contextWindow
    ? [
        contextWindow.basis === "user-setting"
          ? t("context-size-user-title", { size: compactCount(contextWindow.tokens) })
          : contextWindow.confirmed
            ? t("context-size-title", { size: compactCount(contextWindow.tokens) })
            : t("context-size-unconfirmed-title", { size: compactCount(contextWindow.tokens) }),
        contextWindow.advertised === undefined
          ? ""
          : t("context-size-advertised", { advertised: compactCount(contextWindow.advertised) }),
                contextWindow.slots === undefined ? "" : t("context-size-slots", { slots: contextWindow.slots }),
        ...(contextUsage ? [t("context-projection-display", {
            capacity: compactCount(contextUsage.capacity ?? contextWindow?.tokens ?? 0),
            planningBudget: compactCount(contextUsage.planningBudget ?? 0),
            used: compactCount(contextUsage.tokens),
            projectedThreshold: compactCount(contextUsage.projectedThreshold ?? 0),
            thresholdPercent: contextUsage.thresholdPercent ?? 0,
            stale: contextUsage.removedStale ?? 0,
            valid: contextUsage.removedValid ?? 0,
            favourites: compactCount(contextUsage.compactedFavourites ?? 0)
          })] : [])
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined

  if (chatProviders.length === 0 && !chatProvider)
  {
    return (
      <div className={styles.noProviderNotice}>
        <i className="codicon codicon-warning" />
        <span>{t("no-chat-provider")}</span>
        <button
          type="button"
          className={styles.linkButton}
          onClick={() => emit(EVENT_NAME.moriartyOpenProviders)}
        >
          {t("set-up-provider")}
        </button>
      </div>
    )
  }

  return (
    <div className={styles.providerSelector}>
      <div className={styles.providerSelectorProvider}>
        <i
          className="codicon codicon-server-environment"
          title={t("chat-provider")}
        />
        <VSCodeDropdown
          value={effectiveProvider?.id || ""}
          name="provider"
          onChange={handleChangeChatProvider}
        >
          {providerOptions.map((provider, index) => (
            <VSCodeOption key={index} value={provider.id}>
              {t(provider.label)}
            </VSCodeOption>
          ))}
        </VSCodeDropdown>
      </div>
      <div>
        {effectiveProvider?.id && providerModels.length > 0 ? (
          <VSCodeDropdown
            value={selectedModel || ""}
            title={selectedModel || ""}
            name="model"
            disabled={effectiveProvider.copilotAutoLowestCost === true}
            onChange={(e: unknown) => 
{
              const event = e as React.ChangeEvent<HTMLSelectElement>
              if (effectiveProvider && event.target.value !== selectedModel) 
{
                setActiveChatProvider({
                  ...effectiveProvider,
                  modelName: event.target.value
                })
              }
            }}
          >
            {(selectedModel && !providerModels.includes(selectedModel)
              ? [selectedModel, ...providerModels]
              : providerModels
            ).map((model: string, index: number) => (
              <VSCodeOption
                key={index}
                value={model}
                title={model === selectedModel && !providerModels.includes(model)
                  ? `Selected model "${model}" is unavailable. Choose an available model explicitly.`
                  : effectiveProvider.provider === "copilot"
                    ? copilotPricingTooltip(endpointBilling[model], endpointContextWindows[model])
                    : undefined}
              >
                {endpointLabels[model] || model}
                {effectiveProvider.provider === "copilot" && copilotCompactCost(endpointBilling[model]) &&
                  ` · ${copilotCompactCost(endpointBilling[model])}`}
              </VSCodeOption>
            ))}
          </VSCodeDropdown>
        ) : (
          <VSCodeTextField
            value={selectedModel}
            placeholder={t("enter-model-name")}
            onChange={(e: unknown) => 
{
              const event = e as React.ChangeEvent<HTMLInputElement>
              const value = event.target.value.trim()
              if (!value || value === selectedModel) return
              if (effectiveProvider) 
{
                setActiveChatProvider({
                  ...effectiveProvider,
                  modelName: value
                })
              }
            }}
          />
        )}
      </div>
      {contextWindow && (
        <span
          className={styles.contextSize}
          title={contextSizeTitle}
          aria-label={contextSizeTitle}
        >
          {contextSizeText}
        </span>
      )}
    </div>
  )
}
