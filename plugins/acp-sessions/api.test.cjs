const test = require("node:test");
const assert = require("node:assert/strict");
const api = require("./api");

function createFakeServer(handler) {
    const calls = [];
    return {
        calls,
        EncodeUri: (text) => encodeURIComponent(String(text)),
        RequestAsync: async (method, path, body, options) => {
            calls.push({ method, path, body, options });
            return handler(method, path, body, options);
        },
    };
}

test("requireScope rejects missing server or directory", () => {
    assert.equal(api.requireScope("", "/repo").ok, false);
    assert.equal(api.requireScope("local", "").ok, false);
    assert.deepEqual(api.requireScope(" srv-1 ", " /repo/a "), {
        ok: true,
        scope: { server: "srv-1", directory: "/repo/a" },
    });
});

test("listBackends targets the captured server and directory", async () => {
    const Server = createFakeServer(() => ({
        ok: true,
        status: 200,
        json: { data: [{ id: "antigravity", name: "Antigravity", providerID: "antigravity" }] },
    }));
    const res = await api.listBackends(Server, { server: "srv-2", directory: "/repo/proj" });
    assert.equal(res.ok, true);
    assert.deepEqual(res.backends, [{ id: "antigravity", name: "Antigravity", providerID: "antigravity" }]);
    assert.equal(Server.calls.length, 1);
    assert.equal(Server.calls[0].method, "GET");
    assert.equal(Server.calls[0].path, "/api/experimental/acp/backends?location%5Bdirectory%5D=%2Frepo%2Fproj");
    assert.deepEqual(Server.calls[0].options, { server: "srv-2", directory: "/repo/proj" });
});

test("listSessions passes pagination cursor and preserves supportsList", async () => {
    const Server = createFakeServer(() => ({
        ok: true,
        status: 200,
        json: {
            data: {
                supportsList: true,
                sessions: [{ sessionId: "ext-1", cwd: "/repo/proj", title: "Alpha" }],
                nextCursor: "page-2",
            },
        },
    }));
    const res = await api.listSessions(Server, { server: "local", directory: "/repo/proj" }, "antigravity", "page-1");
    assert.equal(res.ok, true);
    assert.equal(res.supportsList, true);
    assert.equal(res.nextCursor, "page-2");
    assert.equal(res.sessions.length, 1);
    assert.equal(
        Server.calls[0].path,
        "/api/experimental/acp/backends/antigravity/sessions?location%5Bdirectory%5D=%2Frepo%2Fproj&cursor=page-1",
    );
});

test("mergeSessions keeps the first copy, both within and across pages", () => {
    const a = { sessionId: "a", title: "First A" };
    const b = { sessionId: "b", title: "First B" };
    const c = { sessionId: "c", title: "First C" };
    const first = api.mergeSessions([], [a, { ...a, title: "Duplicate A" }, b]);
    assert.deepEqual(first, [a, b]);
    assert.deepEqual(api.mergeSessions(first, [b, c, { ...c, title: "Duplicate C" }]), [a, b, c]);
    assert.deepEqual(first, [a, b]);
});

test("openSession trims sessionId, validates response, and sends exact payload", async () => {
    const Server = createFakeServer(() => ({
        ok: true,
        status: 200,
        json: {
            created: true,
            backendID: "antigravity",
            externalSessionId: "ext-99",
            session: { id: "ses_abc", location: { directory: "/repo/proj" } },
        },
    }));
    const blank = await api.openSession(Server, { server: "local", directory: "/repo/proj" }, "antigravity", "   ");
    assert.equal(blank.ok, false);
    assert.equal(Server.calls.length, 0);

    const res = await api.openSession(
        Server,
        { server: "local", directory: "/repo/proj" },
        "antigravity",
        " ext-99 ",
        "My thread",
    );
    assert.equal(res.ok, true);
    assert.equal(res.session.id, "ses_abc");
    assert.deepEqual(Server.calls[0].body, { sessionId: "ext-99", title: "My thread" });
});

test("disambiguateLabels expands ID suffixes for matching titles", () => {
    const labels = api.disambiguateLabels([
        { sessionId: "sameprefix_1111", title: "Fix auth" },
        { sessionId: "sameprefix_2222", title: "Fix auth" },
        { sessionId: "unique_9999", title: "Docs" },
    ]);
    assert.equal(labels.get("sameprefix_1111"), "Fix auth (sameprefix_1)");
    assert.equal(labels.get("sameprefix_2222"), "Fix auth (sameprefix_2)");
    assert.equal(labels.get("unique_9999"), "Docs");
});

test("shortTail keeps short IDs intact and shows the trailing suffix for long IDs", () => {
    assert.equal(api.shortTail("ext-1", 8), "ext-1");
    assert.equal(api.shortTail("01a269c4-7123-7000-8000-abcdef123456", 8), "…ef123456");
    assert.equal(api.shortTail("sess-scroll-0055", 8), "…oll-0055");
});
