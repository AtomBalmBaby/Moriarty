// context.js — native engine context projection dashboard.
//
// This widget only presents settled session.context state and posts existing
// session.rebuild, session.promote and session.optimize operations.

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

    function formatTokens(value)
    {
        return Number(value).toLocaleString("en-US");
    }

    function finiteNumber(value)
    {
        return typeof value === "number" && Number.isFinite(value) ? value : null;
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

    function describeSegment(category, tokens, percent, extra)
    {
        return category + ": " + formatTokens(tokens) + " tokens, "
            + percent.toFixed(1) + "%" + (extra ? "; " + extra : "");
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

    function drawDonut(label, summaryValue, candidate, stale)
    {
        const chart = document.createElement("div");
        chart.className = "context-donut";
        chart.dataset.chart = candidate ? "candidate" : "active";
        const heading = document.createElement("div");
        heading.className = "context-donut-title";
        heading.textContent = label;
        chart.appendChild(heading);

        const svg = document.createElement("svg");
        svg.setAttribute("viewBox", "0 0 220 220");
        svg.setAttribute("role", "img");
        svg.setAttribute("aria-label", label + " context chart");
        chart.appendChild(svg);

        const data = capacityFor(summaryValue);
        addSvgElement(svg, "circle",
            { cx: "110", cy: "110", r: "68", fill: "none", stroke: "#303030", "stroke-width": "56" });

        if (data !== null)
        {
            const circumference = 2 * Math.PI * 68;
            const occupiedPercent = data.consumed / data.capacity * 100;
            const reservedPercent = data.reserved / data.capacity * 100;
            const unusedPercent = data.unused / data.capacity * 100;
            const occupiedLength = circumference * occupiedPercent / 100;
            const reservedLength = circumference * reservedPercent / 100;

            const occupied = addSvgElement(svg, "circle",
                { cx: "110", cy: "110", r: "68", fill: "none", stroke: "#5b8ff9",
                  "stroke-width": "56", "stroke-dasharray": occupiedLength + " " + (circumference - occupiedLength),
                  "stroke-dashoffset": "0", transform: "rotate(-90 110 110)" });
            const occupiedTitle = document.createElement("title");
            occupiedTitle.textContent = describeSegment("Occupied context", data.consumed, occupiedPercent,
                (data.estimated ? "estimated" : "measured") + "; records " + data.itemCount);
            occupied.appendChild(occupiedTitle);

            if (reservedPercent > 0)
            {
                const reservedCircle = addSvgElement(svg, "circle",
                    { cx: "110", cy: "110", r: "68", fill: "none", stroke: "#f2c94c",
                      "stroke-width": "56", "stroke-dasharray": reservedLength + " " + (circumference - reservedLength),
                      "stroke-dashoffset": -occupiedLength, transform: "rotate(-90 110 110)" });
                const reservedTitle = document.createElement("title");
                reservedTitle.textContent = describeSegment("Reserved capacity", data.reserved, reservedPercent);
                reservedCircle.appendChild(reservedTitle);
            }

            if (unusedPercent > 0)
            {
                const unusedLength = circumference * unusedPercent / 100;
                const usedBeforeUnused = occupiedLength + reservedLength;
                const unusedCircle = addSvgElement(svg, "circle",
                    { cx: "110", cy: "110", r: "68", fill: "none", stroke: "#303030",
                      "stroke-width": "56", "stroke-dasharray": unusedLength + " " + (circumference - unusedLength),
                      "stroke-dashoffset": -usedBeforeUnused, transform: "rotate(-90 110 110)" });
                const unusedTitle = document.createElement("title");
                unusedTitle.textContent = describeSegment("Unused capacity", data.unused, unusedPercent);
                unusedCircle.appendChild(unusedTitle);
            }

            addCenterText(svg, 91, formatTokens(data.consumed), "context-center-value");
            addCenterText(svg, 108, "/ " + formatTokens(data.capacity), "context-center-total");
            addCenterText(svg, 125, occupiedPercent.toFixed(1) + "%", "context-center-percent");
        }
        else
        {
            addCenterText(svg, 112, "Unavailable", "context-center-value");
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

            if (context.active && context.candidate)
            {
                const activeCapacity = capacityFor(context.active);
                const candidateCapacity = capacityFor(context.candidate);
                const reduction = document.createElement("div");
                reduction.className = "context-reduction";
                if (activeCapacity !== null && candidateCapacity !== null && activeCapacity.consumed > 0)
                {
                    const tokenReduction = Math.max(0, activeCapacity.consumed - candidateCapacity.consumed);
                    const percentReduction = tokenReduction / activeCapacity.consumed * 100;
                    reduction.textContent = "Potential reduction: " + formatTokens(tokenReduction)
                        + " tokens / " + percentReduction.toFixed(1) + "%";
                }
                else
                {
                    reduction.textContent = "Potential reduction unavailable: model context capacity is not reported.";
                }
                contentContainer.appendChild(reduction);
            }

            // The category breakdown is engine accounting, not browser math.
            const breakdown = document.createElement("div");

            const categories = context.active?.accounting?.categoryBreakdown ?? [];

            if (Array.isArray(categories) && categories.length > 0)
            {
                breakdown.className = "context-breakdown";

                for (const category of categories)
                {
                    const line = document.createElement("div");
                    line.className = "hint";
                    line.textContent = String(category.category) + ": "
                        + formatTokens(category.tokens ?? 0)
                        + " tokens / " + (category.records ?? 0) + " records / "
                        + (Number.isFinite(Number(category.percentage))
                            ? Number(category.percentage).toFixed(1)
                            : "0.0") + "%";
                    breakdown.appendChild(line);
                }
            }
            else
            {
                breakdown.className = "hint";
                breakdown.textContent =
                    "Category breakdown unavailable: no established active context projection.";
            }

            contentContainer.appendChild(breakdown);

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
            errorContainer.textContent = "";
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