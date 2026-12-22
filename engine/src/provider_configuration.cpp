#include "moriarty/engine/provider_configuration.h"

namespace moriarty::engine::provider
{

namespace
{

#include <cctype>
// Provider identities the existing extension recognises. Mirrors API_PROVIDERS
// in src/common/constants/providers.ts.
const char* const knownProviderIdentities[] = {
    "anthropic",
    "copilot",
    "openai",
    "openai-chatgpt-plan",
    "mistral",
    "groq",
    "openrouter",
    "cohere",
    "perplexity",
    "gemini",
    "moriarty-remote",
    "litellm",
    "deepseek",
    "demonroute",
    "lmstudio",
    "oobabooga",
    "openwebui",
    "ollama",
    "llamacpp",
    "openai-compatible",
    "qvac",
    "moriarty-p2p"
};

// Provider identities with a fixed public endpoint. Mirrors HOSTED_PROVIDERS in
// src/common/provider-validation.ts.
const char* const hostedProviderIdentities[] = {
    "anthropic",
    "openai",
    "mistral",
    "groq",
    "openrouter",
    "cohere",
    "perplexity",
    "gemini"
};

bool containsIdentity(const char* const* identities, std::size_t count,
                      std::string_view candidate)
{
    for (std::size_t index = 0; index < count; index++)
    {
        if (candidate == identities[index])
            return true;
    }

    return false;
}

// Whether a marker occurs anywhere inside a field name, ignoring case. Field
// naming is not controlled here, so a credential-bearing name such as
// "customToken" must be recognised regardless of how it is capitalised.
bool containsMarker(std::string_view name, std::string_view marker)
{
    if (marker.empty() || marker.size() > name.size())
        return false;

    for (std::size_t start = 0; start + marker.size() <= name.size(); start++)
    {
        bool matched = true;

        for (std::size_t offset = 0; offset < marker.size(); offset++)
        {
            if (std::tolower(static_cast<unsigned char>(name[start + offset]))
                != std::tolower(static_cast<unsigned char>(marker[offset])))
            {
                matched = false;
                break;
            }
        }

        if (matched)
            return true;
    }

    return false;
}

// Field names the native implementation consumes deliberately. Anything else is
// a provider-specific property preserved rather than dropped.
const char* const consumedFields[] = {
    "id",
    "label",
    "modelName",
    "provider",
    "type",
    "apiHostname",
    "apiPort",
    "apiProtocol",
    "apiPath",
    "apiKey",
    "fimTemplate",
    "repositoryLevel",
    "deviceId",
    "copilotTransport",
    "copilotContextTier",
    "copilotAutoLowestCost",
    "reasoningEffort",
    "reasoningEffortAuto",
    "reasoningBudgetTokens",
    "features"
};

bool isConsumedField(std::string_view name)
{
    return containsIdentity(consumedFields,
                            sizeof(consumedFields) / sizeof(consumedFields[0]),
                            name);
}

// Whether a field name indicates it carries a credential rather than a setting.
// Such a property is recorded as a reference name only; its value is never
// retained, printed, duplicated or migrated.
bool isCredentialBearing(std::string_view name)
{
    static const char* const markers[] = {
        "key",
        "token",
        "secret",
        "password",
        "credential"
    };

    const std::size_t count = sizeof(markers) / sizeof(markers[0]);

    for (std::size_t index = 0; index < count; index++)
        if (containsMarker(name, markers[index]))
            return true;

    return false;
}


// Add one problem to a reported list of problems.
void appendProblem(std::string& problem, const std::string& detail)
{
    if (!problem.empty())
        problem += "; ";

    problem += detail;
}
// A value the entry does not carry, or carries as null, is absent.
bool isAbsent(const json::Node* value)
{
    return value == nullptr || value->isNull();
}

// Read an optional string field into either a plain string or an optional.
template <typename Output>
bool readOptionalString(const json::Node& entry, std::string_view name,
                        Output& output, std::string& problem)
{
    const json::Node* value = entry.member(name);

    if (isAbsent(value))
        return true;

    if (!value->isString())
    {
        problem = "\"" + std::string(name) + "\" must be a string";
        return false;
    }

    std::string text;
    if (!value->asString(text, problem))
        return false;

    output = text;
    return true;
}

bool readOptionalInteger(const json::Node& entry, std::string_view name,
                         std::optional<std::int64_t>& output, std::string& problem)
{
    const json::Node* value = entry.member(name);

    if (isAbsent(value))
        return true;

    if (!value->isNumber())
    {
        problem = "\"" + std::string(name) + "\" must be a number";
        return false;
    }

    std::int64_t number = 0;
    if (!value->asInteger(number, problem))
        return false;

    output = number;
    return true;
}

bool readOptionalBoolean(const json::Node& entry, std::string_view name,
                         std::optional<bool>& output, std::string& problem)
{
    const json::Node* value = entry.member(name);

    if (isAbsent(value))
        return true;

    if (!value->isBoolean())
    {
        problem = "\"" + std::string(name) + "\" must be a boolean";
        return false;
    }

    bool flag = false;
    if (!value->asBoolean(flag, problem))
        return false;

    output = flag;
    return true;
}

// Read one entry. Returns false when the entry is not an object or carries a
// field of the wrong type. Structural vocabulary problems are reported through
// `problem` without discarding the entry.
bool readEntry(const json::Node& node, ProviderEntry& entry, std::string& problem)
{
    problem.clear();

    if (!node.isObject())
        return false;

    if (!readOptionalString(node, "id", entry.id, problem))
        return false;

    if (!readOptionalString(node, "label", entry.label, problem))
        return false;

    if (!readOptionalString(node, "modelName", entry.modelName, problem))
        return false;

    std::string identity;
    if (!readOptionalString(node, "provider", identity, problem))
        return false;

    entry.provider = identity;
    entry.kind = classifyProviderKind(identity);

    std::string roleText;
    if (!readOptionalString(node, "type", roleText, problem))
        return false;

    entry.roleText = roleText;
    roleFromText(roleText, entry.role);

    if (!readOptionalString(node, "apiHostname", entry.apiHostname, problem))
        return false;

    if (!readOptionalString(node, "apiProtocol", entry.apiProtocol, problem))
        return false;

    if (!readOptionalString(node, "apiPath", entry.apiPath, problem))
        return false;

    if (!readOptionalInteger(node, "apiPort", entry.apiPort, problem))
        return false;

    if (!readOptionalString(node, "fimTemplate", entry.fimTemplate, problem))
        return false;

    if (!readOptionalBoolean(node, "repositoryLevel", entry.repositoryLevel, problem))
        return false;

    if (!readOptionalString(node, "reasoningEffort", entry.reasoningEffort, problem))
        return false;

    if (!readOptionalBoolean(node, "reasoningEffortAuto", entry.reasoningEffortAuto, problem))
        return false;

    if (!readOptionalInteger(node, "reasoningBudgetTokens", entry.reasoningBudgetTokens, problem))
        return false;

    if (!readOptionalString(node, "copilotTransport", entry.copilotTransport, problem))
        return false;

    if (!readOptionalString(node, "copilotContextTier", entry.copilotContextTier, problem))
        return false;

    if (!readOptionalBoolean(node, "copilotAutoLowestCost", entry.copilotAutoLowestCost, problem))
        return false;

    if (!readOptionalString(node, "deviceId", entry.deviceId, problem))
        return false;

    const json::Node* features = node.member("features");

    if (!isAbsent(features))
    {
        if (!features->isArray())
        {
            problem = "\"features\" must be an array";
            return false;
        }

        for (const json::Node& feature : features->children())
        {
            std::string text;
            if (!feature.asString(text, problem))
                return false;

            entry.features.push_back(text);
        }
    }

    // Credential reference. The key value is read only to establish whether one
    // exists; it is never stored in the entry.
    const json::Node* apiKey = node.member("apiKey");

    if (!isAbsent(apiKey) && apiKey->isString())
    {
        std::string key;
        if (!apiKey->asString(key, problem))
            return false;

        entry.hasCredentialReference = !key.empty();

        if (entry.hasCredentialReference && !entry.id.empty())
            entry.credentialStorageKey =
                std::string(gatewayTokenSecretPrefix) + entry.id;
    }
    else if (!isAbsent(apiKey) && !apiKey->isNull())
    {
        problem = "\"apiKey\" must be a string";
        return false;
    }

    // Preserve provider-specific properties this implementation does not
    // consume. A credential-bearing name is kept as a reference name only.
    for (const std::string& name : node.keys())
    {
        if (isConsumedField(name))
            continue;

        const json::Node* value = node.member(name);

        if (isCredentialBearing(name))
        {
            entry.additionalProperties.emplace_back(
                name, std::string("<credential reference; value not retained>"));
            continue;
        }

        entry.additionalProperties.emplace_back(name, value->serialize());
    }

    // Structural vocabulary problems are all reported, not just the first,
    // so a consumer sees everything wrong with the entry rather than one item.
    if (entry.label.empty())
        appendProblem(problem, "the entry has no label");

    if (entry.modelName.empty())
        appendProblem(problem, "the entry has no model");

    if (!isKnownProviderIdentity(entry.provider))
        appendProblem(problem, "unknown provider \"" + entry.provider + "\"");

    if (entry.role == Role::Unknown)
        appendProblem(problem, "type \"" + entry.roleText + "\" is not a provider role");

    // The native engine has no transport or inference integration yet, so no
    // entry can be communicated with. Parsing success is not communication
    // support, and this is stated rather than implied.
    entry.nativeCommunicationSupported = false;

    return true;
}

}

std::string describeRole(Role role)
{
    switch (role)
    {
    case Role::Chat:
        return "chat";

    case Role::Intent:
        return "intent";

    case Role::Fim:
        return "fim";

    case Role::Embedding:
        return "embedding";

    default:
        return "unknown";
    }
}

bool roleFromText(std::string_view text, Role& role)
{
    if (text == "chat")
    {
        role = Role::Chat;
        return true;
    }

    if (text == "intent")
    {
        role = Role::Intent;
        return true;
    }

    if (text == "fim")
    {
        role = Role::Fim;
        return true;
    }

    if (text == "embedding")
    {
        role = Role::Embedding;
        return true;
    }

    role = Role::Unknown;
    return false;
}

bool isKnownProviderIdentity(std::string_view provider)
{
    return containsIdentity(knownProviderIdentities,
                            sizeof(knownProviderIdentities) / sizeof(knownProviderIdentities[0]),
                            provider);
}

std::string describeProviderKind(ProviderKind kind)
{
    switch (kind)
    {
    case ProviderKind::Hosted:
        return "hosted";

    case ProviderKind::LocalEndpoint:
        return "local endpoint";

    case ProviderKind::RemoteGateway:
        return "moriarty gateway";

    case ProviderKind::ChatGptPlan:
        return "chatgpt plan";

    case ProviderKind::Copilot:
        return "copilot";

    case ProviderKind::PairedDevice:
        return "paired device";

    default:
        return "unknown";
    }
}

ProviderKind classifyProviderKind(std::string_view provider)
{
    if (provider == "openai-chatgpt-plan")
        return ProviderKind::ChatGptPlan;

    if (provider == "copilot")
        return ProviderKind::Copilot;

    if (provider == "moriarty-p2p")
        return ProviderKind::PairedDevice;

    if (provider == "moriarty-remote")
        return ProviderKind::RemoteGateway;

    if (containsIdentity(hostedProviderIdentities,
                         sizeof(hostedProviderIdentities) / sizeof(hostedProviderIdentities[0]),
                         provider))
    {
        return ProviderKind::Hosted;
    }

    if (isKnownProviderIdentity(provider))
        return ProviderKind::LocalEndpoint;

    return ProviderKind::Unknown;
}

bool ProviderConfiguration::fromDocument(const json::Document& document,
                                         ProviderConfiguration& output,
                                         std::string& message)
{
    output = ProviderConfiguration();
    message.clear();

    if (!document.valid())
    {
        message = "the document could not be parsed";
        return false;
    }

    const json::Node& root = document.root();

    // A plain array of entries, matching the existing import path.
    if (root.isArray())
    {
        for (const json::Node& entry : root.children())
        {
            ProviderEntry provider;
            std::string problem;

            if (!readEntry(entry, provider, problem))
            {
                output.problems_.push_back(problem.empty()
                    ? "an entry is not an object"
                    : problem);
                continue;
            }

            // An entry that loaded but carries a vocabulary problem is retained
            // and reported; dropping it would silently lose information.
            if (!problem.empty())
                output.problems_.push_back(problem);

            output.entries_.push_back(std::move(provider));
        }

        return true;
    }

    // An object keyed by provider id, which is the exported and stored shape.
    if (!root.isObject())
    {
        message = "the provider configuration root is neither an object nor an array";
        return false;
    }

    for (const std::string& key : root.keys())
    {
        const json::Node* entry = root.member(key);
        ProviderEntry provider;
        std::string problem;

        if (entry == nullptr || !readEntry(*entry, provider, problem))
        {
            output.problems_.push_back(problem.empty()
                ? "\"" + key + "\" is not an object"
                : problem);
            continue;
        }

        // An entry that loaded but carries a vocabulary problem is retained and
        // reported. Dropping it would silently lose information.
        if (!problem.empty())
            output.problems_.push_back(problem);

        output.entries_.push_back(std::move(provider));
    }

    return true;
}

std::size_t ProviderConfiguration::size() const
{
    return entries_.size();
}

const ProviderEntry& ProviderConfiguration::at(std::size_t index) const
{
    return entries_.at(index);
}

const ProviderEntry* ProviderConfiguration::findById(std::string_view id) const
{
    // An empty identity resolves to nothing. Otherwise a search for no identity
    // would match an entry the configuration carries no identity for.
    if (id.empty())
        return nullptr;

    for (const ProviderEntry& entry : entries_)
    {
        if (entry.id == id)
            return &entry;
    }

    return nullptr;
}

const ProviderEntry* ProviderConfiguration::findByRole(Role role) const
{
    for (const ProviderEntry& entry : entries_)
    {
        if (entry.role == role)
            return &entry;
    }

    return nullptr;
}
const std::vector<std::string>& ProviderConfiguration::problems() const
{
    return problems_;
}

bool ProviderConfiguration::hasProblems() const
{
    return !problems_.empty();
}


// The reasoning token-budget vocabulary (Mission 13.1). Mirrored from
// src/common/reasoning-budget.ts. A value off the ladder is reported as
// absence; it is never coerced and never replaced with a different budget.
std::optional<std::int64_t> normalizeReasoningBudgetTokens(std::int64_t tokens)
{
    switch (tokens)
    {
        case reasoningBudgetLow:
            return tokens;

        case reasoningBudgetMedium:
            return tokens;

        case reasoningBudgetHigh:
            return tokens;

        case reasoningBudgetUltra:
            return tokens;

        case reasoningBudgetMaximum:
            return tokens;

        default:
            return std::nullopt;
    }
}

// Whether a provider entry is asked how many tokens the model may think for,
// as a count. Mirrors isStrataProvider / supportsReasoningTokenBudget in
// src/common/provider-validation.ts: the llamacpp and openai-compatible
// identities, recognised by the usual port (8081) or a strata marker in the
// label or hostname. Every other provider is not asked for a count, and the
// absence is reported rather than accommodated with a different budget.
bool supportsReasoningTokenBudget(const ProviderEntry& entry)
{
    if (entry.provider != "llamacpp" && entry.provider != "openai-compatible")
        return false;

    if (entry.apiPort.has_value() && *entry.apiPort == 8081)
        return true;

    const std::string label = entry.label;
    const std::string hostname = entry.apiHostname.value_or(std::string());

    return containsMarker(label, "strata") || containsMarker(hostname, "strata");
}
}