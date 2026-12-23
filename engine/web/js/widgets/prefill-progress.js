//
// prefill-progress.js — prompt-prefill progress presented as a progress bar.
//
// It mirrors the extension's live prefill presentation: a track whose fill
// width is the percentage the provider's reported counters support, with the
// processed/total counts over the bar, the cache reuse stated, and the reported
// throughput. The percentage applies the provider's own cache semantics: cached
// tokens are the reused prefix and are not re-processed. Nothing is estimated
// from elapsed time.
//
// The widget is independent of its hosting location: it knows neither which
// panel it lives in nor which source produced the subject. A subject whose
// provider reports no prefill progress is not claimed here; the universal
// widget presents it exactly as reported.
//

// The percentage the provider's reported counters support. It returns null
// when the reported counters do not support a percentage, so absence is
// reported rather than invented.
function prefillPercentage(prefill)
{
    if (prefill === null || prefill === undefined || prefill.reported !== true)
        return null;

    const processed = Number.isFinite(prefill.processed) ? prefill.processed : 0;
    const total = Number.isFinite(prefill.total) ? prefill.total : 0;
    const cache = Number.isFinite(prefill.cache) ? prefill.cache : 0;

    if (total <= 0)
        return null;

    const effectiveProcessed = Math.max(0, processed - cache);
    const effectiveTotal = Math.max(0, total - cache);

    if (effectiveTotal <= 0)
        return null;

    return Math.min(100, Math.max(0, (effectiveProcessed / effectiveTotal) * 100));
}

const countLabel = (value) => Number(value).toLocaleString("en-US");

function createPrefillProgressWidget()
{
    let container = null;
    let barElement = null;
    let fillElement = null;
    let textElement = null;
    let noteElement = null;
    let mounted = false;

    function mount(target)
    {
        container = target;
        target.replaceChildren();

        barElement = document.createElement("div");
        barElement.className = "prefill-progress";
        barElement.setAttribute("role", "progressbar");
        barElement.setAttribute("aria-valuemin", "0");
        barElement.setAttribute("aria-valuemax", "100");
        target.appendChild(barElement);

        fillElement = document.createElement("div");
        fillElement.className = "prefill-progress-fill";
        barElement.appendChild(fillElement);

        textElement = document.createElement("div");
        textElement.className = "prefill-progress-text";
        barElement.appendChild(textElement);

        noteElement = document.createElement("div");
        noteElement.className = "hint";
        target.appendChild(noteElement);

        mounted = true;
    }

    function update(subject)
    {
        if (!mounted)
            mount(container);

        const prefill = subject.prefill;
        const percentage = prefillPercentage(prefill);

        const parts = [];

        if (Number.isFinite(prefill.processed) && Number.isFinite(prefill.total) && prefill.total > 0)
            parts.push(countLabel(prefill.processed) + " / " + countLabel(prefill.total));
        else if (Number.isFinite(prefill.processed))
            parts.push(countLabel(prefill.processed));

        if (Number.isFinite(prefill.cache) && prefill.cache > 0)
            parts.push("cache " + countLabel(prefill.cache));

        // Throughput belongs only when the provider reports prefill progress
        // with its elapsed time; it is never estimated from the wall clock.
        if (Number.isFinite(prefill.timeMs) && prefill.timeMs > 0 &&
            Number.isFinite(prefill.processed))
        {
            const cache = Number.isFinite(prefill.cache) ? prefill.cache : 0;
            const effective = Math.max(0, prefill.processed - cache);
            const rate = effective / (prefill.timeMs / 1000);

            if (rate > 0)
                parts.push(rate.toFixed(1) + " t/s");
        }

        const text = parts.join("  ·  ");

        textElement.textContent = text;
        barElement.setAttribute("aria-label", text);

        if (percentage !== null)
        {
            barElement.style.display = "block";
            fillElement.style.width = percentage + "%";
            barElement.setAttribute("aria-valuenow", String(Math.round(percentage)));
            noteElement.textContent = "";
        }
        else
        {
            // The reported counters do not support a percentage; absence is
            // reported rather than a bar invented.
            fillElement.style.width = "";
            barElement.style.display = "none";
            noteElement.textContent = "The provider reports prefill progress without a usable total.";
        }
    }

    // Retirement releases the instance's own nodes; the host container is left
    // empty so nothing of the retired presentation remains behind.
    function dispose()
    {
        if (container !== null)
            container.replaceChildren();

        barElement = null;
        fillElement = null;
        textElement = null;
        noteElement = null;
        container = null;
        mounted = false;
    }

    const widget =
    {
        id: "prefill-progress",
        title: "Prompt prefill",
        mount,
        update,
        dispose
    };

    return widget;
}

// The specialized presentation claims subjects whose provider reports prefill
// progress and whose request is still in the prefill phase. A subject whose
// generation has progressed beyond the prefill — reasoning, response or tool
// generation — is not claimed here even when its prefill statistics remain
// attached: those statistics are historical facts of the same request, and
// they never prevent the current phase's presentation from taking over. It
// registers as a specialization, never as a branch in a host.
const PrefillProgressWidgetSpecification =
{
    id: "prefill-progress",
    title: "Prompt prefill",
    appliesTo: (subject) =>
        subject !== null && subject !== undefined &&
        subject.prefill !== null && subject.prefill !== undefined &&
        subject.prefill.reported === true &&
        subject.phase === "prefill",
    create: createPrefillProgressWidget
};

FlexToolContentRegistry.register(PrefillProgressWidgetSpecification);