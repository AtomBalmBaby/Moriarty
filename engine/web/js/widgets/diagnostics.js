//
// diagnostics.js — a live view of the engine's registered state machines.
//
// The subscription uses the protocol's own diagnostic service surface: an
// ordinary invocation settled by a stream. Each published record carries
// instance identity, implementation, current state and state elapsed time —
// the established record contract, unchanged. Nothing is invented here.
//
// Mission 11.8 completion: connected participants, their registered namespaces and
// their workspace associations are exposed from the record's participants section.
// Absence states absence; nothing is invented here.
//
// Elapsed time rendered as whole clock units. The engine publishes elapsed
// milliseconds and that reported value is unchanged; only the display is
// converted. The millisecond fraction is dropped rather than rounded into a
// second, and hours and minutes are hidden while they are zero.
function formatElapsed(milliseconds)
{
    const total = Math.max(0, Math.trunc(Number(milliseconds) || 0));
    const totalSeconds = Math.trunc(total / 1000);

    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const pair = (value) => String(value).padStart(2, "0");

    if (hours > 0)
        return pair(hours) + ":" + pair(minutes) + ":" + pair(seconds);

    if (minutes > 0)
        return pair(minutes) + ":" + pair(seconds);

    return String(seconds);
}

function initDiagnostics(app)
{
    const body = document.getElementById("diagnostics-body");

    let subscribed = false;
    let error = "";
    let contentContainer = null;
    // The instant the last published diagnostic record was received, so the
    // displayed elapsed time advances client-side between publications without
    // any repeated engine request.
    let recordReceivedAt = Date.now();

    async function subscribe()
    {
        if (subscribed)
            return;

        try
        {
            await app.invoke("diagnostics.subscribe");
            subscribed = true;
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("diagnostics");
    }

    function mount()
    {
        // Diagnostic records arrive as stream information on the ordinary stream
        // contract; the subscriber renders what is published, nothing else.
        app.client.onStream((message) =>
        {
            if (message.topic !== "diagnostics")
                return;

            app.state.diagnostics = message.content;
            recordReceivedAt = Date.now();
            app.requestRender("diagnostics");
        });

        contentContainer = document.createElement("div");
        body.appendChild(contentContainer);
    }

    function refresh()
    {
        contentContainer.textContent = "";

        const record = app.state.diagnostics;

        if (record === null || record === undefined)
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = subscribed
                ? "Waiting for the next diagnostic record…"
                : "Diagnostics are not subscribed yet.";
            contentContainer.appendChild(hint);

            if (error !== "")
            {
                const errorElement = document.createElement("div");
                errorElement.className = "error-text";
                errorElement.textContent = error;
                contentContainer.appendChild(errorElement);
            }

            return;
        }

        const counts = document.createElement("div");
        counts.className = "hint";
        counts.textContent =
            "registered: " + record.counts.registered +
            " · active: " + record.counts.active +
            " · retired: " + record.counts.retired +
            " · seq: " + record.sequence;
        contentContainer.appendChild(counts);

        // The engine's effective storage and configuration locations, when the
        // startup established them (Mission 11.7, §6). Absence states absence;
        // nothing is invented here.
        const engine = record.engine || {};

        if (typeof engine.storageRoot === "string" && engine.storageRoot !== "")
        {
            const locations = document.createElement("div");
            locations.className = "hint";
            locations.textContent = "storage root: " + engine.storageRoot +
                (typeof engine.configurationPath === "string" && engine.configurationPath !== ""
                    ? " · config: " + engine.configurationPath
                    : "");
            contentContainer.appendChild(locations);
        }

        // Connected participants with their registered namespaces and workspace
        // associations (Mission 11.8 completion). A participant without a declared
        // workspace is engine-wide; a participant without a project association
        // states none; empty namespaces state none. Nothing is invented.
        const participants = record.participants || [];
        if (participants.length > 0)
        {
            const heading = document.createElement("div");
            heading.className = "hint";
            heading.textContent = "Connected participants:";
            contentContainer.appendChild(heading);

            for (const participant of participants)
            {
                const entry = document.createElement("div");
                entry.className = "hint";

                const namespaces = Array.isArray(participant.namespaces) ? participant.namespaces : [];
                const operations = Array.isArray(participant.operations) ? participant.operations : [];

                entry.textContent =
                    String(participant.participant) +
                    " [" + String(participant.type ?? "") + "] " +
                    (typeof participant.workspaceRoot === "string" && participant.workspaceRoot !== ""
                        ? "workspace: " + participant.workspaceRoot
                        : "engine-wide") +
                    (typeof participant.projectId === "string" && participant.projectId !== ""
                        ? " · project: " + participant.projectId
                        : "") +
                    " · " + String(participant.scopeState ?? "") +
                    " · " + String(participant.connectionState ?? "") +
                    " · namespaces: " + (namespaces.length > 0 ? namespaces.join(", ") : "(none)") +
                    " · operations: " + String(operations.length);

                contentContainer.appendChild(entry);
            }
        }

        // Invocation activity (Mission 12 §6): the originating participant, the
        // capability namespace and operation, the invocation frequency, the
        // operation lifecycle and the outstanding protocol requests, published
        // through the existing diagnostic record contract. Absence states
        // absence; nothing is invented.
        const invocations = record.invocations || [];

        if (invocations.length > 0)
        {
            const heading = document.createElement("div");
            heading.className = "hint";
            heading.textContent = "Invocation activity:";
            contentContainer.appendChild(heading);

            for (const invocation of invocations)
            {
                const entry = document.createElement("div");
                entry.className = "hint";

                entry.textContent =
                    String(invocation.participant) + " · " + String(invocation.operation) +
                    " · invoked: " + String(invocation.invokedCount ?? 0) +
                    " · outstanding: " + String(invocation.outstandingCount ?? 0) +
                    " · " + String(invocation.lastLifecycle ?? "");

                contentContainer.appendChild(entry);
            }
        }

        const table = document.createElement("table");

        const head = document.createElement("tr");
        for (const title of ["instance", "implementation", "state", "elapsed"])
        {
            const cell = document.createElement("th");
            cell.textContent = title;
            head.appendChild(cell);
        }
        table.appendChild(head);

        for (const instance of record.instances || [])
        {
            const row = document.createElement("tr");

            const idCell = document.createElement("td");
            idCell.textContent = String(instance.id);
            row.appendChild(idCell);

            const implementationCell = document.createElement("td");
            implementationCell.textContent = instance.implementation;
            row.appendChild(implementationCell);

            const stateCell = document.createElement("td");
            stateCell.textContent = instance.stateName + (instance.finished === true ? " (finished)" : "");
            row.appendChild(stateCell);

            const elapsedCell = document.createElement("td");
            // The elapsed time advances client-side from the reported value and
            // the actual publication instant: no repeated engine request is
            // required merely to advance a displayed clock.
            const elapsedMs = typeof instance.elapsedMs === "number" && Number.isFinite(instance.elapsedMs)
                ? instance.elapsedMs + Math.max(0, Date.now() - recordReceivedAt)
                : instance.elapsedMs;
            elapsedCell.textContent = formatElapsed(elapsedMs);
            row.appendChild(elapsedCell);

            table.appendChild(row);
        }

        contentContainer.appendChild(table);

        const transitions = record.transitions || [];
        if (transitions.length > 0)
        {
            const heading = document.createElement("div");
            heading.className = "hint";
            heading.textContent = "Observed transitions:";
            contentContainer.appendChild(heading);

            for (const transition of transitions)
            {
                const line = document.createElement("div");
                line.className = "hint";
                line.textContent = "#" + transition.id + " [" + transition.implementation + "] " +
                    (transition.from !== "" ? transition.from : "(admitted)") + " -> " +
                    (transition.to !== "" ? transition.to : "(retired)");
                contentContainer.appendChild(line);
            }
        }
    }

    return { mount, refresh, subscribe };
}