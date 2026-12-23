//
// composer.js — multiline composition and submission to the actual native
// agentic loop.
//
// The message is submitted through the existing agent.submit contract; the
// native AgentLoop observes it in the authoritative records and arranges its
// delivery. Nothing is simulated here and no second submission path exists.
//

function initComposer(app)
{
    const body = document.getElementById("composer-body");

    let error = "";
    let submissionStatus = "";
    let textarea = null;
    let errorContainer = null;
    let hintContainer = null;

    // The label the composer states for the chosen session: its title as the
    // engine reports it, falling back to its identity only when the session
    // carries no title. The composer never states the raw session identity
    // beside the word "session".
    function submittedSessionLabel()
    {
        const sessions = Array.isArray(app.state.sessions) ? app.state.sessions : [];

        for (const session of sessions)
            if (session.id === app.state.selectedSession &&
                typeof session.title === "string" && session.title !== "")
                return session.title;

        return app.state.selectedSession;
    }

    async function submit()
    {
        if (app.state.selectedSession === "")
        {
            error = "select or create a session before submitting a mission";
            app.requestRender("composer");
            return;
        }

        const content = textarea.value.trim();

        if (content === "")
        {
            error = "the message is empty";
            app.requestRender("composer");
            return;
        }

        try
        {
            submissionStatus = "Submitting to " + submittedSessionLabel() + "…";
            app.requestRender("composer");
            await app.invoke("session.agent.submit", {
                sessionId: app.state.selectedSession,
                content,
                provider: app.state.selectedProvider,
                model: app.state.selectedModel
            });

            textarea.value = "";
            error = "";

            // The submission acknowledgement is independent of history retrieval
            // and rendering: it is presented immediately. The committed record
            // is presented through the notification-driven incremental
            // retrieval, which is never awaited here.
            submissionStatus = "Instruction accepted by " + submittedSessionLabel() + ".";
            app.requestRender("composer");

            app.widgets.conversation.fetchIncremental().catch(() => {});
            app.widgets.agent.refreshStatus().catch(() => {});
        }
        catch (invocationError)
        {
            submissionStatus = "";
            error = "Submission failed: " + invocationError.message;
        }

        app.requestRender("composer");
    }

    function mount()
    {
        textarea = document.createElement("textarea");
        textarea.placeholder = "Compose the mission or intervention. Ctrl+Enter submits.";

        textarea.addEventListener("keydown", (event) =>
        {
            // Ctrl+Enter (or Cmd+Enter) submits; plain Enter inserts a newline.
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter")
            {
                event.preventDefault();
                submit();
            }
        });

        body.appendChild(textarea);

        const row = document.createElement("div");
        row.className = "row";

        const submitButton = document.createElement("button");
        submitButton.className = "primary";
        submitButton.textContent = "Submit";
        submitButton.addEventListener("click", submit);

        row.appendChild(submitButton);
        body.appendChild(row);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);

        hintContainer = document.createElement("div");
        hintContainer.className = "hint";
        body.appendChild(hintContainer);
    }

    function refresh()
    {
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

        if (app.state.selectedSession === "")
            hintContainer.textContent = "No session is selected.";
        else
            hintContainer.textContent = submissionStatus !== ""
                ? submissionStatus
                : "Ready to submit to " + submittedSessionLabel() + ".";
    }

    return { mount, refresh };
}