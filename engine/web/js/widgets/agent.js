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
                delete: "session.agent.pending.delete",
                "delete-all": "session.agent.pending.delete_all",
                kill: "session.agent.cancel_invocation"
            };

            if (operations[button.dataset.action] !== undefined)
                command(operations[button.dataset.action], { invocationId });
        });
    }

// A bounded human description of a duration, stated from the reported
// milliseconds. Nothing is estimated: a negative or non-finite value reports
// that it was never measured.
function formatDuration(milliseconds)
{
    if (!Number.isFinite(milliseconds) || milliseconds < 0)
        return "not measured";

    const seconds = Math.floor(milliseconds / 1000);

    if (seconds < 60)
        return seconds + "s";

    const minutes = Math.floor(seconds / 60);

    if (minutes < 60)
        return minutes + "m " + (seconds % 60) + "s";

    const hours = Math.floor(minutes / 60);

    if (hours < 24)
        return hours + "h " + (minutes % 60) + "m";

    const days = Math.floor(hours / 24);

    return days + "d " + (hours % 24) + "h";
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

            // Each outstanding invocation with the durable information the engine
            // reports: how long it has been sitting outstanding and the deadline the
            // one authoritative policy gives its operation. An origin that was never
            // captured reports no age; nothing is estimated in its place.
            const reported = Array.isArray(status.pendingInvocations)
                ? status.pendingInvocations
                : (status.pendingInvocationIds || []).map((id) => ({ id: id }));

            if (reported.length > 0)
            {
                const heading = document.createElement("div");
                heading.className = "hint";
                heading.textContent = "Tool invocations awaiting committed results:";
                pendingContainer.appendChild(heading);

                for (const invocation of reported)
                {
                    const item = document.createElement("div");
                    item.className = "list-item";

                    const title = document.createElement("div");
                    title.className = "item-title";
                    title.textContent = invocation.id;

                    // The age is stated inline and, in full, on hover.
                    const age = document.createElement("div");
                    age.className = "hint";

                    const hasAge = typeof invocation.ageMillis === "number"
                        && Number.isFinite(invocation.ageMillis) && invocation.ageMillis >= 0;

                    if (hasAge)
                    {
                        const outstanding = formatDuration(invocation.ageMillis);

                        age.textContent = "outstanding " + outstanding;

                        const facts = [invocation.id, "outstanding for " + outstanding];

                        if (typeof invocation.operation === "string" && invocation.operation !== "")
                            facts.push(invocation.operation);

                        if (typeof invocation.outstandingAtMillis === "number"
                            && Number.isFinite(invocation.outstandingAtMillis)
                            && invocation.outstandingAtMillis > 0)
                            facts.push("since " + new Date(invocation.outstandingAtMillis).toISOString());

                        if (typeof invocation.deadlineMillis === "number"
                            && Number.isFinite(invocation.deadlineMillis)
                            && invocation.deadlineMillis > 0)
                            facts.push("deadline " + formatDuration(invocation.deadlineMillis));

                        title.title = facts.join(" · ");
                    }
                    else
                    {
                        // Its originating time was never captured, so no age is
                        // invented in its place.
                        age.textContent = "outstanding since: not captured";
                        title.title = invocation.id + " · its originating time was never captured";
                    }

                    const row = document.createElement("div");
                    row.className = "row";

                    // The kill control terminates the execution behind this one
                    // invocation through the responsible execution subsystem. The
                    // engine's own report is what is shown; termination is never
                    // asserted where the engine reported otherwise.
                    const kill = document.createElement("button");
                    kill.textContent = "kill";
                    kill.dataset.action = "kill";
                    kill.dataset.invocationId = invocation.id;
                    kill.title = "Terminate the execution behind this invocation";
                    row.appendChild(kill);

                    item.appendChild(title);
                    item.appendChild(age);
                    item.appendChild(row);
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

                const bulkRow = document.createElement("div");
                bulkRow.className = "row";
                const deleteAll = document.createElement("button");
                deleteAll.textContent = "delete all pending";
                deleteAll.dataset.action = "delete-all";
                bulkRow.appendChild(deleteAll);
                pendingContainer.appendChild(bulkRow);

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