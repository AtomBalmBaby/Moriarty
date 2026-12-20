//
// agent.js — agent controls over the existing engine semantics.
//
// Pause, resume, cancel, stop, user intervention and the pending-result
// dispositions (send, withhold, delete) are existing operations of the native
// session capability. The browser issues them through the universal contract;
// nothing here duplicates the agentic loop or invents control semantics.
//

function initAgent(app)
{
    const body = document.getElementById("agent-body");

    let error = "";
    let statusContainer = null;
    let pendingContainer = null;
    let errorContainer = null;

    async function refreshStatus()
    {
        if (app.state.selectedSession === "")
            return;

        try
        {
            const result = await app.invoke("session.agent.status", { sessionId: app.state.selectedSession });
            app.state.agentStatus = result.content;
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("agent");
    }

    async function command(operation, callArguments = {})
    {
        if (app.state.selectedSession === "")
        {
            error = "select a session first";
            app.requestRender("agent");
            return;
        }

        try
        {
            await app.invoke(operation, { sessionId: app.state.selectedSession, ...callArguments });
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        await refreshStatus();
    }

    function mount()
    {
        const controls = document.createElement("div");
        controls.className = "row";

        const buttons =
        [
            { text: "Pause", operation: "session.agent.pause" },
            { text: "Resume", operation: "session.agent.resume" },
            { text: "Cancel", operation: "session.agent.cancel" },
            { text: "Stop", operation: "session.agent.stop" }
        ];

        for (const button of buttons)
        {
            const element = document.createElement("button");
            element.textContent = button.text;
            element.addEventListener("click", () => command(button.operation));
            controls.appendChild(element);
        }

        body.appendChild(controls);

        statusContainer = document.createElement("div");
        body.appendChild(statusContainer);

        pendingContainer = document.createElement("div");
        body.appendChild(pendingContainer);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);

        pendingContainer.addEventListener("click", (event) =>
        {
            const button = event.target.closest("button[data-action]");

            if (button === null)
                return;

            const invocationId = button.dataset.invocationId;
            const operations = {
                send: "session.agent.pending.send",
                withhold: "session.agent.pending.withhold",
                delete: "session.agent.pending.delete"
            };

            if (operations[button.dataset.action] !== undefined)
                command(operations[button.dataset.action], { invocationId });
        });
    }

    function refresh()
    {
        statusContainer.textContent = "";
        pendingContainer.textContent = "";

        if (app.state.selectedSession === "")
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "No session is selected.";
            statusContainer.appendChild(hint);
        }
        else if (app.state.agentStatus === null)
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "Agent status has not been observed yet.";
            statusContainer.appendChild(hint);
        }
        else
        {
            const status = app.state.agentStatus;

            const row = document.createElement("div");
            row.className = "row";

            const stateBadge = document.createElement("span");
            stateBadge.className = "badge active";
            stateBadge.textContent = status.state;
            row.appendChild(stateBadge);

            if (status.paused === true)
            {
                const pausedBadge = document.createElement("span");
                pausedBadge.className = "badge paused";
                pausedBadge.textContent = "paused";
                row.appendChild(pausedBadge);
            }

            if (status.stopped === true)
            {
                const stoppedBadge = document.createElement("span");
                stoppedBadge.className = "badge stopped";
                stoppedBadge.textContent = "stopped";
                row.appendChild(stoppedBadge);
            }

            statusContainer.appendChild(row);

            const meta = document.createElement("div");
            meta.className = "hint";
            meta.textContent = "delivered requests: " + (status.deliveredRequestCount ?? 0) +
                (status.interventionReason !== "" && status.interventionReason !== undefined
                    ? " · intervention: " + status.interventionReason
                    : "");
            statusContainer.appendChild(meta);

            const pendingInvocations = status.pendingInvocationIds || [];
            if (pendingInvocations.length > 0)
            {
                const heading = document.createElement("div");
                heading.className = "hint";
                heading.textContent = "Tool invocations awaiting committed results:";
                pendingContainer.appendChild(heading);

                for (const invocationId of pendingInvocations)
                {
                    const item = document.createElement("div");
                    item.className = "list-item";
                    item.textContent = invocationId;
                    pendingContainer.appendChild(item);
                }
            }

            const pendingResults = status.pendingResultIds || [];
            if (pendingResults.length > 0)
            {
                const heading = document.createElement("div");
                heading.className = "hint";
                heading.textContent = "Committed results awaiting the operator's delivery decision:";
                pendingContainer.appendChild(heading);

                for (const invocationId of pendingResults)
                {
                    const item = document.createElement("div");
                    item.className = "list-item";

                    const label = document.createElement("div");
                    label.className = "item-title";
                    label.textContent = invocationId;
                    item.appendChild(label);

                    const row = document.createElement("div");
                    row.className = "row";

                    for (const action of ["send", "withhold", "delete"])
                    {
                        const button = document.createElement("button");
                        button.textContent = action;
                        button.dataset.action = action;
                        button.dataset.invocationId = invocationId;
                        row.appendChild(button);
                    }

                    item.appendChild(row);
                    pendingContainer.appendChild(item);
                }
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

    return { mount, refresh, refreshStatus };
}