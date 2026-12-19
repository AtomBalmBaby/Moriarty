#include "moriarty/engine/configuration_loader.h"

#include <utility>

namespace moriarty::engine::configuration
#include <chrono>
{

void ConfigurationStore::publishEngine(std::shared_ptr<const Configuration> configuration)
{
    std::lock_guard<std::mutex> guard(mutex_);
    engine_ = std::move(configuration);
}

void ConfigurationStore::publishProviders(
    std::shared_ptr<const provider::ProviderConfiguration> configuration)
{
    std::lock_guard<std::mutex> guard(mutex_);
    providers_ = std::move(configuration);
}

void ConfigurationStore::publishFailure(const std::string& reason)
{
    std::lock_guard<std::mutex> guard(mutex_);
    readiness_ = Readiness::Failed;
    failureReason_ = reason;
}

void ConfigurationStore::publishSuccess()
{
    std::lock_guard<std::mutex> guard(mutex_);
    readiness_ = Readiness::Ready;
}

Readiness ConfigurationStore::readiness() const
{
    std::lock_guard<std::mutex> guard(mutex_);
    return readiness_;
}

bool ConfigurationStore::isReady() const
{
    return readiness() == Readiness::Ready;
}

const std::string& ConfigurationStore::failureReason() const
{
    std::lock_guard<std::mutex> guard(mutex_);
    return failureReason_;
}

std::shared_ptr<const Configuration> ConfigurationStore::tryAcquireEngine() const
{
    std::lock_guard<std::mutex> guard(mutex_);
    return engine_;
}

std::shared_ptr<const provider::ProviderConfiguration> ConfigurationStore::tryAcquireProviders() const
{
    std::lock_guard<std::mutex> guard(mutex_);
    return providers_;
}

std::size_t ConfigurationStore::publishedCount() const
{
    std::lock_guard<std::mutex> guard(mutex_);

    std::size_t count = 0;
    if (engine_)
        count++;
    if (providers_)
        count++;

    return count;
}

ConfigurationLoader::ConfigurationLoader(ConfigurationStore& store,
                                         std::vector<ConfigurationRequest> requests)
    : StateMachine(config::LOAD),
      store_(store),
      requests_(std::move(requests))
{
}

ConfigurationLoader::~ConfigurationLoader()
{
    // Each future owns its isolated read. Destroying the futures waits for the
    // reads to finish, so the machine settles its owned runtime resources before
    // retirement. This happens at retirement, never during progression.
    reads_.clear();
}

std::string ConfigurationLoader::implementationName() const
{
    return "configuration-loader";
}

std::string ConfigurationLoader::describeState(StateValue value) const
{
    // Implementation states are named here. Everything else, including the
    // common system states, is resolved by the common base, so a diagnostic
    // reader never sees a system state reported as unhandled.
    if (value == config::LOAD)
        return "config:LOAD";

    if (value == config::AWAIT_READ)
        return "config:AWAIT_READ";

    if (value == config::RESOLVE)
        return "config:RESOLVE";

    if (value == config::READY)
        return "config:READY";

    if (value == config::FAILED)
        return "config:FAILED";

    if (value == config::SHUTDOWN)
        return "config:SHUTDOWN";

    return StateMachine::describeState(value);
}

std::size_t ConfigurationLoader::requestCount() const
{
    return requests_.size();
}

std::size_t ConfigurationLoader::failureCount() const
{
    return failures_.size();
}

const std::vector<std::string>& ConfigurationLoader::failures() const
{
    return failures_;
}

void ConfigurationLoader::submitReads()
{
    reads_.reserve(requests_.size());

    for (const ConfigurationRequest& request : requests_)
    {
        // The blocking file read is arranged on its own execution context. It
        // never runs inside a scheduling opportunity, so unrelated state
        // machines on the common processing context are not obstructed.
        // Only the read happens here; interpretation happens in RESOLVE, which
        // is bounded work inside one opportunity.
        reads_.push_back(std::async(std::launch::async, [path = request.path] {
            ReadResult result;
            result.path = path;
            readFileText(path, result.text, result.diagnostic);
            return result;
        }));
    }
}

bool ConfigurationLoader::allReadsComplete() const
{
    for (const std::future<ReadResult>& read : reads_)
    {
        if (read.wait_for(std::chrono::seconds(0)) != std::future_status::ready)
            return false;
    }

    return true;
}

void ConfigurationLoader::resolve()
{
    auto engineConfiguration = std::make_shared<Configuration>();
    auto providerConfiguration = std::make_shared<provider::ProviderConfiguration>();

    bool engineRequestPresent = false;
    bool engineLoaded = false;
    bool providersLoaded = false;

    for (const ConfigurationRequest& request : requests_)
    {
        if (request.target == ConfigurationTarget::Engine)
            engineRequestPresent = true;
    }

    for (std::size_t index = 0; index < reads_.size(); index++)
    {
        const ConfigurationRequest& request = requests_[index];
        const ReadResult& result = reads_[index].get();

        if (!result.diagnostic.succeeded())
        {
            failures_.push_back(request.name + " (" + request.path + "): "
                + result.diagnostic.message);
            continue;
        }

        if (request.target == ConfigurationTarget::Engine)
        {
            LoadDiagnostic diagnostic;

            if (!loadText(result.text, request.path, *engineConfiguration, diagnostic))
            {
                failures_.push_back(request.name + " (" + request.path + "): "
                    + diagnostic.message);
                continue;
            }

            engineLoaded = true;
            continue;
        }

        json::Document document;
        std::string message;

        if (!json::Document::parse(result.text, document, message))
        {
            failures_.push_back(request.name + " (" + request.path +"): could not be parsed: "
                + message);
            continue;
        }

        if (!provider::ProviderConfiguration::fromDocument(document, *providerConfiguration, message))
        {
            failures_.push_back(request.name + " (" + request.path +"): " + message);
            continue;
        }

        providersLoaded = true;
    }

    // A managed host may provide only provider configuration. In that case
    // publish a valid default engine configuration rather than blocking
    // database and session initialization on an engine file that is absent.
    if (!engineRequestPresent && !engineLoaded)
    {
        json::Document defaultDocument;
        std::string defaultMessage;
        if (json::Document::parse("{}", defaultDocument, defaultMessage))
        {
            engineConfiguration = std::make_shared<Configuration>(std::move(defaultDocument));
            engineLoaded = true;
        }
    }

    // Published configurations are fully initialized or not published at all,
    // so a consumer never observes a partially initialized service.
    if (engineLoaded)
        store_.publishEngine(engineConfiguration);
    if (providersLoaded)
        store_.publishProviders(providerConfiguration);

    if (failures_.empty())
        store_.publishSuccess();
    else
        store_.publishFailure(failures_.front());
}

void ConfigurationLoader::execute()
{
    switch (state)
    {
    case config::LOAD:
    {
        submitReads();
        state = config::AWAIT_READ;
    }

        break;

    case config::AWAIT_READ:
    {
        // Waiting: check the condition and return promptly. The loader owns its
        // own waiting and still receives recurring opportunities.
        if (!allReadsComplete())
            return;

        state = config::RESOLVE;
    }

        break;

    case config::RESOLVE:
    {
        resolve();
        state = failures_.empty() ? config::READY : config::FAILED;
    }

        break;

    case config::READY:
    {
        state = system::FINISHED;
    }

        break;

    case config::FAILED:
    {
        // Failure is reported through the store and through the diagnostics the
        // existing infrastructure already provides. No configuration content is
        // exposed.
        state = system::FINISHED;
    }

        break;

    case config::SHUTDOWN:
    {
        // Settle: outstanding reads must complete before the machine finishes.
        if (!allReadsComplete())
            return;

        state = system::FINISHED;
    }

        break;

    default:
    {
        state = system::ERROR;
    }

        break;
    }
}

}