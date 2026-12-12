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
    let popover;
    let dialog;
    const slots = new Map();
    let popoverOpen = false;
    let dialogOpen = false;
    let dirty = true;
    let tree = null;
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
        Popover: {
            Open: (spec) => {
                actions.push({ type: "popover.open", spec });
                popoverOpen = true;
                invalidate();
            },
            Close: () => {
                if (popoverOpen) actions.push({ type: "popover.close" });
                popoverOpen = false;
                invalidate();
            },
            IsOpen: (id) => popoverOpen && id === "picker",
        },
        Dialog: {
            Open: (id) => {
                actions.push({ type: "dialog.open", id });
                dialogOpen = true;
                invalidate();
            },
            Close: () => {
                if (dialogOpen) actions.push({ type: "dialog.close" });
                dialogOpen = false;
                invalidate();
            },
            IsOpen: (id) => dialogOpen && id === "open",
        },
        Toast: { Error: (title, message) => { toasts.push({ title, message }); } },
    };
    const ctx = {
        GetService: (name) => services[name],
        AddCommand: (spec) => { command = spec; },
        AddSlot: (spec) => { slots.set(spec.at, spec); },
        AddPopover: (spec) => { popover = spec; },
        AddDialog: (spec) => { dialog = spec; },
        CreateSignal: () => ({ Fire: invalidate, Version: () => 0 }),
        CreateEditor: (initial) => {
            let text = initial;
            const editor = {
                Text: () => { editorsRead.add(editor); return text; },
                SetText: (value) => {
                    text = value;
                    if (editorsRead.has(editor)) invalidate();
                },
            };
            return editor;
        },
    };
    const node = (type, props, children = []) => ({ type, props: props || {}, children });
    const ui = {
        box: (props, children) => node("box", props, children),
        row: (props, children) => node("row", props, children),
        col: (props, children) => node("col", props, children),
        divider: (props) => node("divider", props),
        icon: (name, props) => node("icon", { ...props, name }),
        iconButton: (props) => node("iconButton", props),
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
        if (!popoverOpen && !dialogOpen) return null;
        if (dirty) {
            editorsRead.clear();
            tree = popoverOpen ? popover.render({}, {}) : dialog.render({}, {});
            dirty = false;
        }
        return tree;
    }
    function renderSidebar(props = {}) {
        return slots.get("sidebar.section").render({}, props);
    }
    function findSidebarEntry(props = {}) {
        const tree = renderSidebar(props);
        return tree ? flatten(tree).find((n) => n.props.key === "acp-sidebar-entry") : null;
    }
    function find(key) {
        return flatten(render()).find((n) => n.props.key === key);
    }
    return {
        command, render, renderSidebar, findSidebarEntry, find, calls, actions, toasts,
        openFromSidebar: (props = {}) => findSidebarEntry(props).props.onPress(),
        press: (key) => {
            const target = find(key);
            assert.ok(
                target && (target.type === "button" || target.type === "option" || target.type === "iconButton"),
                `Missing interactive control: ${key}`,
            );
            assert.notEqual(target.props.disabled, true, `Disabled control: ${key}`);
            return target.props.onPress();
        },
        input: (key, value) => {
            const field = find(key);
            assert.equal(field?.type, "field", `Missing field: ${key}`);
            assert.notEqual(field.props.disabled, true, `Disabled field: ${key}`);
            field.props.editor.SetText(value);
        },
        submitField: (key) => {
            const field = find(key);
            assert.equal(field?.type, "field", `Missing field: ${key}`);
            assert.equal(typeof field.props.onSubmit, "function", `Missing onSubmit: ${key}`);
            return field.props.onSubmit();
        },
        text: () => flatten(render()).filter((n) => n.type === "text").map((n) => n.props.text).join("\n"),
        ids: () => (find("acp-session-list")?.children ?? []).map((n) => n.props.key),
        dismissPopoverOutside: () => {
            popoverOpen = false;
            invalidate();
        },
        dismissDialog: () => {
            dialogOpen = false;
            dialog.onDismiss();
        },
        update: (updates) => { Object.assign(settings, updates); invalidate(); },
    };
}

test("sidebar entry opens a right-anchored flyout popover beside the sidebar row and hides when offline", async () => {
    const picker = setup();
    assert.equal(picker.render(), null);

    const sidebarRoot = picker.renderSidebar({ server: "server-1", directory: "/workspace/routed" });
    assert.notEqual(sidebarRoot.props.key, "acp-sidebar-entry");
    const closedRow = picker.findSidebarEntry({ server: "server-1", directory: "/workspace/routed" });
    assert.equal(closedRow.props.key, "acp-sidebar-entry");
    assert.equal(closedRow.props.role, "button");
    assert.equal(closedRow.props.fill, undefined);

    await closedRow.props.onPress();
    assert.deepEqual(picker.actions[0], {
        type: "popover.open",
        spec: {
            id: "picker",
            anchorKey: "acp-sidebar-entry",
            triggerKey: "acp-sidebar-entry",
            side: "right",
            align: "start",
            gap: 8,
        },
    });
    assert.ok(picker.find("acp-popover-card"));
    assert.equal(picker.find("acp-popover-card").props.w, 380);
    assert.equal(picker.find("acp-popover-card").props.shadow, "floating");
    const openRow = picker.findSidebarEntry({ server: "server-1", directory: "/workspace/routed" });
    assert.equal(openRow.props.fill, "surface-selected");

    // Clicking the sidebar row again toggles the popover closed.
    await openRow.props.onPress();
    assert.equal(picker.render(), null);

    picker.update({ live: false });
    assert.equal(picker.renderSidebar({}), null);
});

test("sidebar popover uses listbox options, explicit keys, shortTail IDs, and bounded scrolling", async () => {
    const picker = setup({ request: ({ path }) => path.includes("/sessions?")
        ? page(Array.from({ length: 100 }, (_, i) => session(`sess-scroll-${String(i).padStart(4, "0")}`, `Thread ${i}`)), "more")
        : backends(alpha, beta) });
    await picker.openFromSidebar();

    const root = picker.render();
    const content = picker.find("acp-panel-content");
    const contentKeys = content.children.map((child) => child.props.key);
    assert.equal(contentKeys.every((key) => typeof key === "string" && key.length > 0), true);
    assert.equal(new Set(contentKeys).size, contentKeys.length);

    const list = picker.find("acp-session-list");
    assert.equal(list.type, "listbox");
    assert.equal(list.props.focusGroup, true);
    assert.equal(list.props.scrollY, true);
    assert.equal(list.props.maxH, 240);
    assert.equal(list.props.shrink, true);
    assert.equal(picker.ids().length, 100);
    assert.equal(flatten(list).includes(picker.find("acp-manual-id")), false);
    assert.equal(flatten(list).includes(picker.find("acp-open")), false);
    assert.match(picker.text(), /Searches loaded sessions only/);
    assert.match(picker.text(), /Attaches without sending a prompt/);
    assert.match(picker.text(), /Project matching depends on the harness/);

    const nodes = flatten(root);
    const options = nodes.filter((n) => n.type === "option");
    assert.equal(options.length, 100);
    assert.equal(options[0].props.label, "Thread 0");
    assert.equal(options[0].children[1].props.text, "…oll-0000");
    assert.equal(options[99].children[1].props.text, "…oll-0099");

    const buttons = nodes.filter((n) => n.type === "button");
    assert.equal(buttons.length, 5);
    for (const { props } of buttons) {
        assert.ok(props.text);
        assert.equal(typeof props.onPress, "function");
        assert.equal("onClick" in props || "label" in props, false);
        assert.ok(["primary", "neutral", "ghost"].includes(props.variant));
    }

    picker.press("acp-close");
    assert.equal(picker.render(), null);
});

test("read-only allows browsing sessions but blocks opening without sending a POST", async () => {
    const picker = setup({ writable: false });
    assert.equal(picker.command.enabled(), true);
    await picker.openFromSidebar();
    assert.deepEqual(picker.ids(), ["session-ext-1"]);
    assert.match(picker.text(), /server is read-only/);
    picker.input("acp-manual-id", "ext-manual");
    assert.equal(picker.find("acp-open").props.disabled, true);
    await picker.submitField("acp-manual-id");
    assert.deepEqual(picker.calls.map((call) => call.method), ["GET", "GET"]);

    picker.update({ writable: true });
    const open = picker.find("acp-open").props;
    assert.equal(open.disabled, false);
    picker.update({ writable: false });
    await open.onPress();
    assert.deepEqual(picker.calls.map((call) => call.method), ["GET", "GET"]);
    assert.equal(picker.actions.some((a) => a.type === "tab.open"), false);
});

test("changing the active server blocks writes to the captured scope", async () => {
    const picker = setup();
    await picker.openFromSidebar();
    picker.press("session-ext-1");
    const open = picker.find("acp-open").props;
    picker.update({ server: "server-2" });
    assert.equal(picker.find("acp-open").props.disabled, true);
    await open.onPress();
    assert.match(picker.text(), /active server changed/);
    assert.deepEqual(picker.calls.map((call) => call.method), ["GET", "GET"]);
});

test("directory precedence covers routed sessions, active draft tabs, slot props, and active composers", async () => {
    const tabs = [{ active: false, directory: "/workspace/inactive" }, { active: true, directory: "/workspace/draft", kind: "draft" }];
    const activeComposer = { Active: () => true, Directory: () => "/workspace/composer" };
    const legacyComposer = { Directory: () => "/workspace/composer" };
    const inactiveComposer = { Active: () => false, Directory: () => "/workspace/default-home" };
    for (const [routed, service, activeTabs, sidebarProps, expected] of [
        [{ directory: "/workspace/routed" }, activeComposer, tabs, { directory: "/workspace/home" }, "/workspace/routed"],
        [null, activeComposer, tabs, { directory: "/workspace/home" }, "/workspace/draft"],
        [null, activeComposer, [tabs[0]], { directory: "/workspace/home" }, "/workspace/home"],
        [null, activeComposer, [tabs[0]], {}, "/workspace/composer"],
        [null, legacyComposer, [tabs[0]], {}, "/workspace/composer"],
        [null, { Directory: () => "" }, tabs, {}, "/workspace/draft"],
        [null, undefined, tabs, {}, "/workspace/draft"],
    ]) {
        const picker = setup({ routed, composer: service, tabs: activeTabs });
        await picker.openFromSidebar(sidebarProps);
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

    // Reopening immediately on a just-opened wrapper tab whose metadata hasn't synced yet keeps its directory.
    const pendingSync = setup({ routed: { directory: "/workspace/start" } });
    await pendingSync.openFromSidebar();
    pendingSync.press("session-ext-1");
    await pendingSync.press("acp-open");
    pendingSync.update({ routed: null, tabs: [{ active: true, kind: "session", sessionId: "ses_wrapper", directory: "" }] });
    assert.equal(pendingSync.findSidebarEntry({}).props.disabled, false);
    await pendingSync.openFromSidebar();
    assert.deepEqual(pendingSync.calls.slice(-1)[0].scope, { server: "server-1", directory: "/workspace/attached" });
});

test("filter and manual ID react to editor text, and selecting a row clears the manual ID", async () => {
    const picker = setup({ request: ({ path }) => path.includes("/sessions?")
        ? page([session("ext-1", "One"), session("ext-2", "Two")], "more") : backends(alpha) });
    await picker.openFromSidebar();
    assert.equal(picker.find("acp-open").props.disabled, true);
    assert.equal(picker.find("acp-filter").props.clearable, false);
    picker.input("acp-manual-id", "   ");
    assert.equal(picker.find("acp-open").props.disabled, true);
    picker.input("acp-manual-id", "exact ID");
    assert.equal(picker.find("acp-open").props.disabled, false);
    picker.press("session-ext-1");
    assert.equal(picker.find("acp-manual-id").props.editor.Text(), "");
    picker.input("acp-filter", "EXT-2");
    assert.equal(picker.find("acp-filter").props.clearable, true);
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
    await picker.openFromSidebar();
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
    await picker.openFromSidebar();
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

test("a failed Tabs.Open keeps state and retry focuses the existing wrapper before closing the popover", async () => {
    const picker = setup({
        request: ({ method, path }) => method === "POST" ? wrapper("ses_existing", false)
            : path.includes("/sessions?") ? page([session("ext-1", "Keep this selection")]) : backends(alpha),
        openTab: () => null,
    });
    await picker.openFromSidebar();
    picker.input("acp-filter", "keep");
    picker.press("session-ext-1");
    picker.input("acp-manual-id", "ext-manual");
    await picker.press("acp-open");
    assert.match(picker.text(), /Could not open the session tab.*retry/);
    assert.equal(picker.find("acp-filter").props.editor.Text(), "keep");
    assert.equal(picker.find("acp-manual-id").props.editor.Text(), "ext-manual");
    assert.equal(picker.find("session-ext-1").props.selected, true);
    const attempted = { type: "tab.open", spec: { server: "server-1", sessionId: "ses_existing", directory: "/workspace/attached", focus: true } };
    assert.deepEqual(picker.actions.slice(1), [attempted]);
    picker.update({ openTab: () => "existing-tab" });
    await picker.press("acp-open");
    assert.deepEqual(picker.actions.slice(1), [attempted, attempted, { type: "popover.close" }]);
    assert.equal(picker.render(), null);
    assert.deepEqual(picker.calls.filter((call) => call.method === "POST").map((call) => call.body), [
        { sessionId: "ext-manual" }, { sessionId: "ext-manual" },
    ]);
});

test("command palette opens the dialog fallback and closes cleanly on submit", async () => {
    const picker = setup();
    await picker.command.run();
    assert.deepEqual(picker.actions[0], { type: "dialog.open", id: "open" });
    assert.equal(picker.find("acp-popover-card"), undefined);
    picker.press("session-ext-1");
    await picker.press("acp-open");
    assert.equal(picker.render(), null);
    assert.equal(picker.actions.some((a) => a.type === "dialog.close"), true);
    assert.equal(picker.actions.some((a) => a.type === "tab.open"), true);
});

test("backend discovery distinguishes HTTP 404 from an empty enabled harness list", async () => {
    const unsupported = setup({ request: () => ({ ok: false, status: 404 }) });
    await unsupported.openFromSidebar();
    const error = flatten(unsupported.render()).find((n) => n.props.color === "status-danger");
    assert.match(error.props.text, /does not support external ACP session listing/);
    assert.equal(unsupported.calls.length, 1);
    assert.equal(unsupported.find("acp-open"), undefined);

    const empty = setup({ request: () => backends() });
    await empty.openFromSidebar();
    assert.match(empty.text(), /No ACP harnesses are enabled/);
    assert.equal(empty.find("acp-manual-id"), undefined);
    assert.equal(empty.find("acp-open"), undefined);
    assert.equal(empty.calls.length, 1);
});

test("manual ID recovers from a list error and supports Enter submit retry", async () => {
    let posts = 0;
    const picker = setup({ request: ({ method, path }) => {
        if (method === "POST") return ++posts === 1 ? { ok: false, status: 503, error: "Server unavailable" } : wrapper();
        if (path.includes("/sessions?")) return { ok: false, status: 500, json: { message: "Listing failed" } };
        return backends(alpha);
    } });
    await picker.openFromSidebar();
    assert.match(picker.text(), /Listing failed/);
    picker.input("acp-manual-id", " ext-manual ");
    await picker.submitField("acp-manual-id");
    assert.match(picker.text(), /Server unavailable/);
    await picker.submitField("acp-manual-id");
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
        const discovering = picker.openFromSidebar();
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

test("dismissing the popover outside during discovery, listing, or open ignores late completions", async () => {
    const openResult = deferred();
    const picker = setup({ request: ({ method, path }) => method === "POST" ? openResult.promise
        : path.includes("/sessions?") ? page([session("ext-1")]) : backends(alpha) });
    await picker.openFromSidebar();
    picker.press("session-ext-1");
    const opening = picker.press("acp-open");
    assert.equal(picker.find("acp-open").props.text, "Opening…");
    // Host closes popover via outside click / Escape without calling JS onDismiss.
    picker.dismissPopoverOutside();
    openResult.resolve(wrapper());
    await opening;
    assert.equal(picker.render(), null);
    assert.equal(picker.actions.some((a) => a.type === "tab.open"), false);
    assert.deepEqual(picker.calls[2].body, { sessionId: "ext-1", title: "ext-1" });
});

test("late discovery and list completions cannot repopulate a dismissed or reopened dialog", async () => {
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
        picker.dismissDialog();
        assert.equal(picker.render(), null);
        await picker.command.run();
        result.resolve(delayDiscovery ? backends(alpha) : page([session("stale")]));
        await first;
        assert.deepEqual(picker.ids(), ["session-new"]);
        assert.equal(picker.calls.length, delayDiscovery ? 3 : 4);
    }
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
    await picker.openFromSidebar();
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
    await picker.openFromSidebar();
    await picker.press("acp-more");
    assert.match(picker.text(), /Retry this page/);
    assert.deepEqual(picker.ids(), ["session-1"]);
    await picker.press("acp-more");
    assert.deepEqual(picker.ids(), ["session-1", "session-2"]);
    assert.equal(picker.find("acp-more"), undefined);
    assert.deepEqual(picker.calls.slice(1).map(({ path }) => cursorOf(path)), [null, "same", "same"]);
});
