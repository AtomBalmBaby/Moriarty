//
// content-default.js — the universal content widget.
//
// It presents the complete contents of one content subject: every field of the
// subject, nothing truncated, summarized or rewritten. Content is rendered as
// data through text nodes only, never as markup, so selection and copying stay
// reliable and presented text is never interpreted.
//
// The subject is normalized, so this one implementation presents evolving NOW
// activity and committed WAS history alike. It is independent of its hosting
// location: it knows neither which panel it lives in nor which source produced
// the subject.
//

function createContentDefaultWidget()
{
    let container = null;
    let headElement = null;
    let identityElement = null;
    let timestampElement = null;
    let timestampsElement = null;
    let contentElement = null;
    let payloadElement = null;
    let mounted = false;

    function mount(target)
    {
        container = target;
        target.replaceChildren();

        headElement = document.createElement("div");
        headElement.className = "content-subject-head";
        target.appendChild(headElement);

        identityElement = document.createElement("div");
        identityElement.className = "content-subject-identity";
        target.appendChild(identityElement);

        // The item's own originating creation timestamp, formatted in the
        // operator's browser-local timezone through the one presentation
        // boundary. Absence stays absence: nothing is presented when none was
        // captured, and no earlier value is invented.
        timestampElement = document.createElement("div");
        timestampElement.className = "content-subject-timestamp";
        target.appendChild(timestampElement);

        // The originating timestamps of the item's own constituents.
        timestampsElement = document.createElement("div");
        timestampsElement.className = "content-subject-timestamps";
        target.appendChild(timestampsElement);

        contentElement = document.createElement("div");
        contentElement.className = "content-subject-text";
        target.appendChild(contentElement);

        payloadElement = document.createElement("div");
        payloadElement.className = "content-subject-payload";
        payloadElement.style.display = "none";
        target.appendChild(payloadElement);

        mounted = true;
    }

    function update(subject)
    {
        if (!mounted)
            mount(container);

        const content = subject.text;
        const payload = subject.payload;

        headElement.textContent = subject.facts.join("  ·  ");

        // The operation name presented with the purpose it states, when the
        // information carries one. Absence stays absence: nothing is presented and
        // no replacement description is generated.
        const identity = typeof subject.identity === "string" ? subject.identity : "";

        identityElement.textContent = identity;
        identityElement.style.display = identity === "" ? "none" : "block";

        // The item's own originating timestamp, stated once for both provenances.
        const timestamp = typeof subject.timestamp === "string" ? subject.timestamp : "";

        timestampElement.textContent = timestamp;
        timestampElement.style.display = timestamp === "" ? "none" : "block";

        const constituents = Array.isArray(subject.timestampFacts) ? subject.timestampFacts : [];

        timestampsElement.textContent = constituents.join("  ·  ");
        timestampsElement.style.display = constituents.length === 0 ? "none" : "block";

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
        identityElement = null;
        timestampElement = null;
        timestampsElement = null;
        contentElement = null;
        payloadElement = null;
        container = null;
        mounted = false;
    }

    const widget =
    {
        id: "content-default",
        title: "Complete contents",
        mount,
        update,
        dispose
    };

    return widget;
}

// The universal specification claims every subject, evolving or committed, so it
// serves as the FlexTool fallback rather than as a specialized presentation.
const ContentDefaultWidgetSpecification =
{
    id: "content-default",
    title: "Complete contents",
    appliesTo: () => true,
    create: createContentDefaultWidget
};

// The universal presentation registers itself once, so every host resolves it
// without registering anything itself.
FlexToolContentRegistry.registerFallback(ContentDefaultWidgetSpecification);