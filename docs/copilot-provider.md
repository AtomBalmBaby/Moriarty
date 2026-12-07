# GitHub Copilot provider

## Selected integration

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

The current official TypeScript package was observed as
`@microsoft/copilot-sdk` 1.0.34, formerly associated with
`@github/copilot-sdk`. It requires Node.js 20.19 or 22.12+ and includes an
optional native runtime package or can use `COPILOT_CLI_PATH`.

The SDK is an agent runtime, not a stateless inference transport: it owns sessions,
built-in tools, agent execution and command/file behavior. It offers custom tools
and permission handlers, but Moriarty cannot delegate tool execution or workspace
authority to that runtime without weakening its architectural boundary.

The SDK can use signed-in Copilot CLI credentials, supported GitHub tokens or
BYOK. It is independently usable on Linux, but its agent/runtime behavior and
managed in-process resource model make it unsuitable for the initial Moriarty
provider. It is not installed as a dependency for this implementation.

## Authentication and security

No GitHub token is stored by Moriarty for this provider. Authentication,
consent and subscription checks belong to the host IDE and its Copilot provider.
Moriarty reports unavailable, permission and model errors through the existing
inference error lifecycle.

No credentials or model metadata are written to provider configuration.

## Known limitations

- IDE-dependent: VSCodium works only with a compatible Language Model provider.
- Chat and intent only; no FIM or embeddings.
- Text-mode tools only in stable `@types/vscode` 1.93.
- No Moriarty-observed usage, reasoning or quota metadata.
- Context-window value is provider-reported input capacity; hidden provider
  overhead is unknown.
- Live model inventory is discovery-based and changes with host and subscription.
- Live smoke tests require maintainer consent and are not run automatically.

## Verification

Deterministic coverage is present for provider registration, capability discovery,
provider normalization and exactly-once stream completion patterns through the
existing inference suite. Live VS Code model discovery and a bounded subscription
smoke test remain separate maintainer-operated verification steps.

A live smoke test is included behind `TWINNY_LIVE=1`. It performs one harmless
native `add_one` tool-call round trip and reports 42. The isolated harness run
found no `vendor: "copilot"` models, so it could not consume subscription usage;
a real VS Code host with the Copilot model provider must run this test.
