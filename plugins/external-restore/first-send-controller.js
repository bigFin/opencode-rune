const { captureBinding, sameBinding, bindingPolicy, samePolicy, validDraft, hasRejectEffectApprovals } = require("./first-send-api");
const { stepV2, transportBinding, matchesAttempt } = require("./first-send-v2");

const CLOSED = Object.freeze({ phase: "closed" });
const UNKNOWN = Object.freeze({ status: "unknown" });
const STALE = "The guarded session or connection changed. Reopen first send in the intended tab.";
const BUSY = "This session is still open in its original harness. No prompt was sent. Close it there, read status, then review the draft again.";
const UNAVAILABLE = "First send is unavailable for this binding.";
const NO_STATUS = "Could not read first-send status. This read did not send a prompt.";
const POLICY_CHANGED = "The harness policy changed. No prompt was sent. Restore this session again to review the current policy.";
const POLICY_UNVERIFIED = "The harness could not verify the reviewed policy. No prompt was sent. Correct the policy on the server before restoring and reviewing again.";
const APPROVAL_POLL_SECONDS = 0.25;

function terminal(value) {
    return value != null && ["acknowledged", "unknown", "prior-attempt"].includes(value.status);
}

function retryable(value) {
    return value != null && ["not-started", "not-attempted"].includes(value.status);
}

// The external target, not the local wrapper or route generation, owns the
// attempt. Keeping this lock across journeys is conservative; the server owns
// durable and cross-client fencing.
function target(binding) {
    return JSON.stringify([binding.server, binding.directory, binding.projectId, binding.adapterId, binding.externalId]);
}

function editing(state, message) {
    return { phase: "edit", binding: state.binding, message };
}

function locked(state, receipt, message) {
    return { phase: "locked", binding: state.binding, grant: state.grant, receipt, message };
}

function reading(state, message) {
    return [{ phase: "reading", binding: state.binding, grant: state.grant, message }, { type: "status" }];
}

// Every state object is a generation. Async completions and UI actions apply
// only to the state that issued them. The review token never enters the view.
function step(state, event) {
    if (event.source && event.source !== state) return [state];
    if (event.type === "close") return [CLOSED];
    if (event.type === "stale") return state.binding ? [{ phase: "stale", message: STALE }] : [state];
    if (state.binding?.protocolVersion === 2 || (state === CLOSED && event.binding?.protocolVersion === 2)) {
        return stepV2(state, event);
    }
    if (state === CLOSED) {
        if (event.type !== "open") return [state];
        if (event.binding.canSend === false) return reading({ binding: event.binding, grant: false });
        return [{ phase: "checking", binding: event.binding }, { type: "capability" }];
    }
    const { phase, binding } = state;
    switch (event.type) {
        case "capability":
            if (phase !== "checking") break;
            if (!event.result) return [locked(state, event.attempt, UNAVAILABLE)];
            if (event.result.canSend && !samePolicy(event.result.policy, bindingPolicy(binding))) {
                return [locked(state, event.attempt, POLICY_CHANGED)];
            }
            return reading({ binding, grant: event.result.canSend });
        case "status":
            if (phase !== "reading") break;
            // A native status-only binding can report the server's exact receipt
            // without consulting an earlier journey's send-permission lock.
            if (binding.canSend === false) return [locked(state, event.result || event.attempt,
                event.result ? undefined : NO_STATUS)];
            if (event.attempt) return [locked(state, event.attempt, event.result ? undefined : NO_STATUS)];
            if (!event.result) return [locked(state, null, NO_STATUS)];
            if (state.grant === true && retryable(event.result)) return [editing(state, state.message)];
            return [locked(state, event.result, state.grant !== true ? state.message || UNAVAILABLE : undefined)];
        case "read":
            if (phase === "locked") return reading(state, state.grant !== true ? state.message : undefined);
            break;
        case "review":
            if (phase !== "edit") break;
            if (event.attempt) return [locked({ binding, grant: true }, event.attempt)];
            if (!validDraft(event.text)) return [editing(state, "Enter nonblank text of at most 32 KiB.")];
            return [{ phase: "preparing", binding, text: event.text }, { type: "review", text: event.text }];
        case "reviewed":
            if (phase !== "preparing") break;
            if (event.result?.review && !samePolicy(event.result.review.policy, bindingPolicy(binding))) {
                return [locked({ binding }, null, POLICY_CHANGED)];
            }
            if (event.result?.reason === "slot-unavailable") {
                return [locked({ binding, grant: true }, null, "The first-send slot changed. Read status before reviewing again.")];
            }
            if (event.text !== state.text) return [editing(state, "The draft changed. Take a fresh review.")];
            if (!event.review) return [editing(state, "Could not prepare a valid review. No prompt was sent.")];
            return [{ phase: "review", binding, text: state.text, review: event.review }];
        case "back":
            if (phase === "review") return [editing(state)];
            break;
        case "confirm":
            if (phase !== "review") break;
            if (event.attempt) return [locked({ binding, grant: true }, event.attempt)];
            if (event.text !== state.text) return [editing(state, "The draft changed. Take a fresh review.")];
            if (state.review.expiresAt <= event.now) return [editing(state, "This review expired. Take a fresh review.")];
            return [{ phase: "sending", binding, grant: true }, { type: "confirm", text: state.text, review: state.review }];
        case "confirmed":
            if (phase !== "sending") break;
            if (event.result?.status === "rejected") {
                if (event.result.reason === "policy-changed" || event.result.reason === "policy-unverified") {
                    return [locked({ binding }, null, event.result.reason === "policy-changed" ? POLICY_CHANGED : POLICY_UNVERIFIED)];
                }
                return [locked(state, null, event.result.reason === "busy" ? BUSY :
                    "The server rejected this confirmation before sending. Read status, then take a fresh review if available.")];
            }
            if (!event.result) return reading(state);
            return [locked(state, event.result)];
    }
    return [state];
}

// A short, negative-only fingerprint avoids retaining discarded bearer
// tokens. A collision can only refuse a review; it never authorizes one.
function fingerprint(token) {
    let hash = 2166136261;
    const lower = token.toLowerCase();
    for (let i = 0; i < lower.length; i += 1) hash = Math.imul(hash ^ lower.charCodeAt(i), 16777619);
    return hash;
}

function createFirstSendController(hooks) {
    const attempts = new Map();
    const seenReviews = new Set();
    let state = CLOSED;
    let view = CLOSED;
    let approval = null;
    let cardGeneration = 0;

    function remembered(binding) {
        const entry = binding && attempts.get(target(binding));
        if (!entry) return null;
        if (entry.protocolVersion === 2 && entry.receipt.status !== "submitting") {
            return { status: "prior-attempt", outcome: entry.receipt.status === "acknowledged" ? "acknowledged" : "unknown" };
        }
        if (entry.sessionId === binding.sessionId || ["prior-attempt", "submitting"].includes(entry.receipt.status)) return entry.receipt;
        return { status: "prior-attempt", outcome: entry.receipt.status === "acknowledged" ? "acknowledged" : "unknown" };
    }
    function remember(binding, receipt) {
        if (terminal(receipt) || receipt.status === "submitting") {
            attempts.set(target(binding), { sessionId: binding.sessionId, receipt });
        }
    }
    function localV2(binding) {
        const entry = attempts.get(target(binding));
        if (!entry) return null;
        if (entry.protocolVersion === 2) return { ...entry, sameSession: entry.sessionId === binding.sessionId };
        return { receipt: entry.receipt.status === "submitting" ? { status: "submitting" } :
            { status: "prior-attempt", outcome: entry.receipt.status === "acknowledged" ? "acknowledged" : "unknown" } };
    }
    function rememberV2(binding, receipt, recovered = false, sessionId = binding.sessionId) {
        const { status, turn, attemptID, stopReason, multiTurn } = receipt;
        // Only receipt metadata survives a dialog/route change. Never put the
        // reply, draft or review token in the target's recovery ledger.
        attempts.set(target(binding), { sessionId, protocolVersion: 2, recovered,
            receipt: { status, turn, attemptID, stopReason, multiTurn } });
    }
    function current(source, opening = false) {
        if (state !== source) return false;
        if (!opening && !hooks.isVisible()) {
            dispatch({ type: "close" });
            return false;
        }
        if (!sameBinding(source.binding, hooks.readBinding())) {
            dispatch({ type: "stale" });
            return false;
        }
        return true;
    }
    function dispatch(event) {
        const [next, effect] = step(state, event);
        if (next === state) return;
        stopApprovals();
        state = next;
        publish();
        if (effect) return run(next, effect, event.type === "open");
    }
    function publish() {
        const next = state;
        const { phase, binding, message } = next;
        // Public display data only, including a v2 acknowledgement's ephemeral
        // reply while it's on screen. Review tokens never enter the view.
        const v2 = binding?.protocolVersion === 2;
        const result = next.receipt ?? (phase === "reading" || phase === "checking" ?
            (v2 ? localV2(binding)?.receipt : remembered(binding)) : null);
        view = next === CLOSED ? CLOSED : Object.freeze({
            phase, binding, message, receipt: result && Object.freeze({ ...result }),
            ...(v2 ? {
                turn: next.receipt?.turn ?? next.flow?.grant?.nextTurn ?? result?.turn ?? binding.nextTurn,
                composeNext: phase === "acknowledged" && result?.multiTurn === true,
                ...(approval?.card ? { approval: approval.card } : {}),
            } : {}),
            preview: phase === "review" ? next.text : undefined,
            reviewPolicy: phase === "review" ? next.review.policy : undefined,
        });
        hooks.changed(view);
    }
    function stopApprovals() {
        if (!approval) return;
        approval.timer?.cancel();
        // An HTTP request already dispatched cannot be recalled. Its callback
        // must not retain a usable token or affect a later dialog/attempt.
        approval.token = null;
        approval.card = null;
        approval = null;
    }
    function currentApproval(source, active) {
        return approval === active && current(source);
    }
    function showApproval(active, pending) {
        const previous = active.card?.pending;
        if (!pending ? !previous : previous && Object.keys(pending).length === Object.keys(previous).length &&
            Object.keys(pending).every((key) => pending[key] === previous[key])) return;
        active.card = pending ? Object.freeze({ pending, generation: ++cardGeneration }) : null;
        publish();
        return active.card;
    }
    function schedulePoll(source, active) {
        active.timer = hooks.delay(APPROVAL_POLL_SECONDS, async () => {
            active.timer = null;
            if (!currentApproval(source, active)) return;
            let result;
            try {
                result = await hooks.transport.approvalPending(active.destination, active.attemptID, active.token);
            } catch {
                // A failed read never authorizes a reply.
            }
            if (!currentApproval(source, active)) return;
            const pending = result?.pending;
            const card = showApproval(active, pending && pending.expiresAt > hooks.now() && !active.replied.has(pending.requestID) ? pending : null);
            if (!currentApproval(source, active)) return;
            if (card && active.card === card) hooks.focusApproval(card.generation);
            schedulePoll(source, active);
        });
    }
    function decide(source, decision) {
        const active = approval;
        const pending = active?.card?.pending;
        if (!pending || !currentApproval(source, active) || active.replied.has(pending.requestID)) return;
        if (pending.expiresAt <= hooks.now()) return showApproval(active, null);
        // Consume before sending. A lost reply is not permission to retry,
        // even if a subsequent poll still reports this request as pending.
        active.replied.add(pending.requestID);
        const requestID = pending.requestID;
        showApproval(active, null);
        if (!currentApproval(source, active)) return;
        return hooks.transport.approvalReply(active.destination, active.attemptID, active.token, requestID, decision);
    }
    async function run(source, effect, opening) {
        const { binding } = source;
        // The host queues Dialog.Open; the initial request can start before
        // the modal is visible. Its reply still requires the open dialog.
        if (!current(source, opening)) return;
        const v2 = binding.protocolVersion === 2;
        const key = target(binding);
        const old = v2 ? attempts.get(key) : remembered(binding);
        const type = effect.type;
        const attempt = type === "confirm" && v2 ? { turn: effect.review.turn, attemptID: effect.review.attemptID } : null;
        if (type === "confirm") {
            if (v2) rememberV2(binding, { status: "submitting", ...attempt });
            else remember(binding, { status: "submitting" });
        }
        let result = null;
        try {
            const destination = v2 ? transportBinding(source) : binding;
            if (type === "confirm") {
                const submission = hooks.transport.confirm(destination, effect.text, effect.review);
                if (hasRejectEffectApprovals(destination) && effect.review.approvalToken && current(source)) {
                    approval = { destination, attemptID: attempt.attemptID, token: effect.review.approvalToken,
                        card: null, replied: new Set(), timer: null };
                    schedulePoll(source, approval);
                }
                effect = null; // The in-flight approval alone owns the token now.
                result = await submission;
            } else if (type === "review") result = await hooks.transport.review(destination, effect.text);
            else result = await hooks.transport[type](binding);
        } catch {
            // A rejected Promise has the same uncertainty as a lost HTTP reply.
        }
        // Settle a dispatched confirmation even if its tab or dialog went
        // away. Do not start a status read on a new connection or route.
        if (type === "confirm") {
            if (state === source) stopApprovals();
            if (result?.status === "rejected") {
                if (v2 && old) attempts.set(key, old);
                else attempts.delete(key);
            } else if (v2) {
                if (!["acknowledged", "unknown"].includes(result?.status) || !matchesAttempt(result, attempt)) result = null;
                rememberV2(binding, result || { status: "unknown", turn: attempt.turn, attemptID: attempt.attemptID });
            } else remember(binding, terminal(result) ? result : UNKNOWN);
        }
        if (!current(source)) return;
        switch (type) {
            case "capability": return dispatch({ type: "capability", source, result, attempt: remembered(binding) });
            case "status":
                if (v2) {
                    const local = localV2(binding);
                    if (local?.receipt.status === "unknown" && result?.status === "acknowledged" && matchesAttempt(result, local.receipt)) {
                        rememberV2(binding, result, true, local.sessionId);
                    }
                    return dispatch({ type: "status", source, result, local: localV2(binding) });
                }
                // Never replace known acknowledgement with an ambiguous or
                // negative status, or clear a pending local confirmation.
                if (terminal(result) && old?.status !== "submitting" &&
                    (old?.status !== "acknowledged" && old?.status !== "prior-attempt") &&
                    (!remembered(binding) || remembered(binding).status === "unknown")) {
                    remember(binding, result);
                }
                return dispatch({ type: "status", source, result, attempt: remembered(binding) });
            case "review": {
                const candidate = result?.review;
                let review = null;
                if (candidate) {
                    const marker = fingerprint(candidate.reviewID);
                    if (!seenReviews.has(marker) && candidate.expiresAt > hooks.now()) {
                        review = Object.freeze({ ...candidate });
                        seenReviews.add(marker);
                    }
                }
                return dispatch({ type: "reviewed", source, result, review, text: hooks.readDraft() });
            }
            case "confirm": return dispatch({ type: "confirmed", source, result: result?.status === "rejected" || terminal(result) ? result : null });
        }
    }
    return {
        view: () => view,
        open: () => {
            if (state !== CLOSED) return;
            const binding = captureBinding(hooks.readBinding());
            if (binding) return dispatch({ type: "open", binding });
        },
        close: () => dispatch({ type: "close" }),
        dismissReview: () => {
            if (state.phase !== "review") return;
            return dispatch({ type: sameBinding(state.binding, hooks.readBinding()) ? "back" : "close" });
        },
        contextChanged: () => { if (state.binding) current(state); },
        act: (rendered, type) => {
            if (view !== rendered || !state.binding || !current(state)) return;
            if (type === "allow-once" || type === "deny") return decide(state, type);
            if (!["review", "confirm", "read", "back", "composeNext"].includes(type)) return;
            return dispatch({ type, source: state, text: hooks.readDraft(), now: hooks.now(), attempt: remembered(state.binding) });
        },
    };
}

module.exports = { createFirstSendController };
