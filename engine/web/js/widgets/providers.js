//
// providers.js — provider and model selection.
//
// Configured providers are discovered from the engine through the existing
// inference capability contract; the operator never needs to enter an identity
// manually. Human-readable labels come from the loaded provider configuration.
// Unavailable providers and unsupported operations are reported clearly.
//

export function initProviders(app)
{
    const body = document.getElementById("providers-body");

    let error = "";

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

        app.requestRender("providers");
    }

    async function discoverModels()
    {
        const provider = app.state.selectedProvider;

        if (provider === "")
        {
            error = "select a provider before discovering models";
            app.requestRender("providers");
            return;
        }

        try
        {
            const result = await app.invoke("inference.models", { provider });

            app.state.models = result.content.models || [];
            error = "";
        }
        catch (invocationError)
        {
            app.state.models = [];
            error = "model discovery: " + invocationError.message;
        }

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
                app.requestRender("providers");
            }

            if (event.target.id === "model-select")
                app.state.selectedModel = event.target.value;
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
        noneOption.textContent = "(engine default role)";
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
        discoverButton.textContent = "Discover models";
        discoverButton.addEventListener("click", discoverModels);
        body.appendChild(discoverButton);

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
                option.value = typeof model === "string" ? model : model.id;
                option.textContent = typeof model === "string" ? model : (model.label || model.id);

                if (option.value === app.state.selectedModel)
                    option.selected = true;

                modelSelect.appendChild(option);
            }

            body.appendChild(modelSelect);
        }

        if (error !== "")
        {
            const errorElement = document.createElement("div");
            errorElement.className = "error-text";
            errorElement.textContent = error;
            body.appendChild(errorElement);
        }

        const hint = document.createElement("div");
        hint.className = "hint";
        hint.textContent = "Providers are resolved from the engine's loaded configuration; an empty selection resolves the engine's default role.";
        body.appendChild(hint);
    }

    return { mount, refresh, load };
}