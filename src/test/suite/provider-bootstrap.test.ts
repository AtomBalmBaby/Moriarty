import * as assert from "assert"
import fs from "fs"
import path from "path"
import * as vscode from "vscode"

import {
  isDevelopmentHost,
  isDevProviderOverrideEnabled,
  isProviderReachable,
  parseDevelopmentProviders,
  shouldApplyDevelopmentProviders
} from "../../extension/providers/dev-bootstrap"

suite("Development provider bootstrap", () => 
{
  test("extension-host run receives an explicit valid provider fixture", () => 
{
    const runId = process.env.MORIARTY_TEST_RUN_ID
    const providerFile = process.env.MORIARTY_DEV_PROVIDERS_FILE
    assert.ok(runId, "the test harness sets MORIARTY_TEST_RUN_ID")
    assert.ok(providerFile, "the test host receives MORIARTY_DEV_PROVIDERS_FILE")
    assert.ok(fs.existsSync(providerFile), `provider fixture exists: ${providerFile}`)
  })

  test("ordinary extension-host run uses deterministic provider bootstrap", () => 
{
    assert.strictEqual(process.env.MORIARTY_TEST_DETERMINISTIC, "1")
    assert.strictEqual(process.env.MORIARTY_LIVE, "0")
  })

  test("extension-host workspace is an isolated repository workspace", () => 
{
    const folders = vscode.workspace.workspaceFolders ?? []
    const repositoryRoot = path.resolve(__dirname, "../../..")
    assert.ok(
      folders.some((folder) => folder.uri.fsPath === repositoryRoot),
      `workspace folders=${JSON.stringify(folders.map((folder) => folder.uri.fsPath))}`
    )
  })

  test("accepts the exported Moriarty provider object format", () => 
{
    const providers = parseDevelopmentProviders(JSON.stringify({
      a: {
        id: "a",
        label: "llama.cpp",
        modelName: "gpt-oss-20b",
        provider: "llamacpp",
        type: "chat",
        apiHostname: "mycroft",
        apiPort: 8081,
        apiProtocol: "http",
        apiPath: "",
        apiKey: ""
      },
      b: {
        id: "b",
        label: "llama.cpp FIM",
        modelName: "gpt-oss-20b",
        provider: "llamacpp",
        type: "fim",
        apiHostname: "mycroft",
        apiPort: 8081,
        apiProtocol: "http",
        apiPath: "/completion",
        apiKey: "",
        fimTemplate: "automatic"
      }
    }))

    assert.strictEqual(providers.length, 2)
    assert.strictEqual(providers[0].type, "chat")
    assert.strictEqual(providers[1].type, "fim")
  })

  test("rejects empty or invalid provider files with a helpful message", () => 
{
    assert.throws(
      () => parseDevelopmentProviders(JSON.stringify({})),
      /The development provider config is empty|Invalid development provider config/
    )
    assert.throws(
      () =>
        parseDevelopmentProviders(
          JSON.stringify({ a: { label: "Broken", provider: "unknown", type: "chat" } })
        ),
      /Invalid development provider config/
    )
  })

  test("only applies in development or test mode and when the env file is configured", () => 
{
    assert.strictEqual(
      shouldApplyDevelopmentProviders({ extensionMode: 2 }, { MORIARTY_DEV_PROVIDERS_FILE: "/tmp/providers.json" }),
      true
    )
    assert.strictEqual(
      shouldApplyDevelopmentProviders({ extensionMode: 0 }, { MORIARTY_DEV_PROVIDERS_FILE: "/tmp/providers.json" }),
      false
    )
    assert.strictEqual(
      shouldApplyDevelopmentProviders({ extensionMode: 1 }, { MORIARTY_DEV_PROVIDERS_FILE: "" }),
      false
    )
    assert.strictEqual(isDevelopmentHost({ extensionMode: 1 }), true)
    assert.strictEqual(isDevelopmentHost({ extensionMode: 0 }), false)
  })

  test("allows explicit test override or live-model opt-in", () => 
{
    assert.strictEqual(
      isDevProviderOverrideEnabled({ MORIARTY_DEV_PROVIDERS_OVERRIDE: "1" }),
      true
    )
    assert.strictEqual(
      isDevProviderOverrideEnabled({ MORIARTY_LIVE: "1" }),
      true
    )
    assert.strictEqual(
      isDevProviderOverrideEnabled({ MORIARTY_DEV_PROVIDERS_OVERRIDE: "0" }),
      false
    )
  })

  test("does not probe SDK-managed ChatGPT Plan providers", async () => 
{
    await isProviderReachable({
      id: "plan",
      label: "ChatGPT Plan",
      modelName: "gpt-6-luna",
      provider: "openai-chatgpt-plan",
      type: "chat"
    })
  })
})
