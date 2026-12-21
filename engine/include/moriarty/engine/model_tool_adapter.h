#ifndef MORIARTY_ENGINE_MODEL_TOOL_ADAPTER_H
#define MORIARTY_ENGINE_MODEL_TOOL_ADAPTER_H

//
// Model-facing tool-call encoding and decoding over the universal capability
// contract (the inference provider communication mission, §5).
//
// This adapter translates registered capability declarations into the
// conventional OpenAI-compatible model-facing representation, and translates
// completed model tool calls back into canonical capability invocations. It is
// one adapter for one invocation language. The architecture preserves the
// ability to support Moriarty hierarchical calls and future dedicated
// model tool-call languages without rewriting any registered capability:
// another adapter implements the same two translation directions over the same
// declarations, and no capability implementation changes.
//
// Hierarchical semantics are not flattened into the canonical representation:
// the model-facing function name is a presentation of the dotted capability
// address, and the translation back recovers the exact dotted address and the
// receiver requirements from the registered declarations. The full parameter
// schema is carried through unmodified.
//
// A model call whose name does not resolve to a registered capability, or
// whose arguments do not parse, is reported as incomplete and is never
// dispatchable. Nothing here executes anything.
//

#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

#include "moriarty/engine/configuration.h"
#include "moriarty/engine/inference_provider.h"
#include "moriarty/engine/protocol.h"

namespace moriarty::engine::inference
{

// The model-facing name of one canonical operation: every character outside
// the conventional function-name alphabet becomes an underscore, so the
// presentation is safe for OpenAI-compatible servers while the canonical
// dotted address is preserved separately in the mapping.
std::string modelFunctionName(std::string_view operation);

struct ResolvedOperation
{
    // The canonical dotted capability operation.
    std::string operation;

    // Whether the operation is receiver-dependent, and which parameter
    // discriminates the receiver instance.
    bool receiverDependent = false;
    std::string receiverSelector;
};

// The universal common parameter a model-originated tool call may carry.
//
// One declaration site serves every tool: a future universal parameter joins this
// collection, so no capability declaration, no individual tool declaration and no
// tool implementation changes when the model-facing contract grows.
struct CommonParameterDeclaration
{
    // The parameter name the model writes.
    std::string name;

    // Its model-facing JSON Schema type.
    std::string schemaType = "string";

    // Its single instruction line, stated exactly once for every tool.
    std::string instruction;
};

// The universal parameter the model describes its intended operation with.
// Descriptive metadata, never an execution prerequisite.
constexpr const char* invocationPurposeParameter = "purpose";

// Every universal parameter the model-facing contract offers when it is enabled,
// in instruction order. Declared here once, and nowhere else.
std::vector<CommonParameterDeclaration> universalCommonParameters();

// The model-facing common tool parameters instruction section: its heading
// followed by every offered parameter's instruction line, each stated exactly
// once. Empty when nothing is offered, so a disabled configuration states
// nothing to the model. No instruction is duplicated across individual tool
// declarations.
std::string commonParameterInstruction(const std::vector<CommonParameterDeclaration>& parameters);

// The engine setting surface for the model-facing universal common parameters.
struct ModelToolSettings
{
    // tools.invocationPurpose: whether every model-originated tool call is asked
    // to state its intended operation. Enabled by default.
    bool invocationPurpose = true;

    bool validate(std::string& message) const;

    // Loads through the existing engine configuration infrastructure. An absent
    // section is not an error: the value takes its documented default. A present
    // value of another kind is reported rather than coerced.
    static bool loadFromConfiguration(const configuration::Configuration& engineConfiguration,
                                      ModelToolSettings& output, std::string& message);

    // The universal parameters this configuration offers, in instruction order.
    std::vector<CommonParameterDeclaration> offeredParameters() const;
};

class ModelToolAdapter
{
public:
    ModelToolAdapter() = default;

    ModelToolAdapter(const ModelToolAdapter&) = delete;
    ModelToolAdapter& operator=(const ModelToolAdapter&) = delete;

    // Encode the registered capability catalog into the conventional
    // OpenAI-compatible tools array, recording the name-to-operation mapping.
    // Reports a malformed declaration explicitly rather than dropping it
    // silently. Every applicable schema carries the offered universal common
    // parameters, which are never required properties. Returns the number of
    // encoded tools.
    std::size_t encodeCatalog(const std::vector<protocol::CapabilityDeclaration>& catalog,
                              std::vector<protocol::Value>& tools,
                              std::string& message,
                              const std::vector<CommonParameterDeclaration>& commonParameters = {});

    // The number of encoded tools and the recorded mapping extent.
    std::size_t encodedToolCount() const;

    // Resolve a model-reported function name back to its canonical operation.
    // Returns false when the name was never encoded; the message names it.
    bool resolveOperation(std::string_view functionName, ResolvedOperation& resolved,
                         std::string& message) const;

    // The instruction section for the universal parameters the most recent
    // encoding offered. Empty when that encoding offered none.
    const std::string& commonParameterSection() const;

    // Apply that instruction section to the request messages when the encoding
    // offered the universal common parameters. It leads the messages, so the
    // request prefix stays identical across every turn of the tool loop and the
    // instruction is never repeated per tool.
    void applyCommonParameterInstruction(std::vector<inference::CanonicalMessage>& messages) const;

    // Translate a completed model tool call: resolve the operation and parse
    // the accumulated argument text into canonical arguments. The returned
    // call carries its own completeness and reported problem.
    CanonicalToolCall translateCall(std::int64_t index, const std::string& callId,
                                    const std::string& functionName,
                                    const std::string& accumulatedArguments) const;

    // Forget the encoded catalog and mapping.
    void reset();

private:
    std::unordered_map<std::string, ResolvedOperation> mapping_;
    std::size_t encodedToolCount_ = 0;
    // The universal parameters the most recent encoding offered, and the
    // instruction section that declares them. Tied to the encoding itself, so a
    // configuration that offers nothing states nothing to the model.
    std::vector<CommonParameterDeclaration> offeredParameters_;
    std::string instruction_;
};

}

#endif // MORIARTY_ENGINE_MODEL_TOOL_ADAPTER_H