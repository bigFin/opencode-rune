// Window plugin for browsing and lazily resuming external ACP sessions on the active server.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const api = require("./api");

const READ_ONLY = "This OpenCode server is read-only. Switch to a writable server to open an external session.";

// Manual IDs can be opened while a list request is in flight. Either request can finish first.
const requestPhases = {
    discovering: { discovered: "ready" },
    ready: { list: "listing", open: "opening", switchBackend: "ready" },
    listing: { listed: "ready", open: "listing-and-opening", switchBackend: "ready" },
    opening: { opened: "ready" },
    "listing-and-opening": { listed: "opening", opened: "listing" },
};

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");
    const Tabs = ctx.GetService("Tabs");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const rev = ctx.CreateSignal();
    const manualIdEditor = ctx.CreateEditor("");
    const filterEditor = ctx.CreateEditor("");

    let state = null;
    let seq = 0;

    function bump() {
        rev.Fire();
    }

    function activeDirectory() {
        return Sessions.Routed()?.directory?.trim() ||
            Tabs.List().find((tab) => tab.active)?.directory?.trim() ||
            (Composer?.Active?.() === false ? "" : Composer?.Directory?.()?.trim());
    }

    function advance(event) {
        const next = requestPhases[state.phase][event];
        if (!next) return false;
        state.phase = next;
        return true;
    }

    function openBlocked(scope) {
        if (!Server.CanWrite()) return READ_ONLY;
        if (Servers.Current()?.trim() !== scope.server) {
            return "The active server changed. Close the picker and open it again on the intended server.";
        }
        return null;
    }

    function resetState() {
        seq++;
        state = null;
        manualIdEditor.SetText("");
        filterEditor.SetText("");
        bump();
    }

    async function loadSessions(currentSeq, scope, backendID, cursor) {
        if (!state || seq !== currentSeq || !advance("list")) return;
        if (!cursor) {
            state.seenCursors.clear();
            state.nextCursor = null;
        }
        state.error = null;
        bump();
        const res = await api.listSessions(Server, scope, backendID, cursor);
        if (!state || seq !== currentSeq || state.selectedBackendID !== backendID) return;
        advance("listed");
        if (!res.ok) {
            state.error ??= res.error; // Don't replace an open failure if both requests were in flight.
            if (!cursor) {
                state.sessions = [];
            }
            bump();
            return;
        }
        state.supportsList = res.supportsList;
        // Only consume a cursor after a successful fetch, so a failed page can be retried.
        if (cursor) state.seenCursors.add(cursor);
        state.nextCursor = res.supportsList && !state.seenCursors.has(res.nextCursor) ? res.nextCursor : null;
        state.sessions = api.mergeSessions(cursor ? state.sessions : [], res.sessions);
        if (state.selectedSessionId && !state.sessions.some((s) => s.sessionId === state.selectedSessionId)) {
            state.selectedSessionId = null;
        }
        bump();
    }

    async function openDialog() {
        if (!Server.CanWrite()) {
            Toast.Error("External ACP sessions", READ_ONLY);
            return;
        }
        const checked = api.requireScope(Servers.Current(), activeDirectory());
        if (!checked.ok) {
            Toast.Error("External ACP sessions", checked.error);
            return;
        }
        const currentSeq = ++seq;
        manualIdEditor.SetText("");
        filterEditor.SetText("");
        state = {
            scope: checked.scope,
            backends: [],
            selectedBackendID: null,
            sessions: [],
            supportsList: true,
            nextCursor: null,
            seenCursors: new Set(),
            selectedSessionId: null,
            phase: "discovering",
            error: null,
        };
        Dialog.Open("open");
        bump();

        const res = await api.listBackends(Server, checked.scope);
        if (!state || seq !== currentSeq) return;
        advance("discovered");
        if (!res.ok) {
            state.error = res.error;
            bump();
            return;
        }
        state.backends = res.backends;
        if (res.backends.length === 0) {
            bump();
            return;
        }
        state.selectedBackendID = res.backends[0].id;
        await loadSessions(currentSeq, checked.scope, state.selectedBackendID, null);
    }

    async function submitOpen(sessionId, title) {
        if (!state?.selectedBackendID || !sessionId) return;
        const blocked = openBlocked(state.scope);
        if (blocked) {
            bump(); // The render shows the current reason opening is blocked.
            return;
        }
        if (!advance("open")) return;
        const currentSeq = seq;
        state.error = null;
        bump();
        const res = await api.openSession(Server, state.scope, state.selectedBackendID, sessionId, title);
        if (!state || seq !== currentSeq) return;
        advance("opened");
        if (!res.ok) {
            state.error = res.error;
            bump();
            return;
        }
        const targetServer = state.scope.server;
        const targetDirectory =
            res.session.location && typeof res.session.location.directory === "string" && res.session.location.directory !== ""
                ? res.session.location.directory
                : state.scope.directory;
        const tabId = Tabs.Open({
            server: targetServer,
            sessionId: res.session.id,
            directory: targetDirectory,
            focus: true,
        });
        if (!tabId) {
            state.error = "Could not open the session tab. Check that the server is connected, then select Open session to retry.";
            bump();
            return;
        }
        Dialog.Close();
        resetState();
    }

    ctx.AddCommand({
        id: "open",
        title: "Open external ACP session",
        description: "Browse and resume a saved session from an enabled ACP harness",
        enabled: () => Server.IsLive() && Server.CanWrite() && Boolean(activeDirectory()),
        run: openDialog,
    });

    ctx.AddDialog({
        id: "open",
        title: "Open external ACP session",
        size: "tall",
        layer: "standard",
        radius: 12,
        onDismiss: resetState,
        render: (_v) => {
            // Touch rev so UI redraws when async state changes.
            rev.Version();
            if (!state) return null;
            const s = state;
            const opening = s.phase === "opening" || s.phase === "listing-and-opening";
            const loading = s.phase === "discovering" || s.phase === "listing" || s.phase === "listing-and-opening";
            const blocked = openBlocked(s.scope);
            const activeBackend = s.backends.find((b) => b.id === s.selectedBackendID) || null;
            // Editor.Text() registers a host render dependency, including for keyboard edits.
            const query = filterEditor.Text().trim().toLowerCase();
            const visible = query
                ? s.sessions.filter(
                      (item) =>
                          (item.title || "").toLowerCase().includes(query) ||
                          item.sessionId.toLowerCase().includes(query),
                  )
                : s.sessions;
            const labels = api.disambiguateLabels(visible);
            const selected = visible.find((item) => item.sessionId === s.selectedSessionId) || null;
            const manualId = manualIdEditor.Text().trim();
            const targetId = manualId !== "" ? manualId : selected ? selected.sessionId : "";
            const targetTitle = manualId !== "" ? undefined : selected ? selected.title : undefined;

            const children = [
                ui.text(`${s.scope.directory}`, { key: "acp-dir", size: 12, color: "text-muted" }),
            ];

            if (s.backends.length > 1) {
                children.push(
                    ui.row({ key: "acp-backends", w: "full", gap: 6, wrap: true }, s.backends.map((backend) =>
                        ui.button({
                            key: `backend-${backend.id}`,
                            text: backend.name,
                            variant: backend.id === s.selectedBackendID ? "primary" : "neutral",
                            disabled: opening,
                            onPress: () => {
                                if (state !== s || s.selectedBackendID === backend.id || !advance("switchBackend")) return;
                                const nextSeq = ++seq;
                                state.selectedBackendID = backend.id;
                                manualIdEditor.SetText("");
                                filterEditor.SetText("");
                                state.supportsList = true;
                                state.selectedSessionId = null;
                                state.sessions = [];
                                state.nextCursor = null;
                                state.seenCursors.clear();
                                state.error = null;
                                return loadSessions(nextSeq, state.scope, backend.id, null);
                            },
                        }),
                    )),
                );
            } else if (activeBackend) {
                children.push(ui.text(`Harness: ${activeBackend.name}`, { key: "acp-harness-label", size: 13, weight: "medium", color: "text-chrome" }));
            }

            if (blocked || s.error) {
                children.push(ui.text(blocked || s.error, { key: "acp-error", size: 13, color: "status-danger", wrap: true }));
            }

            if (s.phase === "discovering") {
                children.push(ui.text("Loading enabled ACP harnesses…", { key: "acp-discovery", size: 13, color: "text-muted" }));
            } else if (s.backends.length === 0 && !s.error) {
                children.push(ui.text("No ACP harnesses are enabled on this server.", { key: "acp-discovery", size: 13, color: "text-muted" }));
            }

            if (activeBackend) {
                if (s.supportsList) {
                    children.push(
                        ui.field({
                            key: "acp-filter",
                            editor: filterEditor,
                            placeholder: `Filter ${activeBackend.name} sessions`,
                            w: "full",
                            disabled: opening,
                        }),
                        ui.text("Filtering searches loaded sessions only.", { key: "acp-filter-hint", size: 12, color: "text-muted", wrap: true }),
                    );
                }

                if (loading && s.sessions.length === 0) {
                    children.push(ui.text(`Loading ${activeBackend.name} sessions…`, { key: "acp-list-status", size: 13, color: "text-muted" }));
                } else if (visible.length > 0) {
                    children.push(
                        ui.listbox(
                            {
                                key: "acp-session-list",
                                label: `${activeBackend.name} sessions`,
                                focusGroup: true,
                                w: "full",
                                gap: 2,
                                maxH: 200,
                                shrink: true,
                                minH: 0,
                                scrollY: true,
                            },
                            visible.map((item) => {
                                const isSelected = item.sessionId === s.selectedSessionId;
                                const rowLabel = labels.get(item.sessionId) || item.sessionId;
                                return ui.option(
                                    {
                                        key: `session-${item.sessionId}`,
                                        direction: "row",
                                        selected: isSelected,
                                        label: rowLabel,
                                        w: "full",
                                        h: 32,
                                        px: 10,
                                        gap: 8,
                                        radius: 6,
                                        align: "center",
                                        fill: isSelected ? "surface-selected" : undefined,
                                        hover: "surface-hover",
                                        disabled: opening,
                                        onPress: () => {
                                            if (state !== s || (s.phase !== "ready" && s.phase !== "listing")) return;
                                            if (s.selectedBackendID !== activeBackend.id || !s.sessions.includes(item)) return;
                                            s.selectedSessionId = item.sessionId;
                                            manualIdEditor.SetText("");
                                            bump();
                                        },
                                    },
                                    [
                                        ui.text(rowLabel, {
                                            key: `session-title-${item.sessionId}`,
                                            size: 13,
                                            weight: isSelected ? "medium" : "regular",
                                            color: "text-base",
                                            truncate: true,
                                            shrink: true,
                                            minW: 0,
                                            grow: 1,
                                            dir: "ltr",
                                        }),
                                        ui.text(api.shortTail(item.sessionId, 8), {
                                            key: `session-id-${item.sessionId}`,
                                            size: 11,
                                            color: "text-muted",
                                            dir: "ltr",
                                        }),
                                    ],
                                );
                            }),
                        ),
                    );
                } else if (!loading && !s.error) {
                    children.push(
                        ui.text(
                            s.supportsList
                                ? (query ? "No loaded sessions match this filter." : "No saved sessions found in this directory.")
                                : `${activeBackend.name} does not advertise session listing. Paste an exact session ID below.`,
                            { key: "acp-list-status", size: 13, color: "text-muted" },
                        ),
                    );
                }

                if (selected && manualId === "") {
                    children.push(ui.text(`Selected ID: ${selected.sessionId}`, { key: "acp-selected-id", size: 12, color: "text-muted" }));
                }

                children.push(
                    ui.col({ key: "acp-manual-section", w: "full", gap: 6 }, [
                        ui.text("Or enter exact session ID", { size: 12, weight: "medium", color: "text-chrome" }),
                        ui.field({
                            key: "acp-manual-id",
                            editor: manualIdEditor,
                            placeholder: "Paste external session ID",
                            w: "full",
                            disabled: opening,
                            dir: "ltr",
                        }),
                        ui.text("Attaches without sending a prompt. The harness checks the session when you first continue it; project matching depends on the harness.", {
                            size: 12, color: "text-muted", wrap: true,
                        }),
                    ]),
                );
            }

            const footer = [
                ui.button({
                    key: "acp-cancel",
                    text: "Cancel",
                    variant: "neutral",
                    onPress: () => {
                        if (state !== s) return;
                        Dialog.Close();
                        resetState();
                    },
                }),
            ];

            if (activeBackend && s.supportsList) {
                footer.push(
                    ui.button({
                        key: "acp-refresh",
                        text: "Refresh",
                        variant: "neutral",
                        disabled: loading || opening,
                        onPress: () => {
                            if (state !== s || s.phase !== "ready" || !s.selectedBackendID) return;
                            const nextSeq = ++seq;
                            return loadSessions(nextSeq, s.scope, s.selectedBackendID, null);
                        },
                    }),
                );
            }

            if (activeBackend && s.nextCursor && query === "") {
                footer.push(
                    ui.button({
                        key: "acp-more",
                        text: "Load more",
                        variant: "neutral",
                        disabled: loading || opening,
                        onPress: () => {
                            if (state !== s || s.phase !== "ready" || !s.selectedBackendID || !s.nextCursor) return;
                            const nextSeq = ++seq;
                            return loadSessions(nextSeq, s.scope, s.selectedBackendID, s.nextCursor);
                        },
                    }),
                );
            }

            footer.push(
                ui.button({
                    key: "acp-open",
                    text: opening ? "Opening…" : "Open session",
                    variant: "primary",
                    disabled: !activeBackend || targetId === "" || opening || Boolean(blocked),
                    onPress: () => {
                        if (state !== s || s.selectedBackendID !== activeBackend?.id) return;
                        return submitOpen(targetId, targetTitle);
                    },
                }),
            );

            children.push(ui.row({ key: "acp-footer", w: "full", gap: 8, justify: "end" }, footer));

            return ui.col({ w: "full", gap: 12, pad: 16, shrink: true, minH: 0 }, children);
        },
    });
});
