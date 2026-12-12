const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { compileFunction } = require("node:vm");
const test = require("node:test");

const loadPlugin = compileFunction(readFileSync(`${__dirname}/init.js`, "utf8"), ["require", "module"], {
    filename: "plugins/acp-sessions/init.js",
});

const alpha = { id: "alpha", name: "Alpha" };
const beta = { id: "beta", name: "Beta" };
const session = (sessionId, title = sessionId) => ({ sessionId, title });
const ok = (json) => ({ ok: true, status: 200, json });
const backends = (...items) => ok({ data: items });
const page = (sessions = [], nextCursor = null, supportsList = true) => ok({ data: { supportsList, sessions, nextCursor } });
const wrapper = (id = "ses_wrapper", created = true) => ok({ created, session: { id, location: { directory: "/workspace/attached" } } });
const cursorOf = (path) => new URL(path, "http://example.test").searchParams.get("cursor");

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

function flatten(node) {
    return node ? [node, ...node.children.flatMap(flatten)] : [];
}

function setup(options = {}) {
    const calls = [];
    const actions = [];
    const toasts = [];
    const editorsRead = new Set();
    let command;
    let dialog;
    let open = false;
    let dirty = true;
    let tree;
    const settings = { live: true, writable: true, server: "server-1", ...options };
    const invalidate = () => { dirty = true; };
    const services = {
        Server: {
            IsLive: () => settings.live,
            CanWrite: () => settings.writable,
            EncodeUri: encodeURIComponent,
            RequestAsync: async (method, path, body, scope) => {
                const call = { method, path, body, scope };
                calls.push(call);
                if (settings.request) return settings.request(call);
                if (method === "POST") return wrapper();
                if (path.includes("/sessions?")) return page([session("ext-1", "Saved thread")]);
                return backends(alpha);
            },
        },
        Servers: { Current: () => settings.server },
        Sessions: { Routed: () => settings.routed === undefined ? { directory: "/workspace/routed" } : settings.routed },
        Composer: settings.composer,
        Tabs: {
            List: () => settings.tabs || [],
            Open: (spec) => {
                actions.push({ type: "tab.open", spec });
                return settings.openTab ? settings.openTab(spec) : `tab:${spec.sessionId}`;
            },
        },
        Dialog: {
            Open: () => { open = true; invalidate(); },
            Close: () => { actions.push({ type: "dialog.close" }); open = false; invalidate(); },
        },
        Toast: { Error: (title, message) => { toasts.push({ title, message }); } },
    };
    const ctx = {
        GetService: (name) => services[name],
        AddCommand: (spec) => { command = spec; },
        AddDialog: (spec) => { dialog = spec; },
        CreateSignal: () => ({ Fire: invalidate, Version: () => 0 }),
        CreateEditor: (initial) => {
            let text = initial;
            const editor = {
                Text: () => { editorsRead.add(editor); return text; },
                SetText: (value) => {
                    text = value;
                    // Host Editor.Text() registers a render dependency. A field can also paint
                    // its own text even when its owner's render does not read it.
                    if (editorsRead.has(editor)) invalidate();
                },
            };
            return editor;
        },
    };
    const node = (type, props, children = []) => ({ type, props, children });
    const ui = {
        row: (props, children) => node("row", props, children),
        col: (props, children) => node("col", props, children),
        listbox: (props, children) => node("listbox", props, children),
        option: (props, children) => node("option", props, children),
        text: (text, props) => node("text", { ...props, text }),
        field: (props) => node("field", props),
        button: (props) => node("button", props),
    };
    loadPlugin((name) => {
        if (name === "@opencode/plugin") return { defineWindow: (register) => register(ctx) };
        if (name === "@opencode/ui") return ui;
        return require(name);
    }, { exports: {} });

    function render() {
        if (!open) return null;
        if (dirty) {
            editorsRead.clear();
            tree = dialog.render({}, {});
            dirty = false;
        }
        return tree;
    }
    function find(key) {
        return flatten(render()).find((node) => node.props.key === key);
    }
    return {
        command, render, find, calls, actions, toasts,
        press: (key) => {
            const target = find(key);
            assert.ok(target && (target.type === "button" || target.type === "option"), `Missing button or option: ${key}`);
            assert.notEqual(target.props.disabled, true, `Disabled control: ${key}`);
            return target.props.onPress();
        },
        input: (key, value) => {
            const field = find(key);
            assert.equal(field?.type, "field", `Missing field: ${key}`);
            assert.notEqual(field.props.disabled, true, `Disabled field: ${key}`);
            field.props.editor.SetText(value);
        },
        text: () => flatten(render()).filter((node) => node.type === "text").map((node) => node.props.text).join("\n"),
        ids: () => (find("acp-session-list")?.children ?? []).map((node) => node.props.key),
        dismiss: () => { open = false; dialog.onDismiss(); },
        update: (updates) => { Object.assign(settings, updates); invalidate(); },
    };
}

test("picker uses Rune listbox options, explicit top-level keys, and independent scrolling", async () => {
    const picker = setup({ request: ({ path }) => path.includes("/sessions?")
        ? page(Array.from({ length: 100 }, (_, i) => session(`sess-scroll-${String(i).padStart(4, "0")}`, `Thread ${i}`)), "more")
        : backends(alpha, beta) });
    await picker.command.run();
    const root = picker.render();
    const nodes = flatten(root);
    assert.equal(root.props.pad, 16);
    const topKeys = root.children.map((child) => child.props.key);
    assert.equal(topKeys.every((key) => typeof key === "string" && key.length > 0), true);
    assert.equal(new Set(topKeys).size, topKeys.length);

    const list = picker.find("acp-session-list");
    assert.equal(list.type, "listbox");
    assert.equal(list.props.focusGroup, true);
    assert.equal(list.props.scrollY, true);
    assert.equal(list.props.maxH, 200);
    assert.equal(list.props.shrink, true);
    assert.equal(picker.ids().length, 100);
    assert.equal(flatten(list).includes(picker.find("acp-manual-id")), false);
    assert.equal(flatten(list).includes(picker.find("acp-open")), false);
    assert.match(picker.text(), /loaded sessions only/);
    assert.match(picker.text(), /Attaches without sending a prompt/);
    assert.match(picker.text(), /project matching depends on the harness/);

    const options = nodes.filter((node) => node.type === "option");
    assert.equal(options.length, 100);
    assert.equal(options[0].props.label, "Thread 0");
    assert.equal(options[0].children[1].props.text, "…oll-0000");
    assert.equal(options[99].children[1].props.text, "…oll-0099");
    for (const { props } of options) {
        assert.ok(props.label);
        assert.equal(typeof props.onPress, "function");
        assert.equal("onClick" in props, false);
    }

    const buttons = nodes.filter((node) => node.type === "button");
    assert.equal(buttons.length, 6);
    for (const { props } of buttons) {
        assert.ok(props.text);
        assert.equal(typeof props.onPress, "function");
        assert.equal("onClick" in props || "label" in props, false);
        assert.ok(["primary", "neutral", "ghost"].includes(props.variant));
    }
    picker.press("acp-cancel");
    assert.equal(picker.render(), null);
});

test("read-only disables the command and submit refuses a stale Open handler without a POST", async () => {
    const picker = setup({ writable: false });
    assert.equal(picker.command.enabled(), false);
    await picker.command.run();
    assert.equal(picker.render(), null);
    assert.match(picker.toasts[0].message, /read-only/);
    assert.deepEqual(picker.calls, []);

    picker.update({ writable: true });
    await picker.command.run();
    picker.input("acp-manual-id", "ext-manual");
    const open = picker.find("acp-open").props;
    assert.equal(open.disabled, false);
    picker.update({ writable: false });
    assert.equal(picker.command.enabled(), false);
    assert.equal(picker.find("acp-open").props.disabled, true);
    assert.match(picker.text(), /server is read-only/);
    await open.onPress();
    assert.deepEqual(picker.calls.map((call) => call.method), ["GET", "GET"]);
    assert.deepEqual(picker.actions, []);
});

test("changing the active server blocks writes to the captured picker scope", async () => {
    const picker = setup();
    await picker.command.run();
    picker.press("session-ext-1");
    const open = picker.find("acp-open").props;
    picker.update({ server: "server-2" });
    assert.equal(picker.find("acp-open").props.disabled, true);
    await open.onPress();
    assert.match(picker.text(), /active server changed/);
    assert.deepEqual(picker.calls.map((call) => call.method), ["GET", "GET"]);
});

test("directory precedence covers routed sessions, active draft tabs, and active composers", async () => {
    const tabs = [{ active: false, directory: "/workspace/inactive" }, { active: true, directory: "/workspace/draft", kind: "draft" }];
    const activeComposer = { Active: () => true, Directory: () => "/workspace/composer" };
    const legacyComposer = { Directory: () => "/workspace/composer" };
    const inactiveComposer = { Active: () => false, Directory: () => "/workspace/default-home" };
    for (const [routed, service, activeTabs, expected] of [
        [{ directory: "/workspace/routed" }, activeComposer, tabs, "/workspace/routed"],
        [null, activeComposer, tabs, "/workspace/draft"],
        [null, activeComposer, [tabs[0]], "/workspace/composer"],
        [null, legacyComposer, [tabs[0]], "/workspace/composer"],
        [null, { Directory: () => "" }, tabs, "/workspace/draft"],
        [null, {}, tabs, "/workspace/draft"],
        [null, undefined, tabs, "/workspace/draft"],
    ]) {
        const picker = setup({ routed, composer: service, tabs: activeTabs });
        assert.equal(picker.command.enabled(), true);
        await picker.command.run();
        assert.equal(picker.calls.length, 2);
        for (const call of picker.calls) {
            assert.deepEqual(call.scope, { server: "server-1", directory: expected });
        }
    }
    for (const missing of [
        setup({ routed: null, tabs: [tabs[0]] }),
        setup({ routed: null, composer: inactiveComposer, tabs: [tabs[0]] }),
    ]) {
        assert.equal(missing.command.enabled(), false);
        await missing.command.run();
        assert.match(missing.toasts[0].message, /Open a project or session/);
        assert.deepEqual(missing.calls, []);
    }
});

test("filter and manual ID react to editor text, and selecting a row clears the manual ID", async () => {
    const picker = setup({ request: ({ path }) => path.includes("/sessions?")
        ? page([session("ext-1", "One"), session("ext-2", "Two")], "more") : backends(alpha) });
    await picker.command.run();
    assert.equal(picker.find("acp-open").props.disabled, true);
    picker.input("acp-manual-id", "   ");
    assert.equal(picker.find("acp-open").props.disabled, true);
    picker.input("acp-manual-id", "exact ID");
    assert.equal(picker.find("acp-open").props.disabled, false);
    picker.press("session-ext-1");
    assert.equal(picker.find("acp-manual-id").props.editor.Text(), "");
    picker.input("acp-filter", "EXT-2");
    assert.deepEqual(picker.ids(), ["session-ext-2"]);
    assert.equal(picker.find("acp-open").props.disabled, true);
    assert.equal(picker.find("acp-more"), undefined);
    picker.input("acp-filter", "unknown");
    assert.match(picker.text(), /No loaded sessions match this filter/);
    picker.input("acp-filter", "");
    assert.equal(picker.find("acp-open").props.disabled, false);
    assert.ok(picker.find("acp-more"));
});

test("harness switch clears both editors, selection, old pages, and inherited list errors", async () => {
    const pending = deferred();
    const picker = setup({ request: ({ path }) => {
        if (!path.includes("/sessions?")) return backends(alpha, beta);
        if (path.includes("/beta/")) return pending.promise;
        if (cursorOf(path) === "old-cursor") return page([session("old-page")], "failed-cursor");
        if (cursorOf(path)) return { ok: false, status: 502, error: "Previous page failed" };
        return page([session("same-id")], "old-cursor");
    } });
    await picker.command.run();
    picker.press("session-same-id");
    await picker.press("acp-more");
    await picker.press("acp-more");
    picker.input("acp-manual-id", "old-harness-id");
    picker.input("acp-filter", "old-harness-filter");
    assert.match(picker.text(), /Previous page failed/);
    const switching = picker.press("backend-beta");
    assert.equal(picker.find("acp-manual-id").props.editor.Text(), "");
    assert.equal(picker.find("acp-filter").props.editor.Text(), "");
    assert.equal(picker.find("acp-open").props.disabled, true);
    assert.equal(picker.find("acp-more"), undefined);
    assert.deepEqual(picker.ids(), []);
    assert.doesNotMatch(picker.text(), /Previous page failed/);
    pending.resolve(page([session("same-id")], "old-cursor"));
    await switching;
    assert.deepEqual(picker.ids(), ["session-same-id"]);
    assert.equal(picker.find("session-same-id").props.selected, false);
    assert.equal(picker.find("session-same-id").props.fill, undefined);
    assert.equal(picker.find("acp-open").props.disabled, true);
    assert.ok(picker.find("acp-more"));
});

test("switching from an unlistable harness restores the filter and ignores out-of-order harness results", async () => {
    const pending = deferred();
    let alphaCalls = 0;
    const picker = setup({ request: ({ path }) => {
        if (!path.includes("/sessions?")) return backends(alpha, beta);
        if (path.includes("/beta/")) return pending.promise;
        return ++alphaCalls === 1 ? page([], null, false) : page([session("alpha-now")]);
    } });
    await picker.command.run();
    assert.equal(picker.find("acp-filter"), undefined);
    assert.match(picker.text(), /does not advertise session listing/);
    picker.input("acp-manual-id", "old-id");
    const switching = picker.press("backend-beta");
    assert.ok(picker.find("acp-filter"));
    assert.equal(picker.find("acp-manual-id").props.editor.Text(), "");
    await picker.press("backend-alpha");
    pending.resolve(page([session("late-beta")]));
    await switching;
    assert.deepEqual(picker.ids(), ["session-alpha-now"]);
});

test("a failed Tabs.Open keeps state and retry focuses the existing wrapper before closing", async () => {
    const picker = setup({
        request: ({ method, path }) => method === "POST" ? wrapper("ses_existing", false)
            : path.includes("/sessions?") ? page([session("ext-1", "Keep this selection")]) : backends(alpha),
        openTab: () => null,
    });
    await picker.command.run();
    picker.input("acp-filter", "keep");
    picker.press("session-ext-1");
    picker.input("acp-manual-id", "ext-manual");
    await picker.press("acp-open");
    assert.match(picker.text(), /Could not open the session tab.*retry/);
    assert.equal(picker.find("acp-filter").props.editor.Text(), "keep");
    assert.equal(picker.find("acp-manual-id").props.editor.Text(), "ext-manual");
    assert.equal(picker.find("session-ext-1").props.selected, true);
    assert.equal(picker.find("session-ext-1").props.fill, "surface-selected");
    const attempted = { type: "tab.open", spec: { server: "server-1", sessionId: "ses_existing", directory: "/workspace/attached", focus: true } };
    assert.deepEqual(picker.actions, [attempted]);
    picker.update({ openTab: () => "existing-tab" });
    await picker.press("acp-open");
    assert.deepEqual(picker.actions, [attempted, attempted, { type: "dialog.close" }]);
    assert.equal(picker.render(), null);
    assert.deepEqual(picker.calls.filter((call) => call.method === "POST").map((call) => call.body), [
        { sessionId: "ext-manual" }, { sessionId: "ext-manual" },
    ]);
});

test("backend discovery distinguishes HTTP 404 from an empty enabled harness list", async () => {
    const unsupported = setup({ request: () => ({ ok: false, status: 404 }) });
    await unsupported.command.run();
    const error = flatten(unsupported.render()).find((node) => node.props.color === "status-danger");
    assert.match(error.props.text, /does not support external ACP session listing/);
    assert.equal(unsupported.calls.length, 1);
    assert.equal(unsupported.find("acp-open").props.disabled, true);
    const empty = setup({ request: () => backends() });
    await empty.command.run();
    assert.match(empty.text(), /No ACP harnesses are enabled/);
    assert.equal(empty.find("acp-manual-id"), undefined);
    assert.equal(empty.find("acp-open").props.disabled, true);
    assert.equal(empty.calls.length, 1);
});

test("manual ID recovers from a list error and retries a failed open", async () => {
    let posts = 0;
    const picker = setup({ request: ({ method, path }) => {
        if (method === "POST") return ++posts === 1 ? { ok: false, status: 503, error: "Server unavailable" } : wrapper();
        if (path.includes("/sessions?")) return { ok: false, status: 500, json: { message: "Listing failed" } };
        return backends(alpha);
    } });
    await picker.command.run();
    assert.match(picker.text(), /Listing failed/);
    picker.input("acp-manual-id", " ext-manual ");
    await picker.press("acp-open");
    assert.match(picker.text(), /Server unavailable/);
    await picker.press("acp-open");
    assert.equal(picker.render(), null);
    assert.equal(posts, 2);
    assert.deepEqual(picker.calls[2].body, { sessionId: "ext-manual" });
});

test("manual open remains usable during listing regardless of which request finishes first", async () => {
    for (const listingFirst of [true, false]) {
        const listResult = deferred();
        const openResult = deferred();
        const picker = setup({ request: ({ method, path }) => method === "POST" ? openResult.promise
            : path.includes("/sessions?") ? listResult.promise : backends(alpha) });
        const discovering = picker.command.run();
        await new Promise((done) => setImmediate(done));
        picker.input("acp-manual-id", "ext-manual");
        const opening = picker.press("acp-open");
        assert.equal(picker.find("acp-open").props.disabled, true);
        const finishList = () => listResult.resolve({ ok: false, status: 500, error: "Listing failed" });
        const finishOpen = () => openResult.resolve({ ok: false, status: 503, error: "Opening failed" });
        if (listingFirst) {
            finishList();
            await discovering;
            assert.equal(picker.find("acp-open").props.disabled, true);
            finishOpen();
        } else {
            finishOpen();
            await opening;
            assert.equal(picker.find("acp-refresh").props.disabled, true);
            finishList();
        }
        await Promise.all([discovering, opening]);
        assert.equal(picker.find("acp-open").props.disabled, false);
        assert.equal(picker.find("acp-refresh").props.disabled, false);
        assert.match(picker.text(), /Opening failed/);
    }
});

test("late discovery and list completions cannot repopulate a dismissed or newly opened picker", async () => {
    for (const delayDiscovery of [true, false]) {
        const result = deferred();
        let discovery = 0;
        const picker = setup({ request: ({ path }) => {
            if (!path.includes("/sessions?")) {
                if (++discovery === 1) return delayDiscovery ? result.promise : backends(alpha);
                return backends(beta);
            }
            return path.includes("/alpha/") ? result.promise : page([session("new")]);
        } });
        const first = picker.command.run();
        await new Promise((done) => setImmediate(done));
        assert.equal(picker.calls.length, delayDiscovery ? 1 : 2);
        picker.dismiss();
        assert.equal(picker.render(), null);
        await picker.command.run();
        result.resolve(delayDiscovery ? backends(alpha) : page([session("stale")]));
        await first;
        assert.deepEqual(picker.ids(), ["session-new"]);
        assert.equal(picker.calls.length, delayDiscovery ? 3 : 4);
    }
});

test("dismissing during an open ignores its late result and never opens a tab", async () => {
    const result = deferred();
    const picker = setup({ request: ({ method, path }) => method === "POST" ? result.promise
        : path.includes("/sessions?") ? page([session("ext-1")]) : backends(alpha) });
    await picker.command.run();
    picker.press("session-ext-1");
    const opening = picker.press("acp-open");
    assert.equal(picker.find("acp-open").props.text, "Opening…");
    picker.dismiss();
    result.resolve(wrapper());
    await opening;
    assert.equal(picker.render(), null);
    assert.deepEqual(picker.actions, []);
    assert.deepEqual(picker.calls[2].body, { sessionId: "ext-1", title: "ext-1" });
});

test("pagination deduplicates each page and stops a cursor cycle; Refresh resets the cycle guard", async () => {
    const picker = setup({ request: ({ path }) => {
        if (!path.includes("/sessions?")) return backends(alpha);
        switch (cursorOf(path)) {
            case "page-a": return page([session("1"), session("2"), session("2")], "page-b");
            case "page-b": return page([session("2"), session("3"), session("3")], "page-a");
            default: return page([session("1", "Keep first"), session("1", "Ignore later")], "page-a");
        }
    } });
    await picker.command.run();
    assert.deepEqual(picker.ids(), ["session-1"]);
    await picker.press("acp-more");
    assert.deepEqual(picker.ids(), ["session-1", "session-2"]);
    await picker.press("acp-more");
    assert.deepEqual(picker.ids(), ["session-1", "session-2", "session-3"]);
    assert.equal(picker.find("session-1").props.label, "Keep first");
    assert.equal(picker.find("acp-more"), undefined);
    assert.deepEqual(picker.calls.slice(1).map(({ path }) => cursorOf(path)), [null, "page-a", "page-b"]);
    await picker.press("acp-refresh");
    await picker.press("acp-more");
    assert.deepEqual(picker.ids(), ["session-1", "session-2"]);
});

test("a failed next page can retry and a self-repeating cursor stops after success", async () => {
    let pages = 0;
    const picker = setup({ request: ({ path }) => {
        if (!path.includes("/sessions?")) return backends(alpha);
        if (!cursorOf(path)) return page([session("1")], "same");
        return ++pages === 1 ? { ok: false, status: 503, error: "Retry this page" }
            : page([session("2")], "same");
    } });
    await picker.command.run();
    await picker.press("acp-more");
    assert.match(picker.text(), /Retry this page/);
    assert.deepEqual(picker.ids(), ["session-1"]);
    await picker.press("acp-more");
    assert.deepEqual(picker.ids(), ["session-1", "session-2"]);
    assert.equal(picker.find("acp-more"), undefined);
    assert.deepEqual(picker.calls.slice(1).map(({ path }) => cursorOf(path)), [null, "same", "same"]);
});
