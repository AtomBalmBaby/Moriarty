// context.js — native engine context projection dashboard.
//
// This widget only presents settled session.context state and posts existing
// session.rebuild, session.promote and session.optimize operations.
//
// The visualization is two equal-sized circular donut charts — the active context
// and the candidate context — drawn from the engine's own accounting. Each category
// keeps one consistent colour across both charts and the legend, unused capacity is
// dark grey, and each centre states the occupied tokens over the total capacity and
// the utilization percentage. The candidate centre is the animated press-and-hold
// promotion control; there is no separate promotion button.
//
// Physical context capacity, occupied tokens and the effective admission budget are
// three distinct reported quantities and are never conflated. Where the engine
// established no capacity, absence is stated: no measurement is fabricated and no
// chart proportion is invented.

function initContext(app)
{
    const body = document.getElementById("context-body");

    let error = "";
    let contentContainer = null;
    let errorContainer = null;
    let promotionStatus = "idle";
    let promotionProgress = 0;
    let promotionTimer = null;
    let promotionRequested = false;
    let promotionBaseline = 0;

    // One fixed mapping from the engine's accounting category to its presented
    // colour. A category keeps the same colour in both charts and in the legend,
    // and a category this mapping does not name presents the neutral colour.
    const CATEGORY_COLOURS =
    {
        user_messages: "#5b8ff9",
        instructions: "#5b8ff9",
        assistant_responses: "#6fbf8f",
        tool_results: "#6fbf8f",
        tool_invocations: "#d9a441",
        tool_definitions: "#9a7fd0",
        common_instructions: "#9a7fd0",
        todos: "#f2c94c",
        handoff: "#ffb86c"
    };

    const NEUTRAL_CATEGORY_COLOUR = "#8a93a0";

    // Unused capacity is dark grey.
    const UNUSED_CAPACITY_COLOUR = "#303030";

    const RING_RADIUS = 68;
    const RING_WIDTH = 56;

    function formatTokens(value)
    {
        return Number(value).toLocaleString("en-US");
    }

    function finiteNumber(value)
    {
        return typeof value === "number" && Number.isFinite(value) ? value : null;
    }

    function categoryColour(category)
    {
        const colour = CATEGORY_COLOURS[category];

        return typeof colour === "string" ? colour : NEUTRAL_CATEGORY_COLOUR;
    }

    function capacityFor(summaryValue)
    {
        if (summaryValue === null || summaryValue === undefined)
            return null;

        // The engine's accounting is the source: total capacity, occupied
        // tokens, generation reserve, estimation margin and remaining capacity.
        // The browser presents reported values; it never computes composition.
        const accounting = summaryValue.accounting ?? null;
        const consumed = finiteNumber(accounting?.occupiedTokens)
            ?? finiteNumber(summaryValue.consumedEstimatedTokens);
        const capacity = finiteNumber(accounting?.capacityTokens)
            ?? finiteNumber(summaryValue.capacityTokens);

        // Without an established physical capacity there is nothing to draw a
        // proportion against: absence is reported, never substituted by consumed
        // tokens plus headroom or by any invented capacity.
        if (consumed === null || capacity === null || capacity <= 0)
            return null;

        const reserve = Math.max(0, finiteNumber(accounting?.generationReserveTokens)
                ?? finiteNumber(summaryValue.generationReserveTokens) ?? 0)
            + Math.max(0, finiteNumber(accounting?.estimateMarginTokens)
                ?? finiteNumber(summaryValue.estimateMarginTokens) ?? 0);
        const reserved = Math.min(Math.max(0, reserve), Math.max(0, capacity - consumed));
        const unused = Math.max(0, capacity - consumed - reserved);

        return {
            consumed: Math.max(0, consumed), capacity, reserved, unused,
            estimated: accounting !== null
                ? accounting.countingIsEstimate === true
                : summaryValue.tokenEstimated === true,
            itemCount: finiteNumber(summaryValue.itemCount) ?? 0,
            remainingCapacity: finiteNumber(accounting?.remainingCapacityTokens) ?? 0,
            // The effective admission budget, reported by the engine as its own
            // quantity and distinct from occupied tokens and physical capacity.
            admissionBudget: finiteNumber(accounting?.effectiveAdmissionTokens)
                ?? finiteNumber(summaryValue.effectiveAdmissionTokens),
            categories: Array.isArray(accounting?.categoryBreakdown)
                ? accounting.categoryBreakdown
                : []
        };
    }

    function svgElement(name, attributes)
    {
        const element = typeof document.createElementNS === "function"
            ? document.createElementNS("http://www.w3.org/2000/svg", name)
            : document.createElement(name);
        for (const key in attributes)
            element.setAttribute(key, attributes[key]);
        return element;
    }

    function addSvgElement(svg, name, attributes)
    {
        const element = svgElement(name, attributes);
        svg.appendChild(element);
        return element;
    }

    function svgTitle(parent, text)
    {
        const title = svgElement("title", {});
        title.textContent = text;
        parent.appendChild(title);
        return title;
    }

    function describeSegment(category, tokens, capacity, extra)
    {
        const percent = capacity > 0 ? tokens / capacity * 100 : 0;

        return category + ": " + formatTokens(tokens) + " tokens, "
            + percent.toFixed(1) + "% of capacity" + (extra ? "; " + extra : "");
    }

    function setPromotionStatus(status)
    {
        promotionStatus = status;
        app.requestRender("context");
    }

    function resetPromotionHold()
    {
        if (promotionTimer !== null)
        {
            clearInterval(promotionTimer);
            promotionTimer = null;
        }
        promotionProgress = 0;
        promotionRequested = false;
        if (promotionStatus !== "pending")
            setPromotionStatus("idle");
    }

    function beginPromotionHold(candidate, stale)
    {
        if (candidate === null || candidate === undefined || stale || promotionRequested
            || promotionStatus === "pending")
            return;
        promotionRequested = true;
        promotionBaseline = app.state.context?.promotionCount ?? 0;
        promotionProgress = 0;
        setPromotionStatus("holding");
        const started = Date.now();
        promotionTimer = setInterval(() =>
        {
            promotionProgress = Math.min(1, (Date.now() - started) / 2000);
            app.requestRender("context");
            if (promotionProgress >= 1 && promotionTimer !== null)
            {
                clearInterval(promotionTimer);
                promotionTimer = null;
                setPromotionStatus("pending");
                promoteCandidate();
            }
        }, 16);
    }

    async function promoteCandidate()
    {
        if (!promotionRequested)
            return;
        try
        {
            await app.invoke("session.promote", { sessionId: app.state.selectedSession });
            await load();
            const promoted = (app.state.context?.promotionCount ?? 0) > promotionBaseline;
            setPromotionStatus(promoted ? "confirmed" : "pending");
            promotionRequested = false;
        }
        catch (invocationError)
        {
            error = invocationError.message;
            promotionRequested = false;
            setPromotionStatus("rejected");
            app.requestRender("context");
        }
    }

    async function load()
    {
        if (app.state.selectedSession === "")
            return;
        try
        {
            const result = await app.invoke("session.context", { sessionId: app.state.selectedSession });
            app.state.context = result.content;
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }
        app.requestRender("context");
    }

    async function command(operation)
    {
        if (app.state.selectedSession === "")
        {
            error = "select a session first";
            app.requestRender("context");
            return;
        }
        try
        {
            await app.invoke(operation, { sessionId: app.state.selectedSession });
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }
        await load();
    }

    function mount()
    {
        const controls = document.createElement("div");
        controls.className = "row";
        for (const item of
            [{ text: "Rebuild context", operation: "session.rebuild" },
             { text: "Evaluate optimization", operation: "session.optimize" }])
        {
            const button = document.createElement("button");
            button.textContent = item.text;
            button.addEventListener("click", () => command(item.operation));
            controls.appendChild(button);
        }
        body.appendChild(controls);
        contentContainer = document.createElement("div");
        body.appendChild(contentContainer);
        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);
    }

    function addCenterText(svg, y, text, className)
    {
        const textElement = addSvgElement(svg, "text",
            { x: "110", y: String(y), "text-anchor": "middle", class: className });
        textElement.textContent = text;
        return textElement;
    }

    // One circular donut for one projection. The physical ring is drawn as unused
    // capacity in dark grey; every accounted category is drawn as its own coloured
    // arc proportional to the established physical capacity, so the arcs never
    // exceed the ring. The centre states occupied tokens over the total capacity
    // and the utilization percentage.
    function drawDonut(label, summaryValue, candidate, stale)
    {
        const chart = document.createElement("div");
        chart.className = "context-donut";
        chart.dataset.chart = candidate ? "candidate" : "active";
        const heading = document.createElement("div");
        heading.className = "context-donut-title";
        heading.textContent = label;
        chart.appendChild(heading);

        // The chart is an SVG element in the SVG namespace: an ordinary HTML
        // element named svg has no intrinsic size and paints nothing, which is
        // how the charts were absent while the accounting was present.
        const svg = svgElement("svg",
            { viewBox: "0 0 220 220", role: "img",
              "aria-label": label + " context chart" });
        chart.appendChild(svg);

        const data = capacityFor(summaryValue);
        const circumference = 2 * Math.PI * RING_RADIUS;

        // The ring itself: unused capacity in dark grey. It is always drawn, so the
        // two charts are always visibly present as equal-sized circles.
        addSvgElement(svg, "circle",
            { cx: "110", cy: "110", r: String(RING_RADIUS), fill: "none",
              stroke: UNUSED_CAPACITY_COLOUR, "stroke-width": String(RING_WIDTH) });

        if (data !== null)
        {
            let offset = 0;

            for (const category of data.categories)
            {
                const name = typeof category.category === "string" ? category.category : "";
                const tokens = finiteNumber(category.tokens) ?? 0;

                if (tokens <= 0)
                    continue;

                // The arc is proportional to the established physical capacity and
                // never extends past the ring.
                const length = Math.min(circumference * tokens / data.capacity, circumference - offset);

                if (length <= 0)
                    continue;

                const arc = addSvgElement(svg, "circle",
                    { cx: "110", cy: "110", r: String(RING_RADIUS), fill: "none",
                      stroke: categoryColour(name), "stroke-width": String(RING_WIDTH),
                      "stroke-dasharray": length + " " + (circumference - length),
                      "stroke-dashoffset": String(-offset),
                      transform: "rotate(-90 110 110)" });

                svgTitle(arc, describeSegment(name, tokens, data.capacity,
                    data.estimated ? "estimated" : "measured"));

                offset += length;
            }

            // The remaining accounted capacity that is reserved for generation and
            // estimation margin, drawn dark grey as unused capacity.
            if (data.reserved > 0)
            {
                const reservedLength = Math.min(circumference * data.reserved / data.capacity,
                                               circumference - offset);

                if (reservedLength > 0)
                {
                    const reservedArc = addSvgElement(svg, "circle",
                        { cx: "110", cy: "110", r: String(RING_RADIUS), fill: "none",
                          stroke: UNUSED_CAPACITY_COLOUR, "stroke-width": String(RING_WIDTH),
                          "stroke-dasharray": reservedLength + " " + (circumference - reservedLength),
                          "stroke-dashoffset": String(-offset),
                          transform: "rotate(-90 110 110)" });

                    svgTitle(reservedArc, "Reserved capacity: " + formatTokens(data.reserved)
                        + " tokens of unused capacity");
                }
            }

            const occupiedPercent = data.consumed / data.capacity * 100;

            addCenterText(svg, 91, formatTokens(data.consumed), "context-center-value");
            addCenterText(svg, 108, "/ " + formatTokens(data.capacity), "context-center-total");
            addCenterText(svg, 125, occupiedPercent.toFixed(1) + "%", "context-center-percent");
        }
        else
        {
            // No established physical capacity: the absence is stated. No occupied
            // proportion, no utilization percentage and no capacity are invented.
            addCenterText(svg, 100, "Capacity", "context-center-value");
            addCenterText(svg, 117, "not established", "context-center-total");
        }

        if (candidate)
        {
            const unavailable = summaryValue === null || summaryValue === undefined || stale || data === null;
            let centreLabel = unavailable ? (stale ? "Stale" : "Unavailable") : "Promote";
            if (!unavailable)
            {
                if (promotionStatus === "holding") centreLabel = "Hold";
                if (promotionStatus === "pending") centreLabel = "Pending";
                if (promotionStatus === "rejected") centreLabel = "Rejected";
                if (promotionStatus === "confirmed") centreLabel = "Promoted";
            }

            if (!unavailable)
            {
                addSvgElement(svg, "circle",
                    { cx: "110", cy: "110", r: "49", fill: "none",
                      stroke: "var(--panel-border)", "stroke-width": "3" });
                addSvgElement(svg, "circle",
                    { cx: "110", cy: "110", r: "49", fill: "none", stroke: "#ffb86c",
                      "stroke-width": "4",
                      "stroke-dasharray": (2 * Math.PI * 49 * promotionProgress) + " " + (2 * Math.PI * 49),
                      transform: "rotate(-90 110 110)" });
            }
            addCenterText(svg, 147, centreLabel, "context-center-promote");

            if (!unavailable)
            {
                svg.setAttribute("tabindex", "0");
                svg.setAttribute("role", "button");
                svg.setAttribute("aria-label", "Hold candidate context to promote");
                svg.addEventListener("pointerdown", () => beginPromotionHold(summaryValue, stale));
                svg.addEventListener("pointerup", resetPromotionHold);
                svg.addEventListener("pointerleave", resetPromotionHold);
                svg.addEventListener("keydown", (event) =>
                {
                    if (event.key === " " || event.key === "Enter")
                    {
                        event.preventDefault();
                        beginPromotionHold(summaryValue, stale);
                    }
                });
                svg.addEventListener("keyup", (event) =>
                {
                    if (event.key === " " || event.key === "Enter")
                    {
                        event.preventDefault();
                        resetPromotionHold();
                    }
                });
            }
            else
            {
                svg.setAttribute("aria-disabled", "true");
            }
        }
        contentContainer.appendChild(chart);
    }

    // The legend: every accounted category with its own colour, so the chart's
    // colours are readable and consistent across both charts. Unused capacity is
    // dark grey and its quantity comes from the engine's reported accounting.
    function drawLegend(categories, data)
    {
        const legend = document.createElement("div");
        legend.className = "context-legend";

        const unused = document.createElement("div");
        unused.className = "context-legend-item";
        const swatch = document.createElement("span");
        swatch.className = "context-legend-swatch";
        swatch.style.background = UNUSED_CAPACITY_COLOUR;
        unused.appendChild(swatch);

        unused.appendChild(document.createTextNode(
            data === null ? "unused capacity: capacity not established"
                : "unused capacity: " + formatTokens(data.unused) + " tokens"
                + (data.reserved > 0 ? " (reserved " + formatTokens(data.reserved) + ")" : "")));

        legend.appendChild(unused);

        for (const category of categories)
        {
            const name = typeof category.category === "string" ? category.category : "";
            const item = document.createElement("div");
            item.className = "context-legend-item";

            const colour = document.createElement("span");
            colour.className = "context-legend-swatch";
            colour.style.background = categoryColour(name);
            item.appendChild(colour);

            const tokens = finiteNumber(category.tokens) ?? 0;
            // The share of occupied context is the percentage the engine's own
            // accounting reports; it is presented as reported, never recomputed.
            const reported = finiteNumber(category.percentage);

            item.appendChild(document.createTextNode(
                name + ": " + formatTokens(tokens) + " tokens / "
                + (category.records ?? 0) + " records"
                + (reported === null ? "" : " / " + reported.toFixed(1) + "% of occupied")));

            legend.appendChild(item);
        }

        return legend;
    }

    function refresh()
    {
        contentContainer.textContent = "";
        const context = app.state.context;
        if (app.state.selectedSession === "")
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "No session is selected.";
            contentContainer.appendChild(hint);
        }
        else if (context === null || context === undefined)
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "Context information has not been loaded yet.";
            contentContainer.appendChild(hint);
        }
        else
        {
            const charts = document.createElement("div");
            charts.className = "context-donuts";
            contentContainer.appendChild(charts);
            const oldContainer = contentContainer;
            contentContainer = charts;
            drawDonut("Active context", context.active, false, false);
            drawDonut("Candidate context", context.candidate, true, context.candidateStale === true);
            contentContainer = oldContainer;

            const activeCapacity = capacityFor(context.active);
            const candidateCapacity = capacityFor(context.candidate);

            if (context.active && context.candidate && activeCapacity !== null && candidateCapacity !== null)
            {
                const reduction = document.createElement("div");
                reduction.className = "context-reduction";
                const tokenReduction = Math.max(0, activeCapacity.consumed - candidateCapacity.consumed);
                const percentReduction = activeCapacity.consumed > 0
                    ? tokenReduction / activeCapacity.consumed * 100 : 0;
                reduction.textContent = "Potential reduction: " + formatTokens(tokenReduction)
                    + " tokens / " + percentReduction.toFixed(1) + "%";
                contentContainer.appendChild(reduction);
            }

            // The three quantities are stated separately and never conflated:
            // occupied tokens, the effective admission budget, and the provider's
            // physical context capacity.
            const quantities = document.createElement("div");
            quantities.className = "context-quantities";

            const occupied = finiteNumber(context.active?.accounting?.occupiedTokens);
            const capacity = finiteNumber(context.active?.accounting?.capacityTokens)
                ?? finiteNumber(context.active?.capacityTokens);
            const admission = finiteNumber(context.active?.accounting?.effectiveAdmissionTokens)
                ?? finiteNumber(context.active?.effectiveAdmissionTokens);

            quantities.appendChild(document.createTextNode(
                "occupied " + (occupied === null ? "not reported" : formatTokens(occupied))
                + " · admission budget "
                + (admission !== null && admission > 0 ? formatTokens(admission) : "not established")
                + " · physical capacity "
                + (capacity !== null && capacity > 0 ? formatTokens(capacity) : "not established")));

            contentContainer.appendChild(quantities);

            // The chart legend is the engine's accounting, not browser math.
            const categories = context.active?.accounting?.categoryBreakdown ?? [];

            if (Array.isArray(categories) && categories.length > 0)
                contentContainer.appendChild(drawLegend(categories, activeCapacity));
            else
            {
                const breakdown = document.createElement("div");
                breakdown.className = "hint";
                breakdown.textContent =
                    "Category breakdown unavailable: no established active context projection.";
                contentContainer.appendChild(breakdown);
            }

            const estimate = document.createElement("div");
            estimate.className = "hint";
            const estimated = context.active?.accounting?.countingIsEstimate === true
                || context.candidate?.accounting?.countingIsEstimate === true;
            estimate.textContent =
                (estimated ? "Estimated token counts are labelled as estimates. "
                           : "Token counts are engine reported. ")
                + "Context composition comes from the engine's accounting; the browser does not compute it.";
            contentContainer.appendChild(estimate);

            const line = document.createElement("div");
            line.className = "hint";
            line.textContent = "promotions: " + (context.promotionCount ?? 0)
                + " · rebuilds: " + (context.rebuildCount ?? 0)
                + (context.candidateStale === true ? " · candidate stale" : "");
            contentContainer.appendChild(line);

            if (context.lastConstructionFailure !== undefined && context.lastConstructionFailure !== "")
            {
                const failure = document.createElement("div");
                failure.className = "error-text";
                failure.textContent = "last construction failure: " + context.lastConstructionFailure;
                contentContainer.appendChild(failure);
            }
        }

        if (error !== "")
        {
            errorContainer.className = "error-text";
            errorContainer.textContent = error;
        }
        else
        {
            errorContainer.className = "";
            errorContainer.textContent = "";
        }
    }

    return { mount, refresh, load };
}