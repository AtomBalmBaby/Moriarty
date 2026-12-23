//
// reasoning-content.js — the dedicated reasoning content widget.
//
// One implementation presents reasoning information from both provenances: a
// committed WAS reasoning record and the evolving thinking of a live NOW
// request. The subject is normalized, so the widget knows nothing about which
// source produced it and no live or historical twin of it exists.
//
// The complete reasoning content is presented as data through a single text
// node: formatting, whitespace and line breaks stay intact, and the text stays
// selectable and copyable. Live reasoning updates through update() alone — the
// hosted instance is never recreated for an incremental change — and while the
// reasoning is still growing the view follows its end automatically. A manual
// scroll disengages the automatic follow, exactly as in the conversation panel;
// a committed record presents its settled content statically.
//
// Available engine-reported reasoning statistics are presented when reported.
// Absence stays absence: no count, rate or duration is estimated from anything
// the engine did not report.
//
// The record metadata — the committed sequence, the originating timestamp, the
// character count and any reported duration — is presented in the statistics
// line, visually distinct from the reasoning content itself.
//
// Mission 14 typography: the reasoning content carries the same bold, purple,
// proportional presentation the WAS conversation entries use, so live NOW
// reasoning and a selected committed record render identically. The
// presentation is the stylesheet's .reasoning-content rule.
//

function createReasoningContentWidget()
{
    let container = null;
    let statsElement = null;
    let reasoningElement = null;
    let mounted = false;
    // The key the currently hosted subject belongs to, and the automatic-follow
    // state of its reasoning presentation.
    let presentedKey = "";
    let autoFollow = true;
    let presentedProvenance = "";

    function mount(target)
    {
        container = target;
        target.replaceChildren();

        // The engine-reported reasoning statistics, presented only when reported.
        statsElement = document.createElement("div");
        statsElement.className = "reasoning-stats";
        statsElement.style.display = "none";
        target.appendChild(statsElement);

        // The complete reasoning content: one text node, so formatting and line
        // breaks are preserved and the text stays selectable.
        reasoningElement = document.createElement("div");
        reasoningElement.className = "reasoning-content";
        target.appendChild(reasoningElement);

        // A manual scroll disengages the automatic follow; scrolling back to the
        // end re-engages it. This is interface state only.
        reasoningElement.addEventListener("scroll", () =>
        {
            const atEnd = reasoningElement.scrollHeight - reasoningElement.scrollTop - reasoningElement.clientHeight < 24;
            autoFollow = atEnd;
        });

        mounted = true;
    }

    function update(subject)
    {
        if (!mounted)
            mount(container);

        // A different subject is different information: the automatic follow
        // re-engages and the presented key is adopted. An incremental change of
        // the same subject updates this instance in place.
        if (subject.key !== presentedKey)
        {
            presentedKey = subject.key;
            presentedProvenance = subject.provenance;
            autoFollow = true;
        }

        const reasoning = typeof subject.reasoning === "string" ? subject.reasoning : "";

        reasoningElement.textContent = reasoning;

        // The engine-reported reasoning statistics, presented when reported and
        // never estimated. Absence stays absence.
        const stats = subject.reasoningStats;

        if (stats !== null && stats !== undefined)
        {
            const parts = [];

            // The committed record's own sequence, stated as record metadata.
            // An evolving request carries none; absence stays absence.
            if (typeof subject.seq === "number" && Number.isFinite(subject.seq))
                parts.push("record #" + subject.seq);

            if (typeof stats.characters === "number" && Number.isFinite(stats.characters))
                parts.push(stats.characters.toLocaleString("en-US") + " characters");

            if (typeof stats.startedAt === "string" && stats.startedAt !== "")
                parts.push("reasoning began " + stats.startedAt);

            if (typeof stats.elapsedMs === "number" && Number.isFinite(stats.elapsedMs) && stats.elapsedMs > 0)
                parts.push((stats.elapsedMs / 1000).toFixed(1) + " s");

            statsElement.textContent = parts.join("  ·  ");
            statsElement.style.display = parts.length === 0 ? "none" : "block";
        }
        else
        {
            // Nothing was reported; no measurement is invented in its place.
            statsElement.textContent = "";
            statsElement.style.display = "none";
        }

        // Live reasoning grows; while the content is still evolving and the view
        // is following the end, it scrolls to the newest text. A committed record
        // presents its settled content statically. A manual scroll left the view
        // where the operator placed it.
        if (presentedProvenance === CONTENT_SOURCE_EVOLVING && autoFollow)
            reasoningElement.scrollTop = reasoningElement.scrollHeight;
    }

    // Retirement releases the instance's own nodes; the host container is left
    // empty so nothing of the retired presentation remains behind.
    function dispose()
    {
        if (container !== null)
            container.replaceChildren();

        statsElement = null;
        reasoningElement = null;
        container = null;
        mounted = false;
        presentedKey = "";
        presentedProvenance = "";
        autoFollow = true;
    }

    const widget =
    {
        id: "reasoning-content",
        title: "Reasoning",
        mount,
        update,
        dispose
    };

    return widget;
}

// The specialized presentation claims subjects carrying reasoning content: a
// committed WAS reasoning record or an evolving request whose thinking was
// observed. It registers as a specialization, never as a branch in a host, and
// it registers before the universal fallback so every reasoning subject resolves
// here and every other subject still falls back.
const ReasoningContentWidgetSpecification =
{
    id: "reasoning-content",
    title: "Reasoning",
    appliesTo: (subject) =>
        subject !== null && subject !== undefined &&
        (subject.kind === "thinking" || (subject.provenance === CONTENT_SOURCE_EVOLVING && typeof subject.reasoning === "string" && subject.reasoning !== "")),
    create: createReasoningContentWidget
};

FlexToolContentRegistry.register(ReasoningContentWidgetSpecification);
