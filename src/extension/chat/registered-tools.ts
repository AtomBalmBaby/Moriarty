/**
 * The tools registered for the reply in progress.
 *
 * Each reply replaces the inventory with the definitions it actually sends. A
 * reply that sends exactly what was selected still records its own set: an
 * inventory is never carried over from the reply before, because guidance may
 * only name a tool this reply has (Rule 6).
 */

export interface NamedTool {
  name: string
}

export class RegisteredToolInventory 
{
  private _tools: readonly string[] = []

  /** Records what this reply registers and returns that inventory. Called for every reply, whether or not a selected tool is missing from the outgoing definitions. */
  register(tools: readonly NamedTool[]): readonly string[] 
{
    this._tools = tools.map((tool) => tool.name)
    return this._tools
  }

  get tools(): readonly string[] 
{
    return this._tools
  }
}
