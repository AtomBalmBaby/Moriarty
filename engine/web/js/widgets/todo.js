//
// todo.js — persistent session TODO capability exposure.
//
// TODOs are session-scoped durable records committed through the existing
// session capability contract. They survive browser refresh and disconnection
// because SQLite is the authoritative store. Secondary to the agent itself.
//

export function initTodo(app)
{
    const body = document.getElementById("todo-body");

    let error = "";
    let titleInput = null;
    let listContainer = null;
    let errorContainer = null;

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

    function mount()
    {
        titleInput = document.createElement("input");
        titleInput.type = "text";
        titleInput.placeholder = "TODO title";
        body.appendChild(titleInput);

        const row = document.createElement("div");
        row.className = "row";

        const addButton = document.createElement("button");
        addButton.className = "primary";
        addButton.textContent = "Add TODO";
        addButton.addEventListener("click", addTodo);

        const refreshButton = document.createElement("button");
        refreshButton.textContent = "Refresh";
        refreshButton.addEventListener("click", load);

        row.appendChild(addButton);
        row.appendChild(refreshButton);
        body.appendChild(row);

        listContainer = document.createElement("div");
        body.appendChild(listContainer);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);

        listContainer.addEventListener("click", (event) =>
        {
            const button = event.target.closest("button[data-status]");

            if (button === null)
                return;

            updateStatus(button.dataset.todoId, button.dataset.status);
        });
    }

    function refresh()
    {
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
            const item = document.createElement("div");
            item.className = "todo-item";

            if (todo.status === "done" || todo.status === "completed")
                item.classList.add("done");

            const title = document.createElement("div");
            title.className = "todo-title";
            title.textContent = todo.title;
            item.appendChild(title);

            const status = document.createElement("div");
            status.className = "todo-status";
            status.textContent = todo.status + (todo.details !== "" ? " · " + todo.details : "");
            item.appendChild(status);

            if (todo.status !== "done" && todo.status !== "completed")
            {
                const row = document.createElement("div");
                row.className = "row";

                const doneButton = document.createElement("button");
                doneButton.textContent = "Mark done";
                doneButton.dataset.status = "done";
                doneButton.dataset.todoId = todo.id;
                row.appendChild(doneButton);

                item.appendChild(row);
            }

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