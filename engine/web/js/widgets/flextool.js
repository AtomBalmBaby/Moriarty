//
// flextool.js — the FlexTool widget host.
//
// FlexTool is a canvas widget that hosts interchangeable information-presentation
// widgets. It is a presentation component, not an information authority: WAS
// remains the authoritative historical source, and the selected record is
// interface state.
//
// Presentation itself is the shared content host, so FlexTool and NOW use the
// same registry and the same hosting interface, and one widget implementation
// presents committed and evolving information alike. What remains FlexTool's own
// is its responsibility: the operator's pinned selection of historical
// information. It contains no tool-specific execution or presentation logic.
//

function initFlexTool(app)
{
    // Interface state only: which session the selection was made in, and the
    // stable identity of the selected record. It is never a history store.
    let selection = null;
    let idleReason = "Select a history entry in WAS — Conversation History to display its contents.";

    function findSelectedRecord(recordKey)
    {
        const history = Array.isArray(app.state.history) ? app.state.history : [];

        for (const record of history)
            if (FlexToolContentRegistry.recordIdentity(record) === recordKey)
                return record;

        return null;
    }

    // FlexTool's responsibility: the operator-selected committed record.
    function subject()
    {
        if (selection === null)
        {
            idleReason = "Select a history entry in WAS — Conversation History to display its contents.";
            return null;
        }

        // A selection belongs to the session it was made in. A different session
        // is different committed information, so the selection is resolved
        // rather than carried across sessions.
        if (selection.sessionId !== app.state.selectedSession)
        {
            selection = null;
            idleReason = "The selected session changed; no record is selected.";
            return null;
        }

        const record = findSelectedRecord(selection.recordKey);

        // A record that is no longer part of the selected session's committed
        // history cannot be presented; absence stays absence. The operator's pin
        // is not silently erased by a transient absence, so the choice returns
        // with the record when the record returns.
        if (record === null)
        {
            idleReason = "The selected record is no longer part of this session's committed history.";
            return null;
        }

        idleReason = "";

        return subjectFromRecord(record);
    }

    const host = initContentHost({ bodyId: "flextool-body", subject, idleNote: () => idleReason });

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

    // The key of the pinned record, or "" when the selection does not belong to
    // the currently selected session. Readers of this never see a selection
    // carried across sessions.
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

    const widget =
    {
        mount: host.mount,
        refresh: host.refresh,
        select,
        clearSelection,
        selectedRecordKey,
        selectedSessionId,
        currentState: host.currentState,
        contentWidgetId: host.contentWidgetId,
        presentedKey: host.presentedKey
    };

    return widget;
}