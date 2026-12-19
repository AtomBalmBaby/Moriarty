//
// live-status.js — actual engine-reported activity only.
//
// Prefill progress, reasoning, tool-call generation, response generation and
// tool execution come from the engine's NOW observation; context utilization
// comes from the context manager's own report. Metrics the engine does not
// report are not invented — they are stated as unavailable.
//

export function initLiveStatus(app)
{
    const body = document.getElementById("status-body");

    let errorContainer = null;

    function metric(name, value)
    {
        const row = document.createElement("div");
        row.className = "metric";

        const nameElement = document.createElement("span");
        nameElement.className = "metric-name";
        nameElement.textContent = name;

        const valueElement = document.createElement("span");
        valueElement.className = "metric-value";
        valueElement.textContent = value;

        row.appendChild(nameElement);
        row.appendChild(valueElement);

        return row;
    }

    function mount()
    {
        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);
    }

    function refresh()
    {
        const contentContainer = body.querySelector(".status-content");
        const existing = contentContainer !== null ? contentContainer : document.createElement("div");
        existing.className = "status-content";

        if (contentContainer === null)
            body.insertBefore(existing, errorContainer);

        existing.textContent = "";

        const now = app.state.now;
        const agentStatus = app.state.agentStatus;
        const context = app.state.context;

        if (app.state.selectedSession === "")
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "No session is selected.";
            existing.appendChild(hint);
            return;
        }

        if (now === null || !now.found)
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "No evolving activity is being reported for this session.";
            existing.appendChild(hint);
        }

        for (const request of (now !== null ? now.requests || [] : []))
        {
            const heading = document.createElement("div");
            heading.className = "hint";
            heading.textContent = "request " + request.requestId +
                (request.provider !== "" ? " · " + request.provider : "") +
                (request.model !== "" ? " · " + request.model : "");
            existing.appendChild(heading);

            if (request.prefillReported === true)
            {
                existing.appendChild(metric("prefill processed", String(request.prefillProcessed)));
                existing.appendChild(metric("prefill cache", String(request.prefillCache)));
            }
            else
            {
                existing.appendChild(metric("prefill", "not reported"));
            }

            existing.appendChild(metric("reasoning chars", String((request.thinking || "").length)));
            existing.appendChild(metric("response chars", String((request.content || "").length)));

            const toolCalls = request.toolCalls || [];
            existing.appendChild(metric("tool calls", String(toolCalls.length) +
                (toolCalls.some((call) => call.complete === true) ? " (some complete)" : "")));

            if (request.terminal === true)
                existing.appendChild(metric("outcome", request.outcome !== "" ? request.outcome : "settled"));
        }

        if (agentStatus !== null)
        {
            const pendingInvocations = agentStatus.pendingInvocationIds || [];
            existing.appendChild(metric("tool executions pending", String(pendingInvocations.length)));

            const pendingResults = agentStatus.pendingResultIds || [];
            existing.appendChild(metric("results awaiting decision", String(pendingResults.length)));
        }

        if (context !== null && context.active !== null && context.active !== undefined)
        {
            existing.appendChild(metric("context consumed (estimated)", String(context.active.consumedEstimatedTokens ?? "?")));
            existing.appendChild(metric("context headroom", String(context.active.remainingHeadroom ?? "?")));
            existing.appendChild(metric("token estimated", context.active.tokenEstimated === true ? "yes" : "no"));
        }
        else
        {
            existing.appendChild(metric("context utilization", "not reported"));
        }

        // Token counts and throughput are not reported by the engine's NOW
        // observation; they are stated as unavailable rather than invented.
        existing.appendChild(metric("token counts / throughput", "not reported by the engine"));
    }

    return { mount, refresh };
}