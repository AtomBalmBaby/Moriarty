//
// diagnostics.js — a live view of the engine's registered state machines.
//
// The subscription uses the protocol's own diagnostic service surface: an
// ordinary invocation settled by a stream. Each published record carries
// instance identity, implementation, current state and state elapsed time —
// the established record contract, unchanged. Nothing is invented here.
//

export function initDiagnostics(app)
{
    const body = document.getElementById("diagnostics-body");

    let subscribed = false;
    let error = "";
    let contentContainer = null;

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
            elapsedCell.textContent = instance.elapsedMs + " ms";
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