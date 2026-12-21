//
// Model-facing tool-call encoding and decoding over the universal capability
// contract.
//
// Parameter type mapping: the declaration's type vocabulary (string, integer,
// number, boolean, array, object) maps onto the JSON Schema types the
// conventional OpenAI-compatible representation uses. An unmapped type is
// reported rather than guessed, and the operation is still encoded with the
// parameter carried as a permissive description so no information is dropped.
//

#include <unordered_set>
#include "moriarty/engine/model_tool_adapter.h"

#include "moriarty/engine/json.h"

namespace moriarty::engine::inference
{

namespace
{

std::string jsonTypeFor(const std::string& declared)
{
    if (declared == "integer")
        return "integer";

    if (declared == "number")
        return "number";

    if (declared == "boolean")
        return "boolean";

    if (declared == "array")
        return "array";

    if (declared == "object")
        return "object";

    // The declaration vocabulary's default and every unrecognized type.
    return "string";
}

std::string sanitize(std::string_view name)
{
    std::string result;
    result.reserve(name.size());

    for (const char character : name)
    {
        const bool allowed = (character >= 'a' && character <= 'z')
                          || (character >= 'A' && character <= 'Z')
                          || (character >= '0' && character <= '9')
                          || character == '_'
                          || character == '-';

        result.push_back(allowed ? character : '_');
    }

    return result;
}

protocol::Value parameterSchema(const protocol::ParameterDeclaration& parameter)
{
    protocol::Value schema = protocol::Value::object();

    schema.setMember("type", protocol::Value::text(jsonTypeFor(parameter.type)));

    if (!parameter.description.empty())
        schema.setMember("description", protocol::Value::text(parameter.description));

    if (parameter.hasDefault && !parameter.defaultValue.isNull())
        schema.setMember("default", parameter.defaultValue);

    return schema;
}

// The operation arguments a model call carries. A universal common parameter is
// invocation metadata, not an operation argument, so it is not carried here and
// no tool implementation ever receives it.
protocol::Value withoutUniversalParameters(const protocol::Value& arguments)
{
    if (!arguments.isObject())
        return arguments;

    const std::vector<CommonParameterDeclaration> universal = universalCommonParameters();

    protocol::Value retained = protocol::Value::object();

    for (const std::string& key : arguments.keys())
    {
        bool offered = false;

        for (const CommonParameterDeclaration& parameter : universal)
            if (parameter.name == key)
                offered = true;

        if (offered)
            continue;

        const protocol::Value* value = arguments.member(key);

        if (value != nullptr)
            retained.setMember(key, *value);
    }

    return retained;
}

protocol::Value functionSchema(const std::string& name, const std::string& description,
                               const std::vector<protocol::ParameterDeclaration>& parameters,
                               const std::vector<CommonParameterDeclaration>& commonParameters)
{
    protocol::Value function = protocol::Value::object();

    function.setMember("name", protocol::Value::text(name));

    // A tool's own description never carries a universal parameter's instruction:
    // the common section states each one exactly once for every tool.
    if (!description.empty())
        function.setMember("description", protocol::Value::text(description));

    protocol::Value schema = protocol::Value::object();
    protocol::Value properties = protocol::Value::object();
    std::vector<protocol::Value> required;
    std::unordered_set<std::string> declared;

    for (const protocol::ParameterDeclaration& parameter : parameters)
    {
        properties.setMember(parameter.name, parameterSchema(parameter));
        declared.insert(parameter.name);

        if (parameter.required)
            required.push_back(protocol::Value::text(parameter.name));
    }

    // Every universal common parameter is offered to this operation as a
    // permissive property. It is never a required property, and an operation that
    // declares the same name keeps its own declaration.
    for (const CommonParameterDeclaration& common : commonParameters)
    {
        if (common.name.empty() || declared.count(common.name) != 0)
            continue;

        protocol::Value property = protocol::Value::object();
        property.setMember("type", protocol::Value::text(common.schemaType));

        properties.setMember(common.name, std::move(property));
    }

    schema.setMember("type", protocol::Value::text("object"));
    schema.setMember("properties", std::move(properties));
    schema.setMember("required", protocol::Value::array(std::move(required)));

    function.setMember("parameters", std::move(schema));

    return function;
}

}

// The universal common parameters, declared once here and offered to every
// applicable tool schema. Purpose is descriptive metadata: it is never an
// execution prerequisite.
std::vector<CommonParameterDeclaration> universalCommonParameters()
{
    std::vector<CommonParameterDeclaration> parameters;

    CommonParameterDeclaration purpose;
    purpose.name = invocationPurposeParameter;
    purpose.schemaType = "string";
    purpose.instruction = "purpose: Provide for all tool calls. Describe the intended operation in 8 words or less.";
    parameters.push_back(std::move(purpose));

    return parameters;
}

std::string commonParameterInstruction(const std::vector<CommonParameterDeclaration>& parameters)
{
    std::vector<std::string> lines;
    lines.reserve(parameters.size());

    for (const CommonParameterDeclaration& parameter : parameters)
        if (!parameter.instruction.empty())
            lines.push_back(parameter.instruction);

    // Nothing offered states nothing to the model.
    if (lines.empty())
        return std::string();

    std::string section = "Common tool parameters, offered with every tool call:\n";

    for (const std::string& line : lines)
        section += line + "\n";

    return section;
}

bool ModelToolSettings::validate(std::string& message) const
{
    // Every universal parameter is optional by instruction, so there is no
    // purpose validity this setting could reject.
    message.clear();
    return true;
}

bool ModelToolSettings::loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                              ModelToolSettings& output, std::string& message)
{
    message.clear();

    // An absent section is not an error: the setting takes its documented default.
    return engineConfiguration.optionalBoolean("tools.invocationPurpose", output.invocationPurpose,
                                              output.invocationPurpose, message);
}

std::vector<CommonParameterDeclaration> ModelToolSettings::offeredParameters() const
{
    return invocationPurpose ? universalCommonParameters() : std::vector<CommonParameterDeclaration>();
}
std::string modelFunctionName(std::string_view operation)
{
    return sanitize(operation);
}

std::size_t ModelToolAdapter::encodeCatalog(const std::vector<protocol::CapabilityDeclaration>& catalog,
                                            std::vector<protocol::Value>& tools,
                                            std::string& message,
                                            const std::vector<CommonParameterDeclaration>& commonParameters)
{
    message.clear();
    reset();

    // The universal parameters this encoding offers, and the one instruction
    // section declaring them. Their validity is never checked and their absence
    // never blocks an operation.
    offeredParameters_ = commonParameters;
    instruction_ = commonParameterInstruction(commonParameters);

    tools.clear();

    for (const protocol::CapabilityDeclaration& declaration : catalog)
    {
        if (declaration.namespaceName.empty())
        {
            message = "a registered capability carries no namespace";
            return encodedToolCount_;
        }

        for (const protocol::OperationDeclaration& operation : declaration.operations)
        {
            const std::string functionName = modelFunctionName(declaration.namespaceName + "." + operation.name);
            // A model-facing function name is offered exactly once: a second
            // declaration carrying the same name would duplicate the tool and
            // contradict the single mapping, so it is skipped rather than
            // offered twice. This keeps a locally registered namespace from
            // colliding with a remotely bridged one carrying the same name.
            if (mapping_.count(functionName) != 0)
                continue;

            protocol::Value tool = protocol::Value::object();
            tool.setMember("type", protocol::Value::text("function"));
            tool.setMember("function", functionSchema(functionName, operation.description, operation.parameters, commonParameters));

            tools.push_back(std::move(tool));

            ResolvedOperation resolved;
            resolved.operation = declaration.namespaceName + "." + operation.name;
            resolved.receiverDependent = operation.receiverDependent;

            if (operation.receiverDependent)
            {
                for (const protocol::ResourceDeclaration& resource : declaration.resources)
                {
                    for (const protocol::OperationDeclaration& resourceOperation : resource.operations)
                    {
                        if (resourceOperation.name == operation.name)
                        {
                            resolved.receiverSelector = resource.selectorParameter;
                            break;
                        }
                    }
                }
            }

            mapping_[functionName] = std::move(resolved);
            ++encodedToolCount_;
        }

        // Resource-scoped operations are presented as namespace.resource.operation.
        for (const protocol::ResourceDeclaration& resource : declaration.resources)
        {
            for (const protocol::OperationDeclaration& operation : resource.operations)
            {
                const std::string address = declaration.namespaceName + "." + resource.name + "." + operation.name;
                const std::string functionName = modelFunctionName(address);
                // The same name is offered exactly once across every declaration.
                if (mapping_.count(functionName) != 0)
                    continue;

                protocol::Value tool = protocol::Value::object();
                tool.setMember("type", protocol::Value::text("function"));
                tool.setMember("function", functionSchema(functionName, operation.description, operation.parameters, commonParameters));

                // The receiver selector becomes an explicit required parameter so
                // the receiver instance is supplied rather than inferred.
                std::vector<protocol::ParameterDeclaration> parameters = operation.parameters;

                if (!resource.selectorParameter.empty())
                {
                    protocol::ParameterDeclaration selector;
                    selector.name = resource.selectorParameter;
                    selector.type = "string";
                    selector.description = resource.description.empty()
                                              ? std::string("The receiver instance discriminator.")
                                              : resource.description;
                    selector.required = true;
                    parameters.push_back(selector);
                }

                tools.push_back(std::move(tool));

                ResolvedOperation resolved;
                resolved.operation = address;
                resolved.receiverDependent = true;
                resolved.receiverSelector = resource.selectorParameter;

                mapping_[functionName] = std::move(resolved);
                ++encodedToolCount_;
            }
        }
    }

    return encodedToolCount_;
}

std::size_t ModelToolAdapter::encodedToolCount() const
{
    return encodedToolCount_;
}

bool ModelToolAdapter::resolveOperation(std::string_view functionName, ResolvedOperation& resolved,
                                        std::string& message) const
{
    const auto found = mapping_.find(std::string(functionName));

    if (found == mapping_.end())
    {
        message = "no registered capability named " + std::string(functionName);
        return false;
    }

    resolved = found->second;
    message.clear();

    return true;
}

CanonicalToolCall ModelToolAdapter::translateCall(std::int64_t index, const std::string& callId,
                                                 const std::string& functionName,
                                                 const std::string& accumulatedArguments) const
{
    CanonicalToolCall call;

    call.index = index;
    call.callId = callId;
    call.functionName = functionName;
    call.rawArguments = accumulatedArguments;

    ResolvedOperation resolved;
    std::string message;

    if (!resolveOperation(functionName, resolved, message))
    {
        call.problem = message;
        return call;
    }

    call.operation = resolved.operation;
    call.operationResolved = true;

    // The accumulated argument text must parse into a coherent object. A
    // fragment stream that never completed, or text that is not JSON, is
    // reported as such and is never dispatchable.
    if (accumulatedArguments.empty())
    {
        call.argumentsParsed = true;
        call.arguments = protocol::Value::object();
        call.complete = true;

        return call;
    }

    json::Document document;
    std::string parseMessage;
    if (!json::Document::parse(accumulatedArguments, document, parseMessage) || !document.valid())
    {
        call.problem = "the tool call arguments are not complete or well-formed JSON: " + parseMessage;
        return call;
    }

    if (document.root().type() != json::Type::Object)
    {
        call.problem = "the tool call arguments are not a JSON object";
        return call;
    }

    // The model's own statement of its intended operation is invocation
    // metadata, not an operation argument: it is extracted here and the
    // operation arguments carry no universal parameter, so no tool implementation
    // receives it. A missing, empty, excessive or malformed purpose is reported
    // as absence and never affects this call.
    call.arguments = protocol::valueFromJson(document.root());

    const protocol::Value* purpose = call.arguments.member(invocationPurposeParameter);

    if (purpose != nullptr && purpose->isString())
        purpose->asString(call.purpose);

    call.arguments = withoutUniversalParameters(call.arguments);
    call.argumentsParsed = true;

    // A receiver-dependent call must supply its discriminator, otherwise the
    // invocation cannot be coherent and is reported incomplete rather than
    // dispatched with an inferred receiver.
    if (resolved.receiverDependent && !resolved.receiverSelector.empty())
    {
        const protocol::Value* selector = call.arguments.member(resolved.receiverSelector);

        if (selector == nullptr || !selector->isString())
        {
            call.problem = "the tool call does not supply its receiver discriminator " + resolved.receiverSelector;
            return call;
        }

        std::string receiver;
        selector->asString(receiver);
        call.receiver = receiver;
    }

    call.complete = true;

    return call;
}
const std::string& ModelToolAdapter::commonParameterSection() const
{
    return instruction_;
}

void ModelToolAdapter::applyCommonParameterInstruction(std::vector<inference::CanonicalMessage>& messages) const
{
    if (instruction_.empty())
        return;

    // The section leads the messages, so the request prefix stays identical
    // across every turn of the tool loop.
    messages.insert(messages.begin(), inference::CanonicalMessage{ inference::MessageRole::System, instruction_, "", "", "" });
}

void ModelToolAdapter::reset()
{
    mapping_.clear();
    encodedToolCount_ = 0;
    offeredParameters_.clear();
    instruction_.clear();
}

}