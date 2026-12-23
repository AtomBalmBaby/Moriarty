//
// providers.js — provider and model selection.
//
// Configured providers are discovered from the engine through the existing
// inference capability contract; the operator never needs to enter an identity
// manually. Human-readable labels come from the loaded provider configuration.
//
// The chosen provider and its model are remembered as interface preferences in
// browser local storage — never engine state, and never a second configuration.
// The selection and the model discovery are automatic: the remembered provider
// is restored when it is still configured, models are discovered for the
// selected provider without a manual step, and the model follows from the
// discovery. Absence is reported, never accommodated, and an automatic
// resolution never invents a choice the loaded configuration does not support.
//

const PROVIDER_STORAGE_KEY = "moriarty-provider";
const MODEL_STORAGE_KEY = "moriarty-models";

// The reasoning budget ladder, mirrored from the established vocabulary
// (src/common/reasoning-budget.ts and the native engine's ladder constants).
// Auto asks for no budget; every other rung is a whole token count the
// provider that takes a count is asked for. A value off the ladder is never
// offered and never substituted.
const REASONING_BUDGET_OPTIONS = [
    { level: "auto", label: "Auto", tokens: null },
    { level: "low", label: "Low", tokens: 2048 },
    { level: "medium", label: "Medium", tokens: 4096 },
    { level: "high", label: "High", tokens: 6144 },
    { level: "ultra", label: "Ultra", tokens: 8192 },
    { level: "maximum", label: "Maximum", tokens: 65536 }
];

function reasoningBudgetOption(tokens)
{
    return REASONING_BUDGET_OPTIONS.find((option) => option.tokens === tokens)
        ?? REASONING_BUDGET_OPTIONS[0];
}

function initProviders(app)
{
    const body = document.getElementById("providers-body");

    let error = "";
    let discoveryStatus = "";
    let discovering = false;
    // The setting being issued, visibly accounted for before the engine answers.
    let settingIssued = "";

    function rememberedProvider()
    {
        const stored = window.localStorage.getItem(PROVIDER_STORAGE_KEY);

        return typeof stored === "string" ? stored : "";
    }

    function rememberProvider(providerId)
    {
        window.localStorage.setItem(PROVIDER_STORAGE_KEY, providerId);
    }

    // The remembered model belongs to the provider it was chosen for, so a
    // provider change never carries a model that does not belong to it.
    function rememberedModels()
    {
        try
        {
            const stored = window.localStorage.getItem(MODEL_STORAGE_KEY);

            if (stored === null)
                return {};

            const parsed = JSON.parse(stored);

            if (typeof parsed === "object" && parsed !== null)
                return parsed;
        }
        catch (parseError)
        {
            // A corrupt preference is discarded, never accommodated.
        }

        return {};
    }

    function rememberedModel(providerId)
    {
        const value = rememberedModels()[providerId];

        return typeof value === "string" ? value : "";
    }

    function rememberModel(providerId, modelId)
    {
        // An empty discovery erases no remembered choice.
        if (modelId === "")
            return;

        const models = rememberedModels();
        models[providerId] = modelId;
        window.localStorage.setItem(MODEL_STORAGE_KEY, JSON.stringify(models));
    }

    function modelIdentity(model)
    {
        if (typeof model === "string")
            return model;

        return model !== null && typeof model.id === "string" ? model.id : "";
    }

    // Resolve the provider selection automatically: the remembered entry when it
    // is still configured, else the only configured entry the native engine can
    // communicate with, else the engine's default role. Nothing is invented, and
    // an automatic resolution never overwrites what the operator chose.
    function resolveProviderSelection()
    {
        const providers = app.state.providers;
        const remembered = rememberedProvider();

        if (remembered !== "" && providers.some((entry) => entry.id === remembered))
        {
            app.state.selectedProvider = remembered;
            return;
        }

        const usable = providers.filter((entry) => entry.nativeCommunicationSupported === true);

        if (usable.length === 1)
        {
            app.state.selectedProvider = usable[0].id;
            rememberProvider(usable[0].id);
            return;
        }

        // No remembered entry and no single usable entry: the engine's default
        // role stands rather than an invented choice.
        app.state.selectedProvider = "";
    }

    // Resolve the model automatically from the discovery: the remembered model
    // for this provider, else the selected entry's configured model, else the
    // first discovered model — which is what the list visibly shows, so the
    // selection never disagrees with the panel.
    function resolveModelSelection()
    {
        const discovered = app.state.models.map(modelIdentity).filter((id) => id !== "");

        // An empty selection resolves the engine's intent-role entry, exactly as
        // the inference capability does, so that entry's configured model is the
        // automatic choice for the default role.
        const entry = app.state.selectedProvider === ""
            ? app.state.providers.find((provider) => provider.role === "intent")
            : app.state.providers.find((provider) => provider.id === app.state.selectedProvider);
        const configured = entry !== undefined && typeof entry.modelName === "string" ? entry.modelName : "";
        const remembered = rememberedModel(app.state.selectedProvider);

        const chosen = discovered.includes(remembered) ? remembered
            : discovered.includes(configured) ? configured
            : (discovered.length > 0 ? discovered[0] : "");

        app.state.selectedModel = chosen;
        rememberModel(app.state.selectedProvider, chosen);
    }

    // The session's reasoning budget setting is engine state, not an interface
    // preference: it is restored from the engine's authoritative report for the
    // selected session, never from browser storage. Absence stays absence (Auto)
    // and is never invented as a figure.
    async function loadReasoningBudget()
    {
        // No session is selected: the setting is not observed, and the control
        // reports the absence of a selection rather than inventing a value.
        if (app.state.selectedSession === "")
            return;

        try
        {
            const result = await app.invoke("session.agent.reasoning_budget",
                { sessionId: app.state.selectedSession });

            const content = result.content || {};

            if (content.reasoningBudgetTokens === undefined || content.reasoningBudgetTokens === null)
            {
                app.state.reasoningBudgetTokens = null;
            }
            else if (Number.isInteger(content.reasoningBudgetTokens)
                && reasoningBudgetOption(content.reasoningBudgetTokens).tokens === content.reasoningBudgetTokens)
            {
                app.state.reasoningBudgetTokens = content.reasoningBudgetTokens;
            }
            else
            {
                // A value the ladder does not carry is reported, never accommodated.
                app.state.reasoningBudgetTokens = null;
                error = "reasoning budget: the engine reported a value outside the ladder";
            }
        }
        catch (invocationError)
        {
            // The setting is reported as absence; the failure is stated. A
            // provider-absence report must never be erased by this failure.
            app.state.reasoningBudgetTokens = null;
            if (app.state.selectedProvider === "" && app.state.providers.length === 0)
                return;
            error = "reasoning budget: " + invocationError.message;
        }

        app.requestRender("providers");
    }

    async function load()
    {
        try
        {
            const result = await app.invoke("inference.providers");

            app.state.providers = result.content.providers || [];
            app.state.configurationPublished = result.content.configurationPublished === true;

            if (result.content.message !== undefined)
                error = result.content.message;
            else
                error = "";
        }
        catch (invocationError)
        {
            error = invocationError.message;
        }

        // The selection and the discovery are automatic, so the operator never
        // has to press a step to reach a usable provider and model. Nothing is
        // discovered when nothing is configured.
        resolveProviderSelection();

        if (app.state.providers.length > 0)
            await discoverModels();

        await loadReasoningBudget();

        app.requestRender("providers");
    }

    async function discoverModels()
    {
        // One discovery at a time: an automatic discovery and a manual refresh
        // never overlap.
        if (discovering)
            return;

        discovering = true;
        discoveryStatus = "Discovering models…";
        app.requestRender("providers");

        try
        {
            // An empty provider resolves the engine's default role, exactly as
            // the inference capability reports it.
            const result = await app.invoke("inference.models", { provider: app.state.selectedProvider });

            app.state.models = result.content.models || [];
            error = "";
            resolveModelSelection();
        }
        catch (invocationError)
        {
            // Failed discovery is not the provider's models: absence stays
            // absence, and the operator's remembered model is left alone.
            app.state.models = [];
            error = "model discovery: " + invocationError.message;
        }

        discovering = false;
        discoveryStatus = "";
        app.requestRender("providers");
    }

    function mount()
    {
        body.addEventListener("change", (event) =>
        {
            if (event.target.id === "provider-select")
            {
                app.state.selectedProvider = event.target.value;
                app.state.models = [];
                app.state.selectedModel = "";

                // The operator's choice is remembered, and the models of the new
                // provider are discovered automatically.
                rememberProvider(app.state.selectedProvider);
                discoverModels();
                app.requestRender("providers");
            }

            if (event.target.id === "model-select")
            {
                app.state.selectedModel = event.target.value;
                rememberModel(app.state.selectedProvider, app.state.selectedModel);
            }

            if (event.target.id === "reasoning-budget-select")
            {
                if (app.state.selectedSession === "")
                    return;

                const option = event.target.value === ""
                    ? REASONING_BUDGET_OPTIONS[0]
                    : reasoningBudgetOption(Number(event.target.value));

                // The setting is issued to the engine session and applied on the
                // next inference request without an engine restart. The issued
                // state is visibly accounted for, and the reported state is
                // re-read rather than assumed.
                settingIssued = "reasoning budget " + option.label.toLowerCase();
                app.requestRender("providers");

                app.invoke("session.agent.reasoning_budget",
                    { sessionId: app.state.selectedSession, tokens: option.tokens ?? null })
                    .catch(() => {})
                    .then(() =>
                    {
                        settingIssued = "";
                        return loadReasoningBudget();
                    });
            }
        });
    }

    function refresh()
    {
        body.textContent = "";

        if (!app.state.configurationPublished && app.state.providers.length === 0)
        {
            const hint = document.createElement("div");
            hint.className = "hint";
            hint.textContent = error !== "" ? error : "No provider configuration is loaded; no provider is available.";
            body.appendChild(hint);
            return;
        }

        const providerLabel = document.createElement("label");
        providerLabel.textContent = "Provider";
        body.appendChild(providerLabel);

        const providerSelect = document.createElement("select");
        providerSelect.id = "provider-select";

        const noneOption = document.createElement("option");
        noneOption.value = "";
        noneOption.textContent = "(engine default — intent role)";
        providerSelect.appendChild(noneOption);

        for (const provider of app.state.providers)
        {
            const option = document.createElement("option");
            option.value = provider.id;

            const label = provider.label !== "" ? provider.label : provider.id;
            const role = provider.role !== undefined ? provider.role : "";
            const identity = provider.provider !== undefined ? provider.provider : "";

            option.textContent = label + (role !== "" ? " [" + role + "]" : "") +
                (identity !== "" ? " (" + identity + ")" : "");

            if (provider.id === app.state.selectedProvider)
                option.selected = true;

            providerSelect.appendChild(option);
        }

        body.appendChild(providerSelect);

        const discoverButton = document.createElement("button");
        discoverButton.textContent = "Refresh models";
        discoverButton.addEventListener("click", discoverModels);
        body.appendChild(discoverButton);

        if (discoveryStatus !== "")
        {
            const status = document.createElement("div");
            status.className = "hint";
            status.textContent = discoveryStatus;
            body.appendChild(status);
        }

        if (app.state.models.length > 0)
        {
            const modelLabel = document.createElement("label");
            modelLabel.textContent = "Model";
            body.appendChild(modelLabel);

            const modelSelect = document.createElement("select");
            modelSelect.id = "model-select";

            for (const model of app.state.models)
            {
                const option = document.createElement("option");
                option.value = modelIdentity(model);
                option.textContent = typeof model === "string" ? model : (model.label || model.id);

                if (option.value === app.state.selectedModel)
                    option.selected = true;

                modelSelect.appendChild(option);
            }

            body.appendChild(modelSelect);
        }

        const budgetLabel = document.createElement("label");
        budgetLabel.textContent = "Reasoning budget";
        body.appendChild(budgetLabel);

        const budgetSelect = document.createElement("select");
        budgetSelect.id = "reasoning-budget-select";

        const autoOption = document.createElement("option");
        autoOption.value = "";
        autoOption.textContent = "Auto (no budget asked for)";

        if (app.state.reasoningBudgetTokens === null || app.state.reasoningBudgetTokens === undefined)
            autoOption.selected = true;

        budgetSelect.appendChild(autoOption);

        for (const option of REASONING_BUDGET_OPTIONS.slice(1))
        {
            const element = document.createElement("option");
            element.value = String(option.tokens);
            element.textContent = option.label + " (" + option.tokens + " tokens)";

            if (option.tokens === app.state.reasoningBudgetTokens)
                element.selected = true;

            budgetSelect.appendChild(element);
        }

        budgetSelect.disabled = app.state.selectedSession === "";
        body.appendChild(budgetSelect);

        if (settingIssued !== "")
        {
            const issuing = document.createElement("div");
            issuing.className = "hint";
            issuing.textContent = "Issuing " + settingIssued + "…";
            body.appendChild(issuing);
        }

        const budgetHint = document.createElement("div");
        budgetHint.className = "hint";
        budgetHint.textContent = app.state.selectedSession === ""
            ? "Select a session to set its reasoning budget."
            : "The reasoning budget is a per-session engine setting: it is applied on the next inference request without an engine restart, and restored when the session is reopened or the engine restarts. Only providers that take a token count are asked for it.";
        body.appendChild(budgetHint);

        if (error !== "")
        {
            const errorElement = document.createElement("div");
            errorElement.className = "error-text";
            errorElement.textContent = error;
            body.appendChild(errorElement);
        }

        const hint = document.createElement("div");
        hint.className = "hint";
        hint.textContent = "Providers are resolved from the engine's loaded configuration. The chosen provider and its model are remembered in this browser, and models are discovered automatically for the selected provider.";
        body.appendChild(hint);
    }

    return { mount, refresh, load, loadReasoningBudget };
}
