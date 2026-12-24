//
// todo_widget_test.mjs — focused regression coverage for the TODO widget
// presentation (Mission 14 follow-up).
//
// The checks drive the real widget script through the DOM shim: the pinned
// entry box with its "+" add icon and circular refresh icon, the eye icon in
// the panel titlebar hiding and revealing completed TODOs, items defaulting to
// collapsed with an expand button revealing the full details, the complete
// button on unfinished items marking them through session.todo.update, the
// collapsed default presentation, and committed TODO records never altered by
// presentation, expansion or hiding.
//
// Run with: npm run test:web
//

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom, Element } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");

function loadTodo(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "todo.js"), "utf8"), context,
        { filename: "todo.js" });

    vm.runInContext("globalThis.loaded = { initTodo };", context);

    return context.loaded;
}

// Let every pending microtask settle so an issued capability call completes.
async function settle()
{
    for (let pass = 0; pass < 40; ++pass)
        await new Promise((resolve) => setImmediate(resolve));
}

// The committed TODO records the harness presents.
const pendingTodo = {
    id: "todo-1", seq: 1, title: "Establish persistence", status: "pending",
    details: "Session records survive restart",
    createdAt: "2026-12-23T10:00:00Z", updatedAt: "2026-12-23T10:00:00Z"
};

const completedTodo = {
    id: "todo-2", seq: 2, title: "Verify context management", status: "completed",
    details: "",
    createdAt: "2026-12-23T11:00:00Z", updatedAt: "2026-12-23T12:00:00Z"
};

function createHarness(todos = [], options = {})
{
    const dom = createDom();
    const body = dom.panel("todo-body");

    // The panel carries its titlebar, so the eye icon lands there; a harness
    // without a titlebar exercises the body fallback.
    // The panel section the widget mounts into; the titlebar exists in the
    // real document, and the harness mirrors it so titlebar placement is
    // exercised. Without a panel the widget falls back to the body.
    const panel = options.withoutPanel === true ? null : dom.panel("panel-todo");

    let titlebar = null;

    if (panel !== null && options.withTitlebar !== false)
    {
        titlebar = new Element("h2");
        titlebar.className = "panel-title";
        panel.appendChild(titlebar);
    }

    const loaded = loadTodo(dom);
    const calls = [];
    const renders = [];

    const app = {
        state: { selectedSession: "session-a", todos: [...todos] },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
            if (name === "todo" && widget !== null)
                widget.refresh();
        },
        invoke: async (operation, args) =>
        {
            calls.push({ operation, args });

            if (operation === "session.todo.list")
                return { content: { todos: app.state.todos } };

            if (operation === "session.todo.update")
            {
                const todo = app.state.todos.find((candidate) => candidate.id === args.todoId);

                if (todo !== undefined)
                    todo.status = args.status;

                return { content: { todo } };
            }

            if (operation === "session.todo.add")
            {
                const added = {
                    id: args.todoId, seq: app.state.todos.length + 1, title: args.title,
                    status: "pending", details: "",
                    createdAt: "2026-12-23T13:00:00Z", updatedAt: "2026-12-23T13:00:00Z"
                };

                app.state.todos.push(added);
                return { content: { todo: added } };
            }

            throw new Error("unexpected operation: " + operation);
        }
    };

    let widget = null;
    widget = loaded.initTodo(app);
    app.widgets.todo = widget;
    widget.mount();
    widget.refresh();

    return { dom, loaded, app, calls, renders, body, panel, widget, titlebar };
}

function itemsFor(body)
{
    return body.querySelectorAll(".todo-item");
}

function itemFor(body, todoId)
{
    for (const item of itemsFor(body))
        if (item.querySelector(".todo-expand") !== null &&
            item.querySelector(".todo-expand").dataset.expand === todoId)
            return item;

    return null;
}

// ---------------------------------------------------------------------------

test("the entry box is pinned at the top with a + add icon and a circular refresh icon", () =>
{
    const { body } = createHarness();

    // The widget was mounted in the harness; the entry box is its first node.
    const entry = body.children[0];

    assert.ok(entry.classList.contains("todo-entry"), "the entry box is rendered first");
    assert.equal(entry.children[0].tagName, "input", "the entry box carries the title input");

    const addButton = entry.children[1];
    assert.equal(addButton.textContent, "+", "the add control is a + icon");
    assert.equal(addButton.title, "Add TODO");

    const refreshButton = entry.children[2];
    assert.equal(refreshButton.textContent, "⟳", "the refresh control is a circular refresh icon");
    assert.equal(refreshButton.title, "Refresh the TODO list");
});

test("the eye icon sits in the panel titlebar and hides completed TODOs by default", () =>
{
    const harness = createHarness([pendingTodo, completedTodo]);

    assert.ok(harness.titlebar !== null, "the harness carries a titlebar");

    const eye = harness.titlebar.querySelector(".todo-eye");

    assert.ok(eye !== null, "the eye icon is mounted in the panel titlebar");
    assert.equal(eye.textContent, "👁", "completed TODOs are hidden by default");
    assert.equal(eye.title, "Reveal completed TODOs");

    // Only the unfinished TODO is presented while the eye is closed.
    harness.widget.refresh();

    assert.equal(itemsFor(harness.body).length, 1, "the completed TODO is hidden");
    assert.equal(itemsFor(harness.body)[0].querySelector(".todo-title").textContent,
        "Establish persistence");

    // Toggling the eye reveals the completed TODO without altering it.
    eye.dispatch("click");
    harness.widget.refresh();

    assert.equal(eye.textContent, "🙈", "the revealed state is stated truthfully");
    assert.equal(eye.title, "Hide completed TODOs");
    assert.equal(itemsFor(harness.body).length, 2, "both TODOs are presented");

    const completedItem = itemsFor(harness.body).find((item) =>
        item.querySelector(".todo-title").textContent === "Verify context management");

    assert.ok(completedItem !== null);
    assert.ok(completedItem.classList.contains("done"), "the completed item keeps its settled marking");

    // The committed record is unchanged by hiding or revealing.
    assert.equal(harness.app.state.todos[1].status, "completed",
        "hiding a TODO never alters its committed record");
});

test("the eye icon falls back to the top of the body when no titlebar exists", () =>
{
    const harness = createHarness([pendingTodo], { withTitlebar: false });

    const eye = harness.body.querySelector(".todo-eye");

    assert.ok(eye !== null, "the eye control is still presented without a titlebar");
    assert.equal(harness.body.children[0], eye,
        "the eye sits at the top of the body when no titlebar exists");
});

test("items default to collapsed and expand reveals the full details", () =>
{
    const harness = createHarness([pendingTodo]);

    harness.widget.refresh();

    const item = itemsFor(harness.body)[0];

    // Collapsed by default: the title and controls are visible, the details
    // are hidden.
    assert.ok(!item.classList.contains("expanded"), "the item defaults to collapsed");
    assert.equal(item.querySelector(".todo-details").style.display, "none",
        "the details are hidden while collapsed");
    assert.equal(item.querySelector(".todo-expand").textContent, "▸",
        "the collapsed item offers expansion");

    // Expanding reveals the full details exactly as reported.
    item.querySelector(".todo-expand").dispatch("click");
    harness.widget.refresh();

    const expanded = itemsFor(harness.body)[0];

    assert.ok(expanded.classList.contains("expanded"), "the item is expanded");
    assert.equal(expanded.querySelector(".todo-details").style.display, "block");
    assert.equal(expanded.querySelector(".todo-details").textContent,
        "pending · Session records survive restart · created 2026-12-23T10:00:00Z",
        "the full details are presented exactly as reported");
    assert.equal(expanded.querySelector(".todo-expand").textContent, "▾",
        "the expanded item offers collapse");

    // Collapsing hides the details again; the committed record is untouched.
    expanded.querySelector(".todo-expand").dispatch("click");
    harness.widget.refresh();

    assert.equal(itemsFor(harness.body)[0].querySelector(".todo-details").style.display, "none",
        "collapsing hides the details");
    assert.equal(harness.app.state.todos[0], pendingTodo,
        "presentation and expansion never alter the committed TODO");
});

test("the complete button marks an unfinished TODO through session.todo.update", async () =>
{
    const harness = createHarness([pendingTodo]);

    harness.widget.refresh();

    const item = itemsFor(harness.body)[0];
    const completeButton = item.querySelector(".todo-complete");

    assert.ok(completeButton !== null, "an unfinished item carries the complete button");
    assert.equal(completeButton.textContent, "✓");
    assert.equal(completeButton.title, "Mark this TODO complete");

    completeButton.dispatch("click");
    await settle();

    // The update went through the existing contract with the engine's own
    // settled vocabulary.
    const update = harness.calls.find((call) => call.operation === "session.todo.update");

    assert.ok(update !== undefined, "session.todo.update was issued");
    assert.equal(update.args.todoId, "todo-1");
    assert.equal(update.args.status, "completed");

    // The committed record reports the settled status truthfully.
    assert.equal(harness.app.state.todos[0].status, "completed");

    // With the eye closed, the now-settled item is hidden: hiding it is the
    // presentation, and its committed record is untouched.
    assert.equal(itemsFor(harness.body).length, 0,
        "the settled item is hidden while the eye is closed");

    // Revealing it presents the settled item without a complete button and
    // with its settled marking.
    const eye = harness.titlebar.querySelector(".todo-eye");
    eye.dispatch("click");

    assert.equal(itemsFor(harness.body).length, 1, "revealing presents the settled item");
    assert.equal(itemsFor(harness.body)[0].querySelector(".todo-complete"), null,
        "a settled item carries no complete button");
    assert.ok(itemsFor(harness.body)[0].classList.contains("done"));
});

test("a settled item carries no complete button and is striked through", () =>
{
    const harness = createHarness([completedTodo]);

    // The eye is closed by default, so the settled item is hidden; revealing it
    // presents it without altering its committed record.
    const eye = harness.titlebar.querySelector(".todo-eye");
    eye.dispatch("click");

    harness.widget.refresh();

    const item = itemsFor(harness.body)[0];

    assert.ok(item.classList.contains("done"), "the settled item is marked done");
    assert.equal(item.querySelector(".todo-complete"), null,
        "a settled item carries no complete button");
    assert.equal(item.querySelector(".todo-title").textContent, "Verify context management");
});

test("the add control commits a new TODO through session.todo.add", async () =>
{
    const harness = createHarness([]);

    const entry = harness.body.children[0];
    const input = entry.children[0];
    const addButton = entry.children[1];

    input.value = "  A new TODO  ";
    addButton.dispatch("click");
    await settle();

    const add = harness.calls.find((call) => call.operation === "session.todo.add");

    assert.ok(add !== undefined, "session.todo.add was issued");
    assert.equal(add.args.title, "A new TODO", "the title is trimmed");
    assert.equal(harness.app.state.todos.length, 1);
    assert.equal(harness.app.state.todos[0].status, "pending",
        "a new TODO is pending as the engine reports");
    assert.equal(input.value, "", "the entry is cleared after the commit");
});

test("an empty title is refused and the list is never altered", async () =>
{
    const harness = createHarness([pendingTodo]);

    const entry = harness.body.children[0];
    entry.children[0].value = "   ";
    entry.children[1].dispatch("click");
    await settle();

    const error = harness.body.querySelector(".error-text");

    assert.ok(error !== null);
    assert.equal(error.textContent, "a TODO title is required");
    assert.equal(harness.app.state.todos.length, 1, "no TODO was invented");
});

test("a failed retrieval is stated explicitly, never concealed", async () =>
{
    const harness = createHarness([pendingTodo]);

    harness.app.invoke = async (operation) =>
    {
        if (operation === "session.todo.list")
            throw new Error("the store refused the retrieval");

        throw new Error("unexpected operation: " + operation);
    };

    await harness.widget.load();

    const error = harness.body.querySelector(".error-text");

    assert.ok(error !== null);
    assert.equal(error.textContent, "the store refused the retrieval");
});

test("no selected session states its absence explicitly", () =>
{
    const harness = createHarness([pendingTodo]);

    harness.app.state.selectedSession = "";
    harness.widget.refresh();

    const hint = harness.body.querySelector(".hint");

    assert.ok(hint !== null);
    assert.equal(hint.textContent, "No session is selected.");
});
// ---------------------------------------------------------------------------
// Mission 19: the titlebar completion counter, "completed/total".

test("the titlebar counter shows completed over total and updates through the notification refresh", async () =>
{
    // Fresh records: earlier tests mutate the shared fixtures through their
    // harness state, so this test builds its own committed list.
    const open = { id: "counter-open", seq: 1, title: "Open work", status: "pending",
        details: "", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z" };
    const settled = { id: "counter-settled", seq: 2, title: "Settled work", status: "completed",
        details: "", createdAt: "2026-12-24T11:00:00Z", updatedAt: "2026-12-24T12:00:00Z" };
    const other = { id: "counter-other", seq: 3, title: "Unsettled", status: "pending",
        details: "", createdAt: "2026-12-24T13:00:00Z", updatedAt: "2026-12-24T13:00:00Z" };

    const harness = createHarness([open, settled, other]);

    const counter = harness.titlebar.querySelector(".todo-progress");

    assert.ok(counter !== null, "the counter sits in the panel titlebar");
    assert.equal(counter.textContent, "1/3", "one completed of three committed TODOs");
    assert.equal(counter.title, "1/3 TODOs completed");

    // The existing session.todos notification path reloads the list through
    // session.todo.list; the counter follows it with no other mechanism.
    harness.app.state.todos[0].status = "completed";

    await harness.widget.load();

    assert.equal(counter.textContent, "2/3", "the counter moved after the notification-driven reload");

    // Marking through the existing complete button updates the counter too.
    harness.widget.refresh();
    const item = itemsFor(harness.body).find((candidate) =>
        candidate.querySelector(".todo-title").textContent === "Unsettled");

    item.querySelector(".todo-complete").dispatch("click");
    await settle();

    assert.equal(counter.textContent, "3/3", "the completion moved the counter to the total");
});

test("the counter stays accurate while completed TODOs are hidden by the eye", () =>
{
    // Fresh records: earlier tests mutate the shared fixtures through their
    // harness state, so this test builds its own committed list.
    const open = { id: "counter-open", seq: 1, title: "Open work", status: "pending",
        details: "", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z" };
    const settled = { id: "counter-settled", seq: 2, title: "Settled work", status: "completed",
        details: "", createdAt: "2026-12-24T11:00:00Z", updatedAt: "2026-12-24T12:00:00Z" };

    const harness = createHarness([open, settled]);

    const counter = harness.titlebar.querySelector(".todo-progress");
    const eye = harness.titlebar.querySelector(".todo-eye");

    // Completed TODOs are hidden by default, yet still counted: the counter
    // reads the committed list, not the visible items.
    assert.equal(counter.textContent, "1/2", "the hidden completion is still counted");

    eye.dispatch("click");
    harness.widget.refresh();

    assert.equal(itemsFor(harness.body).length, 2, "both TODOs are revealed");
    assert.equal(counter.textContent, "1/2", "revealing never changes the count");
});

test("the counter follows the legacy done vocabulary and an empty list reads 0/0", () =>
{
    // Fresh records: earlier tests mutate the shared fixtures through their
    // harness state, so this test builds its own committed list.
    const legacy = { id: "counter-legacy", seq: 1, title: "Legacy record", status: "done",
        details: "", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z" };
    const open = { id: "counter-open", seq: 2, title: "Open work", status: "pending",
        details: "", createdAt: "2026-12-24T11:00:00Z", updatedAt: "2026-12-24T11:00:00Z" };

    const harness = createHarness([legacy, open]);

    const counter = harness.titlebar.querySelector(".todo-progress");

    assert.equal(counter.textContent, "1/2", "the legacy done status counts as completed");

    harness.app.state.todos = [];
    harness.widget.refresh();

    assert.equal(counter.textContent, "0/0", "an empty committed list reads zero of zero");
});

test("the counter falls back to the top of the body when no titlebar exists", () =>
{
    // Fresh records: earlier tests mutate the shared fixtures through their
    // harness state, so this test builds its own committed list.
    const open = { id: "counter-open", seq: 1, title: "Open work", status: "pending",
        details: "", createdAt: "2026-12-24T10:00:00Z", updatedAt: "2026-12-24T10:00:00Z" };

    // No panel-todo is registered, so the widget cannot find a titlebar and
    // presents the counter inside the body instead.
    const harness = createHarness([open], { withTitlebar: false, withoutPanel: true });

    const counter = harness.body.querySelector(".todo-progress");

    assert.ok(counter !== null, "the counter is presented even without a titlebar");
    assert.equal(counter.textContent, "0/1", "one pending of one committed TODO");
});
