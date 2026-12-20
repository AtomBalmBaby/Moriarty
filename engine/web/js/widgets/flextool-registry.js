//
// flextool-registry.js — the FlexTool content-widget registry.
//
// FlexTool hosts interchangeable information-presentation widgets. This module
// is the resolution mechanism: specialized widgets register themselves, and a
// universal fallback covers every record that no specialized widget claims.
//
// The registry knows nothing about any particular tool. It holds registered
// specifications, matches a record against each specification's own predicate,
// and reports the canonical identity a record resolves under. Adding a
// specialized presentation is registration, not a new branch in a host.
//
// Common widget instance interface, implemented by every content widget:
//
//   { id, title, mount(container), update(record), dispose() }
//
// Common specification interface, registered here:
//
//   { id, title, appliesTo(record), create() }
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

    // The canonical identity a record resolves under: the canonical operation
    // named by its committed payload when one is present, otherwise the record
    // kind. This is record identity information, never presentation policy.
    function resolutionIdentity(record)
    {
        if (record === null || record === undefined)
            return "";

        if (typeof record.payload === "string" && record.payload !== "" && record.payload !== "{}")
        {
            try
            {
                const payload = JSON.parse(record.payload);

                if (payload && typeof payload.operation === "string" && payload.operation !== "")
                    return payload.operation;
            }
            catch (parseError)
            {
                // An unparsable payload is not an operation identity; the record
                // kind stands. Nothing is invented from it.
            }
        }

        return typeof record.kind === "string" ? record.kind : "";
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

    // Resolve the content widget that presents one committed record: the first
    // registered specification whose predicate claims it, else the universal
    // fallback. Absence of a fallback is reported as absence, never invented.
    function resolve(record)
    {
        for (const specification of registered)
        {
            if (specification.appliesTo(record))
                return { specification, specialized: true };
        }

        if (fallback !== null)
            return { specification: fallback, specialized: false };

        return null;
    }

    return { register, registerFallback, fallbackSpecification, registeredIds, resolutionIdentity, recordIdentity, resolve };
})();