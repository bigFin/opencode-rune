// Normalized values at the picker boundary, not HTTP/RPC request or response schemas.
function present(value) {
    return typeof value === "string" && value.trim() !== "";
}

function locationMatches(value, scope) {
    return value != null && value.server === scope.server && value.directory === scope.directory;
}

function scopeMatches(value, scope) {
    return locationMatches(value, scope) && (!present(scope.projectId) || value.projectId === scope.projectId);
}

function contextMatches(value, scope) {
    // A draft need not know its project ID; both API responses must still agree.
    return locationMatches(value, scope) && (!present(scope.stamp) || value.stamp === scope.stamp) &&
        (!present(value.projectId) || !present(scope.projectId) ||
        value.projectId === scope.projectId);
}

function available(scope) {
    return scope != null && present(scope.server) && present(scope.directory);
}

function distinct(items, key) {
    if (!Array.isArray(items)) return false;
    const seen = new Set();
    for (const item of items) {
        if (item == null || !present(item[key]) || seen.has(item[key])) return false;
        seen.add(item[key]);
    }
    return true;
}

function catalog(value, scope) {
    if (!scopeMatches(value, scope) || value.status !== "ok" || !distinct(value.adapters, "id")) return null;
    if (!value.adapters.every((item) => present(item.label) && typeof item.canList === "boolean" &&
        typeof item.canRestore === "boolean")) return null;
    return value.adapters.map(({ id, label, canList, canRestore }) => ({ id, label, canList, canRestore }));
}

function sessions(value, request) {
    if (!scopeMatches(value, request) || value.status !== "ok" || value.adapterId !== request.adapterId) return null;
    if (!distinct(value.sessions, "externalId") || !value.sessions.every((row) => row.directory === request.directory)) return null;
    const ids = value.sessions.map((row) => row.externalId).sort();
    const labels = new Map();
    for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i];
        let length = 8;
        while (length < id.length &&
            ((i > 0 && ids[i - 1].startsWith(id.slice(0, length))) ||
                (i + 1 < ids.length && ids[i + 1].startsWith(id.slice(0, length))))) {
            length += 1;
        }
        labels.set(id, length < id.length ? id.slice(0, length) + "…" : id);
    }
    return value.sessions.map((row) => ({
        externalId: row.externalId,
        shortId: labels.get(row.externalId),
        directory: row.directory,
        title: present(row.title) ? row.title : "Untitled session",
        updatedAt: present(row.updatedAt) ? row.updatedAt : "",
    }));
}

function binding(value, request) {
    if (!scopeMatches(value, request) || value.status !== "restored" ||
        value.adapterId !== request.adapterId || value.externalId !== request.externalId ||
        !present(value.sessionId) ||
        value.sessionId === request.externalId) return null;
    return { ...request, sessionId: value.sessionId };
}

function scopeError(result) {
    switch (result?.status) {
        case "unavailable": return "This server does not offer external restore in this project.";
        case "adapter-unavailable": return "This harness is no longer offered in this project. Close and reopen the picker to check again.";
        case "unsupported-location": return "External restore is only available in a local project directory on the selected server.";
        case "location-not-found": return "The selected server could not find this project directory.";
        case "unauthorized": return "Sign in to the selected server and try again.";
        case "forbidden": return "The selected server did not allow this request.";
        default: return null;
    }
}

function discoveryError(result) {
    switch (result?.status) {
        case "ok": return "This server does not offer external restore in this project right now. If it just started, close and reopen the picker to check again.";
        case "transport": return "Could not reach the selected server to check for external restore.";
        case "server-not-ready": return "The selected server is not ready. Close and reopen the picker to check again.";
        case "invalid-response": return "The selected server did not confirm external restore for this project.";
        case "invalid-request": return "The selected server rejected the current project directory for external restore.";
        default: return scopeError(result);
    }
}

function restoreError(result, id) {
    const scopeProblem = scopeError(result);
    if (scopeProblem) return scopeProblem;
    if (result != null) {
        switch (result.status) {
            case "busy": return "This session is still open in its original harness. Close it there, then try again.";
            case "not-found": return `Session ID ${id} was not found. Refresh the list or enter another exact ID.`;
            case "unsupported": return `Session ID ${id} could not be restored by this harness.`;
            case "refused": return `The harness refused to open session ID ${id}.`;
            case "timeout": return `Restore timed out for session ID ${id}. Nothing was opened.`;
            case "invalid-request": return `The restore request for session ID ${id} is invalid. Check the exact ID and try again.`;
            case "transport":
            case "unknown": return `Restore could not be confirmed for session ID ${id}. No prompt was sent. You can retry manually.`;
        }
    }
    return `Restore was not confirmed for session ID ${id}. Nothing was opened.`;
}

const closed = { phase: "closed" };

const MAX_LIST_PAGES = 10;

function idle(state) {
    const { scope, adapters, adapter } = state;
    return { phase: adapter.canRestore ? "exact" : "blocked", scope, adapters, adapter };
}

function recheck(state, intent, externalId) {
    return [{ phase: "rechecking", scope: state.scope, picker: state, intent, externalId }, {
        type: "discover", request: state.scope,
    }];
}

function listing(state, selected, cursor) {
    const { scope, adapters, adapter } = state;
    const previous = cursor === undefined ? null : state;
    return [{ phase: "listing", scope, adapters, adapter, selected, previous, cursor }, {
        type: "list", request: { ...scope, adapterId: adapter.id, ...(previous ? { cursor } : {}) },
    }];
}

function opening(scope, confirmed) {
    return [{ phase: "opening", scope, binding: confirmed }, { type: "open", request: confirmed }];
}

// Each pending phase object is the generation token. A completion is an event against
// that exact phase, not merely another request with the same server, project, or ID.
function step(state, event) {
    if (event.type === "start" && state.phase === "closed") {
        if (!available(event.scope)) return [{ phase: "unavailable" }];
        const { server, directory, projectId, stamp, nonce } = event.scope;
        const scope = present(projectId) ? { server, directory, projectId } : { server, directory };
        if (present(stamp) && present(nonce)) Object.assign(scope, { stamp, nonce });
        return [{ phase: "discovering", scope }, { type: "discover", request: scope }];
    }
    if (state.phase === "closed" || (event.source != null && event.source !== state)) return [state];
    if (event.type === "cancel") return [closed];
    if (event.type === "context" && state.scope && !contextMatches(event.scope, state.scope)) {
        return [{ phase: "stale" }];
    }
    const { scope, adapters, adapter } = state;
    switch (event.type) {
        case "discovered": {
            if (state.phase === "rechecking") {
                const found = catalog(event.result, scope);
                const previous = state.picker;
                const chosen = found?.find((item) => item.id === previous.adapter.id);
                if (!chosen) {
                    // Do not retain any advertised authority from an unconfirmed catalog.
                    if (!found) return [{
                        phase: "blocked", scope, adapters: [],
                        adapter: { ...previous.adapter, canRestore: false, canList: false },
                        error: discoveryError(event.result) ?? "Could not confirm harness availability.",
                    }];
                    if (found.length === 0) return [{ phase: "unavailable", scope, error: discoveryError(event.result) }];
                    return [{ phase: "choose", scope, adapters: found,
                        error: "The selected harness is no longer offered in this project." }];
                }
                const next = { ...previous, adapters: found, adapter: chosen };
                if (state.intent === "restore" && chosen.canRestore &&
                    (previous.phase !== "browse" || chosen.canList)) {
                    const request = { ...scope, adapterId: chosen.id, externalId: state.externalId };
                    return [{ phase: "restoring", scope, request, picker: next }, { type: "restore", request }];
                }
                if (state.intent === "list" && chosen.canList) return listing(next, previous.selected ?? null);
                if (previous.phase === "browse" && chosen.canList) return [next];
                if (state.intent === "restore" && chosen.canList) return listing(next, null);
                return [idle(next)];
            }
            if (state.phase !== "discovering") return [state];
            const found = catalog(event.result, scope);
            if (!found || found.length === 0) return [{ phase: "unavailable", scope, error: discoveryError(event.result) }];
            const projectScoped = present(event.result.projectId) ? { ...scope, projectId: event.result.projectId } : scope;
            if (!contextMatches(event.currentScope, projectScoped)) return [{ phase: "stale" }];
            return [{ phase: "choose", scope: projectScoped, adapters: found }];
        }
        case "adapter": {
            if (!["choose", "listing", "browse", "exact", "blocked"].includes(state.phase)) return [state];
            const chosen = adapters.find((item) => item.id === event.id);
            if (!chosen || chosen === adapter) return [state];
            const next = { scope, adapters, adapter: chosen };
            return chosen.canList ? listing(next, null) : [idle(next)];
        }
        case "listed": {
            if (state.phase !== "listing") return [state];
            const request = { ...scope, adapterId: adapter.id };
            const page = sessions(event.result, request);
            if (page == null && state.previous) return [{
                ...state.previous, nextCursor: undefined,
                error: adapter.canRestore ? "Could not load another page. Refresh or enter an exact session ID." :
                    "Could not load another page. Refresh the list to try again.",
            }];
            if (page == null) return [{
                ...idle(state),
                error: adapter.canRestore ? "Could not list sessions in this project. Enter an exact ID or try listing again." :
                    "Could not list sessions in this project. Refresh the list to try again.",
            }];
            const previous = state.previous;
            const seen = new Set(previous?.rows.map((row) => row.externalId) ?? []);
            const merged = previous ? [...previous.rows, ...page.filter((row) => !seen.has(row.externalId))] : page;
            const rows = previous ? sessions({ ...event.result, sessions: merged }, request) : merged;
            const cursors = previous ? [...previous.cursors, state.cursor] : [];
            const next = event.result.nextCursor;
            const stop = present(next) && (cursors.includes(next) || cursors.length + 1 >= MAX_LIST_PAGES);
            const selected = rows.some((row) => row.externalId === state.selected) ? state.selected : null;
            return [{ phase: "browse", scope, adapters, adapter, rows, selected, cursors,
                nextCursor: stop ? undefined : next,
                error: stop ? (adapter.canRestore ? "Listing stopped here. Enter an exact ID to open a session not shown." :
                    "Listing stopped here. Refresh to browse from the first page.") : null }];
        }
        case "next-page":
            return state.phase === "browse" && present(state.nextCursor)
                ? listing(state, state.selected, state.nextCursor) : [state];
        case "list": {
            if (state.phase !== "browse" && state.phase !== "exact" && state.phase !== "blocked") return [state];
            return recheck(state, "list");
        }
        case "exact": {
            if ((state.phase !== "browse" && state.phase !== "listing") || !adapter.canRestore) return [state];
            return [{ phase: "exact", scope, adapters, adapter }];
        }
        case "select": {
            if (state.phase !== "browse" || !state.rows.some((row) => row.externalId === event.id)) return [state];
            return [{ ...state, selected: event.id, error: null }];
        }
        case "restore": {
            if (state.phase !== "browse" && state.phase !== "exact") return [state];
            if (!adapter.canRestore) return [state];
            const externalId = state.phase === "browse" ? state.selected : event.id;
            if (!present(externalId)) return [state];
            return recheck(state, "restore", externalId);
        }
        case "restored": {
            if (state.phase !== "restoring") return [state];
            const confirmed = binding(event.result, state.request);
            return confirmed ? opening(scope, confirmed) : [{
                ...state.picker, error: restoreError(event.result, state.request.externalId),
            }];
        }
        case "opened":
            if (state.phase !== "opening") return [state];
            return event.result === true ? [closed, { type: "close" }] : [{
                phase: "open-failed", scope, binding: state.binding,
            }];
        case "retry-open":
            return state.phase === "open-failed" ? opening(scope, state.binding) : [state];
        default:
            return [state];
    }
}

const completions = { discover: "discovered", list: "listed", restore: "restored", open: "opened" };

// I/O here, not in step. openBoundTab must not navigate after isCurrent() becomes
// false, and must acknowledge only an actual guarded open of the exact binding.
function createPicker(hooks) {
    /** @type {ReturnType<typeof step>[0]} */
    let state = closed;
    function dispatch(event) {
        const [next, effect] = step(state, event);
        if (next === state) return;
        state = next;
        hooks.changed();
        if (effect == null) return;
        if (effect.type === "close") {
            hooks.close();
            return;
        }
        const source = next;
        return run(effect, source);
    }
    function checkContext() {
        if (state.scope != null) dispatch({ type: "context", scope: hooks.currentScope() });
    }
    async function run(effect, source) {
        function isCurrent() {
            if (state !== source) return false;
            if (source.phase !== "discovering" && hooks.isVisible && !hooks.isVisible()) {
                dispatch({ type: "cancel" });
                return false;
            }
            checkContext();
            return state === source;
        }
        if (!isCurrent()) return;
        let result;
        try {
            const request = { ...effect.request };
            switch (effect.type) {
                case "discover": result = await hooks.discover(request); break;
                case "list": result = await hooks.list(request); break;
                case "restore": result = await hooks.restore(request); break;
                case "open": result = await hooks.openBoundTab(request, isCurrent); break;
            }
        } catch {
            result = null;
        }
        if (isCurrent()) return dispatch({
            type: completions[effect.type], source, result,
            currentScope: effect.type === "discover" ? hooks.currentScope() : null,
        });
    }
    return {
        state: () => state,
        start: (scope) => dispatch({ type: "start", scope }),
        cancel: () => dispatch({ type: "cancel" }),
        contextChanged: checkContext,
        act: (source, event) => {
            if (hooks.isVisible && !hooks.isVisible()) return;
            checkContext();
            if (state !== source) return;
            return dispatch({ ...event, source });
        },
    };
}

module.exports = { createPicker, present };
