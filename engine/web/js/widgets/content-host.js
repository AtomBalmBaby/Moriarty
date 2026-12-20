//
// content-host.js — the shared content-widget host.
//
// One hosting implementation serves every content host. A host owns its widget
// instance and drives it through the common lifecycle interface; the renderer it
// mounts knows nothing about where it is hosted.
//
// Each host supplies its own subject, and selecting that subject is the host's
// own responsibility: NOW supplies the current activity it selects, FlexTool
// supplies the operator-selected committed record. The host resolves the subject
// through the shared registry, mounts the resolved widget, updates it, and
// retires it — it holds no tool-specific execution or presentation logic.
//
// The lifecycle is expressed by the state alone: IDLE when nothing is presented,
// PRESENTING when one subject is.
//

const CONTENT_HOST_STATE_IDLE = "IDLE";
const CONTENT_HOST_STATE_PRESENTING = "PRESENTING";

const NO_CONTENT_WIDGET_NOTE = "No content widget is registered for this information.";

function initContentHost(options)
{
    const container = document.getElementById(options.bodyId);

    let labelElement = null;
    let noteElement = null;
    let bodyElement = null;

    let state = CONTENT_HOST_STATE_IDLE;
    let instance = null;
    let mountedWidgetId = "";
    let presentedKey = "";

    function mount()
    {
        container.replaceChildren();

        labelElement = document.createElement("div");
        labelElement.className = "content-host-label";
        container.appendChild(labelElement);

        noteElement = document.createElement("div");
        noteElement.className = "hint";
        container.appendChild(noteElement);

        // The hosted instance owns this container, so the host structure stays
        // stable across presentations and unrelated updates.
        bodyElement = document.createElement("div");
        bodyElement.className = "content-host-body";
        container.appendChild(bodyElement);

        settleIdle(options.idleNote());
    }

    function retireInstance()
    {
        // Retirement is the instance's own cleanup: it releases its nodes and
        // leaves nothing of the retired presentation behind.
        if (instance !== null)
            instance.dispose();

        instance = null;
        mountedWidgetId = "";
        presentedKey = "";
    }

    function settleIdle(reason)
    {
        retireInstance();
        state = CONTENT_HOST_STATE_IDLE;
        labelElement.textContent = "";
        noteElement.className = "hint";
        noteElement.textContent = reason;
    }

    function refresh()
    {
        if (bodyElement === null)
            return;

        // The host's own responsibility decides what is presented.
        const subject = options.subject();

        if (subject === null)
        {
            settleIdle(options.idleNote());
            return;
        }

        const resolution = FlexToolContentRegistry.resolve(subject);

        if (resolution === null)
        {
            settleIdle(NO_CONTENT_WIDGET_NOTE);
            return;
        }

        // One independent instance per hosted widget. A different widget retires
        // the current instance and mounts the new one; the same widget keeps its
        // instance, so an unrelated refresh never recreates it.
        if (instance === null || mountedWidgetId !== resolution.specification.id)
        {
            retireInstance();
            instance = resolution.specification.create();
            instance.mount(bodyElement);
            mountedWidgetId = resolution.specification.id;
        }

        instance.update(subject);

        const identity = FlexToolContentRegistry.resolutionIdentity(subject);

        presentedKey = subject.key;
        state = CONTENT_HOST_STATE_PRESENTING;
        noteElement.textContent = "";
        labelElement.textContent = resolution.specification.title + (identity !== "" ? "  ·  " + identity : "");
    }

    function currentState()
    {
        return state;
    }

    function contentWidgetId()
    {
        return mountedWidgetId;
    }

    function hostPresentedKey()
    {
        return presentedKey;
    }

    // A named result, because a `return` followed by a brace on the next line
    // would read as an empty return.
    const host =
    {
        mount,
        refresh,
        currentState,
        contentWidgetId,
        presentedKey: hostPresentedKey
    };

    return host;
}