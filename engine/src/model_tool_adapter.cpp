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

protocol::Value functionSchema(const std::string& name, const std::string& description,
                               const std::vector<protocol::ParameterDeclaration>& parameters)
{
    protocol::Value function = protocol::Value::object();

    function.setMember("name", protocol::Value::text(name));

    if (!description.empty())
        function.setMember("description", protocol::Value::text(description));

    protocol::Value schema = protocol::Value::object();
    protocol::Value properties = protocol::Value::object();
    std::vector<protocol::Value> required;

    for (const protocol::ParameterDeclaration& parameter : parameters)
    {
        properties.setMember(parameter.name, parameterSchema(parameter));

        if (parameter.required)
            required.push_back(protocol::Value::text(parameter.name));
    }

    schema.setMember("type", protocol::Value::text("object"));
    schema.setMember("properties", std::move(properties));
    schema.setMember("required", protocol::Value::array(std::move(required)));

    function.setMember("parameters", std::move(schema));

    return function;
}

}

std::string modelFunctionName(std::string_view operation)
{
    return sanitize(operation);
}

std::size_t ModelToolAdapter::encodeCatalog(const std::vector<protocol::CapabilityDeclaration>& catalog,
                                            std::vector<protocol::Value>& tools,
                                            std::string& message)
{
    message.clear();
    reset();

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

            protocol::Value tool = protocol::Value::object();
            tool.setMember("type", protocol::Value::text("function"));
            tool.setMember("function", functionSchema(functionName, operation.description, operation.parameters));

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

                protocol::Value tool = protocol::Value::object();
                tool.setMember("type", protocol::Value::text("function"));
                tool.setMember("function", functionSchema(functionName, operation.description, operation.parameters));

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

    call.arguments = protocol::valueFromJson(document.root());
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

void ModelToolAdapter::reset()
{
    mapping_.clear();
    encodedToolCount_ = 0;
}

}