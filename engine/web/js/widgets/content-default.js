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