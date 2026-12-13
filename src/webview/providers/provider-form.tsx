import React, { useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { TextFieldType } from "@vscode/webview-ui-toolkit"
import {
  VSCodeButton,
  VSCodeCheckbox,
  VSCodeDropdown,
  VSCodeOption,
  VSCodeTextField
} from "@vscode/webview-ui-toolkit/react"

import {
  API_PROVIDERS,
  DEFAULT_PROVIDER_FORM_VALUES,
  FIM_TEMPLATE_FORMAT,
  PROVIDER_DISPLAY_NAMES
} from "../../common/constants"
import {
  copilotCompactCost,
  copilotPricingTooltip,
  selectLowestCopilotModel,
  sortCopilotModels} from "../../common/copilot-model-pricing"
import {
  ChatGPTPlanStatus,
  CopilotSdkStatus,
  ProviderTestResult
} from "../../common/messaging/protocol"
import { pickModel } from "../../common/model-pick"
import {
  describeProviderEndpoint,
  expectsApiKey,
  getEndpointDefaults,
  hasConfigurableEndpoint,
  isChatGPTPlanProvider,
  isCopilotProvider,
  isP2pProvider,
  isRemoteProvider,
  normalizeProvider,
  PROVIDER_TYPES,
  ProviderField,
  supportsReasoningEffort,
  supportsReasoningTokenBudget,
  supportsType,
  validateProvider
} from "../../common/provider-validation"
import { REASONING_BUDGET_OPTIONS } from "../../common/reasoning-budget"
import { MoriartyProvider } from "../../common/types"
import type { CopilotModelBilling } from "../../extension/inference/types"
import { useDevices } from "../hooks/useDevices"
import { useProviders } from "../hooks/useProviders"

import { ProviderTestBadge } from "./provider-test-badge"

import styles from "../styles/providers.module.css"

type InputEvent = Event | React.FormEvent<HTMLElement>

const valueOf = (e: InputEvent) =>
  (e as unknown as React.ChangeEvent<HTMLInputElement>).target.value

interface ProviderFormProps {
  /** The draft to open with; `id` empty means "new". */
  initial: MoriartyProvider
  onClose: () => void
  onSaved?: (provider: MoriartyProvider) => void
}

export const ProviderForm = ({ initial, onClose, onSaved }: ProviderFormProps) => 
{
  const { t } = useTranslation()
  const {
    saveProvider,
    updateProvider,
    testProvider,
    listModels,
    getChatGPTPlanStatus,
    signInChatGPTPlan,
    signOutChatGPTPlan,
    getCopilotSdkStatus,
    signInCopilotSdk,
    pollCopilotSdkSignIn,
    cancelCopilotSdkSignIn,
    respondCopilotSdkConsent,
    installCopilotSdk,
    updateCopilotSdk,
    uninstallCopilotSdk
  } = useProviders()
  const { devices } = useDevices()
  const isEditing = !!initial.id

  const [draft, setDraft] = useState<MoriartyProvider>({
    ...DEFAULT_PROVIDER_FORM_VALUES,
    ...initial
  })
  const [touched, setTouched] = useState<Set<ProviderField>>(new Set())
  const [submitted, setSubmitted] = useState(false)
  const [serverErrors, setServerErrors] = useState<
    Partial<Record<ProviderField, string>>
  >({})
  const [showKey, setShowKey] = useState(false)
  const [saving, setSaving] = useState(false)

  const [models, setModels] = useState<string[]>([])
  const [modelLabels, setModelLabels] = useState<Record<string, string>>({})
  const [modelContextTiers, setModelContextTiers] = useState<Record<string, string[]>>({})
  const [modelContextWindows, setModelContextWindows] = useState<Record<string, { total?: number; prompt?: number; output?: number }>>({})
  const [modelBilling, setModelBilling] = useState<Record<string, CopilotModelBilling>>({})
  const [modelsError, setModelsError] = useState<string | undefined>()
  const [modelsLoading, setModelsLoading] = useState(false)
  const [customModel, setCustomModel] = useState(false)

  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null)
  const [planStatus, setPlanStatus] = useState<ChatGPTPlanStatus | null>(null)
  const [planAuthLoading, setPlanAuthLoading] = useState(false)
  const [planAuthError, setPlanAuthError] = useState<string | undefined>()
  const [copilotStatus, setCopilotStatus] = useState<CopilotSdkStatus | null>(null)
  const [copilotAuthLoading, setCopilotAuthLoading] = useState(false)

  const normalized = useMemo(() => normalizeProvider(draft), [draft])
  const validation = useMemo(() => validateProvider(normalized), [normalized])
  const endpoint = describeProviderEndpoint(normalized)
  const isP2p = isP2pProvider(draft.provider)
  const isRemote = isRemoteProvider(draft.provider)
  const isChatGPTPlan = isChatGPTPlanProvider(draft.provider)
  const isCopilot = isCopilotProvider(draft.provider)
  const showEndpointFields = hasConfigurableEndpoint(draft.provider, draft.type)
  const device = isP2p ? devices.find((d) => d.id === draft.deviceId) : undefined

  useEffect(() => 
{
    let cancelled = false
    if (!isChatGPTPlan) 
{
      setPlanStatus(null)
      setPlanAuthError(undefined)
      return
    }
    getChatGPTPlanStatus()
      .then((status) => 
{
        if (!cancelled) setPlanStatus(status)
      })
      .catch((error) => 
{
        if (!cancelled) 
{
          setPlanStatus(null)
          setPlanAuthError(String(error))
        }
      })
    return () => 
{
      cancelled = true
    }
  }, [isChatGPTPlan])

  useEffect(() => 
{
    let cancelled = false
    if (!isCopilot) 
{
      setCopilotStatus(null)
      return
    }
    getCopilotSdkStatus()
      .then((status) => 
{
        if (!cancelled) setCopilotStatus(status)
      })
      .catch(() => undefined)
    return () => 
{
      cancelled = true
    }
  }, [isCopilot])

  const errorFor = (field: ProviderField) =>
    serverErrors[field] ||
    (submitted || touched.has(field) ? validation.errors[field] : undefined)

  const update = (patch: Partial<MoriartyProvider>) => 
{
    setServerErrors({})
    setTestResult(null)
    setDraft((current) => ({ ...current, ...patch }))
    setTouched((current) => 
{
      const next = new Set(current)
      for (const key of Object.keys(patch)) next.add(key as ProviderField)
      return next
    })
  }

  /**
   * Switching the provider or type swaps in that server's usual address, but
   * only over values the user has not typed themselves.
   */
  const previousDefaults = useRef(
    getEndpointDefaults(draft.provider, draft.type)
  )
  const changeProviderOrType = (patch: Partial<MoriartyProvider>) => 
{
    const next = { ...draft, ...patch }
    const defaults = getEndpointDefaults(next.provider, next.type)
    const before = previousDefaults.current
    const untouched = (field: ProviderField) =>
      !draft[field] || draft[field] === before?.[field as keyof typeof before]

    const endpointPatch: Partial<MoriartyProvider> = {}
    if (defaults) 
{
      if (untouched("apiHostname")) endpointPatch.apiHostname = defaults.apiHostname
      if (untouched("apiPort")) endpointPatch.apiPort = defaults.apiPort
      if (untouched("apiPath")) endpointPatch.apiPath = defaults.apiPath
      if (untouched("apiProtocol")) 
{
        endpointPatch.apiProtocol = defaults.apiProtocol || "http"
      }
    }
    if (next.type === "fim" && !next.fimTemplate) 
{
      endpointPatch.fimTemplate = FIM_TEMPLATE_FORMAT.automatic
    }
    previousDefaults.current = defaults
    update({ ...patch, ...endpointPatch })
  }

  // Ask the server what it serves whenever the address changes. Debounced:
  // the user is typing a hostname, not submitting one.
  const listKey = [
    draft.provider,
    draft.type,
    draft.deviceId,
    draft.apiHostname,
    draft.apiPort,
    draft.apiProtocol,
    draft.apiKey,
    isCopilot ? (copilotStatus?.sdkInstalled ? "sdk-installed" : "sdk-missing") : "",
    isChatGPTPlan ? (planStatus?.sharing ? "plan-ready" : "plan-blocked") : ""
  ].join("|")
  useEffect(() => 
{
    let cancelled = false
    const probe = normalizeProvider(draft)
    if (isChatGPTPlan && !planStatus?.sharing) 
{
      setModels([])
      setModelLabels({})
      setModelContextTiers({})
      setModelContextWindows({})
      setModelBilling({})
      setModelsError(undefined)
      setModelsLoading(false)
      return
    }
    if ((showEndpointFields && !probe.apiHostname) || (isP2p && !probe.deviceId)) 
{
      setModels([])
      setModelContextTiers({})
      setModelContextWindows({})
      setModelBilling({})
      return
    }
    setModelsLoading(true)
    const timer = setTimeout(() => 
{
      listModels(probe).then((result) => 
{
        if (cancelled) return
        setModelLabels(result.labels || {})
        setModelContextTiers(result.contextTiers || {})
        setModelContextWindows(result.contextWindows || {})
        setModelBilling(result.billing || {})
        const sorted = isCopilot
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
        setModels(sorted)
        setModelsError(result.error)
        setModelsLoading(false)
        // A preset leaves the model blank so the first thing the server
        // actually has gets picked.
        if (isCopilot && draft.copilotAutoLowestCost) 
{
          const selected = selectLowestCopilotModel(
            sorted.map((id) => ({
              id,
              name: result.labels?.[id] || id,
              contextWindow: result.contextWindows?.[id]?.total,
              promptContextWindow: result.contextWindows?.[id]?.prompt,
              totalContextWindow: result.contextWindows?.[id]?.total,
              billing: result.billing?.[id]
            })),
            65536,
            result.contextWindows
          )
          if (selected) 
{
            setModelsError(undefined)
            setDraft((current) => ({ ...current, modelName: selected.id }))
          }
 else 
{
            setModelsError(
              "Automatic selection requires fresh, comparable Copilot input and output pricing and at least 65,536 usable prompt tokens."
            )
          }
        }
 else if (!draft.modelName && result.models.length) 
{
          const chosen = pickModel(sorted, draft.type)
          if (chosen) setDraft((current) => ({ ...current, modelName: chosen }))
        }
      })
    }, 350)
    return () => 
{
      cancelled = true
      clearTimeout(timer)
    }
  }, [listKey])

  const modelInList = models.includes(draft.modelName)
  const planModelUnavailable =
    isChatGPTPlan &&
    !!planStatus?.sharing &&
    !modelsLoading &&
    (!!modelsError || models.length === 0 || !modelInList)
  const showModelDropdown =
    models.length > 0 && (isChatGPTPlan || !customModel)

  const handlePlanSignIn = async () => 
{
    setPlanAuthLoading(true)
    setPlanAuthError(undefined)
    try 
{
      const status = await signInChatGPTPlan()
      setPlanStatus(status)
      if (!status.sharing) 
{
        setPlanAuthError(
          "ChatGPT sign-in succeeded, but plan usage was not authorized."
        )
      }
    }
 catch (error) 
{
      setPlanAuthError(String(error))
    }
 finally 
{
      setPlanAuthLoading(false)
    }
  }

  const handlePlanSignOut = async () => 
{
    setPlanAuthLoading(true)
    setPlanAuthError(undefined)
    try 
{
      const status = await signOutChatGPTPlan()
      setPlanStatus(status)
      setModels([])
      setModelLabels({})
      setDraft((current) => ({ ...current, modelName: "" }))
    }
 catch (error) 
{
      setPlanAuthError(String(error))
    }
 finally 
{
      setPlanAuthLoading(false)
    }
  }

  const handleCopilotSignIn = async () => 
{
    setCopilotAuthLoading(true)
    try 
{
      setCopilotStatus(await signInCopilotSdk())
    }
 catch (error) 
{
      setCopilotStatus({
        connected: false,
        signInStep: "error",
        statusMessage: error instanceof Error ? error.message : String(error)
      })
    }
 finally 
{
      setCopilotAuthLoading(false)
    }
  }

  const handleCopilotCancel = async () => 
{
    const flowId = copilotStatus?.signInFlowId
    if (!flowId) return
    setCopilotStatus(await cancelCopilotSdkSignIn(flowId))
  }

  const handleCopilotSdkInstall = async () => 
{
    setCopilotAuthLoading(true)
    setCopilotStatus((current) => ({
      ...current,
      connected: false,
      sdkState: "installing",
      sdkProgress: 5,
      statusMessage: "Installing the Copilot SDK..."
    }))
    try 
{
      const installed = await installCopilotSdk()
      setCopilotStatus(installed)
      if (installed.sdkInstalled) 
{
        const refreshed = await getCopilotSdkStatus().catch(() => installed)
        setCopilotStatus(refreshed)
      }
    }
 catch (error) 
{
      setCopilotStatus((current) => ({
        ...current,
        connected: false,
        sdkInstalled: false,
        sdkState: "error",
        sdkProgress: 0,
        statusMessage: error instanceof Error
          ? `Copilot SDK installation failed: ${error.message}`
          : "Copilot SDK installation failed."
      }))
    }
 finally 
{
      setCopilotAuthLoading(false)
    }
  }

  const handleCopilotSdkUpdate = async () => 
{
    setCopilotAuthLoading(true)
    setCopilotStatus((current) => ({
      ...current,
      connected: false,
      sdkState: "updating",
      sdkProgress: 5,
      statusMessage: "Updating the Copilot SDK..."
    }))
    try 
{
      setCopilotStatus(await updateCopilotSdk())
    }
 finally 
{
      setCopilotAuthLoading(false)
    }
  }

  const handleCopilotSdkUninstall = async () => 
{
    setCopilotAuthLoading(true)
    setCopilotStatus((current) => ({
      ...current,
      connected: false,
      sdkState: "uninstalling",
      sdkProgress: 50,
      statusMessage: "Uninstalling the Copilot SDK..."
    }))
    try 
{
      setCopilotStatus(await uninstallCopilotSdk())
    }
 finally 
{
      setCopilotAuthLoading(false)
    }
  }

  const handleCopilotConsent = async (allow: boolean) => 
{
    const flowId = copilotStatus?.signInFlowId
    if (!flowId) return
    setCopilotAuthLoading(true)
    try 
{
      setCopilotStatus(await respondCopilotSdkConsent(flowId, allow))
    }
 finally 
{
      setCopilotAuthLoading(false)
    }
  }

  useEffect(() => 
{
    const flowId = copilotStatus?.signInFlowId
    if (!isCopilot || !flowId || copilotStatus.signInStep === "connected" || copilotStatus.needsPlaintextConsent) return
    const timer = window.setInterval(async () => 
{
      const status = await pollCopilotSdkSignIn(flowId).catch(() => undefined)
      if (status) setCopilotStatus(status)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [isCopilot, copilotStatus?.signInFlowId, copilotStatus?.signInStep, copilotStatus?.needsPlaintextConsent])

  useEffect(() => 
{
    if (
      !isCopilot ||
      (copilotStatus?.sdkState !== "installing" &&
        copilotStatus?.sdkState !== "updating")
    ) return
    const timer = window.setInterval(async () => 
{
      const status = await getCopilotSdkStatus().catch(() => undefined)
      if (status) setCopilotStatus((current) => ({
        ...current,
        ...status
      }))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [isCopilot, copilotStatus?.sdkState])

  const handleTest = async () => 
{
    setSubmitted(true)
    if (!validation.valid || planModelUnavailable) return
    setTesting(true)
    setTestResult(null)
    setTestResult(await testProvider(normalized))
    setTesting(false)
  }

  const handleSubmit = async (e: React.FormEvent) => 
{
    e.preventDefault()
    setSubmitted(true)
    if (!validation.valid || planModelUnavailable || saving) return
    setSaving(true)
    const result = isEditing
      ? await updateProvider(normalized)
      : await saveProvider(normalized)
    setSaving(false)
    if (!result.success) 
{
      setServerErrors(result.errors || { id: t("unknown-error") })
      return
    }
    if (result.provider) onSaved?.(result.provider)
    onClose()
  }

  const field = (
    name: ProviderField,
    label: string,
    control: React.ReactNode,
    hint?: string
  ) => 
{
    const error = errorFor(name)
    return (
      <div className={`${styles.field} ${error ? styles.fieldInvalid : ""}`}>
        <label htmlFor={name}>{label}</label>
        {control}
        {error ? (
          <span className={styles.fieldError} role="alert">
            {error}
          </span>
        ) : hint ? (
          <span className={styles.fieldHint}>{hint}</span>
        ) : null}
      </div>
    )
  }

  // A device provider is made from the device's card, where the id comes
  // from; it is not something to pick from a list.
  const providerOptions = Object.values(API_PROVIDERS)
    .filter(
      (name) =>
        (supportsType(name, draft.type) && !isP2pProvider(name)) ||
        name === draft.provider
    )
    .sort((a, b) => PROVIDER_DISPLAY_NAMES[a].localeCompare(PROVIDER_DISPLAY_NAMES[b]))

  // A provider asked for a reasoning token budget is offered the count ladder
  // rather than effort words, because that is what its server takes.
  const tokenBudgets =
    (draft.type === "chat" || draft.type === "intent") && supportsReasoningTokenBudget(draft)

  return (
    <form onSubmit={handleSubmit} className={styles.providerForm} noValidate>
      <div className={styles.viewHeader}>
        <VSCodeButton appearance="icon" onClick={onClose} title={t("back")}>
          <i className="codicon codicon-arrow-left" />
        </VSCodeButton>
        <h4>{isEditing ? t("edit-provider") : t("new-provider")}</h4>
      </div>

      {field(
        "label",
        t("label"),
        <VSCodeTextField
          id="label"
          value={draft.label}
          placeholder={t("label-placeholder")}
          onInput={(e) => update({ label: valueOf(e) })}
        />
      )}

      <div className={styles.fieldRow}>
        {field(
          "type",
          t("type"),
          <VSCodeDropdown
            id="type"
            value={draft.type}
            disabled={isEditing}
            onChange={(e) => changeProviderOrType({ type: valueOf(e) })}
          >
            {PROVIDER_TYPES.map((type) => (
              <VSCodeOption key={type} value={type}>
                {t(`type-${type}`)}
              </VSCodeOption>
            ))}
          </VSCodeDropdown>
        )}
        {field(
          "provider",
          t("provider"),
          <VSCodeDropdown
            id="provider"
            value={draft.provider}
            onChange={(e) => changeProviderOrType({ provider: valueOf(e) })}
          >
            {providerOptions.map((name) => (
              <VSCodeOption key={name} value={name}>
                {PROVIDER_DISPLAY_NAMES[name] || name}
              </VSCodeOption>
            ))}
          </VSCodeDropdown>
        )}
      </div>

      {isCopilot && (
        <>
          {field(
            "copilotTransport",
            "Copilot transport",
            <VSCodeDropdown
              id="copilotTransport"
              value={draft.copilotTransport || "auto"}
              onChange={(e) => update({ copilotTransport: valueOf(e) as "auto" | "sdk" | "lm" })}
            >
              <VSCodeOption value="auto">Auto (SDK preferred)</VSCodeOption>
              <VSCodeOption value="sdk">Universal SDK</VSCodeOption>
              <VSCodeOption value="lm">VS Code LM</VSCodeOption>
            </VSCodeDropdown>,
            "Auto uses the SDK when authenticated, otherwise VS Code LM. An active request never changes transport."
          )}
          {field(
            "copilotAutoLowestCost",
            "Automatically select lowest-cost model",
            <div className={styles.checkbox}>
              <VSCodeCheckbox
                id="copilotAutoLowestCost"
                checked={draft.copilotAutoLowestCost === true}
                onChange={(e) =>
                  update({
                    copilotAutoLowestCost: (e.target as HTMLInputElement).checked
                  })
                }
              >
                Automatically select lowest-cost model
              </VSCodeCheckbox>
            </div>,
            "Refreshes Copilot pricing for each new chat session and binds the lowest-cost model with at least 65,536 usable prompt tokens."
          )}
          {modelContextTiers[draft.modelName]?.includes("long_context") &&
            field(
              "copilotContextTier",
              "Context tier",
              <VSCodeDropdown
                id="copilotContextTier"
                value={draft.copilotContextTier || "default"}
                onChange={(e) => update({
                  copilotContextTier: valueOf(e) === "long_context" ? "long_context" : "default"
                })}
              >
                <VSCodeOption value="default">Default</VSCodeOption>
                <VSCodeOption value="long_context">Long context</VSCodeOption>
              </VSCodeDropdown>,
              "Uses the selected model's SDK-advertised long-context tier."
            )}
          <div className={styles.field}>
            <label>Universal SDK authentication</label>
            <div className={styles.inlineControl}>
              <span className={styles.staticValue}>
                <i className={`codicon codicon-${copilotStatus?.sdkInstalled ? "package" : "cloud-download"}`} />
                <span>
                  {copilotStatus?.sdkInstalled
                    ? `SDK ${copilotStatus.sdkInstalledVersion || "installed"}`
                    : copilotStatus?.sdkState === "installing" || copilotStatus?.sdkState === "updating"
                      ? `Installing SDK${copilotStatus.sdkProgress ? ` (${copilotStatus.sdkProgress}%)` : ""}`
                      : "SDK not installed"}
                </span>
              </span>
              {!copilotStatus?.sdkInstalled && (
                <VSCodeButton
                  appearance="primary"
                  disabled={copilotAuthLoading || copilotStatus?.sdkState === "installing"}
                  onClick={handleCopilotSdkInstall}
                >
                  Install SDK
                </VSCodeButton>
              )}
              {copilotStatus?.sdkInstalled && (
                <>
                  {copilotStatus.sdkInstalledVersion !== copilotStatus.sdkPinnedVersion && (
                    <VSCodeButton
                      appearance="primary"
                      disabled={copilotAuthLoading}
                      onClick={handleCopilotSdkUpdate}
                    >
                      Update SDK
                    </VSCodeButton>
                  )}
                  {copilotStatus.sdkState === "error" && (
                    <VSCodeButton
                      appearance="primary"
                      disabled={copilotAuthLoading}
                      onClick={handleCopilotSdkUpdate}
                    >
                      Repair SDK
                    </VSCodeButton>
                  )}
                  <VSCodeButton
                    appearance="secondary"
                    disabled={copilotAuthLoading || !copilotStatus?.sdkInstalled}
                    onClick={handleCopilotSdkUninstall}
                  >
                    Uninstall SDK
                  </VSCodeButton>
                </>
              )}
            </div>
            <div className={styles.inlineControl}>
              {copilotStatus?.connected ? (
                <>
                  <span className={styles.staticValue}>
                    <i className="codicon codicon-pass-filled" />
                    <span>Connected</span>
                    {copilotStatus.login && (
                      <span className={styles.fieldHint}>{copilotStatus.login}</span>
                    )}
                  </span>
                  <VSCodeButton
                    appearance="secondary"
                    disabled={copilotAuthLoading}
                    onClick={async () => setCopilotStatus(await getCopilotSdkStatus())}
                  >
                    Refresh
                  </VSCodeButton>
                </>
              ) : (
                <>
                  <span className={styles.staticValue}>
                    <i className="codicon codicon-circle-outline" />
                    <span>Not connected</span>
                  </span>
                  <VSCodeButton
                    appearance="secondary"
                    disabled={copilotAuthLoading}
                    onClick={handleCopilotSignIn}
                  >
                    Sign in with GitHub
                  </VSCodeButton>
                  {copilotStatus?.signInFlowId && (
                    <VSCodeButton
                      appearance="secondary"
                      onClick={handleCopilotCancel}
                    >
                      Cancel
                    </VSCodeButton>
                  )}
                  {copilotStatus?.needsPlaintextConsent && (
                    <>
                      <VSCodeButton
                        appearance="primary"
                        disabled={copilotAuthLoading}
                        onClick={() => handleCopilotConsent(true)}
                      >
                        Allow storage
                      </VSCodeButton>
                      <VSCodeButton
                        appearance="secondary"
                        disabled={copilotAuthLoading}
                        onClick={() => handleCopilotConsent(false)}
                      >
                        Decline
                      </VSCodeButton>
                    </>
                  )}
                </>
              )}
            </div>
            {copilotStatus?.statusMessage && (
              <div className={styles.fieldHint}>{copilotStatus.statusMessage}</div>
            )}
          </div>
        </>
      )}

      {isChatGPTPlan && (
        <div className={styles.field}>
          <label>ChatGPT account</label>
          <div className={styles.inlineControl}>
            {planStatus?.connected ? (
              <>
                <span className={styles.staticValue}>
                  <i className="codicon codicon-pass-filled" />
                  <span>Connected</span>
                  {(planStatus.email || planStatus.name) && (
                    <span className={styles.fieldHint}>
                      {planStatus.email || planStatus.name}
                    </span>
                  )}
                </span>
                <VSCodeButton
                  appearance="secondary"
                  disabled={planAuthLoading}
                  onClick={handlePlanSignOut}
                >
                  Sign out
                </VSCodeButton>
              </>
            ) : (
              <>
                <span className={styles.staticValue}>Not connected</span>
                <VSCodeButton
                  appearance="primary"
                  disabled={planAuthLoading}
                  onClick={handlePlanSignIn}
                >
                  <i
                    className={`codicon codicon-${
                      planAuthLoading ? "loading" : "account"
                    }`}
                  />
                  {planAuthLoading ? "Connecting..." : "Continue with ChatGPT"}
                </VSCodeButton>
              </>
            )}
          </div>
          {planStatus?.connected && !planStatus.sharing && (
            <span className={styles.fieldHint}>
              ChatGPT is connected, but plan usage is not enabled for Moriarty.
            </span>
          )}
          {planAuthError && (
            <span className={styles.fieldError} role="alert">
              {planAuthError}
            </span>
          )}
        </div>
      )}

      {isP2p &&
        field(
          "deviceId",
          t("device"),
          <div className={styles.staticValue}>
            <i
              className={`codicon codicon-${
                device?.state === "online" ? "circle-filled" : "circle-outline"
              }`}
            />
            <span>{device?.name || draft.deviceId?.slice(0, 12) || "—"}</span>
            {device && (
              <span className={styles.fieldHint}>{t(`device-${device.state}`)}</span>
            )}
          </div>,
          !device ? t("device-not-paired") : undefined
        )}

      {showEndpointFields && (
        <>
          <div className={styles.fieldRow}>
            {field(
              "apiProtocol",
              t("protocol"),
              <VSCodeDropdown
                id="apiProtocol"
                value={draft.apiProtocol}
                onChange={(e) => update({ apiProtocol: valueOf(e) })}
              >
                <VSCodeOption value="http">http</VSCodeOption>
                <VSCodeOption value="https">https</VSCodeOption>
              </VSCodeDropdown>
            )}
            {field(
              "apiPort",
              t("port"),
              <VSCodeTextField
                id="apiPort"
                value={draft.apiPort?.toString() ?? ""}
                placeholder={t("port-placeholder")}
                onInput={(e) => 
{
                  // Kept as typed so a slip shows up as an error, not as NaN.
                  const raw = valueOf(e).trim()
                  update({
                    apiPort: raw ? (raw as unknown as number) : undefined
                  })
                }}
              />
            )}
          </div>
          {field(
            "apiHostname",
            t("hostname"),
            <VSCodeTextField
              id="apiHostname"
              value={draft.apiHostname || ""}
              placeholder={t("hostname-placeholder")}
              onInput={(e) => update({ apiHostname: valueOf(e) })}
              onBlur={() => 
{
                // A pasted URL is split into its parts on the way out.
                const parts = normalizeProvider(draft)
                if (parts.apiHostname !== draft.apiHostname) 
{
                  update({
                    apiHostname: parts.apiHostname,
                    apiPort: parts.apiPort,
                    apiProtocol: parts.apiProtocol,
                    apiPath: parts.apiPath || draft.apiPath
                  })
                }
              }}
            />,
            t("hostname-hint")
          )}
          {field(
            "apiPath",
            t("api-path"),
            <VSCodeTextField
              id="apiPath"
              value={draft.apiPath || ""}
              placeholder={
                getEndpointDefaults(draft.provider, draft.type)?.apiPath ||
                t("api-path-placeholder")
              }
              onInput={(e) => update({ apiPath: valueOf(e) })}
            />,
            draft.type === "chat" || draft.type === "intent" ? t("api-path-hint-chat") : undefined
          )}
        </>
      )}

      {!isP2p &&
        !isChatGPTPlan &&
        field(
        "apiKey",
        isRemote ? t("gateway-token") : t("api-key"),
        <div className={styles.inlineControl}>
          <VSCodeTextField
            id="apiKey"
            type={showKey ? TextFieldType.text : TextFieldType.password}
            value={draft.apiKey || ""}
            placeholder={
              isRemote
                ? isEditing
                  ? t("gateway-token-keep-placeholder")
                  : t("gateway-token-placeholder")
                : expectsApiKey(draft.provider)
                  ? t("api-key-required-placeholder")
                  : t("api-key-placeholder")
            }
            onInput={(e) => update({ apiKey: valueOf(e) })}
          />
          <VSCodeButton
            appearance="icon"
            title={showKey ? t("hide-api-key") : t("show-api-key")}
            onClick={() => setShowKey((v) => !v)}
          >
            <i className={`codicon codicon-${showKey ? "eye-closed" : "eye"}`} />
          </VSCodeButton>
        </div>,
        isRemote ? t("gateway-token-hint") : undefined
      )}

      {field(
        "modelName",
        t("model-name"),
        <div className={styles.inlineControl}>
          {showModelDropdown ? (
            <VSCodeDropdown
              id="modelName"
              value={modelInList ? draft.modelName : ""}
              onChange={(e) => update({ modelName: valueOf(e) })}
            >
              {!modelInList && (
                <VSCodeOption value="">
                  {draft.modelName
                    ? t("model-not-listed", { model: draft.modelName })
                    : t("select-model")}
                </VSCodeOption>
              )}
              {models.map((model) => (
                <VSCodeOption
                  key={model}
                  value={model}
                  title={isCopilot
                    ? copilotPricingTooltip(modelBilling[model], modelContextWindows[model])
                    : undefined}
                >
                  {modelLabels[model] || model}
                  {isCopilot && copilotCompactCost(modelBilling[model]) &&
                    ` · ${copilotCompactCost(modelBilling[model])}`}
                </VSCodeOption>
              ))}
            </VSCodeDropdown>
          ) : (
            <VSCodeTextField
              id="modelName"
              value={draft.modelName}
              placeholder={
                isChatGPTPlan ? "Sign in to load available models" : t("model-name-placeholder")
              }
              disabled={isChatGPTPlan}
              onInput={(e) => update({ modelName: valueOf(e) })}
            />
          )}
          {models.length > 0 && !isChatGPTPlan && (
            <VSCodeButton
              appearance="icon"
              title={customModel ? t("choose-from-list") : t("type-model-name")}
              onClick={() => setCustomModel((v) => !v)}
            >
              <i
                className={`codicon codicon-${customModel ? "list-flat" : "edit"}`}
              />
            </VSCodeButton>
          )}
        </div>,
        modelsLoading
          ? t("loading-available-models")
          : planModelUnavailable && draft.modelName
            ? t("model-not-listed", { model: draft.modelName })
          : models.length
            ? t("models-found", { count: models.length })
            : modelsError
              ? t("models-not-listed")
              : undefined
      )}

      {(isChatGPTPlan || ((draft.type === "chat" || draft.type === "intent") && (supportsReasoningEffort(draft.provider) || supportsReasoningTokenBudget(draft)))) && (
        <>
          {tokenBudgets
            ? field(
                "reasoningBudgetTokens",
                "Reasoning budget",
                <VSCodeDropdown
                  id="reasoningBudgetTokens"
                  value={
                    draft.reasoningEffortAuto || draft.reasoningBudgetTokens === undefined
                      ? ""
                      : String(draft.reasoningBudgetTokens)
                  }
                  onChange={(e) =>
                  {
                    const chosen = valueOf(e)
                    update({
                      reasoningEffort: undefined,
                      reasoningEffortAuto: chosen ? undefined : true,
                      reasoningBudgetTokens: chosen ? Number(chosen) : undefined
                    })
                  }}
                >
                  <VSCodeOption value="">Auto</VSCodeOption>
                  {REASONING_BUDGET_OPTIONS.map((option) => (
                    <VSCodeOption key={option.level} value={String(option.tokens)}>
                      {`${option.label} · ${option.tokens}`}
                    </VSCodeOption>
                  ))}
                </VSCodeDropdown>,
                "How many tokens the model may spend thinking, asked as a count. Auto asks nothing, so the server decides. The answer has its own allowance in the maximum output tokens setting."
              )
            : field(
                "reasoningEffort",
                "Reasoning effort",
                <VSCodeDropdown
                  id="reasoningEffort"
                  value={draft.reasoningEffort || ""}
                  onChange={(e) =>
                    update({
                      reasoningEffort: (valueOf(e) || undefined) as MoriartyProvider["reasoningEffort"],
                      reasoningEffortAuto: valueOf(e) ? undefined : true
                    })
                  }
                >
                  <VSCodeOption value="">Auto</VSCodeOption>
                  {(isChatGPTPlan || draft.provider === API_PROVIDERS.OpenAI || draft.provider === API_PROVIDERS.Ollama) && (
                    <VSCodeOption value="none">Off</VSCodeOption>
                  )}
                  {isChatGPTPlan && <VSCodeOption value="minimal">Minimal</VSCodeOption>}
                  <VSCodeOption value="low">Low</VSCodeOption>
                  <VSCodeOption value="medium">Medium</VSCodeOption>
                  <VSCodeOption value="high">
                    {draft.provider === API_PROVIDERS.OpenAICompatible ? "High / xhigh" : "High"}
                  </VSCodeOption>
                  <VSCodeOption value="xhigh">Extra high / xhigh</VSCodeOption>
                  {isChatGPTPlan && <VSCodeOption value="max">Maximum</VSCodeOption>}
                </VSCodeDropdown>,
                draft.type === "fim"
                  ? "Lower effort usually reduces inline-completion latency. Supported values depend on the selected model."
                  : "Lower effort usually reduces response latency. Supported values depend on the selected model."
              )}
        </>
      )}

      {draft.type === "fim" && !isChatGPTPlan && (
        <>
          {field(
            "fimTemplate",
            t("fim-template"),
            <VSCodeDropdown
              id="fimTemplate"
              value={draft.fimTemplate || FIM_TEMPLATE_FORMAT.automatic}
              onChange={(e) => update({ fimTemplate: valueOf(e) })}
            >
              {Object.values(FIM_TEMPLATE_FORMAT).map((template) => (
                <VSCodeOption key={template} value={template}>
                  {template}
                </VSCodeOption>
              ))}
            </VSCodeDropdown>,
            t("fim-template-hint")
          )}
          <div className={styles.checkbox}>
            <VSCodeCheckbox
              id="repositoryLevel"
              checked={!!draft.repositoryLevel}
              onChange={(e) =>
                update({
                  repositoryLevel: (e.target as HTMLInputElement).checked
                })
              }
            >
              {t("repository-level")}
            </VSCodeCheckbox>
          </div>
        </>
      )}

      {endpoint && (
        <div className={styles.endpointPreview}>
          <span className={styles.endpointLabel}>{t("will-call")}</span>
          <code>{endpoint}</code>
        </div>
      )}

      {validation.warnings.length > 0 && (
        <ul className={styles.warnings}>
          {validation.warnings.map((warning) => (
            <li key={warning}>
              <i className="codicon codicon-warning" />
              <span>{warning}</span>
            </li>
          ))}
        </ul>
      )}

      {serverErrors.id && (
        <p className={styles.fieldError} role="alert">
          {serverErrors.id}
        </p>
      )}

      <div className={styles.formActions}>
        <VSCodeButton
          appearance="secondary"
          disabled={
            testing ||
            (isChatGPTPlan && !planStatus?.sharing) ||
            planModelUnavailable
          }
          onClick={handleTest}
        >
          <i className={`codicon codicon-${testing ? "loading" : "debug-start"}`} />
          {testing ? t("testing") : t("test-provider")}
        </VSCodeButton>
        <span className={styles.formActionsSpacer} />
        <VSCodeButton appearance="secondary" onClick={onClose}>
          {t("cancel")}
        </VSCodeButton>
        <VSCodeButton
          appearance="primary"
          type="submit"
          disabled={
            saving ||
            (submitted && !validation.valid) ||
            (isChatGPTPlan && !planStatus?.sharing) ||
            planModelUnavailable
          }
        >
          {t("save")}
        </VSCodeButton>
      </div>

      {(testing || testResult) && (
        <ProviderTestBadge result={testResult} pending={testing} verbose />
      )}
    </form>
  )
}
