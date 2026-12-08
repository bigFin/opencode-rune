const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createPicker } = require("./picker");
const { registerExternalRestore } = require("./dialog");

const here = { server: "fixture-a", directory: "/fixture/project" };
const otherServer = { ...here, server: "fixture-b" };
const otherProject = { ...here, directory: "/fixture/other" };
const ids = ["same-prefix-8761", "same-prefix-8762"];
const adapters = [
    { id: "browse", label: "Listing harness", canList: true, canRestore: true },
    { id: "manual", label: "Manual harness", canList: false, canRestore: true },
];
const rows = ids.map((externalId) => ({
    externalId, title: "Same title", directory: here.directory, updatedAt: "Yesterday",
}));
const discover = (scope) => ({ ...scope, status: "ok", adapters });
const list = (request, sessions = rows) => ({ ...request, status: "ok", sessions });
const binding = (request) => ({ ...request, sessionId: "local-result" });
const restored = (request) => ({ ...binding(request), status: "restored" });

function fixture(overrides = {}, initialScope = here) {
    let scope = initialScope;
    const calls = { discover: [], list: [], restore: [], open: [], close: [] };
    const record = (type, fallback) => (request, guard) => {
        calls[type].push(request);
        return (overrides[type] ?? fallback)(request, guard);
    };
    const picker = createPicker({
        currentScope: () => scope,
        changed() {},
        close: () => calls.close.push(true),
        discover: record("discover", discover),
        list: record("list", (request) => list(request)),
        restore: record("restore", restored),
        openBoundTab: record("open", (_, isCurrent) => isCurrent()),
    });
    const act = (type, id, source = picker.state()) => picker.act(source, { type, id });
    return {
        picker, calls, act,
        start: () => picker.start(scope),
        switchScope: (next) => { scope = next; picker.contextChanged(); },
    };
}

async function manual(overrides) {
    const run = fixture(overrides);
    await run.start();
    await run.act("adapter", "manual");
    assert.equal(run.picker.state().phase, "exact");
    return run;
}

test("pagination preserves exact IDs, deduplicates across pages and stops on an older cursor", async () => {
    const row = (externalId) => ({ externalId, title: "Same", directory: here.directory });
    const run = fixture({ list: (req) => ({
        ...list(req, req.cursor === undefined ? [row("  exact  ")] : [row("  exact  "), row(req.cursor)]),
        nextCursor: req.cursor === " two " ? " one " : req.cursor === " one " ? " two " : " one ",
    }) });
    await run.start();
    await run.act("adapter", "browse");
    await run.act("next-page");
    await run.act("next-page");
    await run.act("next-page");
    assert.deepEqual(run.calls.list.map((r) => r.cursor), [undefined, " one ", " two "]);
    assert.deepEqual(run.picker.state().rows.map((r) => r.externalId), ["  exact  ", " one ", " two "]);
    assert.equal(run.calls.restore.length, 0);
    await run.act("select", "  exact  ");
    await run.act("restore");
    assert.equal(run.calls.restore[0].externalId, "  exact  ");
});

test("the same directory and server are stale after a native scope stamp changes", async () => {
    const initial = { ...here, projectId: "project-a", stamp: "before", nonce: "one" };
    let answer;
    const run = fixture({ restore: (req) => new Promise((resolve) => { answer = () => resolve(restored(req)); }) }, initial);
    await run.start();
    await run.act("adapter", "manual");
    const pending = run.act("restore", "opaque");
    await Promise.resolve();
    run.switchScope({ ...initial, stamp: "after" });
    answer();
    await pending;
    assert.equal(run.picker.state().phase, "stale");
    assert.equal(run.calls.open.length, 0);
});

test("same-title rows stay distinct on refresh and restore the selected ID on the captured server", async () => {
    let currentRows = rows;
    const run = fixture({ list: (request) => list(request, currentRows) }, otherServer);
    await run.start();
    await run.act("adapter", "browse");
    const browse = run.picker.state();
    assert.notEqual(browse.rows[0].shortId, browse.rows[1].shortId);
    await run.act("select", ids[1]);
    await run.act("select", ids[0], browse); // A callback from a superseded render.
    currentRows = rows.slice().reverse();
    await run.act("list");
    assert.equal(run.picker.state().selected, ids[1]);
    assert.deepEqual(run.calls.restore, []);
    assert.deepEqual(run.calls.open, []);

    await run.act("restore");
    const request = { ...otherServer, adapterId: "browse", externalId: ids[1] };
    assert.deepEqual(run.calls.restore, [request]);
    assert.deepEqual(run.calls.open, [binding(request)]);
    assert.equal(run.picker.state().phase, "closed");
});

test("manual exact ID needs no list and cancel or blank input never restores", async () => {
    const run = await manual();
    await run.act("restore", "  ");
    run.picker.cancel();
    assert.deepEqual(run.calls.restore, []);
    assert.deepEqual(run.calls.open, []);

    await run.start();
    await run.act("adapter", "manual");
    const externalId = " Exact-Case ID ";
    await run.act("restore", externalId);
    const request = { ...here, adapterId: "manual", externalId };
    assert.deepEqual(run.calls.list, []);
    assert.deepEqual(run.calls.restore, [request]);
    assert.deepEqual(run.calls.open, [binding(request)]);
});

test("malformed success or busy refusal never opens a tab and leaves the picker usable", async (t) => {
    const cases = [
        ["empty local ID", (req) => ({ ...restored(req), sessionId: "" }), /not confirmed/],
        ["external ID echoed as local ID", (req) => ({ ...restored(req), sessionId: req.externalId }), /not confirmed/],
        ["wrong confirmed server", (req) => ({ ...restored(req), server: otherServer.server }), /not confirmed/],
        ["wrong confirmed project", (req) => ({ ...restored(req), directory: otherProject.directory }), /not confirmed/],
        ["busy refusal", () => ({ status: "busy" }), /still open in its original harness/],
    ];
    for (const [name, restore, message] of cases) {
        await t.test(name, async () => {
            const run = await manual({ restore });
            await run.act("restore", ids[0]);
            assert.equal(run.picker.state().phase, "exact");
            assert.match(run.picker.state().error, message);
            assert.equal(run.calls.restore.length, 1);
            assert.deepEqual(run.calls.open, []);
            assert.deepEqual(run.calls.close, []);
        });
    }
});

test("switching server or project invalidates pending restore, even if scope switches back", async (t) => {
    for (const [name, scopes] of [
        ["server", [otherServer]],
        ["project", [otherProject]],
        ["server and back", [otherServer, here]],
    ]) {
        await t.test(name, async () => {
            const reply = Promise.withResolvers();
            const run = await manual({ restore: (request) => reply.promise.then(() => restored(request)) });
            const pending = run.act("restore", ids[0]);
            await Promise.resolve();
            for (const scope of scopes) run.switchScope(scope);
            reply.resolve();
            await pending;
            assert.deepEqual(run.calls.restore, [{ ...here, adapterId: "manual", externalId: ids[0] }]);
            assert.deepEqual(run.calls.open, []);
            assert.equal(run.picker.state().phase, "stale");
        });
    }
});

test("double activation sends only one restore and opens only one binding", async () => {
    const reply = Promise.withResolvers();
    const run = await manual({ restore: (request) => reply.promise.then(() => restored(request)) });
    const ready = run.picker.state();
    const pending = run.act("restore", ids[0], ready);
    await run.act("restore", ids[0], ready);
    await run.act("restore", ids[1]);
    assert.equal(run.calls.restore.length, 1);
    assert.deepEqual(run.calls.open, []);
    reply.resolve();
    await pending;
    assert.deepEqual(run.calls.open, [binding(run.calls.restore[0])]);
});

test("navigation failure retries the confirmed local binding without restoring again", async () => {
    let attempts = 0;
    const run = await manual({ open: (_, isCurrent) => ++attempts > 1 && isCurrent() });
    await run.act("restore", ids[0]);
    assert.equal(run.picker.state().phase, "open-failed");
    await run.act("restore", ids[1]);
    await run.act("retry-open");
    assert.equal(run.calls.restore.length, 1);
    const target = binding(run.calls.restore[0]);
    assert.deepEqual(run.calls.open, [target, target]);
    assert.deepEqual(run.calls.close, [true]);
});

test("the dialog filters by full ID and removes both open paths when a scoped refresh revokes restore", async (t) => {
    const queue = [];
    const originalTask = globalThis.task;
    globalThis.task = { spawn: (fn) => queue.push(fn()) };
    t.after(() => {
        if (originalTask === undefined) delete globalThis.task;
        else globalThis.task = originalTask;
    });
    async function flush() {
        while (queue.length) await queue.shift();
    }
    let shown = false;
    let dialog;
    let command;
    const calls = [];
    let canRestore = true;
    const signal = { Connect() {}, Fire() {} };
    const services = {
        Dialog: { Open: () => { shown = true; }, Close: () => { shown = false; }, IsOpen: () => shown },
        Servers: { Current: () => here.server, Changed: signal },
        Composer: { Directory: () => here.directory },
        Sessions: { Routed: () => null, RoutedChanged: signal },
        Tabs: { Changed: signal, Open: () => assert.fail("Raw Tabs.Open is not guarded navigation") },
    };
    const ctx = {
        GetService: (key) => services[key],
        CreateSignal: () => signal,
        CreateEditor: () => {
            let text = "";
            return { Text: () => text, SetText: (value) => { text = value; }, Changed: signal };
        },
        AddDialog: (spec) => { dialog = spec; },
        AddCommand: (spec) => { command = spec; },
    };
    const ui = new Proxy({}, { get: (_, kind) => (props, children) => ({ kind, props, children }) });
    function flatten(node) {
        return [node, ...(Array.isArray(node.children) ? node.children.flatMap(flatten) : [])];
    }
    const find = (key) => flatten(dialog.render()).find((node) => node.props?.key === key);
    registerExternalRestore(ctx, {
        discover: (scope) => ({ ...discover(scope), adapters: [{ ...adapters[0], canRestore }, adapters[1]] }),
        list: (request) => list(request),
        restore: (request) => { calls.push(["restore", request]); return restored(request); },
        openBoundTab: (target, isCurrent) => {
            if (!isCurrent()) return false;
            calls.push(["open", target]);
            return true;
        },
    }, ui);

    assert.equal(command.title, "Open external session");
    await command.run();
    find("restore-adapter").props.onChange({ value: "browse" });
    await flush();
    assert.notEqual(find(`restore-row-${ids[0]}`).props.label, find(`restore-row-${ids[1]}`).props.label);
    assert.equal(find("restore").props.disabled, true);
    find("restore-search").props.editor.SetText(ids[1]);
    assert.equal(find(`restore-row-${ids[0]}`), undefined);
    find(`restore-row-${ids[1]}`).props.onKey();
    await flush();
    assert(flatten(dialog.render()).some((node) => node.props === `Selected session ID: ${ids[1]}`));
    assert.deepEqual(calls, []);
    assert.equal(find("restore").props.disabled, false);
    const cachedOpen = find("restore").props.onPress;
    canRestore = false;
    find("list").props.onPress();
    await flush();
    assert(flatten(dialog.render()).some((node) => typeof node.props === "string" &&
        node.props.includes("New restores are unavailable")));
    assert.equal(find("exact"), undefined);
    assert.equal(find("restore"), undefined);
    find(`restore-row-${ids[1]}`).props.onKey();
    await flush();
    find(`restore-row-${ids[1]}`).props.onPress();
    cachedOpen();
    await flush();
    assert.deepEqual(calls, []);
    canRestore = true;
    find("list").props.onPress();
    await flush();
    assert.equal(find("restore").props.disabled, false);
    find("restore").props.onPress();
    await flush();
    const request = { ...here, adapterId: "browse", externalId: ids[1] };
    assert.deepEqual(calls, [["restore", request], ["open", binding(request)]]);
    assert.equal(shown, false);
});

test("browse-only activation dispatches nothing; pagination and refresh retain the scoped exact selection", async () => {
    const scope = { ...otherServer, projectId: "project-b", stamp: "stamp-b", nonce: "nonce-b" };
    const run = fixture({
        discover: (request) => ({ ...discover(request), adapters: [{ ...adapters[0], canRestore: false }, adapters[1]] }),
        list: (request) => ({ ...list(request), nextCursor: request.cursor ? undefined : " next " }),
    }, scope);
    await run.start();
    await run.act("adapter", "browse");
    await run.act("select", ids[1]);
    await run.act("restore", ids[1]);
    await run.act("exact");
    assert.equal(run.calls.discover.length, 1);
    assert.equal(run.calls.list.length, 1);
    assert.equal(run.picker.state().phase, "browse");
    await run.act("next-page");
    await run.act("list");
    assert.equal(run.picker.state().selected, ids[1]);
    assert.deepEqual(run.calls.list, [undefined, " next ", undefined].map((cursor) => ({
        ...scope, adapterId: "browse", ...(cursor === undefined ? {} : { cursor }),
    })));
    assert.deepEqual(run.calls.restore, []);
    assert.deepEqual(run.calls.open, []);
});

test("the pre-open check fails closed on revocation, malformed catalog, and stale scope", async (t) => {
    for (const reason of ["revoked", "unconfirmed", "wrong project", "stale", "listing revoked"]) {
        await t.test(reason, async () => {
            const hereProject = { ...here, projectId: "here" };
            const reply = Promise.withResolvers();
            let checks = 0;
            const run = fixture({ discover: (scope) => ++checks === 1 ? discover(scope) : reply.promise }, hereProject);
            await run.start();
            await run.act("adapter", "browse");
            await run.act("select", ids[0]);
            const opening = run.act("restore");
            if (reason === "stale") {
                run.switchScope(otherServer);
                run.switchScope(hereProject);
            }
            const confirmed = discover(hereProject);
            if (reason === "revoked") confirmed.adapters = [{ ...adapters[0], canRestore: false }, adapters[1]];
            if (reason === "listing revoked") confirmed.adapters = [{ ...adapters[0], canList: false }, adapters[1]];
            if (reason === "unconfirmed") confirmed.adapters = [{ ...adapters[0], canRestore: undefined }];
            if (reason === "wrong project") confirmed.projectId = "not-here";
            reply.resolve(confirmed);
            await opening;
            assert.deepEqual(run.calls.restore, []);
            assert.deepEqual(run.calls.open, []);
            assert.equal(run.picker.state().phase, {
                revoked: "browse", unconfirmed: "blocked", "wrong project": "blocked", stale: "stale", "listing revoked": "exact",
            }[reason]);
            if (reason === "revoked") assert.equal(run.picker.state().selected, ids[0]);
        });
    }
});
