const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createExternalRestoreTransport } = require("./api");
const { registerExternalRestoreWithServer } = require("./dialog");

const base = "/api/experimental/external-session";
const scope = { server: "server-a", directory: "/fixtures/A & café+#?%", projectId: "project-a" };
const adapter = { id: " Exact Adapter ", name: "Fixture Harness", exactID: true, listing: false };
const selection = { adapterId: adapter.id, externalId: "  Case-Sensitive-ID  " };
const localID = "ses_fixture";
const expectedQuery = "?directory=%2Ffixtures%2FA%20%26%20caf%C3%A9%2B%23%3F%25";
const location = { directory: scope.directory, workspaceID: null, projectID: scope.projectId };
const goodCatalog = (adapters = [adapter]) => ({ location, data: { adapters } });
const goodOpen = {
    location,
    data: {
        sessionID: localID, adapterID: selection.adapterId, externalSessionID: selection.externalId,
        readOnly: true, history: "unavailable",
    },
};
const ok = (json) => ({ ok: true, status: 200, json });
const bad = (status, _tag, extra = {}) => ({ ok: false, status, json: { _tag, message: "Untrusted message: busy, missing, etc.", ...extra } });

function recorder(...answers) {
    const calls = [];
    const server = {
        EncodeUri: encodeURIComponent,
        RequestAsync: async (...args) => {
            calls.push(args);
            const answer = answers.shift();
            if (answer instanceof Error) throw answer;
            return answer;
        },
    };
    return { calls, server, transport: createExternalRestoreTransport(server) };
}

test("uses one explicit Rune request per operation and preserves the exact directory and opaque IDs", async () => {
    const { transport, calls } = recorder(ok(goodCatalog()), ok(goodOpen));
    assert.deepEqual(await transport.discover(scope), {
        status: "ok", ...scope, adapters: [{ id: adapter.id, label: adapter.name, canList: false, canRestore: true }],
    });
    assert.deepEqual(await transport.list({ ...scope, ...selection }), { status: "unsupported" });
    assert.deepEqual(await transport.restore({ ...scope, ...selection }), {
        status: "restored", ...scope, ...selection, sessionId: localID,
    });
    assert.deepEqual(calls, [
        ["GET", base + expectedQuery, null, { server: scope.server, timeout: 15 }],
        ["POST", `${base}/open${expectedQuery}`, {
            adapterID: selection.adapterId, externalSessionID: selection.externalId,
        }, { server: scope.server, timeout: 60 }],
    ]);
});

test("rejects invalid local scope and invalid selection without dispatching", async () => {
    const { transport, calls } = recorder();
    for (const invalid of [
        { ...scope, server: "" }, { ...scope, server: " \t" }, { ...scope, server: undefined },
        { ...scope, directory: "" }, { ...scope, directory: "relative" }, { ...scope, directory: "/bad\0dir" },
    ]) {
        assert.notEqual((await transport.discover(invalid)).status, "ok");
        assert.notEqual((await transport.restore({ ...invalid, ...selection })).status, "restored");
    }
    for (const input of [
        { projectId: undefined }, { externalId: " " }, { adapterId: " ".repeat(4) },
        { adapterId: "x".repeat(257) }, { externalId: "x".repeat(4097) },
    ]) {
        assert.deepEqual(await transport.restore({ ...scope, ...selection, ...input }), { status: "invalid-request" });
    }
    assert.deepEqual(calls, []);
});

test("sends absolute Windows directories as given, without guessing the server's path flavor", async () => {
    for (const directory of ["D:\\Work Files\\Project", "\\\\fixture\\share\\project"]) {
        const { transport, calls } = recorder(ok({ ...goodCatalog([]), location: { ...location, directory } }));
        assert.equal((await transport.discover({ ...scope, directory })).status, "ok");
        assert.equal(calls[0][1], `${base}?directory=${encodeURIComponent(directory)}`);
    }
});

test("empty catalog and 503 do not retry; explicit discovery can see a server become ready", async () => {
    const { transport, calls } = recorder({ ok: false, status: 503 }, ok(goodCatalog([])), ok(goodCatalog()));
    assert.deepEqual(await transport.discover(scope), { status: "server-not-ready" });
    assert.equal(calls.length, 1);
    assert.deepEqual(await transport.discover(scope), { status: "ok", ...scope, adapters: [] });
    assert.equal(calls.length, 2);
    assert.equal((await transport.discover(scope)).adapters.length, 1);
    assert.equal(calls.length, 3);
    assert(calls.every(([method, , , options]) => method === "GET" && options.server === scope.server));
});

test("only a matching local catalog with explicit boolean capabilities is accepted", async () => {
    const samples = [
        { ...goodCatalog(), location: { ...location, projectID: "different-project" } },
        { ...goodCatalog(), location: { ...location, projectID: "" } },
        { ...goodCatalog(), location: { ...location, workspaceID: "remote" } },
        { ...goodCatalog(), location: { directory: location.directory, projectID: location.projectID } },
        goodCatalog([{ ...adapter, listing: "true" }]),
        goodCatalog([{ ...adapter, exactID: "false" }]),
        goodCatalog([{ ...adapter, exactID: undefined }]),
        goodCatalog([{ ...adapter, id: "" }]),
        goodCatalog([adapter, adapter]),
    ];
    const { transport, calls } = recorder(...samples.map(ok));
    for (const _ of samples) assert.deepEqual(await transport.discover(scope), { status: "invalid-response" });
    assert.equal(calls.length, samples.length);
});

test("a listing-capable catalog still supports manual exact open without calling list", async () => {
    const { transport, calls } = recorder(ok(goodCatalog([{ ...adapter, listing: true }])), ok(goodOpen));
    assert.equal((await transport.discover(scope)).adapters[0].canList, false);
    assert.equal((await transport.restore({ ...scope, ...selection })).sessionId, localID);
    assert.deepEqual(calls.map(([method]) => method), ["GET", "POST"]);
});

test("browse-only Codex coexists with exact-only Antigravity and uses the exact scoped list DTO", async () => {
    const codex = { ...adapter, id: "codex-acp", listing: true, exactID: false };
    const agy = { ...adapter, id: "antigravity", listing: true };
    const cursor = " old +/? é ";
    const data = { adapterID: codex.id, sessions: [{ externalSessionID: selection.externalId, title: "Same" },
        { externalSessionID: "other" }], nextCursor: " next " };
    const { transport, calls } = recorder(ok(goodCatalog([codex, agy])), ok({ location, data }));
    assert.deepEqual((await transport.discover(scope, true)).adapters.map(({ canList, canRestore }) =>
        [canList, canRestore]), [[true, false], [false, true]]);
    assert.deepEqual(await transport.list({ ...scope, adapterId: agy.id }), { status: "unsupported" });
    const result = await transport.list({ ...scope, adapterId: codex.id, cursor });
    assert.deepEqual(result.sessions.map((row) => row.externalId), [selection.externalId, "other"]);
    assert.equal(result.nextCursor, " next ");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].slice(0, 3), ["POST", `${base}/list${expectedQuery}`, { adapterID: codex.id, cursor }]);
    assert.equal(calls[1][3].server, scope.server);
});

test("list rejects cross-project, over-limit, repeated cursor and non-projected rows", async () => {
    const sel = { ...scope, adapterId: "codex-acp", cursor: "previous" };
    const row = { externalSessionID: "exact" };
    const data = { adapterID: sel.adapterId, sessions: [row] };
    const samples = [
        { location: { ...location, projectID: "other" }, data },
        ...[
            { nextCursor: sel.cursor }, { nextCursor: null }, { adapterID: "other" },
            { sessions: [row, row] }, { sessions: [{ ...row, cwd: "/hidden" }] },
            { sessions: [{ ...row, title: "é".repeat(257) }] },
            { sessions: [{ externalSessionID: "é".repeat(2049) }] },
            { sessions: Array.from({ length: 51 }, (_, i) => ({ externalSessionID: String(i) })) },
        ].map((patch) => ({ location, data: { ...data, ...patch } })),
    ];
    const { transport } = recorder(...samples.map(ok));
    for (const _ of samples) assert.deepEqual(await transport.list(sel), { status: "invalid-response" });
});

test("open rejects every partial or mismatched 200, including at the same path with a different project", async () => {
    const malformed = [
        undefined,
        { ...goodOpen, server: scope.server }, // A wire server key is not the identity source.
        { ...goodOpen, location: { ...location, directory: "/different" } },
        { ...goodOpen, location: { ...location, projectID: "other-project-same-path" } },
        { ...goodOpen, location: { ...location, workspaceID: "remote" } },
        ...[
            { sessionID: "" }, { sessionID: selection.externalId }, { sessionID: undefined },
            { externalSessionID: selection.externalId.trim() }, { adapterID: selection.adapterId.trim() },
            { readOnly: false }, { history: "replayed" },
        ].map((patch) => ({ ...goodOpen, data: { ...goodOpen.data, ...patch } })),
    ];
    const { transport, calls } = recorder(...malformed.map(ok), { ok: true, status: 201, json: goodOpen });
    for (let i = 0; i <= malformed.length; i++) {
        assert.deepEqual(await transport.restore({ ...scope, ...selection }), { status: "invalid-response" });
    }
    assert.equal(calls.length, malformed.length + 1);
});

test("classifies failures only by the HTTP status, declared tag, and reason, with no retry or failover", async (t) => {
    for (const [label, reply, status] of [
        ["invalid query", bad(400, "InvalidRequestError", { field: "directory", kind: null }), "invalid-request"],
        ["malformed invalid query", bad(400, "InvalidRequestError", { field: [] }), "invalid-response"],
        ["auth", bad(401, "UnauthorizedError"), "unauthorized"],
        ["origin", bad(403, "ForbiddenError"), "forbidden"],
        ["location", bad(404, "LocationNotFoundError", { location: { directory: scope.directory } }), "location-not-found"],
        ...[
            ["disabled", "unavailable"], ["adapter-unavailable", "adapter-unavailable"],
            ["unsupported-location", "unsupported-location"], ["wrong-reason", "invalid-response"],
        ].map(([reason, expected]) => [
            `unavailable: ${reason}`, bad(404, "ExternalRestoreUnavailableError", { reason }), expected,
        ]),
        ...[
            ["missing", "not-found"], ["busy", "busy"], ["unsupported", "unsupported"],
            ["refused", "refused"], ["wrong-reason", "invalid-response"],
        ].map(([reason, expected]) => [
            `rejection: ${reason}`, bad(409, "ExternalRestoreRejectedError", { reason }), expected,
        ]),
        ["untrusted message", bad(409, "ExternalRestoreRejectedError"), "invalid-response"],
        ["wrong status", bad(404, "ExternalRestoreRejectedError", { reason: "busy" }), "invalid-response"],
        ["unknown outcome", bad(502, "ExternalRestoreUnknownError"), "unknown"],
        ["malformed unknown", bad(502, "ExternalRestoreUnknownError", { reason: "busy" }), "invalid-response"],
        ["socket loss", { ok: false, status: 0, error: "not connected" }, "transport"],
        ["thrown timeout", new Error("timeout"), "transport"],
    ]) {
        await t.test(label, async () => {
            const { transport, calls } = recorder(reply);
            assert.deepEqual(await transport.restore({ ...scope, ...selection }), { status });
            assert.equal(calls.length, 1);
            assert.equal(calls[0][3].server, scope.server);
        });
    }
});

function stagedDialog(server, routed) {
    let open = false;
    let dialog;
    let command;
    let current = routed;
    const acknowledged = [];
    const signal = { Fire() {}, Connect() {} };
    const services = {
        Server: server,
        Servers: { Current: () => scope.server, Changed: signal },
        Composer: { Directory: () => scope.directory },
        Sessions: { Routed: () => current, RoutedChanged: signal },
        Dialog: { Open: () => { open = true; }, Close: () => { open = false; }, IsOpen: () => open },
        Tabs: { Changed: signal, Open: () => assert.fail("No ordinary navigation in this slice") },
    };
    const ctx = {
        GetService: (name) => services[name], CreateSignal: () => signal,
        CreateEditor: () => {
            let text = "";
            return { Text: () => text, SetText: (value) => { text = value; }, Changed: signal };
        },
        AddDialog: (spec) => { dialog = spec; },
        AddCommand: (spec) => { command = spec; },
    };
    const ui = new Proxy({}, { get: (_, kind) => (props, children) => ({ kind, props, children }) });
    registerExternalRestoreWithServer(ctx, (target, isCurrent) => {
        acknowledged.push({ target, current: isCurrent() });
        return false; // Record the seam; do not pretend a tab opened.
    }, ui);
    function flatten(node) {
        return [node, ...(Array.isArray(node.children) ? node.children.flatMap(flatten) : [])];
    }
    const view = () => flatten(dialog.render());
    return {
        shown: () => open, open: () => command.run(), view,
        node: (key) => view().find((node) => node.props?.key === key),
        setRouted: (session) => { current = session; },
        acknowledged,
    };
}

test("staged wiring trusts only a routed project from the captured server and directory and pins the catalog ID", async (t) => {
    const pending = [];
    const oldTask = globalThis.task;
    globalThis.task = { spawn: (run) => pending.push(run()) };
    t.after(() => {
        if (oldTask === undefined) delete globalThis.task;
        else globalThis.task = oldTask;
    });
    const drain = async () => { while (pending.length) await pending.shift(); };
    await t.test("empty catalog stays unavailable until the user reopens the picker", async () => {
        const run = recorder(ok(goodCatalog([])), ok(goodCatalog()));
        const stage = stagedDialog(run.server, null);
        await stage.open();
        assert.equal(stage.node("restore-adapter"), undefined);
        assert.equal(run.calls.length, 1);
        stage.node("cancel").props.onPress();
        assert.equal(stage.shown(), false);
        await stage.open();
        assert(stage.node("restore-adapter"));
        assert.deepEqual(run.calls.map(([method]) => method), ["GET", "GET"]);
    });
    for (const [name, routed, accepted] of [
        ["matching server and path with a different project", {
            serverId: scope.server, directory: scope.directory, projectId: "mismatch",
        }, false],
        ["ignore another server's project", {
            serverId: "server-b", directory: scope.directory, projectId: "mismatch",
        }, true],
        ["ignore another directory's project", {
            serverId: scope.server, directory: "/unrelated", projectId: "mismatch",
        }, true],
        ["draft with no local project ID", null, true],
    ]) {
        await t.test(name, async () => {
            const wrongProject = { ...goodOpen, location: { ...location, projectID: "mismatch" } };
            const run = recorder(ok(goodCatalog()), ok(goodCatalog()), ok(wrongProject), ok(goodCatalog()), ok(goodOpen));
            const stage = stagedDialog(run.server, routed);
            await stage.open();
            assert.equal(Boolean(stage.node("restore-adapter")), accepted);
            if (!accepted) {
                assert.deepEqual(stage.acknowledged, []);
                assert.equal(run.calls.length, 1);
                return;
            }
            stage.node("restore-adapter").props.onChange({ value: adapter.id });
            await drain();
            assert(stage.node("restore-external-id"));
            assert.equal(stage.node("restore-search"), undefined);
            stage.node("restore-external-id").props.editor.SetText(selection.externalId);
            stage.node("restore").props.onPress();
            await drain();
            assert.deepEqual(stage.acknowledged, []);
            assert.equal(run.calls.length, 3);
            stage.node("restore").props.onPress(); // A separate user action, not a retry in the transport.
            await drain();
            assert.deepEqual(stage.acknowledged, [{
                target: { ...scope, ...selection, sessionId: localID }, current: true,
            }]);
            assert(stage.node("retry-open"));
            assert(stage.shown());
            assert.deepEqual(run.calls.map(([method]) => method), ["GET", "GET", "POST", "GET", "POST"]);
        });
    }
    await t.test("same path with a new known project before dispatch", async () => {
        const run = recorder(ok(goodCatalog()));
        const stage = stagedDialog(run.server, null);
        await stage.open();
        stage.node("restore-adapter").props.onChange({ value: adapter.id });
        await drain();
        stage.node("restore-external-id").props.editor.SetText(selection.externalId);
        stage.setRouted({ serverId: scope.server, directory: scope.directory, projectId: "new-project" });
        stage.node("restore").props.onPress();
        await drain();
        assert.deepEqual(stage.acknowledged, []);
        assert.equal(run.calls.length, 1);
        assert(stage.view().some((node) => typeof node.props === "string" && node.props.includes("server or project changed")));
    });
    await t.test("same path with a new known project while open is pending", async () => {
        const reply = Promise.withResolvers();
        const run = recorder(ok(goodCatalog()), ok(goodCatalog()), reply.promise);
        const stage = stagedDialog(run.server, null);
        await stage.open();
        stage.node("restore-adapter").props.onChange({ value: adapter.id });
        await drain();
        stage.node("restore-external-id").props.editor.SetText(selection.externalId);
        stage.node("restore").props.onPress();
        assert.equal(run.calls.length, 2);
        stage.setRouted({ serverId: scope.server, directory: scope.directory, projectId: "new-project" });
        reply.resolve(ok(goodOpen));
        await drain();
        assert.deepEqual(stage.acknowledged, []);
        assert(stage.view().some((node) => typeof node.props === "string" && node.props.includes("server or project changed")));
    });
});
