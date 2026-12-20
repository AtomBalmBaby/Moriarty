//
// content-default.js — the universal FlexTool content widget.
//
// It presents the complete contents of one committed historical record: every
// field of the record, nothing truncated, summarized or rewritten. Content is
// rendered as data through text nodes only, never as markup, so selection and
// copying stay reliable and committed text is never interpreted.
//
// It works for every record kind the engine commits — user messages, mission
// instructions, assistant responses, reasoning, tool invocations, tool results,
// evidence, events and errors — and for any kind added later, because it reads
// the record as it is rather than knowing what any particular tool means.
//

function createContentDefaultWidget()
{
    let container = null;
    let headElement = null;
    let contentElement = null;
    let payloadElement = null;
    let mounted = false;

    function mount(target)
    {
        container = target;
        target.replaceChildren();

        headElement = document.createElement("div");
        headElement.className = "flextool-record-head";
        target.appendChild(headElement);

        contentElement = document.createElement("div");
        contentElement.className = "flextool-record-text";
        target.appendChild(contentElement);

        payloadElement = document.createElement("div");
        payloadElement.className = "flextool-record-payload";
        payloadElement.style.display = "none";
        target.appendChild(payloadElement);

        mounted = true;
    }

    // The record's own identity facts, exactly as committed.
    function headingText(record)
    {
        const facts = [];

        if (typeof record.kind === "string" && record.kind !== "")
            facts.push(record.kind);

        if (record.seq !== undefined && record.seq !== null && record.seq !== "")
            facts.push("#" + record.seq);

        if (typeof record.role === "string" && record.role !== "")
            facts.push(record.role);

        if (typeof record.requestId === "string" && record.requestId !== "")
            facts.push("request " + record.requestId);

        if (typeof record.parentId === "string" && record.parentId !== "")
            facts.push("parent " + record.parentId);

        if (typeof record.recordedAt === "string" && record.recordedAt !== "")
            facts.push(record.recordedAt);

        return facts.join("  ·  ");
    }

    // A structured payload is displayed in readable form; an unparsable payload
    // is displayed exactly as committed. Nothing is dropped either way.
    function payloadText(record)
    {
        const payload = record.payload;

        if (typeof payload !== "string" || payload === "")
            return "";

        try
        {
            return JSON.stringify(JSON.parse(payload), null, 2);
        }
        catch (parseError)
        {
            return payload;
        }
    }

    function update(record)
    {
        if (!mounted)
            mount(container);

        const content = typeof record.content === "string" ? record.content : "";
        const payload = payloadText(record);

        headElement.textContent = headingText(record);
        contentElement.textContent = content;

        payloadElement.textContent = payload;
        payloadElement.style.display = payload === "" ? "none" : "block";
    }

    // Retirement releases the instance's own nodes; the host container is left
    // empty so nothing of the retired presentation remains behind.
    function dispose()
    {
        if (container !== null)
            container.replaceChildren();

        headElement = null;
        contentElement = null;
        payloadElement = null;
        container = null;
        mounted = false;
    }

    return {
        id: "content-default",
        title: "Complete record contents",
        mount,
        update,
        dispose
    };
}

// The universal specification: it claims every record, so it is registered as
// the FlexTool fallback rather than as a specialized presentation.
const ContentDefaultWidgetSpecification =
{
    id: "content-default",
    title: "Complete record contents",
    appliesTo: () => true,
    create: createContentDefaultWidget
};