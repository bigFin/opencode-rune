const { createPicker, present } = require("./picker");
const { createExternalRestoreTransport } = require("./api");
const { registerFirstSend } = require("./first-send-dialog");

const DIALOG = "picker";
const TITLE = "Open external session";

/** @param {UiLibrary} ui */
function render(ui, state, search, exact, act, cancel) {
    if (state.phase === "closed") return null;
    const body = [];
    const actions = [];
    const { phase, scope, adapter, binding, request } = state;
    /** @param {string} content @param {UiTextProps} props */
    function text(content, props = {}) {
        return ui.text(content, { wrap: true, w: "full", ...props });
    }
    function button(key, label, onPress, primary = false, disabled = false) {
        return ui.button({ key, text: label, variant: primary ? "contrast" : "ghost", onPress, disabled });
    }
    function status(message, alert = false) {
        body.push(text(message, { role: alert ? "alert" : "status", color: alert ? "status-danger" : "text-muted" }));
    }
    if (scope) {
        body.push(text(`Server: ${scope.server}\nProject: ${scope.directory}`, { color: "text-muted" }));
    }
    if (["choose", "listing", "browse", "exact", "blocked"].includes(phase) && state.adapters.length) {
        body.push(ui.select({
            key: "restore-adapter",
            label: "Configured harness",
            placeholder: "Choose a harness",
            value: adapter ? adapter.id : "",
            options: state.adapters.map(({ id, label }) => ({ value: id, label })),
            onChange: (event) => act({ type: "adapter", id: event.value }),
        }));
    }
    if (state.error) status(state.error, true);
    if (adapter && !adapter.canRestore) {
        status(`New restores are unavailable for ${adapter.label}. Previously saved wrappers can still be opened from OpenCode sessions.`);
    }
    switch (phase) {
        case "unavailable":
            if (!state.error) {
                status(scope ? "This server does not offer external restore." :
                    "No current server and project. Open a project on a server that offers external restore.", true);
            }
            break;
        case "stale":
            status("The server or project changed. No session was opened by this picker. Close it and use the command again in the intended project.", true);
            break;
        case "discovering": status("Checking for configured harnesses…"); break;
        case "rechecking": status("Checking current harness availability…"); break;
        case "choose": status("Choose a configured harness to find an existing session."); break;
        case "listing":
            status(`Listing sessions in ${adapter.label}…`);
            if (adapter.canRestore) actions.push(button("exact", "Enter session ID", () => act({ type: "exact" })));
            break;
        case "blocked":
            actions.push(button("list", adapter.canList ? "Refresh list" : "Refresh availability", () => act({ type: "list" })));
            break;
        case "browse": {
            const query = search.Text().trim().toLowerCase();
            const rows = state.rows.filter((row) => [row.title, row.externalId, row.directory, row.updatedAt]
                .some((part) => part.toLowerCase().includes(query)));
            // Search and keyboard list navigation follow Rune's built-in site chooser,
            // based on packages/gui-plugins/src/browser/site-chooser.tsx. Picking a row here
            // only selects, unlike the immediate action in session/commands/fork-dialog.tsx.
            body.push(ui.field({
                key: "restore-search",
                label: "Filter sessions",
                placeholder: "Filter sessions",
                icon: "magnifying-glass",
                clearable: query !== "",
                editor: search,
                w: "full",
                focusDown: rows.length > 0 ? "restore-results" : undefined,
            }));
            if (rows.length === 0) status(query === "" ? "No sessions listed in this project." : "No matching sessions.");
            else body.push(ui.listbox({
                key: "restore-results", label: "External sessions", focusGroup: true, w: "full",
                maxH: 220, scrollY: true, gap: 2,
            }, rows.map((row) => {
                const name = `${row.title} · ${row.shortId}`;
                const detail = row.updatedAt ? `${row.directory} · ${row.updatedAt}` : row.directory;
                const selected = state.selected === row.externalId;
                const select = () => act({ type: "select", id: row.externalId });
                return ui.option({
                    key: `restore-row-${row.externalId}`, label: `${name}, ${detail}`, selected, focusable: true,
                    w: "full", px: 10, py: 6, radius: 6, hover: "surface-hover",
                    keys: ["Enter"], onKey: select, onPress: select,
                }, [text(name), text(detail, { color: "text-muted" })]);
            })));
            if (state.selected != null) body.push(text(`Selected session ID: ${state.selected}`, { dir: "ltr" }));
            actions.push(button("list", "Refresh list", () => act({ type: "list" })));
            if (present(state.nextCursor)) actions.push(button("next-page", "Load more", () => act({ type: "next-page" })));
            if (adapter.canRestore) {
                actions.push(button("exact", "Enter session ID", () => act({ type: "exact" })));
                actions.push(button("restore", "Open existing session", () => act({ type: "restore" }), true, state.selected == null));
            }
            break;
        }
        case "exact":
            if (!adapter.canList) status(`Enter the exact session ID from ${adapter.label}.`);
            body.push(ui.field({
                key: "restore-external-id", editor: exact, label: "Exact session ID",
                placeholder: "Exact session ID", dir: "ltr", w: "full",
            }));
            if (adapter.canList) actions.push(button("list", "List sessions", () => act({ type: "list" })));
            actions.push(button("restore", "Open existing session", () => act({ type: "restore", id: exact.Text() }),
                true, !present(exact.Text())));
            break;
        case "restoring":
            status(`Restoring session ID: ${request.externalId}. No prompt will be sent.`);
            break;
        case "opening":
            status(`Opening the restored session for ID: ${binding.externalId}…`);
            break;
        case "open-failed":
            status(`Session ID ${binding.externalId} was restored, but Rune could not confirm that its tab opened. Try opening the same restored session again.`, true);
            actions.push(button("retry-open", "Open restored session", () => act({ type: "retry-open" }), true));
            break;
    }
    actions.unshift(button("cancel", ["unavailable", "stale", "open-failed"].includes(phase) ? "Close" : "Cancel", cancel));
    return ui.col({ w: "full" }, [
        ui.dialogHeader({ title: TITLE, closeLabel: "Close" }),
        ui.col({ w: "full", px: 16, pb: 16, gap: 12 }, body),
        ui.row({ w: "full", px: 16, pb: 16, gap: 8, justify: "end", wrap: true }, actions),
    ]);
}

// Only a caller supplying a transport and guarded navigation can register this picker.
/** @param {WindowContext} ctx */
function registerExternalRestore(ctx, hooks, ui = require("@opencode/ui")) {
    if (!hooks || !["discover", "list", "restore", "openBoundTab"].every((name) => typeof hooks[name] === "function")) {
        throw new Error("External restore needs explicit transport and guarded navigation hooks");
    }
    const Dialog = ctx.GetService("Dialog");
    const Servers = ctx.GetService("Servers");
    const Composer = ctx.GetService("Composer");
    const Sessions = ctx.GetService("Sessions");
    const Tabs = ctx.GetService("Tabs");
    const changed = ctx.CreateSignal();
    const search = ctx.CreateEditor("");
    const exact = ctx.CreateEditor("");
    function currentScope() {
        if (hooks.readScope) return hooks.readScope();
        const server = Servers.Current();
        const directory = Composer.Directory();
        const routed = Sessions.Routed();
        if (routed != null && routed.serverId === server && routed.directory === directory && present(routed.projectId)) {
            return { server, directory, projectId: routed.projectId };
        }
        return { server, directory };
    }
    const picker = createPicker({
        ...hooks,
        currentScope,
        isVisible: () => Dialog.IsOpen(DIALOG),
        changed: () => changed.Fire(),
        close: () => Dialog.Close(),
    });
    for (const signal of [Servers.Changed, Sessions.RoutedChanged, Tabs.Changed]) {
        signal.Connect(picker.contextChanged);
    }
    for (const editor of [search, exact]) editor.Changed.Connect(() => changed.Fire());
    ctx.AddDialog({
        id: DIALOG,
        title: TITLE,
        size: "normal",
        layer: "standard",
        onDismiss: picker.cancel,
        render: () => {
            const state = picker.state();
            return render(ui, state, search, exact, (event) => {
                if (event.type === "adapter" && picker.state() === state && (!state.adapter || state.adapter.id !== event.id)) {
                    search.SetText("");
                    exact.SetText("");
                }
                task.spawn(async () => { await picker.act(state, event); });
            }, () => {
                picker.cancel();
                Dialog.Close();
            });
        },
    });
    ctx.AddCommand({
        id: "open",
        title: TITLE,
        description: "Browse or restore sessions in a configured external harness",
        enabled: hooks.eligible,
        run: async () => {
            if ((hooks.eligible && !hooks.eligible()) || Dialog.IsOpen(DIALOG)) return;
            const scope = currentScope();
            picker.cancel();
            search.SetText("");
            exact.SetText("");
            Dialog.Open(DIALOG, scope?.nonce);
            await picker.start(scope);
        },
    });
}

// Future opt-in seam. Callers must supply guarded navigation explicitly; this
// neither registers a built-in plugin nor opens a normal composer.
/** @param {WindowContext} ctx */
function registerExternalRestoreWithServer(ctx, openBoundTab, ui) {
    return registerExternalRestore(ctx, { ...createExternalRestoreTransport(ctx.GetService("Server")), openBoundTab }, ui);
}

function registerNativeExternalRestore(ctx, ui) {
    const native = ctx.GetService("ExternalRestore");
    if (!native.Enabled()) return;
    const enabled = () => native.FirstSendEnabled?.() || native.FirstSendFixtureEnabled();
    if (enabled()) {
        const sessions = ctx.GetService("Sessions");
        const servers = ctx.GetService("Servers");
        const tabs = ctx.GetService("Tabs");
        const connectionChanged = ctx.GetService("Server").Connected;
        const firstSend = registerFirstSend(ctx, {
            enabled,
            readBinding: () => native.FirstSendBinding(),
            connectionChanged,
            bindingChanged: { Connect: (changed) => {
                sessions.RoutedChanged.Connect(changed);
                servers.Changed.Connect(changed);
                tabs.Changed.Connect(changed);
            } },
        }, ui);
        ctx.AddCommand({
            id: "first-send", title: "Review first external message", hidden: true,
            // Both protocols enter here. Read and capture the current native
            // binding inside the controller, not at command registration.
            run: () => firstSend?.openFromGuardedAction(),
        });
    }
    const transport = createExternalRestoreTransport(ctx.GetService("Server"));
    const current = (scope) => native.Scope()?.stamp === scope.stamp;
    return registerExternalRestore(ctx, {
        readScope: () => native.Scope(),
        eligible: () => native.Eligible(),
        discover: async (scope) => {
            const mode = await native.EligibleAsync(scope.stamp);
            return mode && current(scope)
                ? transport.discover(scope, mode === "list") : { status: "unavailable" };
        },
        list: (scope) => current(scope) ? transport.list(scope) : { status: "unavailable" },
        restore: (scope) => current(scope) ? transport.restore(scope) : { status: "unavailable" },
        openBoundTab: (binding, isCurrent) => isCurrent()
            ? native.OpenAsync(binding.stamp, binding.nonce, binding.sessionId, binding.adapterId, binding.externalId) : false,
    }, ui);
}

module.exports = { registerExternalRestore, registerExternalRestoreWithServer, registerNativeExternalRestore };
