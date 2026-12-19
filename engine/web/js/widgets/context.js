//
// context.js — existing context-management capability exposure.
//
// Active and candidate projections, reconstruction, promotion and the economic
// evaluation are existing engine operations issued through the universal
// contract. This widget is secondary to making the agent usable; it never
// delays verification of the basic autonomous cycle.
//

export function initContext(app)
{
    const body = document.getElementById("context-body");

    let error = "";
    let contentContainer = null;
    let errorContainer = null;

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

        const buttons =
        [
            { text: "Rebuild context", operation: "session.rebuild" },
            { text: "Promote candidate", operation: "session.promote" },
            { text: "Evaluate optimization", operation: "session.optimize" }
        ];

        for (const button of buttons)
        {
            const element = document.createElement("button");
            element.textContent = button.text;
            element.addEventListener("click", () => command(button.operation));
            controls.appendChild(element);
        }

        body.appendChild(controls);

        contentContainer = document.createElement("div");
        body.appendChild(contentContainer);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);
    }

    function summary(summaryValue, label)
    {
        const heading = document.createElement("div");
        heading.className = "hint";
        heading.textContent = label;
        contentContainer.appendChild(heading);

        if (summaryValue === null || summaryValue === undefined)
        {
            const line = document.createElement("div");
            line.className = "hint";
            line.textContent = "none";
            contentContainer.appendChild(line);
            return;
        }

        const line = document.createElement("div");
        line.className = "hint";
        line.textContent =
            "revision " + summaryValue.revision +
            " · kind " + summaryValue.kind +
            " · consumed ≈ " + summaryValue.consumedEstimatedTokens +
            (summaryValue.tokenEstimated === true ? " (estimated)" : " (measured)") +
            " · headroom " + summaryValue.remainingHeadroom +
            " · items " + summaryValue.itemCount;
        contentContainer.appendChild(line);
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
            summary(context.active, "Active projection:");
            summary(context.candidate, "Candidate projection:");

            const line = document.createElement("div");
            line.className = "hint";
            line.textContent =
                "promotions: " + (context.promotionCount ?? 0) +
                " · rebuilds: " + (context.rebuildCount ?? 0) +
                (context.candidateStale === true ? " · candidate stale" : "");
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