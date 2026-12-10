/**
 * Dedicated SSH authentication (§6 of the design), tested on the command a Git process would be created with:
 * only the identity the project names is offered, an identity path reaches ssh as one argument whatever its
 * name holds, and what the project already configured for this remote - including a nonstandard port - survives.
 * No case runs ssh, starts a Git process, opens a database, uses the network or reads the real environment:
 * every value here is one the test itself supplied, and no credential value is expected back in a report.
 */
import assert from "node:assert/strict"
import { test } from "node:test"

import * as gitAuth from "../../extension/git/auth"

const HOME = "/home/testuser"
const SECRET = "s3cret-ssh-command-value"

/** Resolves one configuration the test supplied. A reference that cannot be read is a failure, not an answer. */
const resolve = async (auth: gitAuth.GitAuthConfig, environment: Record<string, string> = {}, remote?: string): Promise<gitAuth.GitProcessCredentials> => 
{
  const answer = await gitAuth.resolveGitCredentials({ auth, environment, home: HOME, remote })
  assert.ok(!("code" in answer), JSON.stringify(answer))
  return answer as gitAuth.GitProcessCredentials
}

const dedicated = (sshIdentityFile: string, env: Record<string, { env: string }> = {}): gitAuth.GitAuthConfig => ({ mode: "dedicated", sshIdentityFile, env })

test("a dedicated identity offers only the key the project names, as one argument", async () => 
{
  const resolved = await resolve(dedicated("~/.ssh/moriarty_key"))
  assert.equal(resolved.environment.GIT_SSH_COMMAND, `ssh -o IdentitiesOnly=yes -i '${HOME}/.ssh/moriarty_key'`, "IdentitiesOnly is what keeps an unrelated agent key out of the attempt")

  // A name with a space is still one path: quoting is what makes it survive the shell split.
  const spaced = await resolve(dedicated("/home/testuser/.ssh/moriarty key"))
  assert.equal(spaced.environment.GIT_SSH_COMMAND, `ssh -o IdentitiesOnly=yes -i '${HOME}/.ssh/moriarty key'`, spaced.environment.GIT_SSH_COMMAND)

  // A quote inside the name closes no argument; it is escaped inside its own quotes.
  const apostrophe = gitAuth.shellQuote("/home/testuser/.ssh/moriarty's key")
  assert.equal(apostrophe, "'/home/testuser/.ssh/moriarty'\\''s key'", apostrophe)
  const quoted = await resolve(dedicated("/home/testuser/.ssh/moriarty's key"))
  assert.ok(quoted.environment.GIT_SSH_COMMAND.includes(apostrophe), quoted.environment.GIT_SSH_COMMAND)

  assert.equal(resolved.environment.GIT_TERMINAL_PROMPT, "0", "nothing is ever typed at a Git process")
})

test("what the project already configured for this remote keeps its options and its port", async () => 
{
  const configured = "ssh -p 2222 -o ProxyJump=bastion"
  const resolved = await resolve(dedicated("~/.ssh/moriarty_key", { GIT_SSH_COMMAND: { env: "MORIARTY_SSH_COMMAND" } }), { MORIARTY_SSH_COMMAND: configured })
  assert.equal(resolved.environment.GIT_SSH_COMMAND, `${configured} -o IdentitiesOnly=yes -i '${HOME}/.ssh/moriarty_key'`, "the configured command is added to, not replaced")

  // A port set twice is one port; an option already present is not repeated.
  const once = await resolve(dedicated("/home/testuser/.ssh/moriarty_key", { GIT_SSH_COMMAND: { env: "MORIARTY_SSH_COMMAND" } }), { MORIARTY_SSH_COMMAND: "ssh -o IdentitiesOnly=yes -p 2222 -i '/home/testuser/.ssh/moriarty_key'" })
  assert.equal(once.environment.GIT_SSH_COMMAND, `ssh -o IdentitiesOnly=yes -p 2222 -i '${HOME}/.ssh/moriarty_key'`, once.environment.GIT_SSH_COMMAND)

  // A remote that is only a name carries no port of its own, so none is added.
  assert.equal(gitAuth.sshPortOfRemote("origin"), undefined, "a remote name is not a host")
  assert.equal(gitAuth.sshPortOfRemote("ssh://git@github.com/o/r"), undefined, "ssh's own default needs no option")
  assert.equal(gitAuth.sshPortOfRemote("https://github.com/o/r"), undefined, "an https remote is not an ssh port")

  // A nonstandard port on the configured remote survives even when nothing else named a command.
  const byRemote = await resolve(dedicated("~/.ssh/moriarty_key"), {}, "ssh://git@github.com:2222/o/r")
  assert.equal(byRemote.environment.GIT_SSH_COMMAND, `ssh -o IdentitiesOnly=yes -p 2222 -i '${HOME}/.ssh/moriarty_key'`, byRemote.environment.GIT_SSH_COMMAND)
  assert.equal(gitAuth.dedicatedSshCommand(`${HOME}/.ssh/moriarty_key`, undefined, "ssh://git@host:2222/path").includes("-p 2222"), true)
})

test("the other modes are not rewritten by a dedicated identity", async () => 
{
  const inherited = await resolve({ mode: "inherit", env: { GIT_SSH_COMMAND: { env: "MORIARTY_SSH_COMMAND" } } }, { MORIARTY_SSH_COMMAND: "ssh -p 2222" })
  assert.equal(inherited.environment.GIT_SSH_COMMAND, "ssh -p 2222", "inherit hands the referenced value over as it was")

  // A dedicated configuration with no key path leaves the command the project named alone.
  const withoutKey = await resolve({ mode: "dedicated", credentialHelper: "store", env: { GIT_SSH_COMMAND: { env: "MORIARTY_SSH_COMMAND" } } }, { MORIARTY_SSH_COMMAND: "ssh -p 2222" })
  assert.equal(withoutKey.environment.GIT_SSH_COMMAND, "ssh -p 2222", withoutKey.environment.GIT_SSH_COMMAND)
  assert.equal(withoutKey.gitConfig["credential.helper"], "store")

  const providerAnswer = await gitAuth.resolveGitCredentials({
    auth: { mode: "managed", env: {} },
    environment: {},
    home: HOME,
    request: { repository: "/scratch", remote: "origin", operation: "push" },
    provider: { resolve: async () => ({ environment: new Map<string, string>([["GIT_SSH_COMMAND", "ssh -p 2222 -i '/run/keys/id'"], ["GIT_ASKPASS", SECRET]]), gitConfig: new Map<string, string>() }) }
  })
  assert.ok(!("code" in providerAnswer), JSON.stringify(providerAnswer))
  if ("code" in providerAnswer) return
  assert.equal((providerAnswer as gitAuth.GitProcessCredentials).environment.GIT_SSH_COMMAND, "ssh -p 2222 -i '/run/keys/id'", "a managed command is what the provider gave, not a dedicated one")

  const missing = await gitAuth.resolveGitCredentials({ auth: { mode: "dedicated", env: { GIT_SSH_COMMAND: { env: "NOT_SET_ANYWHERE" } } }, environment: {}, home: HOME })
  assert.ok("code" in missing, JSON.stringify(missing))
  if ("code" in missing) assert.equal(missing.code, "git_auth_environment_missing")
})

test("a dedicated report still names references and paths, never what a reference holds", async () => 
{
  const resolved = await resolve(dedicated("~/.ssh/moriarty key", { GIT_SSH_COMMAND: { env: "MORIARTY_SSH_COMMAND" } }), { MORIARTY_SSH_COMMAND: SECRET })
  assert.deepEqual(resolved.report.references, ["GIT_SSH_COMMAND"])
  assert.equal(resolved.report.sshIdentityFile, `${HOME}/.ssh/moriarty key`, "the path is shown as it was expanded")
  assert.equal(JSON.stringify(resolved.report).includes(SECRET), false, JSON.stringify(resolved.report))
  const line = gitAuth.describeGitCredentials(resolved.report)
  assert.ok(!line.includes(SECRET), line)
  assert.ok(line.includes(`${HOME}/.ssh/moriarty key`), line)
  assert.ok(resolved.environment.GIT_SSH_COMMAND.includes(SECRET), "the value reaches the process it was resolved for; nothing reports it back")
})
