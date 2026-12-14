import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { AgentRegistry, writeAgentsSetting } from "../../extension/agents/registry"

suite("custom agent registry", () => 
{
  test("discovers only agent profiles and persists enable, remove and create operations", async () => 
{
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-agent-registry-"))
    const workspaceRoot = path.join(tempRoot, "workspace")
    const storageRoot = path.join(tempRoot, "storage")
    fs.mkdirSync(path.join(workspaceRoot, ".github", "agents"), { recursive: true })
    fs.mkdirSync(storageRoot, { recursive: true })
    fs.writeFileSync(path.join(workspaceRoot, ".github", "agents", "review.agent.md"), "---\nname: Review Agent\n---\nReview changes carefully.\n")
    fs.writeFileSync(path.join(workspaceRoot, "AGENTS.md"), "Project instructions, not a selectable profile.")
    const configuration = vscode.workspace.getConfiguration("moriarty")
    const originalAgents = configuration.inspect<unknown>("agents")?.globalValue
    const originalWorkspaceAgents = configuration.inspect<unknown>("agents")?.workspaceValue
    try 
{
      await configuration.update("agents", undefined, vscode.ConfigurationTarget.Workspace)
      await configuration.update("agents", undefined, vscode.ConfigurationTarget.Global)
      await configuration.update("agents", { autoDiscover: true, searchPaths: [path.join(workspaceRoot, ".github", "agents")], definitions: [], excludedPaths: [] }, vscode.ConfigurationTarget.Workspace)
      const registry = new AgentRegistry({ globalStorageUri: vscode.Uri.file(storageRoot) })
      const discovered = await registry.list()
      assert.strictEqual(discovered.length, 1, JSON.stringify(discovered))
      assert.strictEqual(discovered[0].name, "Review Agent")
      assert.strictEqual(discovered[0].valid, true)
      const id = discovered[0].id
      await registry.setEnabled(id, false)
      assert.strictEqual((await registry.list())[0].enabled, false)
      const persisted = await new AgentRegistry({ globalStorageUri: vscode.Uri.file(storageRoot) }).list()
      assert.strictEqual(persisted.find((profile) => profile.id === id)?.enabled, false)
      await registry.setEnabled(id, true)
      const missing = await registry.add(path.join(workspaceRoot, "missing.agent.md"), "Missing Agent")
      const missingProfile = missing.find((profile) => profile.name === "Missing Agent")
      assert.strictEqual(missingProfile?.valid, false)
      assert.ok(missingProfile?.validation)
      assert.ok(missingProfile?.enabled)
      await registry.remove(missingProfile!.id)
      const created = await registry.create("Created Agent")
      const createdProfile = created.find((profile) => profile.name === "Created Agent")
      assert.ok(createdProfile?.valid)
      assert.ok(fs.existsSync(vscode.Uri.parse(createdProfile.path).fsPath))

      const userDataRegistry = new AgentRegistry({
        globalStorageUri: vscode.Uri.from({ scheme: "vscode-userdata", path: storageRoot })
      })
      const userDataCreated = await userDataRegistry.create("User Data Scheme Agent")
      const userDataProfiles = userDataCreated.filter((profile) => profile.name === "User Data Scheme Agent")
      assert.strictEqual(userDataProfiles.length, 1)
      assert.strictEqual(userDataProfiles[0].valid, true)
      assert.strictEqual(userDataProfiles[0].source, "user")
      await registry.remove(id)
      assert.ok(!(await registry.list()).some((profile) => profile.id === id))
    }
 finally 
{
      await configuration.update("agents", originalWorkspaceAgents, vscode.ConfigurationTarget.Workspace)
      await configuration.update("agents", originalAgents, vscode.ConfigurationTarget.Global)
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test("startupSelection is registered beside the agents object, and agent profile work leaves it alone", async () =>
  {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "moriarty-startup-setting-"))
    const configuration = vscode.workspace.getConfiguration("moriarty")
    const inspected = configuration.inspect<string>("agents.startupSelection")
    assert.strictEqual(inspected?.defaultValue, "default")
    const held = inspected?.globalValue ?? inspected?.defaultValue ?? "default"
    // Registered beside the agents object, in the manifest that publishes it.
    const manifest = JSON.parse(fs.readFileSync(path.join(path.resolve(__dirname, "../../.."), "package.json"), "utf8")) as {
      contributes: { configuration: unknown }
    }
    const sections = (Array.isArray(manifest.contributes.configuration)
      ? manifest.contributes.configuration
      : [manifest.contributes.configuration]) as Array<{ properties: Record<string, unknown> }>
    assert.ok(sections.some((section) => section.properties["moriarty.agents.startupSelection"] !== undefined),
      "the startup choice is registered beside the agents object")
    const originalAgents = configuration.get("agents")

    const registry = new AgentRegistry({ globalStorageUri: vscode.Uri.file(tempRoot) })
    let createdId: string | undefined
    try
    {
      // The agents object is persisted through the path that keeps the startup choice beside it.
      await writeAgentsSetting({ autoDiscover: true, searchPaths: [], definitions: [], excludedPaths: [] }, vscode.ConfigurationTarget.Global)
      assert.strictEqual(configuration.get("agents.startupSelection"), held, "an agents-object write leaves the startup choice alone")

      const created = await registry.create("Startup Agent")
      const profile = created.find((candidate) => candidate.name === "Startup Agent")
      assert.ok(profile?.valid)
      createdId = profile.id
      await registry.setEnabled(profile.id, false)
      assert.strictEqual(configuration.get("agents.startupSelection"), held, "agent profile work leaves the startup choice alone")
    }
  finally
    {
      if (createdId) await registry.remove(createdId)
      await configuration.update("agents", originalAgents, vscode.ConfigurationTarget.Global)
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
