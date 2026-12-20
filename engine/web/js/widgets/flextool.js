//
// flextool.js — the FlexTool widget host.
//
// FlexTool is a canvas widget that hosts interchangeable information-presentation
// widgets selected according to the type of information being inspected. It is a
// presentation component, not an information authority: WAS remains the
// authoritative historical source, and the selected record is interface state.
//
// FlexTool is an independent persistent frontend state machine. Its lifecycle is
// expressed by its state alone — IDLE when nothing is presented, PRESENTING when
// one committed record is — and it resolves, mounts, updates and retires hosted
// widget instances through the common content-widget interface.
//
// It contains no tool-specific execution or presentation logic. Which widget
// presents a record is decided by the content-widget registry; adding a
// specialized widget is registration, and never a change to this host.
//

const FLEXTOOL_STATE_IDLE = "IDLE";
const FLEXTOOL_STATE_PRESENTING = "PRESENTING";

function initFlexTool(app)
{
    const container = document.getElementById("flextool-body");

    // The universal presentation covers every record no specialized widget
    // claims, so every record kind has a functioning representation.
    FlexToolContentRegistry.registerFallback(ContentDefaultWidgetSpecification);

    let labelElement = null;
    let noteElement = null;
    let hostElement = null;

    let state = FLEXTOOL_STATE_IDLE;
    // Interface state only: which session the selection was made in, and the
    // stable identity of the selected record. It is never a history store.
    let selection = null;
    let instance = null;
    let mountedWidgetId = "";
    let mountedIdentity = "";

    function mount()
    {
        container.replaceChildren();

        labelElement = document.createElement("div");
        labelElement.className = "flextool-widget-label";
        container.appendChild(labelElement);

        noteElement = document.createElement("div");
        noteElement.className = "hint";
        container.appendChild(noteElement);

        // The hosted instance owns this container, so the host structure stays
        // stable across presentations and unrelated updates.
        hostElement = document.createElement("div");
        hostElement.className = "flextool-host";
        container.appendChild(hostElement);

        settleIdle("Select a history entry in WAS — Conversation History to display its contents.");
    }

    function retireInstance()
    {
        // Retirement is the instance's own cleanup: it releases its nodes and
        // leaves nothing of the retired presentation behind.
        if (instance !== null)
            instance.dispose();

        instance = null;
        mountedWidgetId = "";
        mountedIdentity = "";
    }

    function settleIdle(reason)
    {
        retireInstance();
        state = FLEXTOOL_STATE_IDLE;
        labelElement.textContent = "";
        noteElement.className = "hint";
        noteElement.textContent = reason;
    }

    function findSelectedRecord(recordKey)
    {
        const history = Array.isArray(app.state.history) ? app.state.history : [];

        for (const record of history)
            if (FlexToolContentRegistry.recordIdentity(record) === recordKey)
                return record;

        return null;
    }

    function refresh()
    {
        if (hostElement === null)
            return;

        const selected = selection;

        // No selection: nothing is presented.
        if (selected === null)
        {
            settleIdle("Select a history entry in WAS — Conversation History to display its contents.");
            return;
        }

        // A selection belongs to the session it was made in. A different session
        // is different committed information, so the selection is resolved
        // rather than carried across sessions.
        if (selected.sessionId !== app.state.selectedSession)
        {
            selection = null;
            settleIdle("The selected session changed; no record is selected.");
            return;
        }

        const record = findSelectedRecord(selected.recordKey);

        // A record that is no longer part of the selected session's committed
        // history cannot be presented; absence stays absence. The operator's pin
        // is not silently erased by a transient absence, so the choice returns
        // with the record when the record returns.
        if (record === null)
        {
            settleIdle("The selected record is no longer part of this session's committed history.");
            return;
        }

        const resolution = FlexToolContentRegistry.resolve(record);

        if (resolution === null)
        {
            settleIdle("No content widget is registered for this record.");
            return;
        }

        // One independent instance per hosted widget. A different widget retires
        // the current instance and mounts the new one; the same widget keeps its
        // instance and is updated, so an unrelated refresh never recreates it.
        if (instance === null || mountedWidgetId !== resolution.specification.id)
        {
            retireInstance();
            instance = resolution.specification.create();
            instance.mount(hostElement);
            mountedWidgetId = resolution.specification.id;
        }

        const identity = FlexToolContentRegistry.resolutionIdentity(record);
        instance.update(record);

        state = FLEXTOOL_STATE_PRESENTING;
        mountedIdentity = identity;
        noteElement.textContent = "";
        labelElement.textContent = resolution.specification.title +
            (identity !== "" ? "  ·  " + identity : "") +
            (record.seq !== undefined && record.seq !== null ? "  ·  #" + record.seq : "");
    }

    // Pinned selection: clicking a history entry selects its stable identity.
    function select(recordKey)
    {
        if (recordKey === "")
            return;

        selection = { sessionId: app.state.selectedSession, recordKey };
        app.requestRender("flextool");
    }

    function clearSelection()
    {
        selection = null;
        app.requestRender("flextool");
    }

    // The key of the currently presented record, or "" when the selection does
    // not belong to the currently selected session. Readers of this never see a
    // selection carried across sessions.
    function selectedRecordKey()
    {
        if (selection === null || selection.sessionId !== app.state.selectedSession)
            return "";

        return selection.recordKey;
    }

    function selectedSessionId()
    {
        return selection === null ? "" : selection.sessionId;
    }

    function currentState()
    {
        return state;
    }

    function contentWidgetId()
    {
        return mountedWidgetId;
    }

    function selectedIdentity()
    {
        return mountedIdentity;
    }

    // A named result, because a `return` followed by a brace on the next line
    // would be read as an empty return by automatic semicolon insertion.
    const widget =
    {
        mount,
        refresh,
        select,
        clearSelection,
        selectedRecordKey,
        selectedSessionId,
        currentState,
        contentWidgetId,
        selectedIdentity
    };

    return widget;
}