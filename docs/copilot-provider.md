# GitHub Copilot provider

## Selected integration

The provider offers three transport modes:

- **Auto** (default): prefer the universal SDK; if SDK authentication is
  unavailable, use VS Code LM for that request selection.
- **Universal SDK**: use only `@microsoft/copilot-sdk`.
- **VS Code LM**: use only `vscode.lm`.

Transport selection is resolved once at request start. Moriarty reports the
effective transport in provider diagnostics and never silently changes transport
while a request is streaming.

The implementation uses the stable VS Code Language Model API exposed by
`vscode.lm`. Moriarty queries models with `vendor: "copilot"`, uses the selected
model's opaque ID, and streams `LanguageModelChatResponse.text`. The model
advertises `maxInputTokens`; Moriarty preserves that value as the provider-reported
context window.

VS Code 1.95 introduced the stable native tool parts used here. Moriarty sends
its effective tool inventory as `LanguageModelChatTool` entries, converts
`LanguageModelToolCallPart` values into Moriarty tool calls, executes them in
Moriarty's ordinary dispatcher, and returns `LanguageModelToolResultPart`
messages. It does not invoke a Copilot-owned tool loop.

For hosts that do not implement the VS Code Language Model API, including
ordinary VSCodium installations, the same `copilot` provider falls back to the
official `@microsoft/copilot-sdk` transport. The SDK runtime is optional and
requires an existing supported GitHub Copilot authentication method: signed-in
Copilot CLI credentials, a supported GitHub token, or another SDK-supported
credential source. It does not require the GitHub Copilot IDE extension.

This integration requires the host IDE to implement the Language Model API and
to have GitHub Copilot model access available. VS Code is supported. VSCodium
requires a compatible model provider implementation, because the Copilot IDE
extension does not supply this API merely because Moriarty is installed.

## Stable API findings

The `@types/vscode` 1.93 API used by this branch provides:

- `lm.selectChatModels(selector)`
- `lm.onDidChangeChatModels`
- `LanguageModelChat.sendRequest(...)`
- text-only streaming
- `LanguageModelChat.countTokens(...)`
- `CancellationTokenSource`
- model name, ID, vendor, family, version and `maxInputTokens`

The VS Code 1.93 typings used by this branch initially did not expose native
tool declarations. VS Code 1.95 typings add `LanguageModelChatRequestOptions.tools`,
`LanguageModelToolCallPart`, `LanguageModelToolResultPart`, and
`LanguageModelChatResponse.stream`. The implementation now requires VS Code 1.95
or later and exposes native tools through the stable API. Moriarty retains the
text-mode fallback for hosts or models that do not accept native tool calls. Tool execution remains entirely in Moriarty's
ordinary tool dispatcher and authorization boundary.

System instructions are not a separate role in this API version. Moriarty merges
the system prompt into the first user message while retaining Moriarty's own
conversation history. The provider does not create a second persistent history.
Model-specific settings such as reasoning effort are not sent because the stable
API does not advertise a provider-neutral control for them.

## Official Copilot SDK findings

The pinned official TypeScript package is `@microsoft/copilot-sdk` 2.0.8.
It requires Node.js 20.19 or 22.12+ and includes an
optional native runtime package or can use `COPILOT_CLI_PATH`.

The SDK is an agent runtime, not a stateless inference transport: it owns sessions,
built-in tools, agent execution and command/file behavior. It offers custom tools
and permission handlers, but Moriarty cannot delegate tool execution or workspace
authority to that runtime without weakening its architectural boundary.

The SDK can use signed-in Copilot CLI credentials, supported GitHub tokens or
BYOK. It is independently usable on Linux and VSCodium. Moriarty uses `"empty"`
mode, one resident in-memory session per operation/model/context-tier binding,
no infinite-session state, no cross-session retrieval, no built-in or MCP tools,
and no SDK-owned tool handler. A resident session is replaced for context,
model or tier changes and after uncertain resumption. Model tool calls arrive
through `external_tool.requested`; Moriarty executes them and returns evidence
through its own tool loop. The SDK runtime
uses the native platform package and does not require the Copilot IDE extension.

## Resident continuation and recovery

Moriarty keeps one SDK session for an operation/model/context-tier binding
while that session can continue Moriarty-controlled tool rounds. Native
`assistant.message` and `assistant.message_delta` events stay separate: a
complete-message snapshot is not appended to streamed text. Reasoning and text
remain in separate channels, and native tool-call arguments are assembled by
`toolCallId` across `assistant.tool_call_delta` fragments.

Moriarty executes external tools itself. The SDK result is delivered through
`session.rpc.tools.handlePendingToolCall` using the exact SDK request ID from
`external_tool.requested`. A known request ID bypasses reconciliation;
`listPendingRequests` is fallback reconciliation, not a prerequisite for an
already-known request. Completion is observed through
`external_tool.completed`, while resumed inference is observed through assistant
and idle events.

Reconciliation calls are serialized and only unknown request IDs are
reconciled. A successful tool result does not re-run Moriarty's tool. If
acknowledged delivery does not produce resumed inference, Moriarty evicts that
resident session and uses a fresh SDK session with the authoritative Moriarty
transcript for recovery. This never substitutes repetition filtering or textual
`TOOL_CALL`/`TOOL_RESULT` markers for the SDK protocol.

## Authentication and security

No GitHub token is stored by Moriarty for this provider. Authentication,
consent and subscription checks belong to the host IDE and its Copilot provider.
Moriarty reports unavailable, permission and model errors through the existing
inference error lifecycle.

The provider form exposes **Universal SDK authentication**. It starts the SDK's
supported GitHub web/device authorization flow, opens the authorization URL,
polls the flow, and reports the connected GitHub login. The SDK stores its own
credentials in its runtime credential store; Moriarty never receives or logs the
token.

No credentials or model metadata are written to provider configuration.

## VSIX packaging

The SDK main package and JSON-RPC dependencies are externalized so Node.js can
resolve them from the extension's `node_modules`. The package command prepares
the SDK and Koffi native package for the requested VSCE target, not only Linux
x64. Example:

```text
npm run vscode:package -- --target linux-x64 --out moriarty-copilot-linux-x64.vsix
```

The package command verifies that the SDK package, target platform package,
Koffi package and native runtime files are present in the VSIX. It also supports
the VSCE target families for Linux, macOS and Windows. Users should install the
VSIX built for their own platform/architecture.

## Optional SDK installation

The VSIX does not contain the Copilot SDK or native runtime binaries. Moriarty
uses a persistent user-local optional-component directory on Linux:
`~/.local/share/moriarty/optional-components/copilot-sdk`. It may use the
platform data directory on supported operating systems in future releases.

The provider form reports missing, installed, installing, updating, error and
uninstall states. Install and update use npm against the pinned SDK version
without administrator privileges. An external npm executable or npm CLI is used
when available; Moriarty does not download the SDK during startup.

Installation is staged and locked by a user-local lock file to prevent concurrent
Moriarty instances from replacing the same package. Updating preserves SDK
authentication stored by the runtime outside the optional-component directory.

## Pricing and usage

The SDK model catalogue retains provider-reported billing snapshots. Moriarty
preserves the original batch prices, batch size, AI-credit/nano-AIU unit and
discount/multiplier values, and also exposes an informational per-million-token
view for input, output and cache usage. Missing prices remain missing.

No legacy premium-request multiplier or cost field is presented as a monetary
price. Provider-reported AI-credit consumption and nano-AIU totals are reported
as reported consumption; estimated token prices are labeled as estimates.
Subscription entitlement, used allowance and overage remain separate quota
facts.

When available, `assistant.usage` events add provider-reported token and credit
consumption to Moriarty inference diagnostics. The SDK session
`usage.getMetrics()` RPC supplies accumulated session/model usage and
`quota.get()` supplies the live subscription projection. `account.getQuota()`
supplies account-level quota snapshots. Provider quota observations are
diagnostic events; unavailable quantities are never converted to zero.

## Context limits and usage

The SDK and VS Code LM transports discover model limits without sending inference:
SDK `client.listModels()` provides total context, prompt/input, output and
advertised context-tier fields. Moriarty retains both the combined context
window and the usable prompt allowance, and uses the prompt allowance for agent
context planning. The existing 65,536-token minimum warning remains in force.

SDK sessions subscribe to `session.usage_info` and record `currentTokens`,
`tokenLimit`, system, conversation and tool-definition counts through Moriarty's
existing live-context telemetry. Sessions also query
`session.rpc.metadata.contextInfo` at idle time for authoritative token
breakdowns. These values refine Moriarty-owned context usage; Moriarty remains
responsible for truncation and compression.

Where SDK model catalog or billing metadata advertises a long-context tier,
the provider form exposes a Default/Long context selector. The SDK receives
`inference.contextTier` on new sessions; model and tier changes invalidate
Moriarty's cached context probe.

## Known limitations

- VS Code LM remains optional; VSCodium uses the SDK transport.
- Chat and intent only; no FIM or embeddings.
- Text-mode tools only in stable `@types/vscode` 1.93.
- No Moriarty-observed usage, reasoning or quota metadata.
- Context-window value is provider-reported input capacity; hidden provider
  overhead is unknown.
- Live model inventory is discovery-based and changes with host and subscription.
- Live smoke tests require maintainer consent and are not run automatically.
- The SDK transport currently depends on SDK-supported authentication in the
  host environment. The isolated test environment reported "Not authenticated"
  and therefore could not perform a live subscription round trip.

## Verification

Deterministic coverage is present for provider registration, capability discovery,
provider normalization, complete-message and delta assembly, reasoning/tool
channel separation, fragmented and parallel native tool calls, session
continuation, listener cleanup, known-ID delivery, serialized reconciliation,
timeout eviction, duplicate-delivery prevention and exactly-once stream
completion. Live VS Code model discovery and bounded subscription smoke tests
remain separate maintainer-operated verification steps.

A live smoke test is included behind `MORIARTY_LIVE=1`. It performs one harmless
native `add_one` tool-call round trip and reports 42. The isolated harness run
found no `vendor: "copilot"` models, so it could not consume subscription usage;
a real VS Code host with the Copilot model provider must run this test.
