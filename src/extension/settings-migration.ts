import { ConfigurationTarget, workspace } from "vscode"

import { logger } from "../common/logger"
import { explicitSetting, planSettingMigrations, RETIRED_SETTING_KEYS } from "../common/role-settings"

/**
 * Copies explicitly set legacy Intent settings to the Prompt Compiler keys once,
 * at the scope they were set. Folder-scoped values are left in place: the readers
 * fall back to them at runtime. The retired Feedback provider subsystem is not
 * migrated here; its stored settings are cleaned by the one-way migration.
 */
export const migrateIntentSettings = async (config = workspace.getConfiguration("moriarty")): Promise<void> => 
{
  for (const migration of planSettingMigrations(config)) 
{
    if (migration.scope === "workspaceFolder") continue
    try 
{
      await config.update(
        migration.key,
        migration.value,
        migration.scope === "global" ? ConfigurationTarget.Global : ConfigurationTarget.Workspace
      )
      logger.info(`[Intent] migrated moriarty.${migration.from} to moriarty.${migration.key} (${migration.scope})`)
    }
 catch (error) 
{
      logger.warn(`[Intent] could not migrate moriarty.${migration.from}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const key of RETIRED_SETTING_KEYS) 
{
    const value = explicitSetting<unknown>(config, key)
    if (value === undefined) continue
    logger.info(`[Intent] moriarty.${key}=${JSON.stringify(value)} is retired: the Prompt Compiler only runs on Ctrl/Cmd+Click Send and never submits automatically`)
  }
}
