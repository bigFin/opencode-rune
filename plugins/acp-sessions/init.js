// Window plugin for browsing and lazily resuming external ACP sessions in a docked panel.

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

function panelWidth(availW) {
    const winW = typeof availW === "number" && availW > 0 ? availW : 1280;
    const preferred = winW >= 1200 ? 360 : 320;
    const maxForMain = Math.max(240, Math.floor(winW - 360));
    return Math.min(preferred, maxForMain);
}

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");
    const Tabs = ctx.GetService("Tabs");
    const Toast = ctx.GetService("Toast");
    const rev = ctx.CreateSignal();
    const manualIdEditor = ctx.CreateEditor("");
    const filterEditor = ctx.CreateEditor("");

    let state = null;
    let seq = 0;

    function bump() {
        rev.Fire();
    }

    function activeServer(props) {
        return Servers.Current()?.trim() ||
            (typeof props?.server === "string" ? props.server.trim() : "");
    }

    function activeDirectory(props) {
        return Sessions.Routed()?.directory?.trim() ||
            Tabs.List().find((tab) => tab.active)?.directory?.trim() ||
            (typeof props?.directory === "string" ? props.directory.trim() : "") ||
            (Composer?.Active?.() === false ? "" : Composer?.Directory?.()?.trim());
    }

    function advance(event) {
        if (!state) return false;
        const next = requestPhases[state.phase][event];
        if (!next) return false;
        state.phase = next;
        return true;
    }

    function openBlocked(scope) {
        if (!Server.IsLive()) return "This OpenCode server is offline.";
        if (!Server.CanWrite()) return READ_ONLY;
        if (Servers.Current()?.trim() !== scope.server) {
            return "The active server changed. Switch the panel to the active project before opening.";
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

    async function openForScope(server, directory) {
        const checked = api.requireScope(server, directory);
        if (!checked.ok) {
            Toast.Error("External sessions", checked.error);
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

    function openPanel(props) {
        return openForScope(activeServer(props), activeDirectory(props));
    }

    function togglePanel(props) {
        if (state) {
            resetState();
            return;
        }
        return openPanel(props);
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
        manualIdEditor.SetText("");
        bump();
    }

    ctx.AddCommand({
        id: "open",
        title: "Toggle external ACP sessions",
        description: "Show or hide the external ACP sessions panel",
        keywords: "acp external codex antigravity resume sessions harness",
        section: "session",
        enabled: () => Server.IsLive() && (Boolean(state) || Boolean(activeDirectory())),
        run: () => togglePanel(),
    });

    ctx.AddSlot({
        id: "sidebar-entry",
        at: "sidebar.section",
        order: 10,
        render: (_v, props) => {
            rev.Version();
            if (!Server.IsLive()) return null;
            const open = Boolean(state);
            const hasScope = open || Boolean(activeDirectory(props));
            return ui.row(
                {
                    key: "acp-sidebar-entry",
                    role: "button",
                    label: "External sessions",
                    help: "Browse and resume sessions from enabled ACP harnesses",
                    focusable: true,
                    h: 28,
                    w: "full",
                    px: 8,
                    gap: 8,
                    align: "center",
                    radius: 6,
                    fill: open ? "surface-selected" : undefined,
                    hover: open ? undefined : "surface-hover",
                    press: open ? undefined : "surface-press",
                    hoverTransition: "instant",
                    hoverGroup: true,
                    disabled: !hasScope,
                    onPress: () => togglePanel(props),
                },
                [
                    ui.icon("console", {
                        key: "acp-sidebar-icon",
                        size: 15,
                        color: open ? "icon-strong" : "icon-weak",
                        hoverGroupColor: "icon-strong",
                    }),
                    ui.text("External sessions", {
                        key: "acp-sidebar-label",
                        size: 13,
                        weight: open ? "medium" : "regular",
                        color: open ? "text-chrome" : "text-faint",
                        hoverGroupColor: "text-chrome",
                        truncate: true,
                        grow: 1,
                        minW: 0,
                    }),
                ],
            );
        },
    });

    ctx.AddSlot({
        id: "panel",
        at: "window.right",
        order: 30,
        render: (_v, props) => {
            // Touch rev so UI redraws when async state changes.
            rev.Version();
            if (!state) return null;
            const s = state;
            const opening = s.phase === "opening" || s.phase === "listing-and-opening";
            const loading = s.phase === "discovering" || s.phase === "listing" || s.phase === "listing-and-opening";
            const blocked = openBlocked(s.scope);
            const activeBackend = s.backends.find((b) => b.id === s.selectedBackendID) || null;
            const liveServer = activeServer(props);
            const liveDirectory = activeDirectory(props);
            const scopeChanged = Boolean(
                liveServer &&
                liveDirectory &&
                (liveServer !== s.scope.server || liveDirectory !== s.scope.directory),
            );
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

            const header = ui.row(
                {
                    key: "acp-header",
                    w: "full",
                    px: 12,
                    py: 10,
                    gap: 8,
                    align: "center",
                    shrink: false,
                },
                [
                    ui.col({ key: "acp-header-titles", grow: 1, minW: 0, gap: 2 }, [
                        ui.text("External sessions", {
                            key: "acp-panel-title",
                            size: 13,
                            weight: "semibold",
                            color: "text-strong",
                        }),
                        ui.text(s.scope.directory, {
                            key: "acp-dir",
                            size: 11,
                            color: "text-muted",
                            truncate: true,
                            dir: "ltr",
                            help: s.scope.directory,
                        }),
                    ]),
                    ui.iconButton({
                        key: "acp-close",
                        icon: "close",
                        label: "Close external sessions",
                        size: "small",
                        variant: "ghost",
                        onPress: () => {
                            if (state !== s) return;
                            resetState();
                        },
                    }),
                ],
            );

            const contentChildren = [];

            if (scopeChanged) {
                contentChildren.push(
                    ui.row(
                        {
                            key: "acp-scope-changed",
                            w: "full",
                            px: 10,
                            py: 8,
                            gap: 8,
                            radius: 8,
                            align: "center",
                            fill: "surface-1",
                            border: "border-weak",
                            shrink: false,
                        },
                        [
                            ui.text("Active project changed", {
                                key: "acp-scope-changed-label",
                                size: 12,
                                color: "text-muted",
                                truncate: true,
                                grow: 1,
                                minW: 0,
                            }),
                            ui.button({
                                key: "acp-switch-scope",
                                text: "Switch",
                                size: "small",
                                variant: "neutral",
                                disabled: opening,
                                onPress: () => {
                                    if (state !== s || opening) return;
                                    return openForScope(liveServer, liveDirectory);
                                },
                            }),
                        ],
                    ),
                );
            }

            if (s.backends.length > 1) {
                contentChildren.push(
                    ui.row(
                        { key: "acp-backends", w: "full", gap: 6, wrap: true, shrink: false },
                        s.backends.map((backend) =>
                            ui.button({
                                key: `backend-${backend.id}`,
                                text: backend.name,
                                size: "small",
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
                        ),
                    ),
                );
            } else if (activeBackend) {
                contentChildren.push(
                    ui.text(`Harness: ${activeBackend.name}`, {
                        key: "acp-harness-label",
                        size: 12,
                        weight: "medium",
                        color: "text-chrome",
                    }),
                );
            }

            if (blocked || s.error) {
                contentChildren.push(
                    ui.text(blocked || s.error, {
                        key: "acp-error",
                        size: 12,
                        color: "status-danger",
                        wrap: true,
                    }),
                );
            }

            if (s.phase === "discovering") {
                contentChildren.push(
                    ui.text("Loading enabled ACP harnesses…", {
                        key: "acp-discovery",
                        size: 12,
                        color: "text-muted",
                    }),
                );
            } else if (s.backends.length === 0 && !s.error) {
                contentChildren.push(
                    ui.text("No ACP harnesses are enabled on this server.", {
                        key: "acp-discovery",
                        size: 12,
                        color: "text-muted",
                        wrap: true,
                    }),
                );
            }

            if (activeBackend) {
                if (s.supportsList) {
                    contentChildren.push(
                        ui.field({
                            key: "acp-filter",
                            editor: filterEditor,
                            icon: "magnifying-glass",
                            clearable: query !== "",
                            focusDown: "acp-session-list",
                            placeholder: `Search ${activeBackend.name} sessions`,
                            w: "full",
                            disabled: opening,
                        }),
                        ui.text("Searches loaded sessions only.", {
                            key: "acp-filter-hint",
                            size: 11,
                            color: "text-muted",
                            wrap: true,
                        }),
                    );
                }

                if (loading && s.sessions.length === 0) {
                    contentChildren.push(
                        ui.text(`Loading ${activeBackend.name} sessions…`, {
                            key: "acp-list-status",
                            size: 12,
                            color: "text-muted",
                        }),
                    );
                } else if (visible.length > 0) {
                    contentChildren.push(
                        ui.listbox(
                            {
                                key: "acp-session-list",
                                label: `${activeBackend.name} sessions`,
                                focusGroup: true,
                                w: "full",
                                grow: 1,
                                shrink: true,
                                minH: 0,
                                gap: 2,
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
                                        px: 8,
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
                    contentChildren.push(
                        ui.text(
                            s.supportsList
                                ? (query ? "No loaded sessions match this filter." : "No saved sessions found in this directory.")
                                : `${activeBackend.name} does not advertise session listing. Paste an exact session ID below.`,
                            { key: "acp-list-status", size: 12, color: "text-muted", wrap: true },
                        ),
                    );
                }
            }

            const bodySections = [
                header,
                ui.divider({ key: "acp-header-div" }),
                ui.col(
                    {
                        key: "acp-panel-content",
                        w: "full",
                        grow: 1,
                        shrink: true,
                        minH: 0,
                        pad: 12,
                        gap: 10,
                    },
                    contentChildren,
                ),
            ];

            if (activeBackend) {
                const footerButtons = [];

                if (s.supportsList) {
                    footerButtons.push(
                        ui.button({
                            key: "acp-refresh",
                            text: "Refresh",
                            size: "small",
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

                if (s.nextCursor && query === "") {
                    footerButtons.push(
                        ui.button({
                            key: "acp-more",
                            text: "Load more",
                            size: "small",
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

                footerButtons.push(
                    ui.button({
                        key: "acp-open",
                        text: opening ? "Opening…" : "Open session",
                        size: "small",
                        variant: "primary",
                        disabled: targetId === "" || opening || Boolean(blocked),
                        onPress: () => {
                            if (state !== s || s.selectedBackendID !== activeBackend.id) return;
                            return submitOpen(targetId, targetTitle);
                        },
                    }),
                );

                const bottomChildren = [];
                if (selected && manualId === "") {
                    bottomChildren.push(
                        ui.text(`Selected ID: ${selected.sessionId}`, {
                            key: "acp-selected-id",
                            size: 11,
                            color: "text-muted",
                            truncate: true,
                            dir: "ltr",
                            help: selected.sessionId,
                        }),
                    );
                }
                bottomChildren.push(
                    ui.field({
                        key: "acp-manual-id",
                        editor: manualIdEditor,
                        placeholder: "Or paste exact session ID…",
                        mono: true,
                        w: "full",
                        disabled: opening,
                        dir: "ltr",
                        onSubmit: () => {
                            const id = manualIdEditor.Text().trim();
                            if (state !== s || s.selectedBackendID !== activeBackend.id || id === "" || opening || Boolean(blocked)) {
                                return;
                            }
                            return submitOpen(id, undefined);
                        },
                    }),
                    ui.text("Attaches without sending a prompt. Project matching depends on the harness.", {
                        key: "acp-manual-hint",
                        size: 11,
                        color: "text-muted",
                        wrap: true,
                    }),
                    ui.row({ key: "acp-footer", w: "full", gap: 6, justify: "end", wrap: true }, footerButtons),
                );

                bodySections.push(
                    ui.divider({ key: "acp-footer-div" }),
                    ui.col(
                        {
                            key: "acp-panel-bottom",
                            w: "full",
                            pad: 12,
                            gap: 8,
                            shrink: false,
                        },
                        bottomChildren,
                    ),
                );
            }

            return ui.row({ key: "acp-panel-slot", h: "full", pr: 8, pb: 8, shrink: false }, [
                ui.box(
                    {
                        key: "acp-panel",
                        w: panelWidth(props?.width),
                        h: "full",
                        radius: 10,
                        fill: "bg-base",
                        border: "border-base",
                        borderWidth: 0.5,
                        clip: true,
                    },
                    [ui.col({ key: "acp-panel-body", w: "full", h: "full", minH: 0 }, bodySections)],
                ),
            ]);
        },
    });
});
