//
// flextool-registry.js — the content-widget registry.
//
// Every content host — FlexTool and NOW alike — resolves the widget that presents
// its information through this one mechanism: specialized widgets register
// themselves, and a universal fallback covers every subject no specialized widget
// claims.
//
// The registry knows nothing about any particular tool. It holds registered
// specifications, matches a subject against each specification's own predicate,
// and reports the canonical identity a subject resolves under. Adding a
// specialized presentation is registration, not a new branch in a host.
//
// A subject is the normalized information one host presents, whether it is
// evolving NOW activity or a committed WAS record, so one registered widget
// serves both and no live or historical twin of it exists.
//
// Common widget instance interface, implemented by every content widget:
//
//   { id, title, mount(container), update(subject), dispose() }
//
// Common specification interface, registered here:
//
//   { id, title, appliesTo(subject), create() }
//

const FlexToolContentRegistry = (() =>
{
    // Registration order is preserved: the first claiming specification wins.
    const registered = [];
    let fallback = null;

    function register(specification)
    {
        if (typeof specification.id !== "string" || specification.id === "")
            throw new Error("a content widget specification needs an identity");

        if (typeof specification.appliesTo !== "function")
            throw new Error("a content widget specification needs a matching predicate");

        if (typeof specification.create !== "function")
            throw new Error("a content widget specification needs an instance factory");

        registered.push(specification);
    }

    function registerFallback(specification)
    {
        fallback = specification;
    }

    function fallbackSpecification()
    {
        return fallback;
    }

    function registeredIds()
    {
        return registered.map((specification) => specification.id);
    }

    // The canonical identity a subject resolves under: the canonical operation it
    // names, else the function name it reports, else its kind. This is identity
    // information, never presentation policy.
    function resolutionIdentity(subject)
    {
        if (subject === null || subject === undefined)
            return "";

        if (typeof subject.operation === "string" && subject.operation !== "")
            return subject.operation;

        if (typeof subject.functionName === "string" && subject.functionName !== "")
            return subject.functionName;

        return typeof subject.kind === "string" ? subject.kind : "";
    }

    // The stable identity of one committed record: its record identity when it
    // has one, otherwise its sequence position. One definition serves both the
    // history entries and the presentation host, so a selection never keys on a
    // differently derived identity.
    function recordIdentity(record)
    {
        if (record.id !== undefined && record.id !== "")
            return record.id;

        return "record:" + record.seq;
    }

    // Resolve the content widget that presents one subject: the first registered
    // specification whose predicate claims it, else the universal fallback.
    // Absence of a fallback is reported as absence, never invented.
    function resolve(subject)
    {
        for (const specification of registered)
        {
            if (specification.appliesTo(subject))
                return { specification, specialized: true };
        }

        if (fallback !== null)
            return { specification: fallback, specialized: false };

        return null;
    }

    return { register, registerFallback, fallbackSpecification, registeredIds, resolutionIdentity, recordIdentity, resolve };
})();