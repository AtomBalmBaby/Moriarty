//
// document_test.mjs — regression coverage for the browser document itself.
//
// A malformed stylesheet declaration leaves the dashboard unstyled while the
// JavaScript keeps working, and a stray fragment left outside a tag is
// foster-parented to the top of the page. These checks keep the document
// well-formed, every referenced asset present, and the canvas panels covered by
// the layout data that positions them.
//
// Run with: npm run test:web
//

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webRoot = fileURLToPath(new URL("..", import.meta.url));

const documentText = readFileSync(path.join(webRoot, "index.html"), "utf8");

test("the document declares exactly one well-formed stylesheet", () =>
{
    const headStart = documentText.indexOf("<head>");
    const headEnd = documentText.indexOf("</head>");

    assert.ok(headStart >= 0 && headEnd > headStart, "the document has a head element");

    const head = documentText.slice(headStart, headEnd + "</head>".length);

    // The title element legitimately carries text. Everything else in the head
    // must sit inside a tag: characters left outside a tag are rendered as text
    // at the top of the page, foster-parented out of the head.
    const withoutTitle = head.replace(/<title>[\s\S]*<\/title>/g, "");

    assert.equal(withoutTitle.replace(/<[^>]*>/g, "").trim(), "", "no stray text inside the head element");

    const links = documentText.match(/<link\b[^>]*>/g) ?? [];

    assert.equal(links.length, 1, "exactly one stylesheet is declared");
    assert.match(links[0], /^<link rel="stylesheet" href="css\/style\.css(\?v=[A-Za-z0-9._-]+)"?>$/,
        "the stylesheet declaration is a single well-formed link element");

    assert.ok(existsSync(path.join(webRoot, "css", "style.css")), "the declared stylesheet exists on disk");
});

test("every referenced script exists on disk", () =>
{
    const tags = documentText.match(/<script src="[^"]+"><\/script>/g) ?? [];

    assert.ok(tags.length >= 10, "the interface scripts are referenced");

    for (const tag of tags)
    {
        const source = /<script src="([^"]+)"><\/script>/.exec(tag)[1];
        const file = source.split("?")[0];

        assert.ok(existsSync(path.join(webRoot, file)), "the referenced script exists: " + file);
    }
});

// Every widget the page needs must actually be referenced, and no script is
// referenced twice: a lost reference leaves a widget undefined at boot and a
// duplicated one loads the same file twice under two cache keys.
test("every widget script is referenced exactly once", () =>
{
    const referenced = (documentText.match(/<script src="([^"]+)"><\/script>/g) ?? [])
        .map((tag) => /<script src="([^"]+)"><\/script>/.exec(tag)[1].split("?")[0]);

    const widgetDirectory = path.join(webRoot, "js", "widgets");
    const onDisk = readdirSync(widgetDirectory)
        .filter((file) => file.endsWith(".js"))
        .map((file) => "js/widgets/" + file);

    for (const file of onDisk)
    {
        const count = referenced.filter((source) => source === file).length;

        assert.equal(count, 1, "the widget script is referenced exactly once: " + file);
    }

    // The shared presentation boundary is referenced once, before the widgets
    // that present through it.
    const boundary = referenced.filter((source) => source === "js/time-format.js").length;

    assert.equal(boundary, 1, "the shared timestamp boundary is referenced exactly once");

    assert.ok(referenced.indexOf("js/time-format.js") <
        referenced.indexOf("js/widgets/content-subject.js"),
        "the presentation boundary is loaded before the widgets that use it");
});

test("the top bar states the selected session's title, not its identity", () =>
{
    const appSource = readFileSync(path.join(webRoot, "js", "app.js"), "utf8");

    // The selection notice states the session's own title. The words "session"
    // and "selected" never appear in the stated notice, and the session
    // identity is never stated when the session carries a title.
    assert.ok(!/app\.notice\("session "\s*\+/.test(appSource),
        "the selection notice never states the session identity with the word session");
    assert.match(appSource, /app\.notice\(sessionTitle\(sessionId\)\)/,
        "the selection notice states the session title");

    // The title resolves against the authoritative session list: the session's
    // reported title when it carries one, its identity only as the absence
    // fallback.
    assert.match(appSource, /session\.title === ""|session\.title !== ""/,
        "the title resolution reads the session's reported title");
    assert.match(appSource, /for \(const session of sessions\)/,
        "the title resolves against the authoritative session list");
});

test("every canvas panel is covered by the layout data that positions it", () =>
{
    const panels = (documentText.match(/data-panel="([^"]+)"/g) ?? [])
        .map((declaration) => declaration.slice("data-panel=\"".length, -1));

    const appSource = readFileSync(path.join(webRoot, "js", "app.js"), "utf8");
    const layout = /const DEFAULT_LAYOUT\s*=\s*\{([\s\S]*?)\n\};/.exec(appSource);

    assert.ok(layout !== null, "the default canvas layout is declared");

    const positioned = (layout[1].match(/^\s{4}([a-z_]+):\s*\{/gm) ?? [])
        .map((declaration) => /([a-z_]+):/.exec(declaration)[1]);

    assert.equal(panels.length, positioned.length, "every panel has a layout entry");

    for (const panel of panels)
        assert.ok(positioned.includes(panel), "the panel is positioned by the layout: " + panel);

    // The document is closed properly; a truncated document breaks the canvas.
    assert.match(documentText.trimEnd(), /<\/body>\s*<\/html>$/, "the document is closed");
});