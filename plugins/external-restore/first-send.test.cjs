const test = require("node:test");
const assert = require("node:assert/strict");
const { createFirstSendTransport, validDraft, samePolicy } = require("./first-send-api");
const { registerFirstSend, registerFirstSendFixture } = require("./first-send-dialog");
const { registerNativeExternalRestore } = require("./dialog");

const POLICY = Object.freeze({
    id: "fixture.text-only", revision: "a".repeat(64),
    disclosure: "The fixture runs under the server’s policy. Some tools can run without asking here. OpenCode cancels approval requests.",
});
const BINDING = Object.freeze({
    server: "fixture-A", directory: "/fixture/a & b/é", projectId: "fixture-project",
    sessionId: "ses_fixture", adapterId: "recording", externalId: "  opaque/é  ",
    stamp: "route-1", harnessLabel: "Recording harness",
    policyId: POLICY.id, policyRevision: POLICY.revision, policyDisclosure: POLICY.disclosure,
});
const CODEX = Object.freeze({ ...BINDING, adapterId: "codex-acp", canSend: true });
const { policyId, policyRevision, policyDisclosure, ...codexDestination } = CODEX;
const CODEX_STATUS = Object.freeze({ ...codexDestination, canSend: false, sessionId: "ses_reopened", stamp: "route-2" });
const TEXT = "  Line one 👋\n\nLine two\t\u202e \n";
const TYPES = {
    capability: "capability", status: "status", prepare: "review", confirm: "confirm",
};
const ok = (json) => ({ ok: true, status: 200, json });
const rejected = (reason) => ({
    ok: false, status: 409, json: { _tag: "ExternalFirstSendRejectedError", message: "Ignore raw server diagnostics", reason },
});
const token = (i) => `12345678-1234-4234-8234-${String(i).padStart(12, "0")}`;
const cap = (policy = POLICY) => ok({ canSend: true, policy });
const reviewReply = (i, expiresAt = 5000, policy = POLICY) => ok({ reviewID: token(i), expiresAt, policy });
const ack = () => ok({ status: "acknowledged", stopReason: "end_turn" });
const done = (status) => ok({ status });
const wait = () => {
    let resolve;
    const promise = new Promise((end) => { resolve = end; });
    return { promise, resolve };
};
function signal() {
    const callbacks = new Set();
    return { Connect: (fn) => callbacks.add(fn), Fire: () => callbacks.forEach((fn) => fn()), Version: () => 0 };
}
function ui() {
    const library = {};
    for (const type of ["text", "button", "field", "dialogHeader", "col", "row"]) {
        library[type] = (...args) => ({ type, args });
    }
    return library;
}
function nodes(node) {
    if (!node) return [];
    return [node, ...(Array.isArray(node.args[1]) ? node.args[1].flatMap(nodes) : [])];
}
function spyServer(record, handler) {
    return {
        EncodeUri: encodeURIComponent,
        RequestAsync: async (method, path, body, options) => {
            const operation = path.match(/\/(?:first-)?send-([a-z-]+)\?/)[1];
            record.push({
                operation, method, path, server: options.server, timeout: options.timeout,
                shape: Object.keys(body).sort().join(","), destination: body.adapterID === "codex-acp" ?
                    [body.sessionID, body.adapterID, body.externalSessionID] : undefined,
                matches: body.sessionID === BINDING.sessionId && body.adapterID === BINDING.adapterId &&
                    body.externalSessionID === BINDING.externalId,
                draftMatches: body.text === TEXT,
                tokenOrdinal: [1, 2, 3].find((i) => body.reviewID === token(i)),
                policy: body.policy,
                turn: body.turn, attemptID: body.attemptID,
                headers: options.headers, approvalMode: body.approvalMode,
                approvalToken: body.approvalToken, requestID: body.requestID, decision: body.decision,
            });
            return handler(operation, options, body);
        },
    };
}
function fixture(t, configure, operator = false) {
    t.mock.method(Date, "now", () => 1000);
    const record = [];
    const modal = new Map();
    const responses = {};
    const jobList = [];
    const deferredJobs = [];
    const timers = new Set();
    const focused = [];
    const changed = signal();
    const connectionChanged = signal();
    const uiState = {
        enabled: true, binding: BINDING, modal: null, text: "", nextReview: 1,
    };
    const Dialog = {
        Open: (id, data) => {
            uiState.dialogData = data;
            if (uiState.deferOpen) uiState.pendingModal = id;
            else uiState.modal = id;
        },
        Close: () => { uiState.modal = null; },
        IsOpen: (id) => uiState.modal === id,
        AnyOpen: () => uiState.modal != null,
    };
    const editor = {
        Text: () => uiState.text,
        Changed: signal(),
        SetText: (text) => { uiState.text = text; },
    };
    const responseFor = {
        capability: () => cap(),
        status: () => done("not-started"),
        review: () => reviewReply(uiState.nextReview++),
        confirm: ack,
    };
    const Server = spyServer(record, (op, options) => (responses[op] || responseFor[op])(options));
    const ctx = {
        CreateEditor: () => editor,
        CreateSignal: signal,
        GetService: (name) => ({ Dialog, Server, Layout: { Focus: (key) => focused.push(key) } })[name],
        AddDialog: (spec) => modal.set(spec.id, spec),
    };
    const hooks = {
        [operator ? "enabled" : "fixtureEnabled"]: () => uiState.enabled,
        readBinding: () => uiState.binding,
        bindingChanged: changed,
        connectionChanged,
    };
    if (configure) configure(uiState, responses);
    const oldTask = globalThis.task;
    globalThis.task = {
        spawn: (fn) => { if (uiState.deferSpawn) deferredJobs.push(fn); else jobList.push(fn()); },
        delay: (seconds, fn) => {
            assert.equal(seconds, 0.25);
            timers.add(fn);
            return { cancel: () => timers.delete(fn) };
        },
    };
    t.after(() => { globalThis.task = oldTask; });
    const entry = (operator ? registerFirstSend : registerFirstSendFixture)(ctx, hooks, ui());
    const rendered = () => nodes(modal.get(uiState.modal)?.render(null, { data: uiState.dialogData }));
    return {
        entry, record, modal, uiState, responses, focused,
        edit: (text) => { editor.SetText(text); editor.Changed.Fire(); },
        scope: (value) => { uiState.binding = value; changed.Fire(); },
        disconnect: () => { uiState.binding = null; connectionChanged.Fire(false); },
        open: () => entry.openFromGuardedAction(),
        stage: () => uiState.modal,
        ops: () => record.map((row) => row.operation),
        content: () => rendered().filter((node) => node.type === "text")
            .map((node) => node.args[0]).join("\n"),
        props: (key) => rendered().find((node) => node.args[0]?.key === key)?.args[0],
        button: (text) => rendered().find((node) => node.type === "button" && node.args[0].text === text)?.args[0],
        timers: () => timers.size,
        tick: () => {
            const batch = [...timers];
            timers.clear();
            return Promise.all(batch.map((fn) => fn()));
        },
        async press(key) {
            const node = this.props(key);
            assert.ok(node && !node.disabled, `Expected active ${key}`);
            node.onPress();
            await this.flush();
        },
        async flush() {
            const jobs = [...jobList.splice(0), ...deferredJobs.splice(0).map((run) => run())];
            await Promise.all(jobs);
        },
        nativeDismiss() {
            const spec = modal.get(uiState.modal);
            const data = uiState.dialogData;
            Dialog.Close();
            return () => spec.onDismiss(data);
        },
        escape() { this.nativeDismiss()(); },
    };
}
const asKey = (suffix) => `first-send-${suffix}`;

test("the dedicated transport sends the four bare DTOs only to the explicit server", async () => {
    const record = [];
    const api = createFirstSendTransport(spyServer(record, (op) => ({
        capability: cap(), status: done("reserved"), review: reviewReply(1), confirm: ack(),
    })[op]));
    assert.deepEqual(await api.capability(BINDING), { canSend: true, policy: POLICY });
    assert.deepEqual(await api.status(BINDING), { status: "reserved" });
    const reviewed = await api.review(BINDING, TEXT);
    assert.equal(reviewed.status, "reviewed");
    assert.deepEqual(await api.confirm(BINDING, TEXT, reviewed.review), { status: "acknowledged", stopReason: "end_turn" });
    assert.deepEqual(record.map((row) => row.operation), Object.values(TYPES));
    assert.ok(record.every((row) => row.method === "POST" && row.server === "fixture-A" && row.matches &&
        row.path === `/api/experimental/external-session/first-send-${row.operation}?directory=${encodeURIComponent(BINDING.directory)}`));
    assert.deepEqual(record.map((row) => row.shape), [
        "adapterID,externalSessionID,sessionID", "adapterID,externalSessionID,sessionID",
        "adapterID,externalSessionID,sessionID,text", "adapterID,externalSessionID,policy,reviewID,sessionID,text",
    ]);
    assert.ok(record[2].draftMatches && record[3].draftMatches && record[3].tokenOrdinal === 1);
    assert.deepEqual(record[3].policy, { id: POLICY.id, revision: POLICY.revision });
    assert.equal(await api.confirm(BINDING, TEXT, { ...reviewed.review,
        policy: { ...POLICY, disclosure: POLICY.disclosure + " Changed." } }), null);
    assert.ok(Object.isFrozen(reviewed.review) && Object.isFrozen(reviewed.review.policy));
    for (const bad of [{ server: "" }, { server: " fixture-A " }, { directory: "relative" }, { stamp: "" },
        { sessionId: null }, { policyRevision: undefined }]) {
        assert.equal(await api.capability({ ...BINDING, ...bad }), null);
    }
    assert.equal(record.length, 4);
});

test("draft validation uses UTF-8 bytes and rejects malformed UTF-16", () => {
    for (const text of [TEXT, "x".repeat(32768), "é".repeat(16384), "👋".repeat(8192)]) assert.ok(validDraft(text));
    for (const text of [" \n\t", "é".repeat(16385), "👋".repeat(8193), "\udfff", "\ud800", "\ud800x"]) {
        assert.equal(validDraft(text), false);
    }
});

test("fixture opt-in and verified route are required; registering does not open or send", async (t) => {
    const off = fixture(t, (config) => { config.enabled = false; });
    assert.equal(off.entry, null);
    assert.equal(off.modal.size, 0);
    assert.deepEqual(off.ops(), []);
});

test("bundled restore registers first send only from native opt-in, including older fixture hosts", () => {
    for (const [restore, operator, fixtureMode, expected] of [
        [false, true, true, false], [true, false, false, false], [true, true, false, true],
        [true, undefined, true, true], [true, undefined, false, false],
    ]) {
        const commands = [];
        const signals = { Changed: signal(), RoutedChanged: signal() };
        const native = { Enabled: () => restore, FirstSendFixtureEnabled: () => fixtureMode };
        if (operator !== undefined) native.FirstSendEnabled = () => operator;
        const services = {
            ExternalRestore: native, Servers: signals, Sessions: signals, Tabs: signals,
            Dialog: {}, Server: {}, Composer: {},
        };
        registerNativeExternalRestore({
            GetService: (name) => services[name], CreateSignal: signal,
            CreateEditor: () => ({ Changed: signal() }), AddDialog: () => {},
            AddCommand: ({ id }) => commands.push(id),
        }, ui());
        assert.equal(commands.includes("first-send"), expected);
        assert.equal(commands.includes("open"), restore);
    }
});

test("only an explicit action opens the dialog on the currently verified route", async (t) => {
    const f = fixture(t, (config) => { config.binding = null; });
    await f.open();
    assert.equal(f.stage(), null);
    assert.deepEqual(f.ops(), []);
    f.scope(BINDING);
    assert.deepEqual(f.ops(), []);
    f.uiState.modal = "picker";
    await f.open();
    assert.deepEqual(f.ops(), []);
    f.uiState.modal = null;
    await f.open();
    assert.deepEqual(f.ops(), ["capability", "status"]);
});

test("multiline review displays the exact target and text, defaults to Cancel and sends only the fresh frozen review", async (t) => {
    const f = fixture(t);
    await f.open();
    assert.equal(f.props(asKey("editor")).multiline, true);
    assert.equal(f.props(asKey("editor")).onSubmit, undefined);
    assert.equal(f.props(asKey("prepare")).disabled, true);
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    assert.equal(f.stage(), "first-send-review");
    assert.equal(f.props(asKey("cancel-review")).autofocus, true);
    assert.notEqual(f.props(asKey("confirm")).autofocus, true);
    assert.equal(f.props(asKey("confirm")).text, "Send once");
    assert.ok(f.content().includes(`Harness policy: ${POLICY.id}\n${POLICY.disclosure}\nExact draft`));
    assert.ok(f.content().includes('"  Line one 👋"\n""\n"Line two\\t\\u202e "\n""'));
    for (const field of ["server", "directory", "projectId", "sessionId", "adapterId", "externalId"]) {
        assert.ok(f.content().includes(JSON.stringify(BINDING[field])));
    }
    const staleSend = f.props(asKey("confirm")).onPress;
    await f.press(asKey("cancel-review"));
    assert.ok(f.uiState.text === TEXT);
    await f.press(asKey("prepare"));
    staleSend();
    await f.flush();
    assert.deepEqual(f.ops(), ["capability", "status", "review", "review"]);
    const send = f.props(asKey("confirm")).onPress;
    send();
    send();
    await f.flush();
    assert.deepEqual(f.ops(), ["capability", "status", "review", "review", "confirm"]);
    assert.ok(f.record.at(-1).draftMatches && f.record.at(-1).tokenOrdinal === 2);
    assert.deepEqual(f.record.at(-1).policy, { id: POLICY.id, revision: POLICY.revision });
    assert.doesNotMatch(f.content(), /Some tools can run/);
    assert.match(f.content(), /acknowledged.*does not certify task success/);
    assert.equal(f.props(asKey("editor")), undefined);
});

test("Escape cancels a review, retains the draft, and invalidates its Send button and token", async (t) => {
    const f = fixture(t);
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    const stale = f.props(asKey("confirm")).onPress;
    f.escape();
    assert.equal(f.stage(), "first-send");
    assert.ok(f.uiState.text === TEXT);
    f.responses.review = () => reviewReply(1);
    await f.press(asKey("prepare"));
    stale();
    await f.flush();
    assert.match(f.content(), /Could not prepare a valid review/);
    assert.deepEqual(f.ops(), ["capability", "status", "review", "review"]);
});

test("expiry and text changes invalidate a confirmation without dispatch", async (t) => {
    const f = fixture(t);
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    f.edit("changed draft");
    await f.press(asKey("confirm"));
    assert.match(f.content(), /draft changed/);
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    t.mock.method(Date, "now", () => 5000);
    await f.press(asKey("confirm"));
    assert.match(f.content(), /review expired/);
    assert.deepEqual(f.ops(), ["capability", "status", "review", "review"]);
});

test("late review from one server cannot authorize the same IDs on another; generation change also invalidates", async (t) => {
    const held = wait();
    const f = fixture(t);
    await f.open();
    f.edit(TEXT);
    f.responses.review = () => held.promise;
    f.props(asKey("prepare")).onPress();
    f.scope({ ...BINDING, server: "fixture-B", stamp: "route-2" });
    held.resolve(reviewReply(1));
    await f.flush();
    assert.match(f.content(), /guarded session or connection changed/);
    assert.ok(f.uiState.text === "");
    await f.press(asKey("close"));
    await f.open();
    f.edit(TEXT);
    f.responses.review = () => reviewReply(2);
    await f.press(asKey("prepare"));
    const stale = f.props(asKey("confirm")).onPress;
    // Even if no signal arrived yet, action-time verification notices the new connection.
    f.uiState.binding = { ...f.uiState.binding, stamp: "route-3" };
    stale();
    await f.flush();
    assert.deepEqual(f.record.map((row) => row.server), [
        "fixture-A", "fixture-A", "fixture-A", "fixture-B", "fixture-B", "fixture-B",
    ]);
    assert.equal(f.props(asKey("confirm")), undefined);
});

test("busy needs a separate status read and a fresh manual review", async (t) => {
    const f = fixture(t);
    f.responses.confirm = () => rejected("busy");
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    await f.press(asKey("confirm"));
    assert.match(f.content(), /original harness.*No prompt was sent/);
    assert.equal(f.props(asKey("prepare")), undefined);
    f.responses.status = () => done("not-attempted");
    await f.press(asKey("status"));
    assert.ok(f.uiState.text === TEXT);
    await f.press(asKey("prepare"));
    f.responses.confirm = ack;
    await f.press(asKey("confirm"));
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm", "status", "review", "confirm"]);
    assert.deepEqual(f.record.filter((row) => row.operation === "confirm").map((row) => row.tokenOrdinal), [1, 2]);
});

test("a lost reply triggers only a separate status read, and negative or unavailable status cannot unlock it", async (t) => {
    const f = fixture(t);
    await f.open();
    f.edit(TEXT);
    f.responses.confirm = () => { throw new Error("synthetic connection loss"); };
    await f.press(asKey("prepare"));
    await f.press(asKey("confirm"));
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm", "status"]);
    assert.match(f.content(), /may have received.*wasn’t resent/);
    assert.equal(f.props(asKey("prepare")), undefined);
    f.responses.status = () => ({ ok: false, status: 404, json: { message: "private echo" } });
    await f.press(asKey("status"));
    assert.match(f.content(), /Could not read.*may have received/s);
    assert.doesNotMatch(f.content(), /private echo/);
    f.responses.status = ack;
    await f.press(asKey("status"));
    assert.match(f.content(), /acknowledged.*does not certify task success/);
    assert.equal(f.ops().filter((op) => op === "confirm").length, 1);
});

test("codex-acp reopen after a dropped confirmation inspects status without a second send", async (t) => {
    const f = fixture(t, (config) => { config.binding = CODEX; }, true);
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    assert.match(f.content(), /Adapter: "codex-acp"/);
    const staleSend = f.props(asKey("confirm")).onPress;
    f.responses.confirm = () => { throw new Error("synthetic lost confirm response"); };
    await f.press(asKey("confirm"));
    assert.match(f.content(), /wasn’t resent/);
    await f.press(asKey("close"));
    f.scope(CODEX_STATUS);
    f.responses.capability = () => ok({ canSend: false });
    f.responses.status = () => done("reserved");
    await f.open();
    assert.match(f.content(), /reserved.*check for a receipt/);
    assert.equal(f.props(asKey("status")).text, "Read first-send status");
    for (const [reply, text] of [
        [done("unknown"), /may have received/], [ack(), /acknowledged the first send \(end_turn\)/],
        [ok({ status: "prior-attempt", outcome: "acknowledged" }), /acknowledged an earlier wrapper/],
        [done("not-attempted"), /released without an attempt/],
    ]) {
        f.responses.status = () => reply;
        await f.press(asKey("status"));
        assert.match(f.content(), text);
        for (const key of ["editor", "prepare", "confirm"]) assert.equal(f.props(asKey(key)), undefined);
    }
    staleSend();
    await f.flush();
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm", "status", ...Array(5).fill("status")]);
    assert.ok(f.record.every((row, index) => row.server === CODEX.server &&
        row.destination[0] === (index < 5 ? CODEX.sessionId : CODEX_STATUS.sessionId) &&
        row.destination[1] === CODEX.adapterId && row.destination[2] === CODEX.externalId));
    assert.ok(f.record.slice(5).every((row) => row.shape === "adapterID,externalSessionID,sessionID"));
});

test("a replacement controller can read the codex-acp receipt but transport refuses writes on its status-only binding", async (t) => {
    const held = wait();
    const fresh = fixture(t, (config, responses) => {
        config.binding = CODEX_STATUS;
        config.deferOpen = true;
        responses.status = () => held.promise;
    }, true);
    const opening = fresh.open();
    assert.equal(fresh.stage(), null);
    assert.deepEqual(fresh.ops(), ["status"]);
    // Dialog.Open applies after the command yields, like the native dialog host.
    fresh.uiState.modal = fresh.uiState.pendingModal;
    held.resolve(ok({ status: "prior-attempt", outcome: "unknown" }));
    await opening;
    assert.match(fresh.content(), /outcome is unknown.*Do not resend/);
    for (const key of ["editor", "prepare", "confirm"]) assert.equal(fresh.props(asKey(key)), undefined);
    assert.deepEqual(fresh.ops(), ["status"]);

    const record = [];
    const api = createFirstSendTransport(spyServer(record, () => ack()));
    assert.equal(await api.review(CODEX_STATUS, TEXT), null);
    assert.equal(await api.confirm(CODEX_STATUS, TEXT, reviewReply(1).json), null);
    for (const adapterId of ["", "-codex", "codex-acp ", "codex-acp\n", "codéx-acp", "x".repeat(257)]) {
        assert.equal(await api.status({ ...CODEX_STATUS, adapterId }), null);
    }
    assert.deepEqual(record, []);
});

test("a status-only receipt from a replaced connection is discarded", async (t) => {
    const held = wait();
    const f = fixture(t, (config, responses) => {
        config.binding = CODEX_STATUS;
        responses.status = () => held.promise;
    }, true);
    const opening = f.open();
    f.scope({ ...CODEX_STATUS, stamp: "new-connection", server: "different-server" });
    held.resolve(ack());
    await opening;
    assert.match(f.content(), /guarded session or connection changed/);
    assert.doesNotMatch(f.content(), /acknowledged/);
    assert.equal(f.props(asKey("status")), undefined);
    assert.deepEqual(f.record.map(({ operation, server }) => [operation, server]), [["status", CODEX_STATUS.server]]);
});

test("closing during Send leaves a target lock across wrapper recreation; stale results do not dispatch", async (t) => {
    const held = wait();
    const f = fixture(t);
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    f.responses.confirm = () => held.promise;
    f.props(asKey("confirm")).onPress();
    f.escape();
    f.scope({ ...BINDING, sessionId: "ses_recreated", stamp: "route-2" });
    await f.open();
    assert.match(f.content(), /confirmation is still in progress/);
    assert.equal(f.props(asKey("editor")), undefined);
    held.resolve({ ok: false, status: 0 });
    await f.flush();
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm", "capability", "status"]);
    await f.press(asKey("status"));
    assert.match(f.content(), /earlier wrapper.*outcome is unknown.*Do not resend/);
    assert.equal(f.props(asKey("editor")), undefined);
});

test("prior-attempt, reserved, denied capability, and malformed capability never expose the draft editor", async (t) => {
    const f = fixture(t);
    f.responses.capability = () => ok({ canSend: false });
    await f.open();
    assert.equal(f.props(asKey("editor")), undefined);
    await f.press(asKey("close"));
    f.responses.capability = () => ok({ canSend: "yes" });
    await f.open();
    assert.equal(f.props(asKey("editor")), undefined);
    assert.equal(f.ops().at(-1), "capability");
    await f.press(asKey("close"));
    f.responses.capability = () => cap();
    f.responses.status = () => done("reserved");
    await f.open();
    assert.match(f.content(), /first send is reserved/);
    f.responses.status = () => ok({ status: "prior-attempt", outcome: "acknowledged" });
    await f.press(asKey("status"));
    f.responses.status = () => done("not-started");
    await f.press(asKey("status"));
    assert.match(f.content(), /acknowledged an earlier wrapper’s first send.*does not certify task success/);
    assert.equal(f.props(asKey("editor")), undefined);
    assert.ok(f.ops().every((op) => op === "capability" || op === "status"));
});

test("malformed review data and an untrusted confirmation response fail closed without echoing private text", async (t) => {
    const f = fixture(t);
    await f.open();
    f.edit(TEXT);
    f.responses.review = () => ok({ reviewID: token(1), expiresAt: 5000, text: "raw private echo" });
    await f.press(asKey("prepare"));
    assert.match(f.content(), /Could not prepare a valid review/);
    f.responses.review = () => reviewReply(1);
    await f.press(asKey("prepare"));
    // An untyped 409 is not proof of a pre-dispatch refusal.
    f.responses.confirm = () => ({ ok: false, status: 409, json: { reason: "busy", message: "raw private echo" } });
    await f.press(asKey("confirm"));
    assert.deepEqual(f.ops(), ["capability", "status", "review", "review", "confirm", "status"]);
    assert.match(f.content(), /may have received.*wasn’t resent/);
    assert.doesNotMatch(f.content(), /raw private echo/);
});

test("a typed unknown stays blocked and offers a manual status read, not another confirmation", async (t) => {
    const f = fixture(t);
    f.responses.confirm = () => done("unknown");
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    await f.press(asKey("confirm"));
    assert.match(f.content(), /may have received.*wasn’t resent/);
    assert.equal(f.props(asKey("confirm")), undefined);
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm"]);
    f.responses.status = () => done("not-attempted");
    await f.press(asKey("status"));
    assert.match(f.content(), /may have received.*wasn’t resent/);
    assert.equal(f.props(asKey("prepare")), undefined);
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm", "status"]);
});

test("policy DTO rejects legacy, malformed and unsafe positive replies", async () => {
    const bad = [
        null, { ...POLICY, extra: true }, { ...POLICY, id: "-invalid" }, { ...POLICY, id: "a".repeat(65) },
        { ...POLICY, id: "okay\n" }, { ...POLICY, revision: "F".repeat(64) },
        { ...POLICY, revision: POLICY.revision + "\n" }, { ...POLICY, disclosure: " \u00a0 " },
        { ...POLICY, disclosure: "🦉".repeat(257) }, { ...POLICY, disclosure: "\ud800" },
        ...["\n", "\u009f", "\u202e", "\u200d", "\u{13430}", "\u{e0020}"]
            .map((ch) => ({ ...POLICY, disclosure: "Tools" + ch })),
    ];
    let body;
    const api = createFirstSendTransport(spyServer([], () => ok(body)));
    for (const policy of bad) {
        assert.equal(samePolicy(policy, POLICY), false);
        body = { canSend: true, policy };
        assert.equal(await api.capability(BINDING), null);
        body = { reviewID: token(1), expiresAt: 5000, policy };
        assert.equal(await api.review(BINDING, TEXT), null);
    }
    body = { canSend: true };
    assert.equal(await api.capability(BINDING), null);
    body = { canSend: false, policy: POLICY };
    assert.equal(await api.capability(BINDING), null);
    body = { reviewID: token(1), expiresAt: 5000 };
    assert.equal(await api.review(BINDING, TEXT), null);
    assert.ok(samePolicy(POLICY, { ...POLICY }));
});

test("new and changed policy IDs, revisions or disclosure cannot replace the native grant", async (t) => {
    const f = fixture(t);
    for (const changed of [
        { ...POLICY, id: "unknown-policy" }, { ...POLICY, revision: "b".repeat(64) },
        { ...POLICY, disclosure: "Changed policy disclosure" },
    ]) {
        f.responses.capability = () => cap(changed);
        await f.open();
        assert.equal(f.props(asKey("editor")), undefined);
        assert.match(f.content(), /policy changed.*No prompt was sent/);
        await f.press(asKey("close"));
        f.responses.capability = () => cap();
        f.responses.review = () => reviewReply(1, 5000, changed);
        await f.open();
        f.edit(TEXT);
        await f.press(asKey("prepare"));
        assert.equal(f.props(asKey("confirm")), undefined);
        assert.match(f.content(), /policy changed.*No prompt was sent/);
        await f.press(asKey("status"));
        assert.equal(f.props(asKey("editor")), undefined);
        await f.press(asKey("close"));
    }
    assert.ok(!f.ops().includes("confirm"));
});

test("policy refusals do not resend or let a status read revive the old review", async (t) => {
    const f = fixture(t);
    for (const reason of ["policy-changed", "policy-unverified"]) {
        await f.open();
        f.edit(TEXT);
        await f.press(asKey("prepare"));
        const staleSend = f.props(asKey("confirm")).onPress;
        f.responses.confirm = () => rejected(reason);
        const count = f.ops().length;
        await f.press(asKey("confirm"));
        assert.match(f.content(), /policy.*No prompt was sent/);
        assert.deepEqual(f.ops().slice(count), ["confirm"]);
        await f.press(asKey("status"));
        staleSend();
        await f.flush();
        assert.deepEqual(f.ops().slice(count), ["confirm", "status"]);
        assert.equal(f.props(asKey("prepare")), undefined);
        await f.press(asKey("close"));
    }
});

const V2 = Object.freeze({ ...CODEX, protocolVersion: 2, nextTurn: 1, multiTurn: true });
const V2_STATUS = Object.freeze({ ...CODEX_STATUS, protocolVersion: 2, multiTurn: false });
const v2Cap = (nextTurn, policy = POLICY) => ok({ canSend: true, nextTurn, multiTurn: true, policy });
const v2Review = (i, turn = i) => ok({ ...reviewReply(i).json, turn, attemptID: `attempt-${i}` });
const v2Ack = (turn, extras = {}) => ok({ ...ack().json, turn, attemptID: `attempt-${turn}`, multiTurn: true, ...extras });
const nextSlot = () => ok({ status: "not-attempted", turn: 2, priorTurn: 1, priorAttemptID: "attempt-1", priorStopReason: "end_turn" });
const REPLY = "<a href='https://example.test'>literal</a>\n\t**not markdown** 👋";

function twoTurnFixture(t) {
    const f = fixture(t, (config, responses) => {
        config.binding = V2;
        responses.capability = () => v2Cap(1);
        responses.review = () => v2Review(1);
        responses.confirm = () => v2Ack(1, { replyText: REPLY, replyTruncated: true });
    }, true);
    async function sendFirst() {
        await f.open();
        assert.match(f.content(), /Turn 1/);
        f.edit(TEXT);
        await f.press(asKey("prepare"));
        assert.match(f.content(), /Turn 1/);
        const staleSend = f.props(asKey("confirm")).onPress;
        await f.press(asKey("confirm"));
        f.responses.capability = () => v2Cap(2);
        f.responses.status = nextSlot;
        f.responses.review = () => v2Review(2);
        f.responses.confirm = () => v2Ack(2, { multiTurn: false });
        return staleSend;
    }
    return { ...f, sendFirst };
}

test("v2 acknowledges Turn 1 with a bounded plain-text reply, then explicitly reviews and sends Turn 2", async (t) => {
    const f = twoTurnFixture(t);
    const staleSend = await f.sendFirst();
    assert.match(f.content(), /Reply from codex-acp \(not saved by OpenCode\)/);
    assert.ok(f.content().includes(REPLY));
    assert.match(f.content(), /reply was truncated/);
    assert.equal(f.props(asKey("compose-next")).text, "Compose next message");
    assert.equal(f.props(asKey("status")).text, "Read send status");
    assert.equal(f.props(asKey("close")).text, "Close");
    const held = wait();
    f.responses.capability = () => held.promise;
    const next = f.press(asKey("compose-next"));
    assert.equal(f.uiState.text, "");
    assert.ok(!f.content().includes(REPLY));
    assert.equal(f.props(asKey("editor")), undefined);
    held.resolve(v2Cap(2));
    await next;
    assert.match(f.content(), /Turn 2/);
    assert.equal(f.props(asKey("editor")).multiline, true);
    assert.equal(f.props(asKey("editor")).onSubmit, undefined);
    assert.equal(f.props(asKey("prepare")).disabled, true);
    f.edit("Second\nmessage");
    await f.press(asKey("prepare"));
    assert.equal(f.props(asKey("cancel-review")).autofocus, true);
    staleSend();
    await f.flush();
    assert.equal(f.ops().filter((op) => op === "confirm").length, 1);
    await f.press(asKey("confirm"));
    assert.match(f.content(), /acknowledged Turn 2/);
    assert.doesNotMatch(f.content(), /Reply from|truncated/);
    assert.equal(f.props(asKey("compose-next")), undefined);
    assert.deepEqual(f.ops(), ["capability", "status", "review", "confirm", "capability", "status", "review", "confirm"]);
    assert.ok(f.record.every((row) => row.path === `/api/experimental/external-session/send-${row.operation}?directory=${encodeURIComponent(V2.directory)}` &&
        row.method === "POST" && row.server === V2.server && row.destination[0] === V2.sessionId));
    const confirms = f.record.filter((row) => row.operation === "confirm");
    assert.deepEqual(confirms.map(({ turn, attemptID, tokenOrdinal }) => [turn, attemptID, tokenOrdinal]), [[1, "attempt-1", 1], [2, "attempt-2", 2]]);
    assert.ok(confirms.every((row) => row.shape === "adapterID,attemptID,externalSessionID,policy,reviewID,sessionID,text,turn" &&
        row.policy.id === POLICY.id && row.policy.revision === POLICY.revision));
});

test("v2 drops reply and draft on close and route change, and never replays reply from status", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    await f.press(asKey("close"));
    assert.equal(f.uiState.text, "");
    f.responses.status = () => v2Ack(1);
    await f.open();
    assert.match(f.content(), /acknowledged Turn 1/);
    assert.doesNotMatch(f.content(), /not saved by OpenCode|truncated/);
    await f.press(asKey("compose-next"));
    f.edit("Second draft");
    await f.press(asKey("prepare"));
    f.responses.confirm = () => v2Ack(2, { replyText: REPLY });
    await f.press(asKey("confirm"));
    assert.ok(f.content().includes(REPLY));
    f.scope({ ...V2, stamp: "new-route" });
    assert.match(f.content(), /guarded session or connection changed/);
    assert.ok(!f.content().includes(REPLY));
    assert.equal(f.uiState.text, "");
    assert.equal(f.props(asKey("compose-next")), undefined);
});

test("v2 lost Turn 2 confirm recovers only by exact attempt and turn, and cannot replay a reply", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    await f.press(asKey("compose-next"));
    f.edit("Ambiguous second draft");
    await f.press(asKey("prepare"));
    // Even a syntactically valid confirm response with the wrong identity
    // cannot attribute delivery to this draft.
    f.responses.confirm = () => v2Ack(2, { attemptID: "foreign", replyText: REPLY });
    f.responses.status = () => v2Ack(1);
    await f.press(asKey("confirm"));
    assert.deepEqual(f.ops().slice(-2), ["confirm", "status"]);
    for (const receipt of [
        v2Ack(1, { attemptID: "attempt-2" }), v2Ack(2, { attemptID: "foreign" }),
        ok({ ...ack().json, turn: 2, multiTurn: true }), v2Ack(3, { attemptID: "attempt-2" }),
        ok({ status: "reserved", turn: 2, attemptID: "attempt-2" }),
        ok({ status: "unknown", turn: 2, attemptID: "attempt-2" }),
        ok({ status: "prior-attempt", outcome: "acknowledged", turn: 2 }), nextSlot(),
        { ok: false, status: 503 },
    ]) {
        assert.match(f.content(), /Turn 2[\s\S]*may have received.*wasn’t resent/);
        assert.doesNotMatch(f.content(), /acknowledged Turn|Reply from/);
        for (const key of ["compose-next", "prepare", "confirm"]) assert.equal(f.props(asKey(key)), undefined);
        f.responses.status = () => receipt;
        await f.press(asKey("status"));
    }
    assert.match(f.content(), /Could not read.*may have received/s);
    f.responses.status = () => v2Ack(2);
    await f.press(asKey("status"));
    assert.match(f.content(), /Reply text wasn’t captured over the dropped connection/);
    assert.match(f.content(), /acknowledged Turn 2 \(end_turn\)/);
    assert.doesNotMatch(f.content(), /not saved by OpenCode|wasn’t resent/);
    assert.equal(f.props(asKey("compose-next")).text, "Compose next message");
    assert.equal(f.ops().filter((op) => op === "confirm").length, 2);
});

test("v2 a dropped confirm can recover immediately; route reopen as StatusOnly can only read", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    await f.press(asKey("compose-next"));
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    f.responses.confirm = () => { throw new Error("dropped connection"); };
    f.responses.status = () => v2Ack(2, { multiTurn: false });
    await f.press(asKey("confirm"));
    assert.match(f.content(), /Reply text wasn’t captured.*acknowledged Turn 2/s);
    await f.press(asKey("close"));
    f.scope(V2_STATUS);
    await f.open();
    assert.match(f.content(), /acknowledged Turn 2/);
    assert.equal(f.props(asKey("compose-next")), undefined);
    assert.equal(f.props(asKey("editor")), undefined);
    assert.deepEqual(f.ops().slice(-3), ["confirm", "status", "status"]);
});

test("v2 preserves a local unknown attempt across a status-only reopen, including a prior acknowledgement", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    await f.press(asKey("compose-next"));
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    f.responses.confirm = () => ok({ status: "unknown", attemptID: "attempt-2", turn: 2 });
    await f.press(asKey("confirm"));
    assert.equal(f.ops().at(-1), "confirm");
    await f.press(asKey("close"));
    f.scope(V2_STATUS);
    f.responses.status = () => v2Ack(1);
    await f.open();
    assert.match(f.content(), /Turn 2[\s\S]*wasn’t resent/);
    assert.doesNotMatch(f.content(), /acknowledged Turn 1/);
    f.responses.status = () => v2Ack(2);
    await f.press(asKey("status"));
    assert.match(f.content(), /acknowledged Turn 2/);
    assert.equal(f.props(asKey("compose-next")), undefined);
});

test("v2 closing during confirmation clears the draft and does not display or replay a late reply", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    await f.press(asKey("compose-next"));
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    const held = wait();
    f.responses.confirm = () => held.promise;
    f.props(asKey("confirm")).onPress();
    f.escape();
    assert.equal(f.uiState.text, "");
    f.scope(V2_STATUS);
    f.responses.status = () => v2Ack(2);
    await f.open();
    assert.match(f.content(), /confirmation is still in progress/);
    assert.equal(f.props(asKey("compose-next")), undefined);
    const before = f.ops().length;
    held.resolve(v2Ack(2, { replyText: REPLY }));
    await f.flush();
    assert.equal(f.ops().length, before);
    await f.press(asKey("status"));
    assert.match(f.content(), /acknowledged Turn 2/);
    assert.ok(!f.content().includes(REPLY));
    assert.equal(f.props(asKey("compose-next")), undefined);
});

test("a newly opened v2 StatusOnly binding reads unknown and acknowledged without any write or next action", async (t) => {
    const f = fixture(t, (config, responses) => {
        config.binding = V2_STATUS;
        responses.status = () => ok({ status: "unknown", turn: 2 });
    }, true);
    await f.open();
    assert.match(f.content(), /Turn 2[\s\S]*wasn’t resent/);
    f.responses.status = () => v2Ack(2);
    await f.press(asKey("status"));
    assert.match(f.content(), /acknowledged Turn 2/);
    for (const key of ["compose-next", "editor", "prepare", "confirm"]) assert.equal(f.props(asKey(key)), undefined);
    f.responses.status = nextSlot;
    await f.press(asKey("status"));
    assert.match(f.content(), /previous acknowledged turn was Turn 1 \(end_turn\)/);
    assert.deepEqual(f.ops(), ["status", "status", "status"]);
});

test("v2 refuses a stale Turn 1 review at Turn 2 and takes a fresh review after definite rejection", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    await f.press(asKey("compose-next"));
    f.edit(TEXT);
    for (const wrong of [v2Review(1), v2Review(3, 1)]) {
        f.responses.review = () => wrong;
        await f.press(asKey("prepare"));
        assert.match(f.content(), /review was for a different turn.*No prompt was sent/);
        assert.equal(f.props(asKey("confirm")), undefined);
    }
    f.responses.review = () => v2Review(2);
    f.responses.confirm = () => ({ ...rejected("busy"), json: { ...rejected("busy").json, _tag: "ExternalSendRejectedError" } });
    await f.press(asKey("prepare"));
    await f.press(asKey("confirm"));
    assert.match(f.content(), /No prompt was sent/);
    assert.equal(f.props(asKey("prepare")), undefined);
    await f.press(asKey("status"));
    assert.equal(f.uiState.text, TEXT);
    await f.press(asKey("prepare"));
    assert.equal(f.props(asKey("confirm")), undefined); // old token still spent
    f.responses.review = () => v2Review(4, 2);
    f.responses.confirm = () => v2Ack(2, { attemptID: "attempt-4", multiTurn: false });
    await f.press(asKey("prepare"));
    await f.press(asKey("confirm"));
    assert.match(f.content(), /acknowledged Turn 2/);
    assert.deepEqual(f.record.filter((row) => row.operation === "confirm").map((row) => row.attemptID),
        ["attempt-1", "attempt-2", "attempt-4"]);
});

test("v2 fresh capability blocks the next turn on policy change, denial, or a skipped turn", async (t) => {
    for (const [capability, message] of [
        [v2Cap(2, { ...POLICY, revision: "b".repeat(64) }), /policy changed/],
        [ok({ canSend: false }), /unavailable/], [v2Cap(3), /turn changed/],
    ]) await t.test(String(message), async (sub) => {
        const f = twoTurnFixture(sub);
        await f.sendFirst();
        f.responses.capability = () => capability;
        await f.press(asKey("compose-next"));
        assert.match(f.content(), message);
        assert.equal(f.uiState.text, "");
        assert.doesNotMatch(f.content(), /not saved by OpenCode/);
        assert.deepEqual(f.ops().slice(-2), ["capability", "status"]);
        await f.press(asKey("status"));
        assert.match(f.content(), message);
        for (const key of ["compose-next", "editor", "prepare", "confirm"]) assert.equal(f.props(asKey(key)), undefined);
    });
});

test("v2 checks next-slot history before opening the editor and rejects policy drift at review", async (t) => {
    const f = twoTurnFixture(t);
    await f.sendFirst();
    f.responses.status = () => ok({ ...nextSlot().json, priorAttemptID: "different-attempt" });
    await f.press(asKey("compose-next"));
    assert.match(f.content(), /turn changed/);
    assert.equal(f.props(asKey("editor")), undefined);
    f.responses.status = nextSlot;
    await f.press(asKey("status"));
    f.edit(TEXT);
    f.responses.review = () => ok({ ...v2Review(2).json, policy: { ...POLICY, disclosure: "New policy disclosure." } });
    await f.press(asKey("prepare"));
    assert.match(f.content(), /policy changed.*No prompt was sent/);
    await f.press(asKey("status"));
    for (const key of ["compose-next", "editor", "prepare", "confirm"]) assert.equal(f.props(asKey(key)), undefined);
    assert.equal(f.ops().filter((op) => op === "confirm").length, 1);
});

test("v2 rejects ill-shaped DTOs and never accepts reply text from status", async () => {
    let response = v2Review(1);
    const record = [];
    const api = createFirstSendTransport(spyServer(record, () => response));
    const reviewed = await api.review(V2, TEXT);
    assert.ok(Object.isFrozen(reviewed.review) && Object.isFrozen(reviewed.review.policy));
    for (const fields of [{ nextTurn: 0 }, { nextTurn: 1.5 }, { nextTurn: "1" }, { nextTurn: Number.MAX_SAFE_INTEGER + 1 }, { multiTurn: 1 }, { extra: true }]) {
        response = ok({ ...v2Cap(1).json, ...fields });
        assert.equal(await api.capability(V2), null);
    }
    for (const fields of [{ attemptID: null }, { reviewID: "" }, { turn: 0 }, { expiresAt: 2.5 }, { extra: true }]) {
        response = ok({ ...v2Review(1).json, ...fields });
        assert.equal(await api.review(V2, TEXT), null);
    }
    for (const replyText of ["a\r", "\0x", "\x7f", "\u009f", "\u202e", "\u200f", "\u061c", "\ud800", "é".repeat(16385), null]) {
        response = v2Ack(1, { replyText });
        assert.equal(await api.confirm(V2, TEXT, reviewed.review), null);
    }
    response = v2Ack(1, { replyText: "é".repeat(16384), replyTruncated: false });
    assert.equal((await api.confirm(V2, TEXT, reviewed.review)).replyText.length, 16384);
    for (const fields of [{ replyTruncated: 1 }, { attemptID: null }, { extra: true }, { stopReason: "other" }, { multiTurn: null }]) {
        response = v2Ack(1, fields);
        assert.equal(await api.confirm(V2, TEXT, reviewed.review), null);
    }
    for (const bad of [v2Ack(1, { replyText: REPLY }), v2Ack(1, { replyTruncated: false }),
        ok({ status: "reserved", turn: 1 }), ok({ status: "not-attempted", turn: 2, priorTurn: null }),
        ok({ status: "prior-attempt", outcome: "reserved", turn: 1 }), ok({ status: "not-started", turn: 1 })]) {
        response = bad;
        assert.equal(await api.status(V2_STATUS), null);
    }
    for (const good of [done("not-started"), nextSlot(), ok({ status: "unknown", turn: 1 }), v2Ack(1),
        ok({ status: "reserved", turn: 1, attemptID: "a" }), ok({ status: "prior-attempt", turn: 1, outcome: "unknown" })]) {
        response = good;
        assert.deepEqual(await api.status(V2_STATUS), good.json);
    }
    const before = record.length;
    assert.equal(await api.review(V2_STATUS, TEXT), null);
    assert.equal(await api.confirm(V2_STATUS, TEXT, reviewed.review), null);
    assert.equal(await api.confirm({ ...V2, nextTurn: 2 }, TEXT, reviewed.review), null);
    assert.equal(record.length, before);
});

test("an explicit v1 binding still uses the same first-send contract as an omitted version", async () => {
    const record = [];
    const api = createFirstSendTransport(spyServer(record, (op) => ({ capability: cap(), status: done("not-started"),
        review: reviewReply(1), confirm: ack() })[op]));
    for (const binding of [BINDING, { ...BINDING, protocolVersion: 1, multiTurn: false }]) {
        assert.deepEqual(await api.capability(binding), cap().json);
        assert.deepEqual(await api.status(binding), done("not-started").json);
        const { review } = await api.review(binding, TEXT);
        assert.deepEqual(review, reviewReply(1).json);
        assert.deepEqual(await api.confirm(binding, TEXT, review), ack().json);
    }
    assert.deepEqual(record.slice(0, 4), record.slice(4));
    assert.ok(record.every((row) => row.path.includes("/first-send-") && row.headers === undefined));
});

const APPROVAL_MODE = "reject-effect-v1";
const INTERACTIVE = Object.freeze({ ...V2, approvalMode: APPROVAL_MODE });
const APPROVAL_TOKEN = "fixture-approval-token";
const approvalCap = (turn = 1) => ok({ ...v2Cap(turn).json, approvalMode: APPROVAL_MODE });
const approvalAttempt = (i) => token(i + 100);
const approvalAck = (turn, extras = {}) => v2Ack(turn, { attemptID: approvalAttempt(turn), ...extras });
const pendingRequest = (i, fields) => ({
    requestID: token(i + 10), attemptID: approvalAttempt(1), kind: "command",
    command: "  printf '%s\\n' '<b>é</b>'\n\tprintf finished  ", cwd: "/fixture/a & b/é",
    reason: "Approval for a single command.", rejectEffect: "decline", expiresAt: 2000, ...fields,
});

function approvalFixture(t) {
    const f = fixture(t, (config, responses) => {
        config.binding = INTERACTIVE;
        responses.capability = () => approvalCap();
        responses.review = () => {
            const review = config.nextReview++;
            return ok({ ...v2Review(review, 1).json, attemptID: approvalAttempt(review),
                approvalToken: review === 1 ? APPROVAL_TOKEN : `${APPROVAL_TOKEN}-${review}` });
        };
        responses["approval-pending"] = () => ok({ pending: null });
        responses["approval-reply"] = () => ok({ applied: true });
    }, true);
    return { ...f, async start() {
        const confirmation = wait();
        f.responses.confirm = () => confirmation.promise;
        await f.open();
        f.edit(TEXT);
        await f.press(asKey("prepare"));
        f.props(asKey("confirm")).onPress();
        const finishing = f.flush();
        assert.match(f.content(), /Waiting for an external send/);
        return { confirmation, finishing };
    } };
}

test("interactive review and approval DTOs strictly follow the negotiated contract", async () => {
    const record = [];
    let response = approvalCap();
    const api = createFirstSendTransport(spyServer(record, () => response));
    assert.deepEqual(await api.capability(INTERACTIVE), approvalCap().json);
    for (const fields of [{ approvalMode: "reject-effect-v2" }, { approvalMode: true }, { approvalMode: null },
        { interactiveApprovals: true }]) {
        response = ok({ ...v2Cap(1).json, ...fields });
        assert.equal(await api.capability(INTERACTIVE), null);
    }
    response = ok({ ...approvalCap().json, interactiveApprovals: true });
    assert.equal(await api.capability(INTERACTIVE), null);
    response = v2Review(1);
    assert.equal(await api.review(INTERACTIVE, TEXT), null);
    for (const approvalToken of [APPROVAL_TOKEN, "", "\t", "x\x7f", "x\u202e", "é".repeat(2049), false]) {
        response = ok({ ...v2Review(1).json, approvalToken });
        assert.equal(await api.review(V2, TEXT), null);
        assert.equal((await api.review(INTERACTIVE, TEXT))?.review.approvalToken, approvalToken === APPROVAL_TOKEN ? APPROVAL_TOKEN : undefined);
    }
    const requestID = pendingRequest(1).requestID;
    const before = record.length;
    assert.equal(await api.approvalPending(V2, approvalAttempt(1), APPROVAL_TOKEN), null);
    assert.equal(await api.approvalReply(BINDING, approvalAttempt(1), APPROVAL_TOKEN, requestID, "deny"), null);
    assert.equal(await api.approvalReply(INTERACTIVE, approvalAttempt(1), APPROVAL_TOKEN, requestID, "allow-always"), null);
    assert.equal(await api.approvalReply(INTERACTIVE, approvalAttempt(1), APPROVAL_TOKEN, "not-a-uuid", "deny"), null);
    assert.equal(await api.confirm(V2, TEXT, { ...v2Review(1).json, approvalToken: APPROVAL_TOKEN }), null);
    assert.equal(await api.confirm(INTERACTIVE, TEXT, v2Review(1).json), null);
    assert.equal(record.length, before);
    response = ok({ pending: pendingRequest(1, { attemptID: "not-a-uuid" }) });
    assert.equal(await api.approvalPending(INTERACTIVE, "not-a-uuid", APPROVAL_TOKEN), null);
    for (const applied of [true, false, 1, null]) {
        response = ok({ applied });
        assert.deepEqual(await api.approvalReply(INTERACTIVE, approvalAttempt(1), APPROVAL_TOKEN, requestID, "deny"),
            typeof applied === "boolean" ? { applied } : null);
    }
});

test("the fresh capability cannot grant approvals without the native v2 proof or revoke it silently", async (t) => {
    for (const [name, binding, capability] of [
        ["ungranted mode", V2, () => approvalCap()],
        ["dropped mode", INTERACTIVE, () => v2Cap(1)],
        ["legacy boolean", INTERACTIVE, () => ok({ ...v2Cap(1).json, interactiveApprovals: true })],
        ["unknown mode", INTERACTIVE, () => ok({ ...v2Cap(1).json, approvalMode: "reject-effect-v2" })],
    ]) {
        await t.test(name, async (sub) => {
            const f = fixture(sub, (config, responses) => {
                config.binding = binding;
                responses.capability = capability;
            }, true);
            await f.open();
            assert.match(f.content(), /unavailable/);
            assert.equal(f.props(asKey("editor")), undefined);
            assert.deepEqual(f.ops(), ["capability", "status"]);
        });
    }
});

test("legacy or unknown approval negotiation in the native binding fails closed before transport", async (t) => {
    for (const [field, value] of [["interactiveApprovals", true], ["approvalMode", "reject-effect-v2"]]) {
        await t.test(field, async (sub) => {
            const f = fixture(sub, (config) => { config.binding = { ...V2, [field]: value }; }, true);
            await f.open();
            assert.equal(f.stage(), null);
            assert.deepEqual(f.ops(), []);
        });
    }
});

test("live approvals serialize polling and bind both decisions to one displayed request each", async (t) => {
    const f = approvalFixture(t);
    const { confirmation, finishing } = await f.start();
    assert.equal(f.record[2].approvalMode, APPROVAL_MODE);
    assert.equal(f.record[2].shape, "adapterID,approvalMode,externalSessionID,sessionID,text");
    assert.equal(f.record[3].approvalToken, APPROVAL_TOKEN);
    assert.equal(f.record[3].shape, "adapterID,approvalToken,attemptID,externalSessionID,policy,reviewID,sessionID,text,turn");
    assert.equal(f.timers(), 1);
    const held = wait();
    f.responses["approval-pending"] = () => held.promise;
    const polling = f.tick();
    await f.tick();
    assert.equal(f.ops().filter((op) => op === "approval-pending").length, 1);
    const first = pendingRequest(1);
    held.resolve(ok({ pending: first }));
    await polling;
    assert.match(f.content(), /Approval requested \(codex-acp\)/);
    assert.ok(f.content().includes(`Command\n${first.command}\nDirectory\n${first.cwd}\nReason\n${first.reason}`));
    assert.ok(f.content().includes("Allow once runs only this command and grants no future permission. Deny refuses it without undoing prior work."));
    assert.ok(!f.content().includes(APPROVAL_TOKEN));
    const deny = f.button("Deny");
    const staleAllow = f.button("Allow once");
    assert.equal(deny.autofocus, true);
    assert.equal(f.button("Deny and stop turn"), undefined);
    assert.notEqual(staleAllow.autofocus, true);
    assert.deepEqual(f.focused, [deny.key]);
    await f.tick(); // Repeated pending data must not steal focus.
    assert.deepEqual(f.focused, [deny.key]);
    // Even an uncertain reply must not retry a decision for this request.
    f.responses["approval-reply"] = () => { throw new Error("lost reply"); };
    deny.onPress();
    deny.onPress();
    staleAllow.onPress();
    await f.flush();
    assert.equal(f.button("Deny"), undefined);
    await f.tick();
    assert.equal(f.button("Deny"), undefined);
    const second = pendingRequest(2, { command: "printf second", reason: undefined });
    delete second.reason;
    f.responses["approval-pending"] = () => ok({ pending: second });
    await f.tick();
    assert.equal(f.button("Deny").autofocus, true);
    assert.deepEqual(f.focused, [deny.key, f.button("Deny").key]);
    assert.notEqual(f.button("Allow once").key, staleAllow.key);
    const allow = f.button("Allow once");
    staleAllow.onPress();
    allow.onPress();
    allow.onPress();
    await f.flush();
    assert.deepEqual(f.record.filter((row) => row.operation === "approval-reply")
        .map(({ attemptID, approvalToken, requestID, decision }) => [attemptID, approvalToken, requestID, decision]), [
        [first.attemptID, APPROVAL_TOKEN, first.requestID, "deny"], [second.attemptID, APPROVAL_TOKEN, second.requestID, "allow-once"],
    ]);
    const approvalFields = "adapterID,approvalToken,attemptID";
    assert.ok(f.record.filter((row) => row.operation === "approval-pending").every((row) =>
        row.shape === `${approvalFields},externalSessionID,sessionID`));
    assert.ok(f.record.filter((row) => row.operation === "approval-reply").every((row) =>
        row.shape === `${approvalFields},decision,externalSessionID,requestID,sessionID`));
    assert.ok(f.record.every(({ path, operation, headers, method, server }) => method === "POST" && server === V2.server &&
        path === `/api/experimental/external-session/send-${operation}?directory=${encodeURIComponent(V2.directory)}` &&
        headers["Cache-Control"] === "no-store"));
    confirmation.resolve(approvalAck(1));
    await finishing;
    assert.equal(f.timers(), 0);
    assert.match(f.content(), /acknowledged Turn 1/);
});

test("Deny and stop turn submits deny, then a cancelled acknowledgement permits Turn 2", async (t) => {
    const f = approvalFixture(t);
    const { confirmation, finishing } = await f.start();
    const pending = pendingRequest(1, { rejectEffect: "cancel" });
    f.responses["approval-pending"] = () => ok({ pending });
    await f.tick();
    assert.ok(f.content().includes("Denying stops this turn in the external harness without undoing prior work. Allow once runs only this command and grants no future permission."));
    const deny = f.button("Deny and stop turn");
    assert.equal(deny.autofocus, true);
    assert.deepEqual(f.focused, [deny.key]);
    assert.equal(f.button("Deny"), undefined);
    assert.notEqual(f.button("Allow once").autofocus, true);
    deny.onPress();
    await f.flush();
    assert.deepEqual(f.record.filter((row) => row.operation === "approval-reply")
        .map(({ attemptID, approvalToken, requestID, decision }) => [attemptID, approvalToken, requestID, decision]),
    [[pending.attemptID, APPROVAL_TOKEN, pending.requestID, "deny"]]);
    assert.equal(f.button("Compose next message"), undefined);
    confirmation.resolve(approvalAck(1, { stopReason: "cancelled" }));
    await finishing;
    assert.equal(f.timers(), 0);
    assert.match(f.content(), /acknowledged Turn 1 \(cancelled\)/);
    assert.equal(f.button("Compose next message").text, "Compose next message");

    f.responses.capability = () => approvalCap(2);
    f.responses.status = () => ok({ ...nextSlot().json, priorAttemptID: pending.attemptID, priorStopReason: "cancelled" });
    f.responses.review = () => ok({ ...v2Review(2).json, attemptID: approvalAttempt(2), approvalToken: `${APPROVAL_TOKEN}-2` });
    f.responses.confirm = () => approvalAck(2);
    await f.press(asKey("compose-next"));
    assert.match(f.content(), /Turn 2/);
    assert.equal(f.uiState.text, "");
    assert.deepEqual(f.ops().slice(-2), ["capability", "status"]);
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    await f.press(asKey("confirm"));
    assert.equal(f.record.at(-2).approvalMode, APPROVAL_MODE);
    assert.equal(f.record.at(-1).turn, 2);
    assert.equal(f.record.at(-1).approvalToken, `${APPROVAL_TOKEN}-2`);
    assert.match(f.content(), /acknowledged Turn 2/);
});

test("unsafe, expired and unrelated approval records never render or authorize a command", async (t) => {
    const f = approvalFixture(t);
    const { confirmation, finishing } = await f.start();
    f.responses["approval-pending"] = () => ok({ pending: pendingRequest(1) });
    await f.tick();
    const previouslyShown = f.button("Allow once").onPress;
    const bad = [
        { command: "a\u202eb" }, { command: "a\x07b" }, { command: "a\u200db" }, { command: "a\rb" },
        { command: "é".repeat(2049) }, { command: "\ud800" }, { command: " " }, { cwd: "relative" },
        { cwd: "/a\x1bb" }, { cwd: "/a\u2066b" }, { cwd: "/" + "é".repeat(2048) },
        { reason: "a\0b" }, { reason: "a\u200bb" }, { reason: "é".repeat(257) }, { reason: null },
        { requestID: "" }, { requestID: "not-a-uuid" }, { attemptID: approvalAttempt(2) },
        { kind: "other" }, { expiresAt: 1000 }, { rejectEffect: "stop" }, { rejectEffect: null },
        { expiresAt: 1000.5 }, { expiresAt: Infinity }, { extra: true },
    ];
    const missingEffect = pendingRequest(1);
    delete missingEffect.rejectEffect;
    for (const pending of [missingEffect, ...bad.map((fields) => pendingRequest(1, fields))]) {
        f.responses["approval-pending"] = () => ok({ pending });
        await f.tick();
        assert.equal(f.button("Deny"), undefined);
        assert.equal(f.button("Deny and stop turn"), undefined);
        assert.equal(f.button("Allow once"), undefined);
        assert.doesNotMatch(f.content(), /Approval requested/);
    }
    previouslyShown();
    await f.flush();
    f.responses["approval-pending"] = () => ok({ pending: pendingRequest(1, { command: "é".repeat(2048) }) });
    await f.tick();
    assert.ok(f.content().includes("é".repeat(2048)));
    const clickAfterExpiry = f.button("Allow once").onPress;
    Date.now.mock.mockImplementation(() => 2000);
    clickAfterExpiry();
    await f.flush();
    assert.equal(f.button("Allow once"), undefined);
    assert.ok(!f.ops().includes("approval-reply"));
    confirmation.resolve(approvalAck(1));
    await finishing;
});

test("close and route switches retire approval polling, late replies and async dismiss generations", async (t) => {
    const f = approvalFixture(t);
    const first = await f.start();
    f.responses["approval-pending"] = () => ok({ pending: pendingRequest(1) });
    await f.tick();
    const staleAllow = f.button("Allow once").onPress;
    const oldData = f.uiState.dialogData;
    const dismissLater = f.nativeDismiss();
    // Signals can observe the closed modal before Rune runs onDismiss.
    f.scope(INTERACTIVE);
    assert.equal(f.timers(), 0);
    f.scope({ ...INTERACTIVE, server: "replacement-server", stamp: "new-connection" });
    const second = await f.start();
    assert.notDeepEqual(f.uiState.dialogData, oldData);
    f.responses["approval-pending"] = () => ok({ pending: pendingRequest(2, { attemptID: approvalAttempt(2) }) });
    await f.tick();
    assert.equal(f.record.at(-1).approvalToken, `${APPROVAL_TOKEN}-2`);
    dismissLater();
    staleAllow();
    await f.flush();
    assert.match(f.content(), /Approval requested/);
    assert.equal(f.timers(), 1);
    const held = wait();
    f.responses["approval-pending"] = () => held.promise;
    const polling = f.tick();
    const allowBeforeSwitch = f.button("Allow once").onPress;
    f.uiState.deferSpawn = true;
    allowBeforeSwitch();
    f.scope({ ...INTERACTIVE, server: "another-replacement", stamp: "third-connection" });
    held.resolve(ok({ pending: pendingRequest(3, { attemptID: approvalAttempt(2) }) }));
    await polling;
    await f.flush();
    assert.match(f.content(), /guarded session or connection changed/);
    assert.doesNotMatch(f.content(), /Approval requested/);
    assert.equal(f.timers(), 0);
    assert.equal(f.focused.length, 2);
    assert.ok(!f.ops().includes("approval-reply"));
    const count = f.ops().length;
    first.confirmation.resolve(approvalAck(1));
    second.confirmation.resolve(approvalAck(1, { attemptID: approvalAttempt(2) }));
    await Promise.all([first.finishing, second.finishing, f.tick()]);
    assert.equal(f.ops().length, count);
    assert.ok(!f.record.some((row) => row.server === "another-replacement"));
});

test("cancel discards the review token and confirmation settlement fences an outstanding poll", async (t) => {
    const f = approvalFixture(t);
    await f.open();
    f.edit(TEXT);
    await f.press(asKey("prepare"));
    const staleSend = f.props(asKey("confirm")).onPress;
    f.escape();
    assert.equal(f.uiState.text, TEXT);
    staleSend();
    await f.flush();
    assert.deepEqual(f.ops(), ["capability", "status", "review"]);
    assert.equal(f.timers(), 0);
    const { confirmation, finishing } = await f.start();
    assert.equal(f.record.at(-1).approvalToken, `${APPROVAL_TOKEN}-2`);
    const held = wait();
    f.responses["approval-pending"] = () => held.promise;
    const polling = f.tick();
    confirmation.resolve(approvalAck(1, { attemptID: approvalAttempt(2) }));
    await finishing;
    held.resolve(ok({ pending: pendingRequest(1, { attemptID: approvalAttempt(2) }) }));
    await polling;
    await f.tick();
    assert.equal(f.timers(), 0);
    assert.deepEqual(f.focused, []);
    assert.match(f.content(), /acknowledged Turn 1/);
    assert.doesNotMatch(f.content(), /Approval requested/);
    assert.deepEqual(f.ops().slice(-3), ["review", "confirm", "approval-pending"]);
});

test("disconnect invalidates interactive approval without waiting for the next poll", async (t) => {
    const f = approvalFixture(t);
    const { confirmation, finishing } = await f.start();
    f.responses["approval-pending"] = () => ok({ pending: pendingRequest(1) });
    await f.tick();
    const click = f.button("Allow once").onPress;
    f.disconnect();
    assert.equal(f.timers(), 0);
    assert.equal(f.button("Deny"), undefined);
    click();
    await f.flush();
    confirmation.resolve(approvalAck(1));
    await finishing;
    assert.deepEqual(f.ops().slice(-2), ["confirm", "approval-pending"]);
});
