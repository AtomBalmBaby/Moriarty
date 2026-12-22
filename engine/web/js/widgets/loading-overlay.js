//
// loading-overlay.js — the reusable loading presentation for widgets awaiting
// initial data (Mission 12).
//
// The overlay is confined to the widget that owns it: it renders inside the
// widget's own panel body, so the rest of the dashboard stays responsive and
// the widget's dragging and resizing are unaffected. It distinguishes the
// states a widget can be in — loading, empty, unavailable and failed — and it
// never conceals a failed or unsettled protocol request.
//
// Progress is stated from actually reported information only. Where the engine
// reports a total, the overlay presents the actual received count against it
// with a determinate bar and percentage. Where no total is reported, it
// presents indeterminate progress rather than inventing a percentage.
//
// The overlay is a presentation mechanism, not a state authority: the owning
// widget remains the authority for what is presented, and the committed
// information is never altered by it.
//

const LOADING_STATE_IDLE = "idle";
const LOADING_STATE_LOADING = "loading";
const LOADING_STATE_EMPTY = "empty";
const LOADING_STATE_UNAVAILABLE = "unavailable";
const LOADING_STATE_FAILED = "failed";

const OVERLAY_BAR_CELLS = 24;

function initLoadingOverlay(container)
{
    let element = null;
    let state = LOADING_STATE_IDLE;
    let label = "";
    let received = 0;
    // The engine-reported total. Null means the engine reported none: the
    // presentation is then indeterminate and no percentage is invented.
    let total = null;
    let failure = "";

    function ensure()
    {
        if (element !== null)
            return;

        element = document.createElement("div");
        element.className = "loading-overlay";
        container.appendChild(element);
    }

    function bar(fraction)
    {
        const bounded = Math.min(1, Math.max(0, fraction));
        const filled = Math.round(bounded * OVERLAY_BAR_CELLS);

        return "█".repeat(filled) + "░".repeat(OVERLAY_BAR_CELLS - filled);
    }

    function render()
    {
        ensure();

        const indeterminate = state === LOADING_STATE_LOADING && total === null;

        element.className = "loading-overlay state-" + state +
            (indeterminate ? " indeterminate" : "");

        if (state === LOADING_STATE_IDLE)
        {
            element.textContent = "";
            return;
        }

        const lines = [];

        if (state === LOADING_STATE_LOADING)
        {
            lines.push(label !== "" ? label + "…" : "Loading…");

            if (total !== null)
            {
                const fraction = total > 0 ? Math.min(1, received / total) : 1;

                lines.push(bar(fraction) + "  " + Math.round(fraction * 100) + "%"
                    + "  " + received.toLocaleString("en-US") + " of " + total.toLocaleString("en-US")
                    + " records");
            }
            else
            {
                // Indeterminate: the received count is actual information; the
                // total is reported as unreported rather than invented.
                lines.push("Loading… " + received.toLocaleString("en-US") + " records — total not reported");
            }
        }
        else if (state === LOADING_STATE_EMPTY)
        {
            lines.push(label !== "" ? label + " is empty." : "Nothing is committed yet.");
        }
        else if (state === LOADING_STATE_UNAVAILABLE)
        {
            lines.push(failure !== "" ? failure : "The information is unavailable.");
        }
        else if (state === LOADING_STATE_FAILED)
        {
            lines.push("Loading failed: " + (failure !== "" ? failure : "the request did not settle."));
        }

        element.textContent = lines.join("\n");
    }

    return {
        // Begin a retrieval presentation. The reported total may be null when
        // the engine has not reported one; progress is then indeterminate.
        begin(labelText, reportedTotal)
        {
            state = LOADING_STATE_LOADING;
            label = labelText;
            received = 0;
            total = typeof reportedTotal === "number" && Number.isFinite(reportedTotal) && reportedTotal >= 0
                ? reportedTotal
                : null;
            failure = "";
            render();
        },

        // Advance the presentation with actually received information.
        progress(receivedCount, reportedTotal)
        {
            received = receivedCount;

            if (typeof reportedTotal === "number" && Number.isFinite(reportedTotal) && reportedTotal >= 0)
                total = reportedTotal;

            render();
        },

        // The retrieval settled. An empty result is presented as emptiness,
        // never as a failure and never as invented information.
        complete(isEmpty)
        {
            state = isEmpty ? LOADING_STATE_EMPTY : LOADING_STATE_IDLE;
            render();
        },

        // The retrieval failed. The failure is presented explicitly; it is never
        // concealed and the widget is never left loading indefinitely.
        fail(message)
        {
            state = LOADING_STATE_FAILED;
            failure = message;
            render();
        },

        unavailable(message)
        {
            state = LOADING_STATE_UNAVAILABLE;
            failure = message;
            render();
        },

        clear()
        {
            state = LOADING_STATE_IDLE;
            failure = "";
            render();
        },

        currentState()
        {
            return state;
        }
    };
}