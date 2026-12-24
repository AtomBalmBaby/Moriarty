//
// todo.js — persistent session TODO capability exposure.
//
// TODOs are session-scoped durable records committed through the existing
// session capability contract. They survive browser refresh and disconnection
// because SQLite is the authoritative store. Secondary to the agent itself.
//
// Presentation (Mission 14 follow-up):
//
// - the entry box is pinned at the top of the panel; the list scrolls below it;
// - the add control is a "+" icon and the refresh control a circular refresh
//   icon;
// - each list item defaults to collapsed: its title and controls stay visible
//   and an expand button reveals the full details (status, details text and
//   the recorded timestamps);
// - each unfinished item carries a button that marks it complete through the
//   existing session.todo.update contract;
// - the eye icon in the TODO titlebar hides and reveals completed TODOs. The
//   reveal state and the expanded items are interface state only: no TODO is
//   altered by presenting or hiding one.
// - the titlebar carries a completion counter reading "completed/total" for the
//   selected session's TODOs (Mission 19). It counts from the committed list,
//   so completed items stay accounted for while hidden, and it refreshes
//   through the existing session.todos notification path.
//

function initTodo(app)
{
    const body = document.getElementById("todo-body");

    let error = "";
    let titleInput = null;
    let listContainer = null;
    let errorContainer = null;
    let eyeButton = null;
    let counterElement = null;

    // Interface state only, never authoritative: which items are expanded and
    // whether completed TODOs are revealed. Both survive renders; neither is
    // persisted beyond the page and neither alters a committed TODO.
    const expandedIds = new Set();
    let completedRevealed = false;

    // A TODO is settled when the engine reports a settled status. The
    // vocabulary is the engine's own: "completed" (and the legacy "done").
    function isSettled(todo)
    {
        return todo.status === "completed" || todo.status === "done";
    }

    async function load()
    {
        if (app.state.selectedSession === "")
            return;

        try
        {
            const result = await app.invoke("session.todo.list", { sessionId: app.state.selectedSession });
            app.state.todos = result.content.todos || [];
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("todo");
    }

    async function addTodo()
    {
        if (app.state.selectedSession === "")
        {
            error = "select a session first";
            app.requestRender("todo");
            return;
        }

        const title = titleInput.value.trim();

        if (title === "")
        {
            error = "a TODO title is required";
            app.requestRender("todo");
            return;
        }

        try
        {
            await app.invoke("session.todo.add", {
                sessionId: app.state.selectedSession,
                title,
                todoId: "todo-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8)
            });

            titleInput.value = "";
            error = "";

            await load();
        }
        catch (invocationError)
        {
            error = invocationError.message;
            app.requestRender("todo");
        }
    }

    async function updateStatus(todoId, status)
    {
        try
        {
            await app.invoke("session.todo.update", {
                sessionId: app.state.selectedSession,
                todoId,
                status
            });

            error = "";
            await load();
        }
        catch (invocationError)
        {
            error = invocationError.message;
            app.requestRender("todo");
        }
    }

    // The eye icon's own state: the revealed state and the stated title. The
    // icon is in the panel's titlebar; where the titlebar cannot be found the
    // control stays at the top of the body, so the widget never fails to
    // present it.
    function mountEye()
    {
        eyeButton = document.createElement("button");
        eyeButton.className = "todo-eye";
        eyeButton.type = "button";

        const panel = document.getElementById("panel-todo");
        const titlebar = panel !== null && typeof panel.querySelector === "function"
            ? panel.querySelector(".panel-title")
            : null;

        if (titlebar !== null)
            titlebar.appendChild(eyeButton);
        else
            body.insertBefore(eyeButton, body.firstChild);

        eyeButton.addEventListener("click", () =>
        {
            completedRevealed = !completedRevealed;
            app.requestRender("todo");
        });

        applyEyeState();
    }

    function applyEyeState()
    {
        if (eyeButton === null)
            return;

        // The reported state is stated truthfully: the icon and its title say
        // whether completed TODOs are currently revealed or hidden.
        eyeButton.textContent = completedRevealed ? "🙈" : "👁";
        eyeButton.title = completedRevealed
            ? "Hide completed TODOs"
            : "Reveal completed TODOs";
        eyeButton.classList.toggle("revealed", completedRevealed);
    }

    // The completion counter: "completed/total" for the selected session, in
    // the panel titlebar beside the eye icon. It counts from the committed list
    // held in app.state.todos, so hidden completed TODOs stay accounted for.
    function mountCounter()
    {
        counterElement = document.createElement("span");
        counterElement.className = "todo-progress";
        counterElement.dataset.control = "todo-progress";

        const panel = document.getElementById("panel-todo");
        const titlebar = panel !== null && typeof panel.querySelector === "function"
            ? panel.querySelector(".panel-title")
            : null;

        if (titlebar !== null)
            titlebar.appendChild(counterElement);
        else
            body.appendChild(counterElement);
    }

    function applyCounter()
    {
        if (counterElement === null)
            return;

        const todos = app.state.todos;
        const completed = todos.filter(isSettled).length;

        counterElement.textContent = `${completed}/${todos.length}`;
        counterElement.title = `${completed}/${todos.length} TODOs completed`;
    }

    function mount()
    {
        // The pinned entry box: the title input with the "+" add icon beside
        // it, pinned at the top of the panel while the list scrolls below it.
        const entryBox = document.createElement("div");
        entryBox.className = "todo-entry";

        titleInput = document.createElement("input");
        titleInput.type = "text";
        titleInput.placeholder = "TODO title";
        entryBox.appendChild(titleInput);

        const addButton = document.createElement("button");
        addButton.className = "todo-add";
        addButton.type = "button";
        addButton.textContent = "+";
        addButton.title = "Add TODO";
        addButton.addEventListener("click", addTodo);
        entryBox.appendChild(addButton);

        // The circular refresh icon.
        const refreshButton = document.createElement("button");
        refreshButton.className = "todo-refresh";
        refreshButton.type = "button";
        refreshButton.textContent = "⟳";
        refreshButton.title = "Refresh the TODO list";
        refreshButton.addEventListener("click", load);
        entryBox.appendChild(refreshButton);

        body.appendChild(entryBox);

        mountEye();
        mountCounter();

        listContainer = document.createElement("div");
        listContainer.className = "todo-list";
        body.appendChild(listContainer);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);

        // Each item's own controls carry their own listeners: expansion and
        // completion act on the item they belong to, never on another item, and
        // no delegated interpretation of the click target is needed.
    }

    function refresh()
    {
        applyEyeState();
        applyCounter();

        listContainer.textContent = "";

        if (app.state.selectedSession === "")
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = "No session is selected.";
            listContainer.appendChild(hint);
        }

        for (const todo of app.state.todos)
        {
            // The eye choice hides settled TODOs while it is off. A hidden TODO
            // is not deleted and its committed record is untouched.
            if (!completedRevealed && isSettled(todo))
                continue;

            const item = document.createElement("div");
            item.className = "todo-item";

            if (isSettled(todo))
                item.classList.add("done");

            const expanded = expandedIds.has(todo.id);

            if (expanded)
                item.classList.add("expanded");

            // The collapsed row: the title and the item's own controls, always
            // visible regardless of the expansion state.
            const row = document.createElement("div");
            row.className = "todo-row";

            const title = document.createElement("div");
            title.className = "todo-title";
            title.textContent = todo.title;
            row.appendChild(title);

            const expandButton = document.createElement("button");
            expandButton.className = "todo-expand";
            expandButton.type = "button";
            expandButton.textContent = expanded ? "▾" : "▸";
            expandButton.title = expanded ? "Collapse the details" : "Expand the details";
            expandButton.dataset.expand = todo.id;
            expandButton.addEventListener("click", () =>
            {
                if (expandedIds.has(todo.id))
                    expandedIds.delete(todo.id);
                else
                    expandedIds.add(todo.id);

                app.requestRender("todo");
            });
            row.appendChild(expandButton);

            if (!isSettled(todo))
            {
                const completeButton = document.createElement("button");
                completeButton.className = "todo-complete";
                completeButton.type = "button";
                completeButton.textContent = "✓";
                completeButton.title = "Mark this TODO complete";
                completeButton.dataset.complete = todo.id;
                completeButton.addEventListener("click", () =>
                {
                    updateStatus(todo.id, "completed");
                });
                row.appendChild(completeButton);
            }

            item.appendChild(row);

            // The full details, presented only while the item is expanded: the
            // reported status, the details text and the recorded timestamps,
            // exactly as the engine reported them. Absence stays absence.
            const details = document.createElement("div");
            details.className = "todo-details";

            const parts = [];

            if (typeof todo.status === "string" && todo.status !== "")
                parts.push(todo.status);

            if (typeof todo.details === "string" && todo.details !== "")
                parts.push(todo.details);

            if (typeof todo.createdAt === "string" && todo.createdAt !== "")
                parts.push("created " + todo.createdAt);

            if (typeof todo.updatedAt === "string" && todo.updatedAt !== "" && todo.updatedAt !== todo.createdAt)
                parts.push("updated " + todo.updatedAt);

            details.textContent = parts.join(" · ");
            details.style.display = expanded ? "block" : "none";
            item.appendChild(details);

            listContainer.appendChild(item);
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