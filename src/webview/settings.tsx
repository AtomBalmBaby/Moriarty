import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { VSCodeButton, VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"

import {
  DEFAULT_ACTION_TEMPLATES,
  EVENT_NAME,
  WORKSPACE_STORAGE_KEY
} from "../common/constants"
import type { GitStatusDisplay } from "../common/messaging/protocol"

import {
  StorageType,
  useStorageContext
} from "./hooks/useStorageContext"
import { useTemplates } from "./hooks/useTemplates"
import { bridge } from "./messaging"
import { kebabToSentence } from "./utils"

import styles from "./styles/settings.module.css"

const GitStatusRow = ({ label, value }: { label: string; value: string }) => (
  <div className={styles.gitStatusRow}>
    <span>{label}</span>
    <span>{value}</span>
  </div>
)

export const Settings = () => 
{
  const { t } = useTranslation()
  const { templates, saveTemplates, editDefaultTemplates } = useTemplates()
  const {
    context: selectedTemplatesContext,
    setContext: setSelectedTemplatesContext
  } =
    useStorageContext<string[] | undefined>(
      StorageType.Workspace,
      WORKSPACE_STORAGE_KEY.selectedTemplates
    ) || []

  // New: storage for ignoreAgentToolRestrictions
  const {
    context: ignoreAgentToolRestrictions,
    setContext: setIgnoreAgentToolRestrictions
  } = useStorageContext<boolean>(StorageType.Global, "agents.ignoreAgentToolRestrictions")

  // Read-only Git status for this project: what the host reads as in force, and where it came from.
  // It names an environment reference, never what it holds, and never shows the attribution opt-out.
  const [gitStatus, setGitStatus] = useState<GitStatusDisplay | null>(null)

  useEffect(() => 
{
    let cancelled = false
    bridge
      .request(EVENT_NAME.moriartyGitStatus)
      .then((answer) => 
{
        if (!cancelled) setGitStatus(answer ?? null)
      })
      .catch(() => 
{
        if (!cancelled) setGitStatus(null)
      })
    return () => 
{
      cancelled = true
    }
  }, [])

  const handleTemplateClick = (
    e: React.MouseEvent<HTMLInputElement, MouseEvent>
  ) => 
{
    const target = e.target as HTMLInputElement

    const template = target.value

    if (selectedTemplatesContext?.includes(template)) 
{
      if (selectedTemplatesContext.length === 1) 
{
        saveTemplates([])
        setSelectedTemplatesContext([])
        return
      }

      const newValue = selectedTemplatesContext.filter((item) => item !== template)
      saveTemplates(newValue)
      setSelectedTemplatesContext(newValue)
      return
    }

    const currentValue = selectedTemplatesContext || []
    const newValue = [...currentValue, template]
    saveTemplates(newValue)
    setSelectedTemplatesContext(newValue)
  }

  const handleClearSelection = () => 
{
    saveTemplates(DEFAULT_ACTION_TEMPLATES)
    setSelectedTemplatesContext(DEFAULT_ACTION_TEMPLATES)
  }

  const handleEditDefaultTemplates = () => 
{
    editDefaultTemplates()
  }

  return (
    <div className={styles.settingsContainer}>
      <div className="tw-page-header">
        <h3>{t("edit-default-templates")}</h3>
      </div>
      <p>{t("edit-default-templates-description")}</p>
      <div className={styles.templateEditor}>
        <VSCodeButton onClick={handleEditDefaultTemplates}>
          {t("open-template-editor")}
        </VSCodeButton>
      </div>

      <h4>{t("template-settings")}</h4>
      <p>{t("template-settings-description")}</p>

      <div className={styles.checkboxGroup}>
        {templates &&
          templates.map((templateName: string) => (
            <div key={templateName} className={styles.checkboxItem}>
              <label htmlFor={templateName}>
                <VSCodeCheckbox
                  id={templateName}
                  name={templateName}
                  value={templateName}
                  onClick={handleTemplateClick}
                  checked={selectedTemplatesContext?.includes(templateName)}
                />
                <span>{kebabToSentence(templateName)}</span>
              </label>
            </div>
          ))}
      </div>

      <div className={styles.resetButton}>
        <VSCodeButton appearance="secondary" onClick={handleClearSelection}>
          {t("clear")}
        </VSCodeButton>
      </div>

      {/* Ignore Agent Tool Restrictions */}
      <div className={styles.checkboxGroup}>
        <label htmlFor="ignoreAgentToolRestrictions" className={styles.checkboxItem}>
          <VSCodeCheckbox
            id="ignoreAgentToolRestrictions"
            name="ignoreAgentToolRestrictions"
            checked={ignoreAgentToolRestrictions ?? false}
            onClick={() => setIgnoreAgentToolRestrictions(!(ignoreAgentToolRestrictions ?? false))}
          />
          <span>Ignore Agent Tool Restrictions</span>
        </label>
      </div>

      <h4>Git workflow</h4>
      <p>Read-only: what the host has as in force for this project, and which layer decided it.</p>
      {gitStatus === null ? (
        <p>No Git configuration was read for this project yet.</p>
      ) : (
        <div className={styles.gitStatus}>
          {gitStatus.problem !== undefined && <p className={styles.gitProblem}>{gitStatus.problem}</p>}
          <GitStatusRow label="Preset" value={`${gitStatus.mode} · ${gitStatus.source === "config.json" ? gitStatus.path : "the machine preference, or the documented default"}`} />
          <GitStatusRow label="Plain commit" value={gitStatus.publishes ? `${gitStatus.plainCommit}: an authorized commit also publishes` : `${gitStatus.plainCommit}: a plain commit stays local`} />
          <GitStatusRow label="Destination" value={`${gitStatus.remote}/${gitStatus.branch}${gitStatus.setUpstream ? " · upstream set as configured" : " · upstream left as it is"}`} />
          <GitStatusRow label="Authentication" value={gitStatus.authMode} />
          <GitStatusRow label="Moriarty email" value={gitStatus.email} />
          <GitStatusRow label="Human identity" value={gitStatus.human} />
          <GitStatusRow label="Restrictions" value={gitStatus.restrictions.noCommit || gitStatus.restrictions.noPush ? [gitStatus.restrictions.noCommit ? "no commit" : "", gitStatus.restrictions.noPush ? "no push" : ""].filter(Boolean).join(" and ") : "none recorded for this conversation"} />
          <GitStatusRow label="Commit" value={gitStatus.approval.commit} />
          <GitStatusRow label="Publish" value={gitStatus.approval.push} />
        </div>
      )}

    </div>
  )
}
