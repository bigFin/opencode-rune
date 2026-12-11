const { createFirstSendTransport, validDraft } = require("./first-send-api");
const { createFirstSendController } = require("./first-send-controller");

const EDIT = "first-send";
const REVIEW = "first-send-review";
const EDIT_TITLE = "First external message";
const REVIEW_TITLE = "Review first external message";
const STATUS_TITLE = "First-send status";

function quote(value) {
    return JSON.stringify(value).replace(/[\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
        (char) => "\\u" + ("0000" + char.charCodeAt(0).toString(16)).slice(-4));
}

function receiptText(receipt, statusOnly, v2) {
    if (v2) {
        switch (receipt?.status) {
            case "reserved": return "An external send is reserved. Read status again before reviewing a draft.";
            case "not-started": return "No external send attempt is recorded for this binding.";
            case "not-attempted": return "The send slot was released without an attempt." + (receipt.priorTurn ?
                ` The previous acknowledged turn was Turn ${receipt.priorTurn}${receipt.priorStopReason ? ` (${receipt.priorStopReason})` : ""}.` : "");
            case "acknowledged": return `The harness acknowledged Turn ${receipt.turn} (${receipt.stopReason}). This does not certify task success.`;
            case "prior-attempt": return receipt.outcome === "acknowledged" ?
                "The harness acknowledged an earlier wrapper’s external send. This does not certify task success. Do not resend." :
                "An earlier wrapper may have attempted an external send. Its outcome is unknown. Do not resend.";
        }
    }
    switch (receipt?.status) {
        case "submitting": return "A confirmation is still in progress. Do not send again.";
        case "reserved": return statusOnly ? "The first send is reserved. Read status again to check for a receipt." :
            "The first send is reserved. Read status before taking a fresh review.";
        case "not-started": return "No first-send attempt is recorded for this binding.";
        case "not-attempted": return "The first-send slot was released without an attempt.";
        case "unknown": return "The harness may have received this message. It wasn’t resent.";
        case "acknowledged": return `The harness acknowledged the first send (${receipt.stopReason}). This does not certify task success.`;
        case "prior-attempt": return receipt.outcome === "acknowledged" ?
            "The harness acknowledged an earlier wrapper’s first send. This does not certify task success. Do not resend." :
            "An earlier wrapper may have attempted the first send. Its outcome is unknown. Do not resend.";
        default: return null;
    }
}

/** @param {UiLibrary} ui */
function render(ui, view, editor, act, close) {
    const { phase, binding } = view;
    const review = phase === "review";
    const statusOnly = binding?.canSend === false;
    const v2 = binding?.protocolVersion === 2;
    const body = [];
    const actions = [
        ui.button({
            key: review ? "first-send-cancel-review" : "first-send-close",
            text: review ? "Cancel" : "Close",
            variant: "ghost",
            autofocus: review,
            onPress: review ? () => act("back") : close,
        }),
    ];
    function text(content, props = {}) {
        return ui.text(content, { wrap: true, w: "full", ...props });
    }
    function status(content) {
        if (content) body.push(text(content, { role: "status", color: "text-muted" }));
    }
    if (binding) {
        body.push(text([
            `Server: ${quote(binding.server)}`,
            `Project: ${quote(binding.directory)} (${quote(binding.projectId)})`,
            `Adapter: ${quote(binding.adapterId)}`,
            `External session ID: ${quote(binding.externalId)}`,
            `OpenCode session ID: ${quote(binding.sessionId)}`,
        ].join("\n"), { dir: "ltr", color: "text-muted" }));
    }
    if (view.turn !== undefined) body.push(text(`Turn ${view.turn}`));
    status(view.message);
    status(receiptText(view.receipt, statusOnly, v2));
    if (v2 && view.receipt?.status === "acknowledged" && view.receipt.replyText !== undefined) {
        body.push(text(`Reply from ${binding.adapterId} (not saved by OpenCode)`));
        // UI text, not markdown, markup, or a clickable link.
        body.push(text(view.receipt.replyText, { key: "first-send-reply" }));
    }
    if (v2 && view.receipt?.status === "acknowledged" && view.receipt.replyTruncated) status("The reply was truncated.");
    switch (phase) {
        case "checking": status(v2 ? "Checking whether the selected server offers external send…" : "Checking whether the selected server offers first send…"); break;
        case "reading": status(v2 ? "Reading external send status. No prompt is sent by this check." : "Reading first-send status. No prompt is sent by this check."); break;
        case "preparing": status("Preparing the review. No prompt is sent by this check."); break;
        case "sending": status(`Waiting for ${v2 ? "an external send" : "a first-send"} acknowledgement. Closing this dialog does not stop the attempt.`); break;
        case "locked":
        case "acknowledged":
            actions.push(ui.button({
                key: "first-send-status", text: v2 ? "Read send status" : "Read first-send status", variant: "contrast",
                onPress: () => act("read"),
            }));
            if (view.composeNext) actions.push(ui.button({
                key: "first-send-compose-next", text: "Compose next message", variant: "contrast",
                onPress: () => act("composeNext"),
            }));
            break;
        case "edit":
            // Rune's native multiline field inserts a newline on Enter. No
            // onSubmit/Submitted handler: Mod+Enter cannot review or send either.
            body.push(ui.field({
                key: "first-send-editor", label: v2 ? "External message" : "First external message", w: "full",
                editor, multiline: true, h: 160,
            }));
            status("Text only. Enter inserts a newline. Choose Review draft before you can send.");
            actions.push(ui.button({
                key: "first-send-prepare", text: "Review draft", variant: "contrast",
                disabled: !validDraft(editor.Text()), onPress: () => act("review"),
            }));
            break;
        case "review":
            body.push(text(`Harness policy: ${view.reviewPolicy.id}`, { dir: "ltr" }));
            body.push(text(view.reviewPolicy.disclosure, { key: "first-send-policy-disclosure" }));
            // Like the TUI first-send review, quote each line so whitespace,
            // trailing newlines and direction-changing controls are visible.
            body.push(text("Exact draft (quoted lines; scroll to read the full message)"));
            body.push(text(view.preview.split("\n").map(quote).join("\n"), { dir: "ltr", mono: true }));
            actions.push(ui.button({
                key: "first-send-confirm", text: "Send once",
                variant: "contrast", onPress: () => act("confirm"),
            }));
            break;
    }
    return ui.col({ w: "full", h: "full" }, [
        ui.dialogHeader({ title: v2 ? (statusOnly ? "External send status" : review ? "Review external message" : "External message") :
            (statusOnly ? STATUS_TITLE : review ? REVIEW_TITLE : EDIT_TITLE), closeLabel: review ? "Cancel review" : "Close" }),
        ui.col({ w: "full", grow: 1, shrink: true, minH: 0, px: 16, pb: 16, gap: 12, scrollY: true }, body),
        ui.row({ w: "full", px: 16, pb: 16, gap: 8, justify: "end", wrap: true }, actions),
    ]);
}

// No registration by discovery or on selection. The caller must explicitly
// opt in and provide a *verified*, currently guarded route.
// A picker result alone is not a route proof.
/** @param {WindowContext} ctx */
function registerFirstSend(ctx, hooks, suppliedUi) {
    const enabled = () => hooks?.enabled?.() === true;
    if (!enabled()) return null;
    if (typeof hooks.readBinding !== "function" || typeof hooks.bindingChanged?.Connect !== "function") {
        throw new Error("First send needs a guarded binding and route change signal");
    }
    const ui = suppliedUi || require("@opencode/ui");
    const Dialog = ctx.GetService("Dialog");
    const editor = ctx.CreateEditor("");
    const changed = ctx.CreateSignal();
    const visible = () => Dialog.IsOpen(EDIT) || Dialog.IsOpen(REVIEW);
    let dialogId;
    const controller = createFirstSendController({
        transport: createFirstSendTransport(ctx.GetService("Server")),
        readBinding: () => enabled() ? hooks.readBinding() : null,
        readDraft: () => editor.Text(),
        isVisible: visible,
        now: () => Date.now(),
        changed: (view) => {
            if (view.phase === "closed" || view.phase === "stale" || view.phase === "checking") editor.SetText("");
            const next = view.phase === "closed" ? null : view.phase === "review" ? REVIEW : EDIT;
            if (dialogId !== next) {
                dialogId = next;
                if (next) Dialog.Open(next);
                else if (visible()) Dialog.Close();
            }
            changed.Fire();
        },
    });
    editor.Changed.Connect(() => changed.Fire());
    hooks.bindingChanged.Connect(controller.contextChanged);
    for (const id of [EDIT, REVIEW]) {
        ctx.AddDialog({
            id, title: id === REVIEW ? REVIEW_TITLE : EDIT_TITLE, size: "large", layer: "standard",
            onDismiss: () => {
                if (id !== dialogId) return;
                if (id === REVIEW && controller.view().phase === "review") {
                    // The native host has already closed the review on Escape or
                    // outside click. It is still safe to discard that review.
                    controller.dismissReview();
                } else controller.close();
            },
            render: () => {
                changed.Version();
                const view = controller.view();
                if (dialogId !== id || view.phase === "closed") return null;
                return render(ui, view, editor, (type) => {
                    task.spawn(async () => { if (Dialog.IsOpen(id)) await controller.act(view, type); });
                }, () => {
                    if (Dialog.IsOpen(id) && controller.view() === view) controller.close();
                });
            },
        });
    }
    return {
        // Call from a deliberate action on the verified read-only surface,
        // never as a picker callback or immediately after restore.
        openFromGuardedAction: () => {
            if (!dialogId && !Dialog.AnyOpen()) return controller.open();
        },
    };
}

function registerFirstSendFixture(ctx, hooks, ui) {
    return registerFirstSend(ctx, { ...hooks, enabled: () => hooks?.fixtureEnabled?.() }, ui);
}

module.exports = { registerFirstSend, registerFirstSendFixture };
