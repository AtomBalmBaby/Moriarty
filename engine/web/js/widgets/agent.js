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

    // A control failure and a status-read failure are separate facts: a status
    // refresh must never erase the reason a control could not act.
    let error = "";
    let statusError = "";
    // The control being issued, and the state the engine answered it with, so a
    // click is visibly accounted for instead of guessed at.
    let issuedAction = "";
    let issuedResult = "";
    // The Auto-continue setting is owned by the engine session: the checkbox
    // reflects the reported setting and issues the setting operation when the
    // operator changes it. The issued state is visibly accounted for.
    let autoContinueCheckbox = null;
    let lookbackInput = null;
    let settingIssued = "";
    let controlsElement = null;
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
            statusError = "";
        }
        catch (invocationError)
        {
            statusError = invocationError.message;
        }

        app.requestRender("agent");
    }

    async function command(operation, callArguments = {})
    {
        if (app.state.selectedSession === "")
        {
            error = "select a session first";
            issuedAction = "";
            app.requestRender("agent");
            return;
        }

        // The click is visible immediately: the control being issued is shown
        // before the engine answers.
        issuedAction = operation;
        issuedResult = "";
        app.requestRender("agent");

        try
        {
            // These operations answer with the loop's reported state, so the
            // panel reports what the engine actually said instead of assuming
            // the click changed anything.
            const result = await app.invoke(operation, { sessionId: app.state.selectedSession, ...callArguments });

            const reported = result.content !== null && typeof result.content.state === "string"
                ? result.content.state
                : "";

            issuedResult = operation + (reported !== "" ? " reported: " + reported : " completed; no state reported");
            error = "";
        }
        catch (invocationError)
        {
            error = operation + ": " + invocationError.message;
        }

        issuedAction = "";
        app.requestRender("agent");

        await refreshStatus();
    }

    function mount()
    {
        controlsElement = document.createElement("div");
        controlsElement.className = "row";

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
            element.dataset.operation = button.operation;
            element.addEventListener("click", () => command(button.operation));
            controlsElement.appendChild(element);
        }

        body.appendChild(controlsElement);

        // The Auto-continue checkbox: the setting is owned by the engine
        // session, persisted across reloads and restarts, and applied without
        // an engine restart. Changing it issues the setting operation; the
        // checkbox reflects the setting the engine reports.
        const autoContinueRow = document.createElement("div");
        autoContinueRow.className = "row";

        autoContinueCheckbox = document.createElement("input");
        autoContinueCheckbox.type = "checkbox";
        autoContinueCheckbox.disabled = true;

        const autoContinueLabel = document.createElement("label");
        autoContinueLabel.className = "hint";
        autoContinueLabel.textContent = "Auto-continue";
        autoContinueLabel.appendChild(autoContinueCheckbox);

        autoContinueRow.appendChild(autoContinueLabel);
        body.appendChild(autoContinueRow);

        autoContinueCheckbox.addEventListener("change", () =>
        {
            if (app.state.selectedSession === "")
                return;

            const enabled = autoContinueCheckbox.checked === true;

            settingIssued = "auto-continue " + (enabled ? "on" : "off");
            app.requestRender("agent");

            app.invoke("session.agent.auto_continue",
                { sessionId: app.state.selectedSession, enabled })
                .catch(() => 
{})
                .then(() =>
                {
                    settingIssued = "";
                    return refreshStatus();
                });
        });

        // The Repetition lookback setting: how many of the session's most
        // recent actual tool executions the repetition guard considers. The
        // setting is owned by the engine session, persisted across reloads
        // and restarts, and applied without an engine restart. Changing it
        // issues the setting operation; the input reflects the setting the
        // engine reports. A value below the minimum is never issued.
        const lookbackRow = document.createElement("div");
        lookbackRow.className = "row";

        lookbackInput = document.createElement("input");
        lookbackInput.type = "number";
        lookbackInput.min = "3";
        lookbackInput.step = "1";
        lookbackInput.disabled = true;

        const lookbackLabel = document.createElement("label");
        lookbackLabel.className = "hint";
        lookbackLabel.textContent = "Repetition lookback";
        lookbackLabel.appendChild(lookbackInput);

        lookbackRow.appendChild(lookbackLabel);
        body.appendChild(lookbackRow);

        lookbackInput.addEventListener("change", () =>
        {
            if (app.state.selectedSession === "")
                return;

            const value = Number.parseInt(lookbackInput.value, 10);

            if (!Number.isInteger(value) || value < 3)
                return;

            settingIssued = "repetition-lookback " + value;
            app.requestRender("agent");

            app.invoke("session.agent.repetition_lookback",
                { sessionId: app.state.selectedSession, lookback: value })
                .catch(() => 
{})
                .then(() =>
                {
                    settingIssued = "";
                    return refreshStatus();
                });
        });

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

        // The click is accounted for: the control being issued, and what the
        // engine answered it with.
        if (issuedAction !== "")
        {
            const issuing = document.createElement("div");
            issuing.className = "hint";
            issuing.textContent = "Issuing " + issuedAction + "…";
            statusContainer.appendChild(issuing);
        }

        if (issuedResult !== "")
        {
            const answered = document.createElement("div");
            answered.className = "hint";
            answered.textContent = issuedResult;
            statusContainer.appendChild(answered);
        }

        if (settingIssued !== "")
        {
            const issuing = document.createElement("div");
            issuing.className = "hint";
            issuing.textContent = "Issuing " + settingIssued + "…";
            statusContainer.appendChild(issuing);
        }

        // The checkbox reflects the setting the engine reports. The setting is
        // owned by the engine session and served for any selected session: the
        // control is enabled whenever a session is selected, and reports the
        // setting as absent — the documented default — until the engine holds
        // one. Issuing the setting establishes the session's machinery.
        if (autoContinueCheckbox !== null)
        {
            const status = app.state.agentStatus;
            const selected = app.state.selectedSession !== "";

            autoContinueCheckbox.disabled = !selected;

            if (selected)
                autoContinueCheckbox.checked = status !== null &&
                    status.commanderState !== undefined &&
                    status.commanderState.autoContinue === true;
        }

        // The input reflects the setting the engine reports. The setting is
        // owned by the engine session and served for any selected session: the
        // control is enabled whenever a session is selected. The reported value
        // is reflected when the engine holds one; the documented default of 20
        // is presented otherwise, never an invented figure.
        if (lookbackInput !== null)
        {
            const status = app.state.agentStatus;
            const selected = app.state.selectedSession !== "";

            lookbackInput.disabled = !selected;

            if (selected)
            {
                if (status !== null && typeof status.repetitionLookback === "number")
                    lookbackInput.value = String(status.repetitionLookback);
                else
                    lookbackInput.value = "20";
            }
        }

        for (const button of controlsElement.children)
            button.className = button.dataset.operation === issuedAction ? "issued" : "";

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
        else if (app.state.agentStatus.established === false)
        {
            // An unestablished loop is reported as absence, never presented as
            // an active state the engine does not hold.
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "No agent loop is established for this session.";
            statusContainer.appendChild(hint);
        }
        else
        {
            const status = app.state.agentStatus;

            const row = document.createElement("div");
            row.className = "row";

            const stateBadge = document.createElement("span");
            // The badge reflects the reported fact rather than always reading active.
            stateBadge.className = status.paused === true ? "badge paused"
                : status.stopped === true ? "badge stopped" : "badge active";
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

            // The concise supervisor state: the setting, the disposition
            // state, the attempts, the outstanding obligation, the suspension
            // reason and the last decision with its provenance. These are
            // engine-reported diagnostics, never invented.
            if (status.commanderState !== undefined)
            {
                const commander = status.commanderState;

                const supervisor = document.createElement("div");
                supervisor.className = "hint";

                const facts = [];

                facts.push("supervisor: auto-continue " + (commander.autoContinue === true ? "on" : "off")
                    + (commander.autoContinuePersisted === true ? " (persisted)" : " (not persisted)"));

                if (commander.missionComplete === true)
                    facts.push("mission complete");
                if (commander.awaitingOperator === true)
                    facts.push("awaiting operator");
                if ((commander.unsuccessfulAttempts ?? 0) > 0)
                    facts.push("unsuccessful attempts: " + commander.unsuccessfulAttempts);
                if (commander.outstandingObligationId !== undefined && commander.outstandingObligationId !== "")
                    facts.push("obligation outstanding: " + commander.outstandingObligationId);
                if (commander.suspensionReason !== undefined && commander.suspensionReason !== "")
                    facts.push("suspended: " + commander.suspensionReason);
                if (commander.refusalReason !== undefined && commander.refusalReason !== "")
                    facts.push("last refusal: " + commander.refusalReason);
                if (commander.lastDecision !== undefined && commander.lastDecision !== "")
                    facts.push("last decision: " + commander.lastDecision
                        + (commander.lastProvenance !== undefined && commander.lastProvenance !== ""
                            ? " (" + commander.lastProvenance + ")" : ""));
                if (commander.outstandingTaskCount !== undefined)
                    facts.push("outstanding tasks: " + commander.outstandingTaskCount);

                supervisor.textContent = facts.join(" · ");
                statusContainer.appendChild(supervisor);
            }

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
        else if (statusError !== "")
        {
            errorContainer.className = "error-text";
            errorContainer.textContent = "status: " + statusError;
        }
        else
        {
            errorContainer.className = "";
            errorContainer.textContent = "";
        }
    }

    return { mount, refresh, refreshStatus };
}