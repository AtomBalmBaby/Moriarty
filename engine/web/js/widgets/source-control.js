// source-control.js — read-only Git status for the selected session project.

function initSourceControl(app)
{
    const body = document.getElementById("source-control-body");
    let status = null;
    let loading = false;
    let error = "";

    async function load()
    {
        if (app.state.selectedSession === "")
        {
            status = null;
            error = "select a session";
            app.requestRender("source_control");
            return;
        }

        loading = true;
        app.requestRender("source_control");
        try
        {
                        const result = await app.invoke("git.status", { sessionId: app.state.selectedSession });
            status = result.content || null;
            error = "";
        }
        catch (invocationError)
        {
            status = null;
            error = invocationError.message;
        }
        loading = false;
        app.requestRender("source_control");
    }

    function mount()
    {
        const row = document.createElement("div");
        row.className = "row";
        const refresh = document.createElement("button");
        refresh.textContent = "Refresh";
        refresh.addEventListener("click", load);
        row.appendChild(refresh);
        body.appendChild(row);
        body.appendChild(document.createElement("div"));
    }

    function refresh()
    {
        const output = body.lastElementChild;
        output.textContent = "";
        if (loading)
        {
            output.textContent = "Loading Git status…";
            return;
        }
        if (error !== "")
        {
            output.className = "error-text";
            output.textContent = error;
            return;
        }
        output.className = "";
        if (status === null)
        {
            output.textContent = "No project associated with the selected session";
            return;
        }

        const head = document.createElement("div");
        head.className = "item-title";
        head.textContent = status.projectName + " · " + (status.detachedHead ? "detached HEAD" : status.branch);
        output.appendChild(head);

        const meta = document.createElement("div");
        meta.className = "item-meta";
        meta.textContent = "HEAD " + (status.head || "unknown") + " · " + status.changedCount + " changed file" + (status.changedCount === 1 ? "" : "s");
        output.appendChild(meta);

        function section(title, entries)
        {
            const heading = document.createElement("div");
            heading.className = "item-meta";
            heading.textContent = title;
            output.appendChild(heading);

            if (!entries || entries.length === 0)
            {
                const empty = document.createElement("div");
                empty.className = "item-meta";
                empty.textContent = "none";
                output.appendChild(empty);
                return;
            }

            for (const entry of entries)
            {
                const item = document.createElement("div");
                item.className = "list-item";
                // The entry's name: the reported filename with its directory when
                // reported, otherwise the path exactly as reported. Absence is
                // never presented as "undefined".
                const directory = typeof entry.directory === "string" && entry.directory !== ""
                    ? entry.directory + "/"
                    : "";
                const filename = typeof entry.filename === "string" && entry.filename !== ""
                    ? entry.filename
                    : entry.path;

                item.textContent = entry.status + " · " + directory + filename;
                item.title = entry.path;
                output.appendChild(item);
            }
        }

        if (status.changedCount === 0)
        {
            const clean = document.createElement("div");
            clean.className = "item-meta";
            clean.textContent = "Clean working tree";
            output.appendChild(clean);
        }
        section("Staged", status.staged);
        section("Unstaged", status.unstaged);
    }

    return { mount, refresh, load };
}
