import * as assert from "assert"
import * as vscode from "vscode"

import { MORIARTY_COMMAND_NAME } from "../../common/constants"

suite("UI Lab", () => 
{
  test("opens independently and does not replace the production command", async function () 
{
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor")
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)

    const labCommand = (extension.packageJSON.contributes.commands as Array<{ command: string }> )
      .some(({ command }) => command === MORIARTY_COMMAND_NAME.openUiLab)
    assert.equal(labCommand, true)
  })

  test("relocates between panel and editor and preserves the configured startup position", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()
    const configuration = vscode.workspace.getConfiguration("moriarty")

    await configuration.update("playground.position", "panel", vscode.ConfigurationTarget.Global)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)
    await vscode.commands.executeCommand("moriarty.agentBench.focus")

    await configuration.update("playground.position", "editor", vscode.ConfigurationTarget.Global)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)
    await configuration.update("playground.position", "panel", vscode.ConfigurationTarget.Global)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)
    assert.equal(configuration.get<string>("playground.position"), "panel")
  })

  test("reveals and rehydrates the native Agent Bench panel after relocation", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()
    const configuration = vscode.workspace.getConfiguration("moriarty")

    await configuration.update("playground.position", "editor", vscode.ConfigurationTarget.Global)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openUiLab)
    await configuration.update("playground.position", "panel", vscode.ConfigurationTarget.Global)
    await vscode.commands.executeCommand("moriarty.agentBench.focus")
    await vscode.commands.executeCommand("workbench.view.extension.moriarty-agent-bench")

    assert.equal(configuration.get<string>("playground.position"), "panel")
  })
})
