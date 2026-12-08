const { present } = require("./picker");

const CATALOG = "/api/experimental/external-session";
const OPEN = `${CATALOG}/open`;

function exactly(value, keys) {
    return value != null && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === keys.length &&
        keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function absolute(directory) {
    // The directory is on the selected server, not necessarily on Rune's OS.
    return typeof directory === "string" && !directory.includes("\0") &&
        (directory.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(directory) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(directory));
}

function validID(value, max) {
    return present(value) && value.length <= max;
}

function localID(value) {
    return typeof value === "string" && value.length > 4 && value.length <= 256 &&
        value.startsWith("ses_") && !/[^A-Za-z0-9_-]/.test(value);
}

function responseScope(json, request) {
    if (!exactly(json, ["location", "data"])) return null;
    const { location } = json;
    if (!exactly(location, ["directory", "workspaceID", "projectID"]) || location.directory !== request.directory ||
        location.workspaceID !== null || !present(location.projectID) ||
        (present(request.projectId) && location.projectID !== request.projectId)) return null;
    // Authentication and server identity come from this explicit Rune request, not the wire body.
    return { server: request.server, directory: request.directory, projectId: location.projectID };
}

function failure(reply, request, path) {
    if (reply == null || (reply.ok === false && reply.status === 0)) return { status: "transport" };
    if (path === CATALOG && reply.ok === false && reply.status === 503) return { status: "server-not-ready" };
    if (reply.ok !== false || typeof reply.json?._tag !== "string" || typeof reply.json.message !== "string") {
        return { status: "invalid-response" };
    }
    const error = reply.json;
    const tag = error._tag;
    const simple = exactly(error, ["_tag", "message"]);
    const reasoned = exactly(error, ["_tag", "message", "reason"]);
    switch (reply.status) {
        case 400:
            if (tag === "InvalidRequestError" && Object.keys(error).every((key) => ["_tag", "message", "field", "kind"].includes(key)) &&
                (error.field == null || typeof error.field === "string") &&
                (error.kind == null || typeof error.kind === "string")) return { status: "invalid-request" };
            break;
        case 401:
            if (simple && tag === "UnauthorizedError") return { status: "unauthorized" };
            break;
        case 403:
            if (simple && tag === "ForbiddenError") return { status: "forbidden" };
            break;
        case 404:
            if (tag === "LocationNotFoundError" && exactly(error, ["_tag", "message", "location"]) &&
                exactly(error.location, ["directory"]) &&
                error.location.directory === request.directory) return { status: "location-not-found" };
            if (!reasoned || tag !== "ExternalRestoreUnavailableError") break;
            switch (error.reason) {
                case "disabled": return { status: "unavailable" };
                case "adapter-unavailable": return { status: "adapter-unavailable" };
                case "unsupported-location": return { status: "unsupported-location" };
            }
            break;
        case 409:
            if (path !== OPEN || !reasoned || tag !== "ExternalRestoreRejectedError") break;
            switch (error.reason) {
                case "missing": return { status: "not-found" };
                case "busy": return { status: "busy" };
                case "unsupported": return { status: "unsupported" };
                case "refused": return { status: "refused" };
            }
            break;
        case 502:
            if (path === OPEN && simple && tag === "ExternalRestoreUnknownError") return { status: "unknown" };
            break;
    }
    return { status: "invalid-response" };
}

/** @param {ServerService} server */
function createExternalRestoreTransport(server) {
    async function request(method, path, scope, body, timeout) {
        if (!present(scope?.server) || !absolute(scope.directory)) return { status: "unsupported-location" };
        let reply;
        try {
            const url = `${path}?directory=${server.EncodeUri(scope.directory)}`;
            // Giving the GET a timeout selects RequestAsync's status-preserving, one-shot
            // path, rather than get_text_ready (which retries a cold 503).
            reply = await server.RequestAsync(method, url, body, { server: scope.server, timeout });
        } catch {
            return { status: "transport" };
        }
        if (reply?.ok !== true || reply.status !== 200) return failure(reply, scope, path);
        const confirmedScope = responseScope(reply.json, scope);
        return confirmedScope == null ? { status: "invalid-response" } :
            { status: "ok", scope: confirmedScope, data: reply.json.data };
    }

    return {
        async discover(scope) {
            const result = await request("GET", CATALOG, scope, null, 15);
            if (result.status !== "ok") return result;
            const { data } = result;
            if (!exactly(data, ["adapters"]) || !Array.isArray(data.adapters)) return { status: "invalid-response" };
            const seen = new Set();
            const adapters = [];
            for (const item of data.adapters) {
                if (!exactly(item, ["id", "name", "exactID", "listing"]) ||
                    !validID(item.id, 256) || !present(item.name) || item.exactID !== true ||
                    typeof item.listing !== "boolean" || seen.has(item.id)) return { status: "invalid-response" };
                seen.add(item.id);
                adapters.push({ id: item.id, label: item.name, canList: false });
            }
            return { status: "ok", ...result.scope, adapters };
        },
        // This handoff slice keeps manual exact-ID entry even when the server offers listing.
        list: () => ({ status: "unsupported" }),
        async restore(scope) {
            if (!present(scope?.projectId) || !validID(scope.adapterId, 256) || !validID(scope.externalId, 4096)) {
                return { status: "invalid-request" };
            }
            const result = await request("POST", OPEN, scope, {
                adapterID: scope.adapterId,
                externalSessionID: scope.externalId,
            }, 60);
            if (result.status !== "ok") return result;
            const { data } = result;
            if (!exactly(data, ["sessionID", "adapterID", "externalSessionID", "readOnly", "history"]) ||
                !localID(data.sessionID) || data.sessionID === scope.externalId ||
                data.adapterID !== scope.adapterId || data.externalSessionID !== scope.externalId ||
                data.readOnly !== true || data.history !== "unavailable") return { status: "invalid-response" };
            // This is opener-only confirmation, not proof that Rune's session view is safe.
            return {
                status: "restored", ...result.scope, adapterId: data.adapterID,
                externalId: data.externalSessionID, sessionId: data.sessionID,
            };
        },
    };
}

module.exports = { createExternalRestoreTransport };
