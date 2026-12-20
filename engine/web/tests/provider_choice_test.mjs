//
// provider_choice_test.mjs — focused regression coverage for provider and model
// selection.
//
// These checks drive the real providers.js through the DOM shim against a fixed
// provider configuration reported in the shape the inference capability contract
// uses. They cover automatic selection, automatic model discovery, the remembered
// choice surviving a reload, per-provider model memory, discarded corrupt
// preferences, and the absence of an invented selection.
//
// Run with: npm run test:web
//

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDom, createStorage } from "./dom-shim.mjs";

const widgetDirectory = path.join(fileURLToPath(new URL("..", import.meta.url)), "js", "widgets");

function loadProviders(dom)
{
    const context = vm.createContext({ document: dom.document, window: dom.window });

    vm.runInContext(readFileSync(path.join(widgetDirectory, "providers.js"), "utf8"), context, { filename: "providers.js" });
    vm.runInContext("globalThis.loaded = { initProviders };", context);

    return context.loaded;
}

// One configured entry, reported in the shape inference.providers uses.
function entry(id, modelName, models, role = "intent", supported = true)
{
    return {
        id,
        label: id,
        provider: "openai",
        role,
        modelName,
        nativeCommunicationSupported: supported,
        models
    };
}

// A harness whose engine answers the two inference operations from the given
// configuration. An empty provider resolves the intent-role entry, exactly as
// the capability reports it.
function createHarness(configuration, storage = createStorage())
{
    const dom = createDom(storage);
    dom.panel("providers-body");

    const widgets = loadProviders(dom);
    const renders = [];
    const discoveryCalls = [];

    const app =
    {
        state:
        {
            providers: [],
            configurationPublished: configuration.length > 0,
            selectedProvider: "",
            models: [],
            selectedModel: ""
        },
        widgets: {},
        requestRender(name)
        {
            renders.push(name);
        },
        invoke: async (operation, callArguments = {}) =>
        {
            if (operation === "inference.providers")
                return { content: { configurationPublished: configuration.length > 0, providers: configuration } };

            if (operation === "inference.models")
            {
                discoveryCalls.push(callArguments.provider);

                const resolved = callArguments.provider === ""
                    ? configuration.find((provider) => provider.role === "intent")
                    : configuration.find((provider) => provider.id === callArguments.provider);

                if (resolved === undefined)
                    throw new Error(callArguments.provider === ""
                        ? "the provider configuration carries no entry for the intent role"
                        : "no configured provider entry named " + callArguments.provider);

                return { content: { models: resolved.models || [] } };
            }

            throw new Error("unexpected operation: " + operation);
        }
    };

    app.widgets.providers = widgets.initProviders(app);
    app.widgets.providers.mount();

    return { dom, app, renders, discoveryCalls, storage };
}

function rendered(dom)
{
    return dom.byId("providers-body");
}

function providerSelect(dom)
{
    return rendered(dom).querySelector("#provider-select");
}

function modelSelect(dom)
{
    return rendered(dom).querySelector("#model-select");
}

function selectedOptionValue(select)
{
    const chosen = select.children.find((option) => option.selected === true);
    return chosen === undefined ? "" : chosen.value;
}

function chooseProvider(dom, providerId)
{
    const select = providerSelect(dom);
    select.value = providerId;
    rendered(dom).dispatch("change", { target: select });
}

function chooseModel(dom, modelId)
{
    const select = modelSelect(dom);
    select.value = modelId;
    rendered(dom).dispatch("change", { target: select });
}
// Let every pending microtask settle, so a discovery the panel started from its
// own event handling has completed before the next assertion.
async function settle()
{
    await new Promise((resolve) => setImmediate(resolve));
}

// ---------------------------------------------------------------------------

test("the single usable provider is selected and its models are discovered automatically", async () =>
{
    const configuration = [entry("primary", "gpt-4o-mini", [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }])];
    const { dom, app, discoveryCalls } = createHarness(configuration);

    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    assert.equal(app.state.selectedProvider, "primary");
    assert.deepEqual(discoveryCalls, ["primary"], "discovery happened without a manual step");
    assert.equal(app.state.selectedModel, "gpt-4o-mini", "the selected entry's configured model is chosen");
    assert.equal(selectedOptionValue(providerSelect(dom)), "primary");
    assert.equal(selectedOptionValue(modelSelect(dom)), "gpt-4o-mini");

    // The choice is remembered as an interface preference.
    assert.equal(dom.storage.getItem("moriarty-provider"), "primary");
    assert.deepEqual(JSON.parse(dom.storage.getItem("moriarty-models")), { primary: "gpt-4o-mini" });
});

test("the chosen provider is remembered across a reload", async () =>
{
    const configuration = [
        entry("primary", "gpt-4o", [{ id: "gpt-4o" }]),
        entry("secondary", "claSon", [{ id: "claSon" }], "chat")
    ];

    const first = createHarness(configuration);
    await first.app.widgets.providers.load();
    first.app.widgets.providers.refresh();

    // The operator chooses the other provider.
    chooseProvider(first.dom, "secondary");
    assert.equal(first.app.state.selectedProvider, "secondary");
    assert.equal(first.storage.getItem("moriarty-provider"), "secondary");

    // A reload builds a new interface over the same stored preferences.
    const reloaded = createHarness(configuration, first.storage);
    await reloaded.app.widgets.providers.load();
    reloaded.app.widgets.providers.refresh();

    assert.equal(reloaded.app.state.selectedProvider, "secondary");
    assert.equal(selectedOptionValue(providerSelect(reloaded.dom)), "secondary");
    assert.deepEqual(reloaded.discoveryCalls, ["secondary"]);
});

test("a remembered model belongs to the provider it was chosen for", async () =>
{
    const configuration =
    [
        entry("primary", "gpt-4o", [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }]),
        entry("other", "claSon", [{ id: "claSon" }], "chat", false)
    ];

    const { dom, app } = createHarness(configuration);

    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    // The single usable entry is selected automatically, and its configured model
    // is chosen from the automatic discovery.
    assert.equal(app.state.selectedProvider, "primary");
    assert.equal(app.state.selectedModel, "gpt-4o");

    // The operator picks a different model for that provider.
    chooseModel(dom, "gpt-4o-mini");
    assert.equal(app.state.selectedModel, "gpt-4o-mini");

    // A provider change discovers that provider's models and chooses from them;
    // the previous provider's model is not carried across.
    chooseProvider(dom, "other");
    await settle();

    assert.equal(app.state.selectedProvider, "other");
    assert.equal(app.state.selectedModel, "claSon");

    const remembered = JSON.parse(dom.storage.getItem("moriarty-models"));
    assert.equal(remembered.primary, "gpt-4o-mini");
    assert.equal(remembered.other, "claSon");

    // Returning to the first provider restores its remembered model.
    chooseProvider(dom, "primary");
    await settle();
    app.widgets.providers.refresh();

    assert.equal(app.state.selectedModel, "gpt-4o-mini");
    assert.equal(selectedOptionValue(modelSelect(dom)), "gpt-4o-mini");
});

test("several usable providers produce no invented selection", async () =>
{
    const configuration = [
        entry("primary", "gpt-4o-mini", [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }]),
        entry("other", "claSon", [{ id: "claSon" }], "chat")
    ];

    const { dom, app, discoveryCalls } = createHarness(configuration);

    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    // Nothing is chosen on the operator's behalf; the engine's default role stands.
    assert.equal(app.state.selectedProvider, "");
    assert.equal(selectedOptionValue(providerSelect(dom)), "");
    assert.equal(dom.storage.getItem("moriarty-provider"), null);

    // Discovery still runs for the default role, which the capability resolves
    // to the intent-role entry, whose configured model is then chosen.
    assert.deepEqual(discoveryCalls, [""]);
    assert.equal(app.state.selectedModel, "gpt-4o-mini");
});

test("a corrupt stored preference is discarded, never accommodated", async () =>
{
    const storage = createStorage();
    storage.setItem("moriarty-models", "not json");
    storage.setItem("moriarty-provider", "primary");

    const configuration = [entry("primary", "gpt-4o", [{ id: "gpt-4o" }, { id: "gpt-4o-mini" }])];
    const { dom, app } = createHarness(configuration, storage);

    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    // The remembered provider survives; the corrupt model preference is dropped.
    assert.equal(app.state.selectedProvider, "primary");
    assert.equal(app.state.selectedModel, "gpt-4o");
    assert.equal(dom.storage.getItem("moriarty-provider"), "primary");
});

test("no configuration discovers nothing and reports absence", async () =>
{
    const { dom, app, discoveryCalls } = createHarness([]);

    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    assert.equal(app.state.selectedProvider, "");
    assert.equal(discoveryCalls.length, 0, "nothing is discovered when nothing is configured");
    assert.equal(app.state.models.length, 0);
    assert.equal(rendered(dom).children.length, 1);
    assert.match(rendered(dom).children[0].textContent, /no provider is available/);
});

test("the manual refresh re-discovers without overlapping the automatic one", async () =>
{
    const configuration = [entry("primary", "gpt-4o", [{ id: "gpt-4o" }])];
    const { dom, app, discoveryCalls } = createHarness(configuration);

    await app.widgets.providers.load();
    app.widgets.providers.refresh();

    assert.deepEqual(discoveryCalls, ["primary"]);

    const button = rendered(dom).children.find((child) => child.tagName === "button");
    assert.ok(button !== undefined, "a manual refresh remains available");

    button.dispatch("click");
    assert.deepEqual(discoveryCalls, ["primary", "primary"]);
    assert.equal(app.state.selectedModel, "gpt-4o");
});