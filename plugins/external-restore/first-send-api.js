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

function present(value, max = Infinity) {
    return typeof value === "string" && value.length <= max && value.trim() !== "";
}

function validBinding(value) {
    return value != null && present(value.server) && value.server === value.server.trim() &&
        present(value.directory) && !value.directory.includes("\0") &&
        /^(?:\/|[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(value.directory) &&
        present(value.projectId) && present(value.stamp) &&
        typeof value.sessionId === "string" && /^ses_[A-Za-z0-9_-]{1,252}$/.test(value.sessionId) &&
        typeof value.adapterId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(value.adapterId) &&
        present(value.externalId, 4096) && value.sessionId !== value.externalId &&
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
    if (present(value.harnessLabel, 80) && !/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(value.harnessLabel)) {
        captured.harnessLabel = value.harnessLabel;
    }
    return Object.freeze(captured);
}

function sameBinding(left, right) {
    return left != null && right != null && BINDING_FIELDS.every((key) => left[key] === right[key]);
}

// Count UTF-8 bytes and reject lone surrogates without a Node or browser global.
function validDraft(text) {
    if (!present(text, 32768)) return false;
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
        if (bytes > 32768) return false;
    }
    return true;
}

function exactly(value, keys) {
    return value != null && typeof value === "object" && !Array.isArray(value) &&
        Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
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

function validReview(value) {
    return exactly(value, ["reviewID", "expiresAt", "policy"]) && typeof value.reviewID === "string" &&
        value.reviewID.length === 36 && UUID.test(value.reviewID) && Number.isSafeInteger(value.expiresAt) &&
        validPolicy(value.policy);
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
        const body = { sessionID: binding.sessionId, adapterID: binding.adapterId, externalSessionID: binding.externalId, ...extra };
        try {
            const path = `${ROOT}/first-send-${segment}?directory=${server.EncodeUri(binding.directory)}`;
            // RequestAsync resolves this explicit live server and uses the no-redirect
            // HTTP agent. Do not fall back to a default server or retry a write.
            const reply = await server.RequestAsync("POST", path, body, { server: binding.server, timeout });
            const value = reply?.json;
            if (reply?.ok === true && reply.status === 200) return decode(value);
            if (REJECTIONS[segment] && reply?.ok === false && reply.status === 409 &&
                exactly(value, ["_tag", "reason", "message"]) && value._tag === "ExternalFirstSendRejectedError" &&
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
            if (exactly(value, ["canSend", "policy"]) && value.canSend === true && validPolicy(value.policy)) {
                return { canSend: true, policy: policySnapshot(value.policy) };
            }
            return null;
        }),
        status: (binding) => request("status", binding, {}, 15, (value) => receipt(value, true)),
        review: (binding, text) => canSend(binding) && validDraft(text) ? request("review", binding, { text }, 15, (value) =>
            validReview(value) ? { status: "reviewed", review: Object.freeze({
                reviewID: value.reviewID, expiresAt: value.expiresAt, policy: policySnapshot(value.policy),
            }) } : null) : null,
        confirm: (binding, text, review) => canSend(binding) && validDraft(text) && validBinding(binding) && validReview(review) &&
            samePolicy(review.policy, bindingPolicy(binding)) ?
            request("confirm", binding, { text, reviewID: review.reviewID,
                policy: { id: review.policy.id, revision: review.policy.revision },
            }, 600, (value) => receipt(value, false)) : null,
    };
}

module.exports = { captureBinding, sameBinding, bindingPolicy, samePolicy, validDraft, createFirstSendTransport };
