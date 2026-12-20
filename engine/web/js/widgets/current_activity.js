//
// current_activity.js — NOW evolving activity only.
//
// This widget reads session.now snapshots only. It never merges committed WAS
// history and retires records only when authoritative NOW retires them.
//

function initCurrentActivity(app)
{
    const body = document.getElementById("current-activity-body");
    let error = "";
    let snapshot = null;

    // Mounting establishes the container once. NOW is read independently and
    // never merged with committed WAS history.
    function mount()
    {
        body.textContent = "";
    }

    // The phase is the tracked request's own reported state; it is never
    // inferred from committed history.
    function phaseOf(request)
    {
        if (request.terminal === true)
            return request.outcome !== undefined && request.outcome !== ""
                ? request.outcome
                : "settled";
        if (request.submitted === true)
            return "running";
        if (request.queued === true)
            return "queued";
        return "assembling";
    }

    async function loadNow()
    {
        if (app.state.selectedSession === "")
            return;

        try
        {
            const result = await app.invoke("session.now", {
                sessionId: app.state.selectedSession
            });
            snapshot = result.content || null;
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("current_activity");
    }

    function render()
    {
        body.replaceChildren();

        if (error !== "")
        {
            const errorElement = document.createElement("div");
            errorElement.className = error-text;
            errorElement.textContent = error;
            body.appendChild(errorElement);
            return;
        }

        const requests = snapshot && Array.isArray(snapshot.requests)
            ? snapshot.requests
            : [];

        if (requests.length === 0)
        {
            const idle = document.createElement("div");
            idle.className = "hint";
            idle.textContent = "No unsettled activity.";
            body.appendChild(idle);
            return;
        }

        for (const request of requests)
        {
            const section = document.createElement("section");
            section.className = "now-request";

            const heading = document.createElement("div");
            heading.className = "now-request-heading";
            heading.textContent = phaseOf(request) + "  " + (request.requestId || "");
            section.appendChild(heading);

            if (request.thinking)
            {
                const reasoning = document.createElement("pre");
                reasoning.className = "now-reasoning";
                reasoning.textContent = request.thinking;
                section.appendChild(reasoning);
            }

            if (request.content)
            {
                const response = document.createElement("pre");
                response.className = "now-response";
                response.textContent = request.content;
                section.appendChild(response);
            }

            for (const call of request.toolCalls || [])
            {
                const tool = document.createElement("div");
                                tool.className = call.complete === true ? "now-tool-call" : "now-tool-call pending";

                const argumentsText = call.arguments && call.arguments !== "{}"
                    ? call.arguments
                    : "{}";
                let text = (call.functionName || "tool") + "  " + argumentsText;

                if (call.complete === false && call.problem)
                    text += "\nproblem: " + call.problem;
                if (call.resultStatus)
                    text += "\nresult: " + call.resultStatus;
                if (call.resultContent)
                    text += "\n" + call.resultContent;

                tool.textContent = text;
                section.appendChild(tool);
            }

            if (request.errorMessage)
            {
                const failure = document.createElement("div");
                failure.className = error-text;
                failure.textContent = request.errorCode
                    ? request.errorCode + ": " + request.errorMessage
                    : request.errorMessage;
                section.appendChild(failure);
            }

            body.appendChild(section);
        }
    }

    return { mount, loadNow, refresh: render, render };
}
