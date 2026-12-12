// Window plugin for browsing and lazily resuming external ACP sessions from a sidebar flyout popover
// (with a command-palette dialog fallback when the left sidebar is not visible).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const api = require("./api");

const READ_ONLY = "This OpenCode server is read-only. Switch to a writable server to open an external session.";
const SIDEBAR_ANCHOR = "acp-sidebar-entry";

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
    const Popover = ctx.GetService("Popover");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const rev = ctx.CreateSignal();
    const manualIdEditor = ctx.CreateEditor("");
    const filterEditor = ctx.CreateEditor("");

    let state = null;
    let seq = 0;
    const openedSessionDirs = new Map();

    function bump() {
        rev.Fire();
    }

    function activeServer(props) {
        return Servers.Current()?.trim() ||
            (typeof props?.server === "string" ? props.server.trim() : "");
    }

    function activeDirectory(props) {
        const routed = Sessions.Routed();
        if (routed?.directory?.trim()) return routed.directory.trim();
        const activeTab = Tabs.List().find((tab) => tab.active);
        if (activeTab?.directory?.trim()) return activeTab.directory.trim();
        if (activeTab?.sessionId && openedSessionDirs.has(activeTab.sessionId)) {
            return openedSessionDirs.get(activeTab.sessionId);
        }
        if (typeof props?.directory === "string" && props.directory.trim() !== "") {
            return props.directory.trim();
        }
        return Composer?.Active?.() === false ? "" : Composer?.Directory?.()?.trim() || "";
    }

    function isSurfaceOpen(surface) {
        return surface === "popover" ? Popover.IsOpen("picker") : Dialog.IsOpen("open");
    }

    function isActive(currentSeq) {
        if (!state || seq !== currentSeq) return false;
        const open = isSurfaceOpen(state.surface);
        if (open) {
            state.seenOpen = true;
            return true;
        }
        return !state.seenOpen;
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
            return "The active server changed. Close this menu and open it again on the intended server.";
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

    function closeSurface() {
        const surface = state?.surface;
        if (surface === "popover") {
            Popover.Close();
        } else if (surface === "dialog") {
            Dialog.Close();
        }
        resetState();
    }

    async function loadSessions(currentSeq, scope, backendID, cursor) {
        if (!isActive(currentSeq) || !advance("list")) return;
        if (!cursor) {
            state.seenCursors.clear();
            state.nextCursor = null;
        }
        state.error = null;
        bump();
        const res = await api.listSessions(Server, scope, backendID, cursor);
        if (!isActive(currentSeq) || state.selectedBackendID !== backendID) return;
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

    async function openSurface(surface, props) {
        if (surface === "popover" && Popover.IsOpen("picker")) {
            Popover.Close();
            resetState();
            return;
        }
        const checked = api.requireScope(activeServer(props), activeDirectory(props));
        if (!checked.ok) {
            Toast.Error("External sessions", checked.error);
            return;
        }
        if (surface === "popover") {
            Dialog.Close();
        } else {
            Popover.Close();
        }
        const currentSeq = ++seq;
        manualIdEditor.SetText("");
        filterEditor.SetText("");
        state = {
            surface,
            seenOpen: false,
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
        if (surface === "popover") {
            Popover.Open({
                id: "picker",
                anchorKey: SIDEBAR_ANCHOR,
                triggerKey: SIDEBAR_ANCHOR,
                side: "right",
                align: "start",
                gap: 8,
            });
        } else {
            Dialog.Open("open");
        }
        bump();

        const res = await api.listBackends(Server, checked.scope);
        if (!isActive(currentSeq)) return;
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
        if (!isActive(currentSeq)) return;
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
        openedSessionDirs.set(res.session.id, targetDirectory);
        closeSurface();
    }

    function renderPickerBody(surface) {
        // Touch rev so UI redraws when async state changes.
        rev.Version();
        if (!state || state.surface !== surface) return null;
        const s = state;
        s.seenOpen = true;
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

        const contentChildren = [];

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
                            maxH: surface === "popover" ? 240 : 200,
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

        const sections = [];
        if (surface === "popover") {
            sections.push(
                ui.row(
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
                                closeSurface();
                            },
                        }),
                    ],
                ),
                ui.divider({ key: "acp-header-div" }),
            );
        } else {
            contentChildren.unshift(
                ui.text(s.scope.directory, {
                    key: "acp-dir",
                    size: 11,
                    color: "text-muted",
                    truncate: true,
                    dir: "ltr",
                }),
            );
        }

        sections.push(
            ui.col(
                {
                    key: "acp-panel-content",
                    w: "full",
                    shrink: true,
                    minH: 0,
                    pad: 12,
                    gap: 10,
                },
                contentChildren,
            ),
        );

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

            sections.push(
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

        return ui.col({ key: "acp-panel-body", w: "full", shrink: true, minH: 0 }, sections);
    }

    ctx.AddCommand({
        id: "open",
        title: "Open external ACP session",
        description: "Browse and resume a saved session from an enabled ACP harness",
        keywords: "acp external codex antigravity resume sessions harness",
        section: "session",
        enabled: () => Server.IsLive() && Boolean(activeDirectory()),
        run: () => openSurface("dialog"),
    });

    ctx.AddSlot({
        id: "sidebar-entry",
        at: "sidebar.section",
        order: 10,
        render: (_v, props) => {
            rev.Version();
            if (!Server.IsLive()) return null;
            const open = Popover.IsOpen("picker");
            const hasScope = open || Boolean(activeDirectory(props));
            // The slot owns its root element's key, so keep the anchor key one level down.
            return ui.col({ w: "full" }, [
                ui.row(
                    {
                        key: SIDEBAR_ANCHOR,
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
                        onPress: () => openSurface("popover", props),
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
                ),
            ]);
        },
    });

    ctx.AddPopover({
        id: "picker",
        title: "External sessions",
        width: 380,
        render: (_v, _props) => {
            const body = renderPickerBody("popover");
            if (!body) return null;
            return ui.box(
                {
                    key: "acp-popover-card",
                    w: 380,
                    maxH: 520,
                    radius: 10,
                    fill: "surface-1",
                    border: "border-base",
                    borderWidth: 0.5,
                    shadow: "floating",
                    clip: true,
                },
                [body],
            );
        },
    });

    ctx.AddDialog({
        id: "open",
        title: "External sessions",
        size: "tall",
        layer: "standard",
        radius: 12,
        onDismiss: resetState,
        render: (_v) => renderPickerBody("dialog"),
    });
});
