// Pure HTTP + formatting helpers for the native-ACP external sessions picker.

const api = {};

function encodeQuery(Server, directory, cursor) {
    const parts = [];
    if (typeof directory === "string" && directory !== "") {
        parts.push(`location%5Bdirectory%5D=${Server.EncodeUri(directory)}`);
    }
    if (typeof cursor === "string" && cursor !== "") {
        parts.push(`cursor=${Server.EncodeUri(cursor)}`);
    }
    return parts.length > 0 ? `?${parts.join("&")}` : "";
}

function requestOptions(scope) {
    const opts = { server: scope.server };
    if (typeof scope.directory === "string" && scope.directory !== "") {
        opts.directory = scope.directory;
    }
    return opts;
}

function extractError(res, fallback) {
    if (res && res.json && typeof res.json.message === "string" && res.json.message.trim() !== "") {
        return res.json.message.trim();
    }
    if (res && typeof res.error === "string" && res.error.trim() !== "") {
        return res.error.trim();
    }
    if (res && typeof res.status === "number") {
        return `${fallback} (HTTP ${res.status})`;
    }
    return fallback;
}

api.requireScope = function requireScope(server, directory) {
    if (typeof server !== "string" || server.trim() === "") {
        return { ok: false, error: "No active OpenCode server is selected." };
    }
    if (typeof directory !== "string" || directory.trim() === "") {
        return { ok: false, error: "Open a project or session before browsing external ACP sessions." };
    }
    return { ok: true, scope: { server: server.trim(), directory: directory.trim() } };
};

api.listBackends = async function listBackends(Server, scope) {
    const path = `/api/experimental/acp/backends${encodeQuery(Server, scope.directory)}`;
    const res = await Server.RequestAsync("GET", path, null, requestOptions(scope));
    if (!res || !res.ok || !res.json || !Array.isArray(res.json.data)) {
        if (res && res.status === 404) {
            return { ok: false, error: "This server does not support external ACP session listing." };
        }
        return { ok: false, error: extractError(res, "Could not load enabled ACP harnesses.") };
    }
    return { ok: true, backends: res.json.data };
};

api.listSessions = async function listSessions(Server, scope, backendID, cursor) {
    const path = `/api/experimental/acp/backends/${Server.EncodeUri(backendID)}/sessions${encodeQuery(Server, scope.directory, cursor)}`;
    const res = await Server.RequestAsync("GET", path, null, requestOptions(scope));
    if (!res || !res.ok || !res.json || !res.json.data) {
        return { ok: false, error: extractError(res, "Could not list external sessions.") };
    }
    const data = res.json.data;
    return {
        ok: true,
        supportsList: Boolean(data.supportsList),
        sessions: Array.isArray(data.sessions) ? data.sessions : [],
        nextCursor: typeof data.nextCursor === "string" && data.nextCursor !== "" ? data.nextCursor : null,
    };
};

api.openSession = async function openSession(Server, scope, backendID, sessionId, title) {
    const trimmed = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!trimmed) {
        return { ok: false, error: "Enter an external session ID." };
    }
    const path = `/api/experimental/acp/backends/${Server.EncodeUri(backendID)}/sessions/open${encodeQuery(Server, scope.directory)}`;
    const body = { sessionId: trimmed };
    if (typeof title === "string" && title.trim() !== "") {
        body.title = title.trim();
    }
    const res = await Server.RequestAsync("POST", path, body, requestOptions(scope));
    if (!res || !res.ok || !res.json || !res.json.session || typeof res.json.session.id !== "string" || res.json.session.id === "") {
        return { ok: false, error: extractError(res, "Could not open external session.") };
    }
    return {
        ok: true,
        session: res.json.session,
        created: Boolean(res.json.created),
        backendID: res.json.backendID || backendID,
        externalSessionId: res.json.externalSessionId || trimmed,
    };
};

/** Keep the first occurrence, whether a duplicate is on the same page or a later one. */
api.mergeSessions = function mergeSessions(previous, page) {
    const seen = new Set();
    const merged = [];
    for (const session of previous.concat(page)) {
        if (seen.has(session.sessionId)) continue;
        seen.add(session.sessionId);
        merged.push(session);
    }
    return merged;
};

api.shortID = function shortID(sessionId, length) {
    const max = typeof length === "number" && length > 0 ? length : 8;
    if (typeof sessionId !== "string") return "";
    return sessionId.length <= max ? sessionId : sessionId.slice(0, max);
};

api.shortTail = function shortTail(sessionId, length) {
    const max = typeof length === "number" && length > 0 ? length : 8;
    if (typeof sessionId !== "string") return "";
    return sessionId.length <= max ? sessionId : `…${sessionId.slice(-max)}`;
};

api.disambiguateLabels = function disambiguateLabels(sessions) {
    const baseTitle = (s) => (s && typeof s.title === "string" && s.title.trim() !== "" ? s.title.trim() : `Session ${api.shortID(s.sessionId, 8)}`);
    const counts = new Map();
    for (const s of sessions) {
        const title = baseTitle(s);
        counts.set(title, (counts.get(title) || 0) + 1);
    }
    const labels = new Map();
    for (const s of sessions) {
        const title = baseTitle(s);
        if ((counts.get(title) || 0) <= 1) {
            labels.set(s.sessionId, title);
            continue;
        }
        const siblings = sessions.filter((other) => other.sessionId !== s.sessionId && baseTitle(other) === title);
        let len = 8;
        while (len < s.sessionId.length && siblings.some((other) => api.shortID(other.sessionId, len) === api.shortID(s.sessionId, len))) {
            len += 4;
        }
        labels.set(s.sessionId, `${title} (${api.shortID(s.sessionId, len)})`);
    }
    return labels;
};

module.exports = api;
