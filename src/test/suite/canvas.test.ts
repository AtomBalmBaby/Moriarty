import * as assert from "assert"
import * as vscode from "vscode"

import { MORIARTY_COMMAND_NAME } from "../../common/constants"
import {
  MORIARTY_ALICE_URL_DEFAULT,
  MORIARTY_ALICE_URL_SETTING,
  MORIARTY_CANVAS_LOCATIONS,
  aliceInterfaceOrigin,
  probeAliceInterface,
  readAliceInterfaceUrl
} from "../../extension/webview/canvas"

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
    await configuration.update("canvas.locations", [...MORIARTY_CANVAS_LOCATIONS], vscode.ConfigurationTarget.Global)
    await new Promise((resolve) => setTimeout(resolve, 500))

    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasPrimary)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasSecondary)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasEditor)
    await vscode.commands.executeCommand(MORIARTY_COMMAND_NAME.openCanvasPanel)

    const locationSetting = extension.packageJSON.contributes.configuration.properties["moriarty.interface.canvas.locations"]
    assert.deepEqual(locationSetting.items.enum, [...MORIARTY_CANVAS_LOCATIONS])
    assert.deepEqual(locationSetting.default, ["primary-sidebar"])

    await configuration.update("canvas.locations", [], vscode.ConfigurationTarget.Global)
    await new Promise((resolve) => setTimeout(resolve, 300))
  })

  test("the Alice interface address is a configured setting with Alice's own default", async function () {
    this.timeout(30_000)
    const extension = vscode.extensions.getExtension("vandebelt.moriarty")
    assert.ok(extension, "the extension under test is loaded")
    await extension.activate()

    const setting = extension.packageJSON.contributes.configuration.properties[MORIARTY_ALICE_URL_SETTING] as
      | { type?: string; default?: string }
      | undefined
    assert.ok(setting, "the Alice interface address is declared as a setting")
    assert.equal(setting.type, "string")
    assert.equal(setting.default, MORIARTY_ALICE_URL_DEFAULT,
      "the default is Alice's own listening address, not a Moriarty copy of the page")

    const configuration = vscode.workspace.getConfiguration("moriarty.interface")
    const previous = configuration.get<string>("alice.url", MORIARTY_ALICE_URL_DEFAULT)
    try {
      await configuration.update("alice.url", "", vscode.ConfigurationTarget.Global)
      assert.equal(readAliceInterfaceUrl(), MORIARTY_ALICE_URL_DEFAULT,
        "an empty setting falls back to Alice's own address instead of failing")
      await configuration.update("alice.url", "https://alice.example.test/", vscode.ConfigurationTarget.Global)
      assert.equal(readAliceInterfaceUrl(), "https://alice.example.test/", "a configured address is read as configured")
    } finally {
      await configuration.update("alice.url", previous, vscode.ConfigurationTarget.Global)
    }
  })

  test("local and remote Alice addresses are both accepted", () => {
    assert.equal(aliceInterfaceOrigin("http://localhost:1701"), "http://localhost:1701")
    assert.equal(aliceInterfaceOrigin("http://127.0.0.1:1701/"), "http://127.0.0.1:1701")
    assert.equal(aliceInterfaceOrigin("https://alice.example.test:8443/interface"), "https://alice.example.test:8443")
    // A malformed or non-http address yields no origin, so nothing is framed.
    assert.equal(aliceInterfaceOrigin("not an address"), "")
    assert.equal(aliceInterfaceOrigin("ftp://alice.example.test"), "")
  })

  test("an unavailable Alice interface is reported as unavailable with its observed failure", async () => {
    const observed = await probeAliceInterface("http://127.0.0.1:1", {
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:1")
      }
    })
    assert.equal(observed.reachable, false, "a refused connection is not presented as an interface")
    assert.match(observed.error, /ECONNREFUSED/, "the observed failure is reported")
    assert.ok(observed.checkedAtMs > 0, "the observation is timestamped")

    const timeout = await probeAliceInterface("http://localhost:1701", {
      timeoutMs: 1,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timed out")))
        })
    })
    assert.equal(timeout.reachable, false, "a non-answering Alice is reported as unavailable")
    assert.match(timeout.error, /did not answer/)

    const unusable = await probeAliceInterface("not an address")
    assert.equal(unusable.reachable, false)
    assert.equal(unusable.origin, "", "an unusable address frames nothing")

    const failure = await probeAliceInterface("http://localhost:1701", {
      fetchImpl: async () => ({ status: 503 })
    })
    assert.equal(failure.reachable, false, "a server error is not presented as a working interface")
    assert.match(failure.error, /HTTP 503/)
  })

  test("a reachable Alice interface is observed as reachable and frameable", async () => {
    const observed = await probeAliceInterface("http://localhost:1701", {
      fetchImpl: async () => ({ status: 200 })
    })
    assert.equal(observed.reachable, true)
    assert.equal(observed.status, 200)
    assert.equal(observed.error, "")
    assert.equal(observed.origin, "http://localhost:1701",
      "the origin the canvas frames is Alice's own origin")
  })
})