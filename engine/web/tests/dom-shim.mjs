//
// dom-shim.mjs — the minimum DOM the FlexTool regression test drives.
//
// The browser interface has no build step and no framework. This shim implements
// only the element surface the widget scripts actually use, so the tests exercise
// the real widget files rather than a reimplementation of them.
//

export class TextNode
{
    constructor(text)
    {
        this.text = String(text);
        this.parentNode = null;
    }

    get textContent()
    {
        return this.text;
    }

    set textContent(value)
    {
        this.text = String(value);
    }
}

export class Element
{
    constructor(tagName)
    {
        this.tagName = tagName;
        this.children = [];
        this.className = "";
        this.dataset = {};
        this.style = {};
        this.attributes = {};
        this.listeners = new Map();
        this.parentNode = null;
        this.text = "";
        this.scrollTop = 0;
        this.scrollHeight = 0;
        this.clientHeight = 0;
    }

    get textContent()
    {
        let text = this.text;

        for (const child of this.children)
            text += child.textContent;

        return text;
    }

    set textContent(value)
    {
        for (const child of this.children)
            child.parentNode = null;

        this.children = [];
        this.text = String(value);
    }

    appendChild(child)
    {
        this.children.push(child);
        child.parentNode = this;
        return child;
    }

    // Insertion before an existing child; a null reference appends, exactly as
    // in the document, so a widget can pin its first node.
    insertBefore(child, reference)
    {
        child.parentNode = this;

        if (reference === null || reference === undefined)
        {
            this.children.push(child);
            return child;
        }

        const index = this.children.indexOf(reference);

        if (index < 0)
            this.children.push(child);
        else
            this.children.splice(index, 0, child);

        return child;
    }

    // The first child, so a widget can insert before it.
    get firstChild()
    {
        return this.children.length > 0 ? this.children[0] : null;
    }

    // The last child element, so a widget can present into its own trailing
    // output node without walking the child list.
    get lastElementChild()
    {
        for (let index = this.children.length - 1; index >= 0; index--)
            if (this.children[index] instanceof Element)
                return this.children[index];

        return null;
    }

    replaceChildren()
    {
        for (const child of this.children)
            child.parentNode = null;

        this.children = [];
        this.text = "";
    }
    setAttribute(name, value)
    {
        this.attributes[name] = String(value);
    }

    getAttribute(name)
    {
        return this.attributes[name] ?? null;
    }

    remove()
    {
        if (this.parentNode === null)
            return;

        const index = this.parentNode.children.indexOf(this);
        if (index >= 0)
            this.parentNode.children.splice(index, 1);

        this.parentNode = null;
    }

    addEventListener(type, handler)
    {
        const bucket = this.listeners.get(type) ?? [];
        bucket.push(handler);
        this.listeners.set(type, bucket);
    }

    dispatch(type, event = {})
    {
        // A delegated event carries its own target; an event dispatched on the
        // element itself targets that element.
        const target = event.target ?? this;

        for (const handler of this.listeners.get(type) ?? [])
            handler({ ...event, target, currentTarget: this, preventDefault() {} });
    }

    // The class surface the widgets use.
    get classList()
    {
        const element = this;
        const names = () => element.className.split(/\s+/).filter((name) => name !== "");

        // A named surface: a `return` followed by a brace on the next line would
        // read as an empty return.
        const surface =
        {
            contains: (name) => names().includes(name),

            add(name)
            {
                if (!names().includes(name))
                    element.className = [...names(), name].join(" ");
            },

            remove(name)
            {
                element.className = names().filter((entry) => entry !== name).join(" ");
            },

            toggle(name, force)
            {
                const present = names().includes(name);

                if (force === true && !present)
                    element.className = [...names(), name].join(" ");

                if (force === false && present)
                    element.className = names().filter((entry) => entry !== name).join(" ");
            }
        };

        return surface;
    }

    // Walking up to the nearest ancestor the selector matches.
    closest(selector)
    {
        let node = this;

        while (node instanceof Element)
        {
            if (matches(node, selector))
                return node;

            node = node.parentNode;
        }

        return null;
    }

    querySelector(selector)
    {
        const found = this.querySelectorAll(selector);
        return found.length > 0 ? found[0] : null;
    }

    querySelectorAll(selector)
    {
        const found = [];

        const walk = (node) =>
        {
            for (const child of node.children)
            {
                if (child instanceof Element && matches(child, selector))
                    found.push(child);

                // Selector matching applies to elements only; a text node has no
                // children to descend into.
                if (child instanceof Element)
                    walk(child);
            }
        };

        walk(this);
        return found;
    }
}

function matches(element, selector)
{
    if (selector.startsWith("."))
        return element.className.split(/\s+/).includes(selector.slice(1));

    if (selector.startsWith("#"))
        return (element.id ?? element.attributes.id) === selector.slice(1);

    return element.tagName === selector;
}

export function createStorage()
{
    const entries = new Map();

    const storage =
    {
        getItem: (key) => (entries.has(key) ? entries.get(key) : null),
        setItem: (key, value) => entries.set(key, String(value)),
        entries
    };

    return storage;
}

// A DOM over the given local storage, so a reload is simulated by building a
// second DOM across the same stored preferences.
export function createDom(storage = createStorage())
{
    const byId = new Map();
    let selectedText = "";

    const document =
    {
        createElement: (tagName) => new Element(tagName),
        // The shim implements the same element surface the widgets use, including
        // The shim implements the same element surface the widgets use, including
        // namespaced creation: an element created outside the HTML namespace is
        // recorded with its namespace, so a chart drawn outside the SVG namespace
        // is detectable rather than silently invisible.
        createElementNS: (namespace, tagName) =>
        {
            const element = new Element(tagName);
            element.namespace = namespace;
            return element;
        },
        createTextNode: (text) => new TextNode(text),
        getElementById: (id) => byId.get(id) ?? null
    };

    const window =
    {
        document,
        getSelection: () => ({ toString: () => selectedText }),
        localStorage: storage,
        requestAnimationFrame: (callback) => callback(),
        setInterval: () => 0
    };

    // A named result, because a `return` followed by a brace on the next line
    // would read as an empty return.
    const dom =
    {
        document,
        window,
        storage,

        // A panel body the widgets render into, registered under an element id.
        panel(id)
        {
            const element = new Element("section");
            element.attributes.id = id;
            byId.set(id, element);
            return element;
        },

        byId(id)
        {
            return byId.get(id) ?? null;
        },

        setSelectionText(text)
        {
            selectedText = text;
        }
    };

    return dom;
}