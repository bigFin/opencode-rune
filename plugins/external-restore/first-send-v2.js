const { bindingPolicy, samePolicy, validDraft } = require("./first-send-api");

const UNAVAILABLE = "External send is unavailable for this binding.";
const NO_STATUS = "Could not read external send status. This read did not send a prompt.";
const WRONG_TURN = "The external turn changed. No prompt was sent. Reopen the guarded session to check the current turn.";
const POLICY_CHANGED = "The harness policy changed. No prompt was sent. Restore this session again to review the current policy.";
const POLICY_UNVERIFIED = "The harness could not verify the reviewed policy. No prompt was sent. Correct the policy on the server before restoring and reviewing again.";
const RECOVERED = "Reply text wasn’t captured over the dropped connection.";

function matchesAttempt(receipt, attempt) {
    return receipt?.attemptID !== undefined && receipt.attemptID === attempt.attemptID && receipt.turn === attempt.turn;
}

function reading(binding, flow) {
    return [{ phase: "reading", binding, flow }, { type: "status" }];
}

function locked(binding, receipt, message, flow = { mode: "inspect" }) {
    return [{ phase: "locked", binding, receipt, message, flow }];
}

function acknowledged(binding, receipt, message) {
    return [{ phase: "acknowledged", binding, receipt, message }];
}

function withoutReply({ replyText, replyTruncated, ...receipt }) {
    return receipt;
}

function editing(binding, flow, message) {
    return [{ phase: "edit", binding, flow, message }];
}

function transportBinding(state) {
    const grant = state.flow?.grant;
    if (!grant) return state.binding;
    return { ...state.binding, nextTurn: grant.nextTurn, multiTurn: grant.multiTurn,
        policyId: grant.policy.id, policyRevision: grant.policy.revision, policyDisclosure: grant.policy.disclosure };
}

// Status must describe the very slot the fresh capability authorized. When
// advancing from an acknowledgement, refuse contradictory history as well.
function slotAvailable(receipt, turn, after) {
    if (receipt.status === "not-started") return turn === 1 && !after;
    if (receipt.status === "acknowledged") {
        return !!after && receipt.turn === after.turn && receipt.multiTurn &&
            receipt.stopReason === after.stopReason && (receipt.attemptID === undefined || receipt.attemptID === after.attemptID);
    }
    return receipt.status === "not-attempted" && receipt.turn === turn &&
        (receipt.priorTurn === undefined || receipt.priorTurn === turn - 1) &&
        (!after || ((receipt.priorAttemptID === undefined || receipt.priorAttemptID === after.attemptID) &&
            (receipt.priorStopReason === undefined || receipt.priorStopReason === after.stopReason)));
}

function statusStep(state, { result, local }) {
    const { binding, flow } = state;
    const receipt = local?.receipt;
    // A local unresolved attempt outranks any uncorrelated server status,
    // including a status-only reopen or a receipt from a different wrapper.
    if (receipt && receipt.status !== "acknowledged") {
        return locked(binding, receipt, result ? flow.message : NO_STATUS, flow.mode === "blocked" ? flow : { mode: "inspect" });
    }
    if (flow.mode !== "eligible") {
        const previous = receipt || flow.previous;
        if (flow.mode === "inspect" && previous && (!local || local.sameSession) && binding.canSend && result) {
            const message = local?.recovered ? RECOVERED : undefined;
            if (result.status === "acknowledged" && matchesAttempt(result, previous)) return acknowledged(binding, result, message);
            if (slotAvailable(result, previous.turn + 1, previous)) return acknowledged(binding, previous, message);
        }
        return locked(binding, binding.canSend ? receipt || result : result || receipt,
            flow.message || (local?.recovered ? RECOVERED : result ? undefined : NO_STATUS), flow);
    }
    if (!result) {
        if (local?.recovered) return locked(binding, receipt, RECOVERED);
        return locked(binding, receipt, NO_STATUS, flow);
    }
    if (flow.after && local && (!local.sameSession || !matchesAttempt(receipt, flow.after))) {
        return locked(binding, receipt, WRONG_TURN);
    }
    if (receipt && !flow.after) {
        if (local.sameSession && flow.grant.nextTurn === receipt.turn + 1 && slotAvailable(result, flow.grant.nextTurn, receipt)) {
            return acknowledged(binding, receipt, local.recovered ? RECOVERED : undefined);
        }
        return locked(binding, receipt, local.recovered ? RECOVERED : undefined);
    }
    if (slotAvailable(result, flow.grant.nextTurn, flow.after)) return editing(binding, flow);
    if (!flow.after && result.status === "acknowledged" && result.turn === flow.grant.nextTurn - 1 && result.multiTurn) {
        return acknowledged(binding, result);
    }
    if (["unknown", "prior-attempt", "acknowledged"].includes(result.status)) {
        return locked(binding, result, flow.after ? WRONG_TURN : undefined);
    }
    return locked(binding, result, flow.after ? WRONG_TURN : undefined, flow);
}

// The grant is a fresh capability, separate from the native binding used as
// the route/VM/connection proof. Advancing never rewrites that proof.
function stepV2(state, event) {
    const { phase, binding, flow } = state;
    switch (event.type) {
        case "open":
            if (!event.binding.canSend) return reading(event.binding, { mode: "inspect" });
            return [{ phase: "checking", binding: event.binding }, { type: "capability" }];
        case "capability": {
            if (phase !== "checking") break;
            const { result } = event;
            let message;
            if (!result?.canSend) message = UNAVAILABLE;
            // A fresh capability alone cannot authorize approval operations.
            // The native binding proves the OpenAPI contract and operator opt-in.
            else if ((result.interactiveApprovals === true) !== (binding.interactiveApprovals === true)) message = UNAVAILABLE;
            else if (!samePolicy(result.policy, bindingPolicy(binding))) message = POLICY_CHANGED;
            else if (state.after && result.nextTurn !== state.after.turn + 1) message = WRONG_TURN;
            return reading(binding, message ? { mode: "blocked", message } :
                { mode: "eligible", grant: result, after: state.after });
        }
        case "status":
            if (phase === "reading") return statusStep(state, event);
            break;
        case "read":
            if (phase === "locked") return reading(binding, flow);
            if (phase === "acknowledged") return reading(binding, { mode: "inspect", previous: withoutReply(state.receipt) });
            break;
        case "composeNext":
            if (phase === "acknowledged" && state.receipt.multiTurn) {
                return [{ phase: "checking", binding, after: withoutReply(state.receipt) }, { type: "capability" }];
            }
            break;
        case "review":
            if (phase !== "edit") break;
            if (!validDraft(event.text)) return editing(binding, flow, "Enter nonblank text of at most 32 KiB.");
            return [{ phase: "preparing", binding, flow, text: event.text }, { type: "review", text: event.text }];
        case "reviewed":
            if (phase !== "preparing") break;
            if (event.result?.review && !samePolicy(event.result.review.policy, flow.grant.policy)) {
                return locked(binding, null, POLICY_CHANGED, { mode: "blocked", message: POLICY_CHANGED });
            }
            if (event.result?.review && event.result.review.turn !== flow.grant.nextTurn) {
                return editing(binding, flow, "The review was for a different turn. No prompt was sent. Take a fresh review.");
            }
            if (event.result?.reason === "slot-unavailable") {
                return locked(binding, null, "The send slot changed. Read status before reviewing again.", flow);
            }
            if (event.text !== state.text) return editing(binding, flow, "The draft changed. Take a fresh review.");
            if (!event.review) return editing(binding, flow, "Could not prepare a valid review. No prompt was sent.");
            return [{ phase: "review", binding, flow, text: state.text, review: event.review }];
        case "back":
            if (phase === "review") return editing(binding, flow);
            break;
        case "confirm":
            if (phase !== "review") break;
            if (event.text !== state.text) return editing(binding, flow, "The draft changed. Take a fresh review.");
            if (state.review.expiresAt <= event.now) return editing(binding, flow, "This review expired. Take a fresh review.");
            return [{ phase: "sending", binding, flow }, { type: "confirm", text: state.text, review: state.review }];
        case "confirmed":
            if (phase !== "sending") break;
            if (event.result?.status === "rejected") {
                const reason = event.result.reason;
                if (reason === "policy-changed" || reason === "policy-unverified") {
                    const message = reason === "policy-changed" ? POLICY_CHANGED : POLICY_UNVERIFIED;
                    return locked(binding, null, message, { mode: "blocked", message });
                }
                return locked(binding, null, reason === "busy" ?
                    "This session is still open in its original harness. No prompt was sent. Close it there, read status, then review again." :
                    "The server rejected this confirmation before sending. Read status, then take a fresh review if available.", flow);
            }
            if (!event.result) return reading(binding, { mode: "inspect" });
            if (event.result.status === "acknowledged") return acknowledged(binding, event.result);
            return locked(binding, event.result);
    }
    return [state];
}

module.exports = { stepV2, transportBinding, matchesAttempt };
