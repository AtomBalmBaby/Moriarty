//
// current_activity.js — NOW evolving activity only.
//
// This widget reads session.now snapshots only. It never merges committed WAS
// history and retires activity only when authoritative NOW retires it.
//
// Presentation is the shared content host, so NOW and FlexTool use the same
// registry and the same hosting interface, and one widget implementation presents
// evolving and committed information alike. What remains NOW's own is its
// responsibility: selecting the current activity it presents.
//

function initCurrentActivity(app)
{
    let snapshot = null;
    let error = "";
    let idleReason = "No unsettled activity.";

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

    // NOW's responsibility: which current activity is presented. The panel
    // follows the request still in progress; when every tracked request has
    // settled, the last one is the current activity.
    function subject()
    {
        if (error !== "")
        {
            idleReason = error;
            return null;
        }

        const requests = snapshot && Array.isArray(snapshot.requests) ? snapshot.requests : [];

        if (requests.length === 0)
        {
            idleReason = "No unsettled activity.";
            return null;
        }

        const unsettled = requests.filter((request) => request.terminal !== true);
        const selected = unsettled.length > 0 ? unsettled[unsettled.length - 1] : requests[requests.length - 1];

        idleReason = "";

        return subjectFromActivity(selected, requests.length);
    }

    const host = initContentHost({
        bodyId: "current-activity-body",
        subject,
        idleNote: () => idleReason
    });

    const widget =
    {
        mount: host.mount,
        refresh: host.refresh,
        loadNow,
        currentState: host.currentState,
        contentWidgetId: host.contentWidgetId,
        presentedKey: host.presentedKey
    };

    return widget;
}