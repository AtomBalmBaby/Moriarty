#ifndef MORIARTY_ENGINE_PROVIDER_CONFIGURATION_H
#define MORIARTY_ENGINE_PROVIDER_CONFIGURATION_H

//
// Interpretation of the existing Moriarty provider configuration.
//
// This does not define a new format. It reads the format the TypeScript
// extension actually writes and reads, established from its own source:
//
//  - The provider list is an object keyed by provider id
//    (`src/extension/providers/store.ts`, `Providers = Record<string,
//    MoriartyProvider>`), written by export as `JSON.stringify(providers,
//    null, 2)`. The import path also accepts a plain array
//    (`src/extension/providers/manager.ts` importProviders), so both shapes are
//    supported here.
//  - Each entry is a `MoriartyProvider` (`src/common/types.ts`): id, label,
//    modelName, provider, type, apiHostname, apiPort, apiProtocol, apiPath,
//    apiKey, fimTemplate, repositoryLevel, deviceId, copilotTransport,
//    copilotContextTier, copilotAutoLowestCost, reasoningEffort,
//    reasoningEffortAuto, reasoningBudgetTokens, features.
//  - The role of an entry is its `type` field, one of chat, intent, fim or
//    embedding (`src/common/provider-validation.ts` PROVIDER_TYPES).
//  - Provider identities are the `API_PROVIDERS` values
//    (`src/common/constants/providers.ts`).
//
// Two boundaries are kept explicit and must not be collapsed:
//
//  1. Parsing a provider configuration is not supporting communication with it.
//     Every entry reports whether the native engine can currently communicate
//     with it. In this assignment it cannot, because no native transport or
//     inference integration exists yet.
//
//  2. Configuration is not credentials. The extension keeps gateway tokens in
//     VS Code secret storage under `moriarty.gateway-token.<providerId>`
//     (`src/extension/providers/credentials.ts`) and strips the key from a
//     provider before saving it (`src/extension/providers/manager.ts`
//     `_stashToken`). A loaded configuration therefore normally carries no
//     credential at all. Where one is present it is recorded as a reference and
//     its value is never exposed, printed, duplicated or migrated.
//
// Properties the initial native implementation does not consume are preserved
// rather than dropped, so no information is silently lost.
//
// Governing requirements: Assignment 3.1 §§6–7, specification §14.
//

#include <cstdint>
#include <cstddef>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "moriarty/engine/json.h"

namespace moriarty::engine::provider
{

// The provider roles the existing configuration vocabulary defines.
enum class Role
{
    // The entry's type field is absent or is not one of the four roles.
    Unknown,

    Chat,
    Intent,
    Fim,
    Embedding
};

std::string describeRole(Role role);

// Read a role from an entry's type field.
bool roleFromText(std::string_view text, Role& role);

// Whether a provider identity is one the existing extension knows.
bool isKnownProviderIdentity(std::string_view provider);

//
// How the existing extension reaches a provider. These mirror the
// classifications in `src/common/provider-validation.ts`.
//
enum class ProviderKind
{
    // The identity is not recognised.
    Unknown,

    // A fixed public endpoint served through the existing client library;
    // hostname, port and path do not apply.
    Hosted,

    // A server whose hostname, port and path the operator configures.
    LocalEndpoint,

    // A standalone Moriarty gateway reached over the remote protocol.
    RemoteGateway,

    // Sign-in based; no bearer credential belongs in the configuration.
    ChatGptPlan,

    // GitHub Copilot, served by the SDK or by LM.
    Copilot,

    // A paired device reached through the extension's local gateway.
    PairedDevice
};

std::string describeProviderKind(ProviderKind kind);

ProviderKind classifyProviderKind(std::string_view provider);

// The reasoning token-budget vocabulary (Mission 13.1). Mirrored from
// src/common/reasoning-budget.ts: the established ladder the legacy
// interface's selector offers. A value off the ladder is never kept and never
// silently substituted with a different budget; the provider stays on Auto
// (no budget asked for).
constexpr std::int64_t reasoningBudgetLow = 2048;
constexpr std::int64_t reasoningBudgetMedium = 4096;
constexpr std::int64_t reasoningBudgetHigh = 6144;
constexpr std::int64_t reasoningBudgetUltra = 8192;
constexpr std::int64_t reasoningBudgetMaximum = 65536;

// The compiled default rung: High. A newly created session defaults to it
// unless an established configuration specifies otherwise.
constexpr std::int64_t defaultReasoningBudgetTokens = reasoningBudgetHigh;

// A whole token count that is one of the ladder's rungs, or absence for any
// value that is not. Junk is never coerced and never replaced.
std::optional<std::int64_t> normalizeReasoningBudgetTokens(std::int64_t tokens);

// The secret-storage key prefix the existing extension uses for gateway tokens.
// This is a credential *reference*, never a credential.
constexpr const char* gatewayTokenSecretPrefix = "moriarty.gateway-token.";

//
// One provider entry.
//
// Optional fields are absent when the configuration does not carry them, which
// is normal: endpoint fields do not apply to a hosted or sign-in provider, and
// a saved provider carries no key.
//
struct ProviderEntry
{
    std::string id;
    std::string label;
    std::string modelName;

    // The provider identity, exactly as written in the configuration.
    std::string provider;

    Role role = Role::Unknown;

    // The role text as written, so an unrecognised value is reported rather
    // than discarded.
    std::string roleText;

    ProviderKind kind = ProviderKind::Unknown;

    // Endpoint fields.
    std::optional<std::string> apiHostname;
    std::optional<std::string> apiProtocol;
    std::optional<std::string> apiPath;
    std::optional<std::int64_t> apiPort;

    // Generation and context parameters.
    std::optional<std::string> fimTemplate;
    std::optional<bool> repositoryLevel;
    std::optional<std::string> reasoningEffort;
    std::optional<bool> reasoningEffortAuto;
    std::optional<std::int64_t> reasoningBudgetTokens;

    // Provider-specific options.
    std::optional<std::string> copilotTransport;
    std::optional<std::string> copilotContextTier;
    std::optional<bool> copilotAutoLowestCost;
    std::optional<std::string> deviceId;

    // Capabilities advertised for this provider.
    std::vector<std::string> features;

    //
    // Credential reference.
    //
    // True when the configuration carries a non-empty key for this provider.
    // The value itself is never stored here, never printed and never exposed.
    // Resolution belongs to the host's secret storage, which is a VS Code
    // facility; the native engine documents that dependency and does not
    // introduce another secret storage platform.
    //
    bool hasCredentialReference = false;

    // The secret-storage key this entry's token would resolve to.
    std::string credentialStorageKey;

    // Properties the initial native implementation does not consume. Preserved
    // as name and compact serialization, except that a credential-bearing name
    // is recorded as a reference name only and its value is never retained.
    std::vector<std::pair<std::string, std::string>> additionalProperties;

    // Whether the native engine can communicate with this provider today.
    // False in this assignment: there is no native transport or inference
    // integration yet. Parsing success does not imply communication support.
    bool nativeCommunicationSupported = false;
};

//
// Whether a provider entry is asked how many tokens the model may think for,
// as a count. Mirrors supportsReasoningTokenBudget / isStrataProvider in
// src/common/provider-validation.ts: the llamacpp and openai-compatible
// identities, recognised by the usual port (8081) or a strata marker in the
// label or hostname. Those providers take a reasoning budget rather than a
// reasoning effort; every other provider is not asked for a count, and that
// absence is reported rather than accommodated with a different budget.
bool supportsReasoningTokenBudget(const ProviderEntry& entry);

//
// A loaded provider configuration.
//
// Entries that cannot be fully interpreted are retained and reported through
// problems(), so information is never silently dropped to make a load succeed.
//
class ProviderConfiguration
{
public:
    ProviderConfiguration() = default;

    //
    // Build from a parsed JSON document.
    //
    // The root may be an object keyed by provider id, or a plain array of
    // entries, matching the existing extension's import path. Returns false and
    // writes a message when the root is neither.
    //
    static bool fromDocument(const json::Document& document,
                             ProviderConfiguration& output,
                             std::string& message);

    std::size_t size() const;

    const ProviderEntry& at(std::size_t index) const;

    const ProviderEntry* findById(std::string_view id) const;

    //
    // Role resolution.
    //
    // The first entry whose type is the requested role. Returns null when no
    // entry carries that role. The active provider per role is a separate
    // selection held by the host outside this file, so this resolves the
    // configured entry for the role, not the host's current selection.
    //
    const ProviderEntry* findByRole(Role role) const;

    // Structural diagnostics, one entry per problem, each naming the entry.
    const std::vector<std::string>& problems() const;

    bool hasProblems() const;

private:
    std::vector<ProviderEntry> entries_;
    std::vector<std::string> problems_;
};

}

#endif // MORIARTY_ENGINE_PROVIDER_CONFIGURATION_H