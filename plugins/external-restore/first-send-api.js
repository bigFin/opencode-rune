const ROOT = "/api/experimental/external-session";
const STOP_REASONS = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];
const REJECTIONS = {
    review: ["invalid-draft", "review-limit", "slot-unavailable"],
    confirm: ["invalid-review", "slot-unavailable", "setup-failed", "missing", "busy", "unsupported", "refused",
        "policy-changed", "policy-unverified"],
};
const UUID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const BINDING_FIELDS = ["server", "directory", "projectId", "sessionId", "adapterId", "externalId", "stamp",
    "canSend", "policyId", "policyRevision", "policyDisclosure"];
const PROTOCOL_FIELDS = ["protocolVersion", "nextTurn", "multiTurn", "approvalMode"];
const ABSOLUTE_PATH = /^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i;
const APPROVAL_MODE = "reject-effect-v1";
const APPROVAL_DECISIONS = ["allow-once", "deny"];

function present(value, max = Infinity) {
    return typeof value === "string" && value.length <= max && value.trim() !== "";
}

function validBinding(value) {
    return value != null && present(value.server) && value.server === value.server.trim() &&
        present(value.directory) && !value.directory.includes("\0") &&
        ABSOLUTE_PATH.test(value.directory) &&
        present(value.projectId) && present(value.stamp) &&
        typeof value.sessionId === "string" && /^ses_[A-Za-z0-9_-]{1,252}$/.test(value.sessionId) &&
        typeof value.adapterId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value.adapterId) &&
        present(value.externalId, 4096) && value.sessionId !== value.externalId &&
        (value.protocolVersion === undefined || value.protocolVersion === 1 || (value.protocolVersion === 2 &&
            (value.canSend === true ? validTurn(value.nextTurn) && typeof value.multiTurn === "boolean" : value.canSend === false))) &&
        !Object.prototype.hasOwnProperty.call(value, "interactiveApprovals") &&
        optional(value, "approvalMode", (mode) => value.protocolVersion === 2 && value.canSend === true && mode === APPROVAL_MODE) &&
        (value.canSend === false ? value.policyId === undefined && value.policyRevision === undefined &&
            value.policyDisclosure === undefined : canSend(value) && validPolicy(bindingPolicy(value)));
}

function canSend(binding) {
    return binding != null && (binding.canSend === true || binding.canSend === undefined);
}

function captureBinding(value) {
    if (!validBinding(value)) return null;
    const captured = {};
    for (const field of BINDING_FIELDS) captured[field] = value[field];
    for (const field of PROTOCOL_FIELDS) {
        if (value[field] !== undefined) captured[field] = value[field];
    }
    if (present(value.harnessLabel, 80) && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(value.harnessLabel)) {
        captured.harnessLabel = value.harnessLabel;
    }
    return Object.freeze(captured);
}

function sameBinding(left, right) {
    return left != null && validBinding(right) && BINDING_FIELDS.every((key) => left[key] === right[key]) &&
        PROTOCOL_FIELDS.every((key) => left[key] === right[key]);
}

// Count UTF-8 bytes and reject lone surrogates without a Node or browser global.
function validDraft(text) {
    return present(text, 32768) && boundedText(text);
}

function boundedText(text, limit = 32768) {
    if (typeof text !== "string" || text.length > limit) return false;
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
        const unit = text.charCodeAt(i);
        if (unit < 0x80) bytes += 1;
        else if (unit < 0x800) bytes += 2;
        else if (unit >= 0xd800 && unit <= 0xdbff) {
            const low = text.charCodeAt(++i);
            if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
            bytes += 4;
        } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
        else bytes += 3;
        if (bytes > limit) return false;
    }
    return true;
}

function exactly(value, keys) {
    return hasShape(value, keys, []);
}

function hasShape(value, keys, optional) {
    return value != null && typeof value === "object" && !Array.isArray(value) &&
        keys.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
        Object.keys(value).every((key) => keys.includes(key) || optional.includes(key));
}

function optional(value, key, validate) {
    return !Object.prototype.hasOwnProperty.call(value, key) || validate(value[key]);
}

function validTurn(value) {
    return Number.isSafeInteger(value) && value >= 1;
}

function bindingPolicy(binding) {
    return { id: binding.policyId, revision: binding.policyRevision, disclosure: binding.policyDisclosure };
}

function validPolicy(value) {
    return exactly(value, ["id", "revision", "disclosure"]) &&
        typeof value.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.id) &&
        typeof value.revision === "string" && /^[a-f0-9]{64}$/.test(value.revision) &&
        present(value.disclosure, 512) && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.disclosure);
}

function samePolicy(left, right) {
    return validPolicy(left) && validPolicy(right) &&
        left.id === right.id && left.revision === right.revision && left.disclosure === right.disclosure;
}

function policySnapshot(policy) {
    return Object.freeze({ id: policy.id, revision: policy.revision, disclosure: policy.disclosure });
}

function hasRejectEffectApprovals(binding) {
    return binding?.protocolVersion === 2 && binding.approvalMode === APPROVAL_MODE;
}

function validApprovalToken(value) {
    return present(value) && boundedText(value, 4096) && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function validReview(value, binding) {
    const v2 = binding.protocolVersion === 2;
    const approvals = hasRejectEffectApprovals(binding);
    const keys = ["reviewID", "expiresAt", "policy"];
    if (v2) keys.push("attemptID", "turn");
    if (approvals) keys.push("approvalToken");
    return exactly(value, keys) && Number.isSafeInteger(value.expiresAt) && validPolicy(value.policy) &&
        (!approvals || validApprovalToken(value.approvalToken)) &&
        (v2 ? present(value.reviewID) && present(value.attemptID) && validTurn(value.turn) : validUuid(value.reviewID));
}

function validUuid(value) {
    return typeof value === "string" && value.length === 36 && UUID.test(value);
}

function pendingApproval(value, attemptID) {
    if (!exactly(value, ["pending"])) return null;
    const { pending } = value;
    if (pending === null) return { pending: null };
    const plain = (text, limit) => boundedText(text, limit) && !/[\p{Cc}\p{Cf}]/u.test(text);
    if (!hasShape(pending, ["requestID", "attemptID", "kind", "command", "cwd", "rejectEffect", "expiresAt"], ["reason"]) ||
        !validUuid(pending.requestID) || !validUuid(pending.attemptID) || pending.attemptID !== attemptID || pending.kind !== "command" ||
        (pending.rejectEffect !== "decline" && pending.rejectEffect !== "cancel") ||
        !present(pending.command) || !boundedText(pending.command, 4096) ||
        /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/u.test(pending.command) ||
        !plain(pending.cwd, 4096) || !ABSOLUTE_PATH.test(pending.cwd) ||
        !optional(pending, "reason", (reason) => plain(reason, 512)) || !Number.isSafeInteger(pending.expiresAt)) return null;
    return { pending: Object.freeze({ ...pending }) };
}

function validReply(text) {
    return boundedText(text) && !/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\t]/g, ""));
}

function receiptV2(value, statusRead) {
    if (statusRead && exactly(value, ["status"]) && value.status === "not-started") return { status: "not-started" };
    if (!validTurn(value?.turn)) return null;
    const { status, turn, attemptID } = value;
    const keys = ["status", "turn"];
    if (!statusRead) keys.push("attemptID");
    if (!optional(value, "attemptID", present)) return null;
    const attempt = statusRead ? ["attemptID"] : [];
    switch (status) {
        case "unknown":
            return hasShape(value, keys, attempt) ? { ...value } : null;
        case "acknowledged": {
            const extras = statusRead ? attempt : ["replyText", "replyTruncated"];
            return hasShape(value, [...keys, "stopReason", "multiTurn"], extras) && STOP_REASONS.includes(value.stopReason) &&
                typeof value.multiTurn === "boolean" && optional(value, "replyText", validReply) &&
                optional(value, "replyTruncated", (truncated) => typeof truncated === "boolean") ? { ...value } : null;
        }
        case "reserved":
        case "not-attempted":
            if (!statusRead) return null;
            if (status === "reserved") keys.push("attemptID");
            return hasShape(value, keys, ["priorTurn", "priorStopReason", "priorAttemptID"]) &&
                optional(value, "priorTurn", validTurn) && optional(value, "priorStopReason", (reason) => STOP_REASONS.includes(reason)) &&
                optional(value, "priorAttemptID", present) ? { ...value } : null;
        case "prior-attempt":
            return statusRead && exactly(value, [...keys, "outcome"]) && ["unknown", "acknowledged"].includes(value.outcome) ?
                { status, turn, outcome: value.outcome } : null;
        default: return null;
    }
}

function receipt(value, statusRead) {
    if (exactly(value, ["status", "stopReason"]) && value.status === "acknowledged" && STOP_REASONS.includes(value.stopReason)) {
        return { status: "acknowledged", stopReason: value.stopReason };
    }
    if (exactly(value, ["status"]) && (value.status === "unknown" ||
        (statusRead && ["not-started", "reserved", "not-attempted"].includes(value.status)))) {
        return { status: value.status };
    }
    if (statusRead && exactly(value, ["status", "outcome"]) && value.status === "prior-attempt" &&
        ["unknown", "acknowledged"].includes(value.outcome)) {
        return { status: "prior-attempt", outcome: value.outcome };
    }
    return null;
}

// The first-send DTO returns bare bodies, not the restore Location envelope.
// Never use raw errors for UI or logs; a broken endpoint could echo the input.
/** @param {ServerService} server */
function createFirstSendTransport(server) {
    async function request(segment, binding, extra, timeout, decode) {
        if (!validBinding(binding)) return null;
        try {
            const v2 = binding.protocolVersion === 2;
            const path = `${ROOT}/${v2 ? "send" : "first-send"}-${segment}?directory=${server.EncodeUri(binding.directory)}`;
            // RequestAsync resolves this explicit live server and uses the no-redirect
            // HTTP agent. Do not fall back to a default server or retry a write.
            const options = { server: binding.server, timeout, ...(v2 ? { headers: { "Cache-Control": "no-store" } } : {}) };
            const work = server.RequestAsync("POST", path, {
                sessionID: binding.sessionId, adapterID: binding.adapterId, externalSessionID: binding.externalId, ...extra,
            }, options);
            extra = null; // Do not hold an approval or review token in this frame while HTTP runs.
            const reply = await work;
            const value = reply?.json;
            if (reply?.ok === true && reply.status === 200) return decode(value);
            if (REJECTIONS[segment] && reply?.ok === false && reply.status === 409 &&
                exactly(value, ["_tag", "reason", "message"]) && (value._tag === "ExternalFirstSendRejectedError" ||
                    (v2 && value._tag === "ExternalSendRejectedError")) &&
                typeof value.message === "string" && REJECTIONS[segment].includes(value.reason)) {
                return { status: "rejected", reason: value.reason };
            }
        } catch {
            // A transport failure conveys no information about dispatch.
        }
        return null;
    }
    return {
        capability: (binding) => request("capability", binding, {}, 15, (value) => {
            if (exactly(value, ["canSend"]) && value.canSend === false) return { canSend: false };
            if (binding.protocolVersion === 2) {
                return hasShape(value, ["canSend", "nextTurn", "multiTurn", "policy"], ["approvalMode"]) &&
                    value.canSend === true && optional(value, "approvalMode", (mode) => mode === APPROVAL_MODE) &&
                    validTurn(value.nextTurn) && typeof value.multiTurn === "boolean" && validPolicy(value.policy) ?
                    { canSend: true, nextTurn: value.nextTurn, multiTurn: value.multiTurn, policy: policySnapshot(value.policy),
                        ...(value.approvalMode === APPROVAL_MODE ? { approvalMode: APPROVAL_MODE } : {}) } : null;
            }
            if (exactly(value, ["canSend", "policy"]) && value.canSend === true && validPolicy(value.policy)) {
                return { canSend: true, policy: policySnapshot(value.policy) };
            }
            return null;
        }),
        status: (binding) => request("status", binding, {}, 15, (value) =>
            binding.protocolVersion === 2 ? receiptV2(value, true) : receipt(value, true)),
        review: (binding, text) => canSend(binding) && validDraft(text) ? request("review", binding, {
            text, ...(hasRejectEffectApprovals(binding) ? { approvalMode: APPROVAL_MODE } : {}),
        }, 15, (value) => {
            const v2 = binding.protocolVersion === 2;
            if (!validReview(value, binding)) return null;
            return { status: "reviewed", review: Object.freeze({ reviewID: value.reviewID,
                expiresAt: value.expiresAt, policy: policySnapshot(value.policy),
                ...(v2 ? { attemptID: value.attemptID, turn: value.turn } : {}),
                ...(hasRejectEffectApprovals(binding) ? { approvalToken: value.approvalToken } : {}),
            }) };
        }) : null,
        confirm: (binding, text, review) => {
            if (!canSend(binding) || !validDraft(text) || !validBinding(binding)) return null;
            const v2 = binding.protocolVersion === 2;
            if (!validReview(review, binding) || !samePolicy(review.policy, bindingPolicy(binding)) ||
                (v2 && binding.nextTurn !== review.turn)) return null;
            const fields = v2 ? { attemptID: review.attemptID, turn: review.turn } : {};
            return request("confirm", binding, { text, reviewID: review.reviewID, ...fields,
                policy: { id: review.policy.id, revision: review.policy.revision },
                ...(hasRejectEffectApprovals(binding) ? { approvalToken: review.approvalToken } : {}),
            }, 600, (value) => v2 ? receiptV2(value, false) : receipt(value, false));
        },
        approvalPending: (binding, attemptID, approvalToken) =>
            hasRejectEffectApprovals(binding) && present(attemptID) && validApprovalToken(approvalToken) ?
                request("approval-pending", binding, { attemptID, approvalToken }, 5,
                    (value) => pendingApproval(value, attemptID)) : null,
        approvalReply: (binding, attemptID, approvalToken, requestID, decision) =>
            hasRejectEffectApprovals(binding) && validUuid(attemptID) && validApprovalToken(approvalToken) &&
                validUuid(requestID) && APPROVAL_DECISIONS.includes(decision) ?
                request("approval-reply", binding, { attemptID, approvalToken, requestID, decision }, 5,
                    (value) => exactly(value, ["applied"]) && typeof value.applied === "boolean" ? { applied: value.applied } : null) : null,
    };
}

module.exports = { captureBinding, sameBinding, bindingPolicy, samePolicy, validDraft, hasRejectEffectApprovals, createFirstSendTransport };
