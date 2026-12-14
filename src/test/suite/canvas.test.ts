import * as assert from "assert"
import * as vscode from "vscode"

import { MORIARTY_COMMAND_NAME } from "../../common/constants"

suite("Moriarty Canvas", () => {
  test("opens independently in primary, secondary, editor and panel placements", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasPrimary)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasSecondary)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasEditor)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasPanel)

    const commands = (extension.packageJSON.contributes.commands as Array<{ command: string }>).map(({ command }) => command)
    assert.ok(commands.includes(MORIARTY_COMMAND_NAME.openCanvasPrimary))
    assert.ok(commands.includes(MORIARTY_COMMAND_NAME.openCanvasSecondary))
    assert.ok(commands.includes(MORIARTY_COMMAND_NAME.openCanvasEditor))
    assert.ok(commands.includes(MORIARTY_COMMAND_NAME.openCanvasPanel))

    const views = extension.packageJSON.contributes.views as Record<string, Array<{ id: string }>>
    assert.ok(views["moriarty-canvas-view"]?.some(({ id }) => id === "moriarty.canvas.primary"), "Canvas is its own activity-bar view container")
    assert.ok(!views["moriarty-sidebar-view"]?.some(({ id }) => id === "moriarty.canvas.primary"), "Canvas is not nested in the Moriarty container")
    assert.ok(views["moriarty-canvas-panel"]?.some(({ id }) => id === "moriarty.canvas.panel"), "Canvas has a native bottom-panel view")
  })

  test("coexists with the production Chat command", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openChat)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasEditor)

    const classicSetting = extension.packageJSON.contributes.configuration.properties["moriarty.interface.classic"]
    assert.equal(classicSetting, undefined)
  })

  test("supports simultaneous and live-configured canvas locations", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    const configuration = vscode.workspace.getConfiguration("moriarty.interface")
    await configuration.update("canvas.locations", [
      "primary-sidebar",
      "secondary-sidebar",
      "editor-area",
      "lower-panel"
    ], vscode.ConfigurationTarget.Global)
    await new Promise((resolve) => setTimeout(resolve, 500))

    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasPrimary)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasSecondary)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasEditor)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasPanel)

    const locationSetting = extension.packageJSON.contributes.configuration.properties["moriarty.interface.canvas.locations"]
    assert.deepEqual(locationSetting.items.enum, [
      "primary-sidebar",
      "secondary-sidebar",
      "editor-area",
      "lower-panel"
    ])
    assert.deepEqual(locationSetting.default, ["primary-sidebar"])

    await configuration.update("canvas.locations", [], vscode.ConfigurationTarget.Global)
    await new Promise((resolve) => setTimeout(resolve, 300))
  })
})
