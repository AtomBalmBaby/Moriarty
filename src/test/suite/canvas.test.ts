import * as assert from "assert"
import * as vscode from "vscode"

import { TWINNY_COMMAND_NAME } from "../../common/constants"

suite("Moriarty Canvas", () => {
  test("opens independently in primary, secondary, editor and panel placements", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("rjmacarthy.twinny")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    await vscode.commands.executeCommand(TWINNY_COMMAND_NAME.openCanvasPrimary)
    await vscode.commands.executeCommand(TWINNY_COMMAND_NAME.openCanvasSecondary)
    await vscode.commands.executeCommand(TWINNY_COMMAND_NAME.openCanvasEditor)
    await vscode.commands.executeCommand(TWINNY_COMMAND_NAME.openCanvasPanel)

    const commands = (extension.packageJSON.contributes.commands as Array<{ command: string }>).map(({ command }) => command)
    assert.ok(commands.includes(TWINNY_COMMAND_NAME.openCanvasPrimary))
    assert.ok(commands.includes(TWINNY_COMMAND_NAME.openCanvasSecondary))
    assert.ok(commands.includes(TWINNY_COMMAND_NAME.openCanvasEditor))
    assert.ok(commands.includes(TWINNY_COMMAND_NAME.openCanvasPanel))

    const views = extension.packageJSON.contributes.views as Record<string, Array<{ id: string }>>
    assert.ok(views["moriarty-canvas-view"]?.some(({ id }) => id === "moriarty.canvas.primary"), "Canvas is its own activity-bar view container")
    assert.ok(!views["twinny-sidebar-view"]?.some(({ id }) => id === "moriarty.canvas.primary"), "Canvas is not nested in the Moriarty container")
    assert.ok(views["moriarty-canvas-panel"]?.some(({ id }) => id === "moriarty.canvas.panel"), "Canvas has a native bottom-panel view")
  })

  test("coexists with the production Chat command", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("rjmacarthy.twinny")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    await vscode.commands.executeCommand(TWINNY_COMMAND_NAME.openChat)
    await vscode.commands.executeCommand(TWINNY_COMMAND_NAME.openCanvasEditor)

    const classicSetting = extension.packageJSON.contributes.configuration.properties["moriarty.interface.classic"]
    assert.equal(classicSetting, undefined)
  })
})
