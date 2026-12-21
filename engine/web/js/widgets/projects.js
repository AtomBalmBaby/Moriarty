//
// projects.js — registered projects: view and register (Mission 11.7, §6).
//
// Projects are explicit, persistent engine-managed entities. The engine's
// project registry is the authority; the browser lists and registers through
// the existing projects capability contract over the existing protocol. No
// project is invented here, and the browser holds no project database of its
// own. Local storage holds only interface preferences, never project identity.
//

function initProjects(app)
{
    const body = document.getElementById("projects-body");

    let error = "";
    let workspaceInput = null;
    let nameInput = null;
    let listContainer = null;
    let errorContainer = null;

    async function load()
    {
        try
        {
            const result = await app.invoke("projects.list");
            app.state.projects = result.content.projects || [];
            error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        app.requestRender("projects");

        // The session creation form offers the registered projects.
        app.requestRender("sessions");
    }

    async function registerProject()
    {
        const workspace = workspaceInput.value.trim();

        if (workspace === "")
        {
            error = "a project registration requires a workspace path";
            app.requestRender("projects");
            return;
        }

        try
        {
            await app.invoke("projects.register", {
                workspace,
                name: nameInput.value.trim()
            });

            workspaceInput.value = "";
            nameInput.value = "";
            error = "";

            await load();
        }
        catch (invocationError)
        {
            error = invocationError.message;
            app.requestRender("projects");
        }
    }

    function mount()
    {
        workspaceInput = document.createElement("input");
        workspaceInput.type = "text";
        workspaceInput.placeholder = "Workspace path (e.g. /home/user/project)";
        body.appendChild(workspaceInput);

        nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.placeholder = "Project name (optional)";
        body.appendChild(nameInput);

        const row = document.createElement("div");
        row.className = "row";

        const registerButton = document.createElement("button");
        registerButton.className = "primary";
        registerButton.textContent = "Register project";
        registerButton.addEventListener("click", registerProject);

        const refreshButton = document.createElement("button");
        refreshButton.textContent = "Refresh list";
        refreshButton.addEventListener("click", load);

        row.appendChild(registerButton);
        row.appendChild(refreshButton);
        body.appendChild(row);

        listContainer = document.createElement("div");
        body.appendChild(listContainer);

        errorContainer = document.createElement("div");
        body.appendChild(errorContainer);
    }

    function refresh()
    {
        listContainer.textContent = "";

                for (const project of app.state.projects || [])
        {
            const item = document.createElement("div");
            item.className = "list-item";

            const title = document.createElement("div");
            title.className = "item-title";
            title.textContent = project.name !== "" ? project.name : project.id;
            item.appendChild(title);

            const workspace = document.createElement("div");
            workspace.className = "item-meta";
            workspace.textContent = project.workspaceRoot;
            item.appendChild(workspace);

            const identity = document.createElement("div");
            identity.className = "item-meta";
            identity.textContent = project.id;
            item.appendChild(identity);

            listContainer.appendChild(item);
        }

                if ((app.state.projects || []).length === 0)
        {
            const empty = document.createElement("div");
            empty.className = "item-meta";
            empty.textContent = "no registered projects";
            listContainer.appendChild(empty);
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