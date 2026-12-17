/**
 * Focused native verification for the Assignment 3.1 provider configuration
 * compatibility layer.
 *
 * One executable, dispatched by check name so each verification area has its own
 * CTest entry and its own real exit code. Every check exercises the production
 * interface against a sanitized fixture derived from the real Moriarty provider
 * configuration format.
 *
 * The fixtures contain no credentials and no production values. The credential
 * checks assert that a credential reference is recorded and that the credential
 * value itself is not retained anywhere in the loaded configuration.
 */

#include <iostream>
#include <string>
#include <vector>

#include "moriarty/engine/json.h"
#include "moriarty/engine/provider_configuration.h"

#include "moriarty/engine/configuration.h"

#ifndef MORIARTY_ENGINE_FIXTURE_DIR
#define MORIARTY_ENGINE_FIXTURE_DIR "engine/tests/fixtures"
#endif

using namespace moriarty::engine;
using namespace moriarty::engine::provider;

namespace
{

// A placeholder used only to prove a credential value is not retained. It is not
// a real credential.
const char* placeholderCredential = "placeholder-not-a-real-credential";

int failures = 0;

void require(bool condition, const std::string& description)
{
    if (condition)
    {
        std::cout << "  OK: " << description << '\n';
        return;
    }

    ++failures;
    std::cout << "  FAIL: " << description << '\n';
}

std::string fixturePath(const std::string& name)
{
    return std::string(MORIARTY_ENGINE_FIXTURE_DIR) + "/" + name;
}

// Load a fixture into a provider configuration.
bool loadFixture(const std::string& name, ProviderConfiguration& configuration,
                 std::string& message)
{
    std::string text;
    moriarty::engine::configuration::LoadDiagnostic diagnostic;

    if (!moriarty::engine::configuration::readFileText(fixturePath(name), text, diagnostic))
    {
        std::cout << "  fixture unreadable: " << diagnostic.describe() << '\n';
        ++failures;
        return false;
    }

    json::Document document;
    if (!json::Document::parse(text, document, message))
    {
        std::cout << "  fixture unparseable: " << message << '\n';
        ++failures;
        return false;
    }

    return ProviderConfiguration::fromDocument(document, configuration, message);
}

// Whether any string held by an entry contains a given value. Used to prove a
// credential value is not retained.
bool entryContains(const ProviderEntry& entry, const std::string& needle)
{
    if (entry.id.find(needle) != std::string::npos)
        return true;
    if (entry.label.find(needle) != std::string::npos)
        return true;
    if (entry.modelName.find(needle) != std::string::npos)
        return true;
    if (entry.provider.find(needle) != std::string::npos)
        return true;
    if (entry.roleText.find(needle) != std::string::npos)
        return true;
    if (entry.credentialStorageKey.find(needle) != std::string::npos)
        return true;

    for (const std::optional<std::string>& value :
         {entry.apiHostname, entry.apiProtocol, entry.apiPath, entry.fimTemplate,
          entry.reasoningEffort, entry.copilotTransport, entry.copilotContextTier,
          entry.deviceId})
    {
        if (value.has_value() && value->find(needle) != std::string::npos)
            return true;
    }

    for (const std::string& feature : entry.features)
    {
        if (feature.find(needle) != std::string::npos)
            return true;
    }

    for (const auto& property : entry.additionalProperties)
    {
        if (property.second.find(needle) != std::string::npos)
            return true;
    }

    return false;
}

namespace checks
{

void checkObjectKeyedFormat()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "an object-keyed provider configuration loads");
    require(configuration.size() == 8, "every keyed entry is loaded");
    require(!configuration.hasProblems(), "the sanitized fixture reports no problems");

    const ProviderEntry* intent = configuration.findById("sanitized-intent-llamacpp");
    require(intent != nullptr, "an entry is found by its id");
    require(intent != nullptr && intent->label == "Sanitized Intent Server",
            "the label is read from the configuration");
    require(intent != nullptr && intent->modelName == "sanitized-intent-model",
            "the model identifier is read from the configuration");
    require(intent != nullptr && intent->provider == "llamacpp",
            "the provider identity is read unchanged");
}

void checkArrayFormat()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers-array.json", configuration, message),
            "a plain-array provider configuration loads, matching the import path");
    require(configuration.size() == 2, "every array entry is loaded");

    const ProviderEntry* first = configuration.findById("sanitized-array-intent");
    require(first != nullptr && first->role == Role::Intent,
            "an array entry keeps its role");

    // The existing extension does not require an id in a configuration: an import
    // assigns one. Such an entry is retained and is simply not findable by id.
    require(!configuration.hasProblems(), "an entry without an id is not a configuration error");
    require(configuration.findById("") == nullptr,
            "an entry without an id is not resolvable by id, matching the extension");
    require(configuration.size() == 2, "an entry without an id is not discarded");
}

void checkRoleResolution()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "the sanitized provider configuration loads");

    const ProviderEntry* intent = configuration.findByRole(Role::Intent);

    require(intent != nullptr, "the provider for the Intent role is resolved");
    require(intent != nullptr && intent->id == "sanitized-intent-llamacpp",
            "the first entry carrying the Intent role is resolved");
    require(intent != nullptr && intent->modelName == "sanitized-intent-model",
            "the resolved Intent provider carries its model identifier");

    require(configuration.findByRole(Role::Chat) != nullptr,
            "the provider for the Chat role is resolved");
    require(configuration.findByRole(Role::Fim) != nullptr,
            "the provider for the Fim role is resolved");
    require(configuration.findByRole(Role::Embedding) != nullptr,
            "the provider for the Embedding role is resolved");
    require(configuration.findByRole(Role::Unknown) == nullptr,
            "no entry resolves to an unknown role");
    require(configuration.findByRole(Role::Unknown) == nullptr,
            "no entry resolves to an unknown role");
}
void checkMultipleProvidersAndRoles()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "the sanitized provider configuration loads");

    // Two entries carry the Intent role in the fixture.
    std::size_t intentCount = 0;
    for (std::size_t index = 0; index < configuration.size(); index++)
    {
        if (configuration.at(index).role == Role::Intent)
            intentCount++;
    }

    require(intentCount == 2, "multiple providers can carry the same role");

    const ProviderEntry* device = configuration.findByRole(Role::Intent);
    require(device != nullptr, "role resolution returns an entry");

    // Roles are distinct per entry, and each entry's own type decides it.
    bool sawChat = false;
    bool sawFim = false;
    bool sawEmbedding = false;

    for (std::size_t index = 0; index < configuration.size(); index++)
    {
        const Role role = configuration.at(index).role;
        if (role == Role::Chat)
            sawChat = true;
        else if (role == Role::Fim)
            sawFim = true;
        else if (role == Role::Embedding)
            sawEmbedding = true;
    }

    require(sawChat && sawFim && sawEmbedding,
            "chat, fim and embedding roles are each present in the fixture");
}

void checkSettingsRetrieval()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "the sanitized provider configuration loads");

    const ProviderEntry* intent = configuration.findByRole(Role::Intent);
    require(intent != nullptr, "the Intent provider is resolved");
    if (intent == nullptr)
        return;

    require(intent->apiHostname.has_value() && *intent->apiHostname == "localhost",
            "the endpoint hostname is read");
    require(intent->apiPort.has_value() && *intent->apiPort == 8080,
            "the endpoint port is read as an integer");
    require(intent->apiProtocol.has_value() && *intent->apiProtocol == "http",
            "the endpoint protocol is read");
    require(intent->apiPath.has_value() && *intent->apiPath == "/v1",
            "the endpoint path is read");

    require(intent->reasoningEffort.has_value() && *intent->reasoningEffort == "medium",
            "a generation parameter is read");
    require(intent->repositoryLevel.has_value() && !*intent->repositoryLevel,
            "a boolean generation parameter is read");

    const ProviderEntry* fim = configuration.findByRole(Role::Fim);
    require(fim != nullptr && fim->fimTemplate.has_value() && *fim->fimTemplate == "automatic",
            "the completion template is read for the completion role");
    require(fim != nullptr && fim->repositoryLevel.has_value() && *fim->repositoryLevel,
            "the repository-level flag is read");

    const ProviderEntry* chat = configuration.findById("sanitized-chat-ollama");
    require(chat != nullptr && chat->features.size() == 1 && chat->features[0] == "chat",
            "a feature list is read as an array");

    // A hosted provider has no configurable port in this fixture.
    const ProviderEntry* embedding = configuration.findByRole(Role::Embedding);
    require(embedding != nullptr && !embedding->apiPort.has_value(),
            "an absent endpoint field is reported as absent, not invented");
}

void checkProviderSpecificOptionPreservation()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "the sanitized provider configuration loads");

    const ProviderEntry* copilot = configuration.findById("sanitized-copilot");
    require(copilot != nullptr, "the copilot entry is loaded");
    if (copilot != nullptr)
    {
        require(copilot->copilotTransport.has_value() && *copilot->copilotTransport == "sdk",
                "a provider-specific transport option is preserved");
        require(copilot->copilotContextTier.has_value()
                    && *copilot->copilotContextTier == "long_context",
                "a provider-specific context tier is preserved");
        require(copilot->copilotAutoLowestCost.has_value() && *copilot->copilotAutoLowestCost,
                "a provider-specific boolean option is preserved");
    }

    const ProviderEntry* device = configuration.findById("sanitized-paired-device");
    require(device != nullptr && device->deviceId.has_value()
                && device->deviceId->size() == 64,
            "a paired-device identity is preserved");

    const ProviderEntry* extra = configuration.findById("sanitized-with-extra-properties");
    require(extra != nullptr, "the entry with extra properties is loaded");
    if (extra != nullptr)
    {
        bool notePreserved = false;
        bool thresholdPreserved = false;

        for (const auto& property : extra->additionalProperties)
        {
            if (property.first == "customNote")
                notePreserved = true;
            if (property.first == "customThreshold" && property.second == "0.08")
                thresholdPreserved = true;
        }

        require(notePreserved, "an unconsumed string property is preserved");
        require(thresholdPreserved, "an unconsumed numeric property is preserved as its value");
    }
}

void checkCredentialReferenceWithoutDisclosure()
{
    // The stored format normally carries no credential: the extension strips the
    // key before saving. Verify that on the fixture.
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "the sanitized provider configuration loads");

    for (std::size_t index = 0; index < configuration.size(); index++)
    {
        if (configuration.at(index).hasCredentialReference)
        {
            require(false, "a saved provider configuration carries no credential reference");
            return;
        }
    }

    require(true, "a saved provider configuration carries no credential reference");

    // The credential-bearing unknown property keeps its name only, never its value.
    const ProviderEntry* extra = configuration.findById("sanitized-with-extra-properties");
    require(extra != nullptr, "the entry with a credential-bearing property is loaded");
    if (extra == nullptr)
        return;

    require(!entryContains(*extra, "not-a-real-credential-placeholder"),
            "a credential-bearing unknown property does not retain its value");

    bool recordedAsReference = false;
    for (const auto& property : extra->additionalProperties)
    {
        if (property.first == "customToken")
            recordedAsReference = property.second.find("credential reference") != std::string::npos;
    }

    require(recordedAsReference, "a credential-bearing unknown property is recorded as a reference");

    // An imported file may carry a key. Verify the reference and the absence of
    // the value.
    const std::string inlineDocument =
        "{\"sanitized-inline-key\":{"
        "\"id\":\"sanitized-inline-key\","
        "\"label\":\"Sanitized Inline Key Provider\","
        "\"modelName\":\"sanitized-inline-model\","
        "\"provider\":\"openai-compatible\","
        "\"type\":\"chat\","
        "\"apiHostname\":\"localhost\","
        "\"apiPort\":8080,"
        "\"apiKey\":\"" + std::string(placeholderCredential) + "\"}}";

    json::Document document;
    ProviderConfiguration imported;

    require(json::Document::parse(inlineDocument, document, message),
            "an inline configuration carrying a key parses");
    require(ProviderConfiguration::fromDocument(document, imported, message),
            "an inline configuration carrying a key loads");

    const ProviderEntry* entry = imported.findById("sanitized-inline-key");
    require(entry != nullptr, "the imported entry is loaded");
    if (entry == nullptr)
        return;

    require(entry->hasCredentialReference,
            "a present key is recorded as a credential reference");
    require(entry->credentialStorageKey == std::string(gatewayTokenSecretPrefix)
                + "sanitized-inline-key",
            "the credential reference names the secret-storage key it resolves to");
    require(!entryContains(*entry, std::string(placeholderCredential)),
            "the credential value itself is not retained, printed or duplicated");
}

void checkInvalidEntryReporting()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers-invalid.json", configuration, message),
            "a configuration with defective entries still loads");

    require(configuration.hasProblems(), "defective entries are reported");
    require(configuration.problems().size() == 5,
            "every defective entry is reported, not only the first");

    bool missingLabel = false;
    bool unknownProvider = false;
    bool badRole = false;
    bool badPort = false;
    bool notAnObject = false;

    for (const std::string& problem : configuration.problems())
    {
        if (problem.find("has no label") != std::string::npos)
            missingLabel = true;
        if (problem.find("unknown provider") != std::string::npos)
            unknownProvider = true;
        if (problem.find("is not a provider role") != std::string::npos)
            badRole = true;
        if (problem.find("must be a number") != std::string::npos)
            badPort = true;
        if (problem.find("is not an object") != std::string::npos)
            notAnObject = true;
    }

    require(missingLabel, "a missing label is reported");
    require(unknownProvider, "an unknown provider identity is reported");
    require(badRole, "an unrecognised role is reported");
    require(badPort, "a wrong-typed field is reported");
    require(notAnObject, "an entry that is not an object is reported");

    // A defective entry is retained rather than silently dropped.
    require(configuration.findById("sanitized-missing-label") != nullptr,
            "a defective entry is retained so information is not lost");

    // The JSON boundary produces an object or an array root only, so the loader's
    // root handling covers both accepted shapes. An invalid document is refused.
    json::Document invalid;
    std::string invalidMessage;
    ProviderConfiguration rejected;

    require(!json::Document::parse("{", invalid, invalidMessage),
            "an unterminated document does not parse");
    require(!ProviderConfiguration::fromDocument(invalid, rejected, invalidMessage),
            "an unparseable document is refused by the provider loader");
    require(!invalidMessage.empty(), "the refusal carries a message");
}

void checkCommunicationDistinction()
{
    ProviderConfiguration configuration;
    std::string message;

    require(loadFixture("providers.json", configuration, message),
            "the sanitized provider configuration loads");

    require(configuration.size() > 0, "entries are present");

    for (std::size_t index = 0; index < configuration.size(); index++)
    {
        if (configuration.at(index).nativeCommunicationSupported)
        {
            require(false, "no entry claims native communication support");
            return;
        }
    }

    require(true, "no entry claims native communication support: parsing is not communication");

    const ProviderEntry* intent = configuration.findByRole(Role::Intent);
    require(intent != nullptr && classifyProviderKind(intent->provider)
                == ProviderKind::LocalEndpoint,
            "a locally addressed provider is classified as a local endpoint");

    require(classifyProviderKind("openai") == ProviderKind::Hosted,
            "a hosted provider is classified as hosted");
    require(classifyProviderKind("moriarty-remote") == ProviderKind::RemoteGateway,
            "a gateway provider is classified as a gateway");
    require(classifyProviderKind("openai-chatgpt-plan") == ProviderKind::ChatGptPlan,
            "a sign-in provider is classified separately");
    require(classifyProviderKind("copilot") == ProviderKind::Copilot,
            "a copilot provider is classified separately");
    require(classifyProviderKind("moriarty-p2p") == ProviderKind::PairedDevice,
            "a paired-device provider is classified separately");
    require(classifyProviderKind("not-a-real-provider") == ProviderKind::Unknown,
            "an unrecognised identity is classified as unknown");
}

}

}

int main(int argc, char** argv)
{
    if (argc < 2)
    {
        std::cout << "usage: engine_provider_configuration_test <check-name>\n";
        return 2;
    }

    const std::string check = argv[1];

    std::cout << "provider configuration verification check: " << check << '\n';
    std::cout << "SANITIZED FIXTURES: no credentials and no production values.\n";

    if (check == "provider-object-keyed-format")
        checks::checkObjectKeyedFormat();
    else if (check == "provider-array-format")
        checks::checkArrayFormat();
    else if (check == "provider-role-resolution")
        checks::checkRoleResolution();
    else if (check == "provider-multiple-providers-and-roles")
        checks::checkMultipleProvidersAndRoles();
    else if (check == "provider-settings-retrieval")
        checks::checkSettingsRetrieval();
    else if (check == "provider-specific-option-preservation")
        checks::checkProviderSpecificOptionPreservation();
    else if (check == "provider-credential-reference-without-disclosure")
        checks::checkCredentialReferenceWithoutDisclosure();
    else if (check == "provider-invalid-entry-reporting")
        checks::checkInvalidEntryReporting();
    else if (check == "provider-communication-distinction")
        checks::checkCommunicationDistinction();
    else
    {
        std::cout << "unknown check: " << check << '\n';
        return 2;
    }

    if (failures != 0)
    {
        std::cout << "check failed with " << failures << " failing requirement(s)\n";
        return 1;
    }

    std::cout << "check passed\n";
    return 0;
}