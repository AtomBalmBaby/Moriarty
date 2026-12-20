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
            submissionStatus = "Submitting to session " + app.state.selectedSession + "…";
            app.requestRender("composer");
            await app.invoke("session.agent.submit", {
                sessionId: app.state.selectedSession,
                content,
                provider: app.state.selectedProvider,
                model: app.state.selectedModel
            });

            textarea.value = "";
            error = "";
            submissionStatus = "Instruction accepted by session " + app.state.selectedSession + ".";

            await app.widgets.conversation.loadHistory().catch(() => {});
            await app.widgets.agent.refreshStatus().catch(() => {});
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
                : "Ready to submit to session " + app.state.selectedSession + ".";
    }

    return { mount, refresh };
}