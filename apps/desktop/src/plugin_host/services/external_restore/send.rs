//! Negotiation and wire validation for the guarded send binding.

use super::{SessionProjection, Value, valid_identifier};

const FIRST_SEND_ROOT: &str = "/api/experimental/external-session/first-send-";
const SEND_ROOT: &str = "/api/experimental/external-session/send-";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FirstSendProtocol {
    V1 = 1,
    V2 = 2,
}

impl FirstSendProtocol {
    pub(super) fn negotiate(doc: &Value) -> Option<Self> {
        if send_v2_contract(doc) {
            Some(Self::V2)
        } else if first_send_contract(doc) {
            Some(Self::V1)
        } else {
            None
        }
    }

    pub(super) fn root(self) -> &'static str {
        match self {
            Self::V1 => FIRST_SEND_ROOT,
            Self::V2 => SEND_ROOT,
        }
    }
}

#[derive(Clone)]
pub(super) enum FirstSendAccess {
    Pending,
    CanSend(FirstSendPolicy, Option<NextTurn>),
    StatusOnly(FirstSendProtocol),
}

#[derive(Clone)]
pub(super) struct NextTurn {
    pub(super) number: u64,
    pub(super) multi_turn: bool,
    pub(super) approval_mode: Option<ApprovalMode>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ApprovalMode {
    RejectEffectV1,
}

impl ApprovalMode {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::RejectEffectV1 => "reject-effect-v1",
        }
    }
}

impl FirstSendAccess {
    pub(super) fn qualify(
        protocol: FirstSendProtocol,
        capability: &Value,
        approvals_advertised: bool,
        read_status: impl FnOnce() -> Option<Value>,
    ) -> Option<Self> {
        if let Some(policy) = FirstSendPolicy::from_capability(protocol, capability) {
            let turn = match protocol {
                FirstSendProtocol::V1 => None,
                FirstSendProtocol::V2 => Some(NextTurn {
                    number: turn_number(&capability["nextTurn"])?,
                    multi_turn: capability["multiTurn"].as_bool()?,
                    approval_mode: match capability.get("approvalMode") {
                        None => None,
                        Some(mode)
                            if approvals_advertised
                                && mode.as_str() == Some(ApprovalMode::RejectEffectV1.as_str()) =>
                        {
                            Some(ApprovalMode::RejectEffectV1)
                        }
                        _ => return None,
                    },
                }),
            };
            return Some(Self::CanSend(policy, turn));
        }
        let denied = capability.as_object()?.len() == 1 && capability["canSend"] == false;
        if denied
            && read_status().is_some_and(|receipt| match protocol {
                FirstSendProtocol::V1 => inspectable_receipt(&receipt),
                FirstSendProtocol::V2 => inspectable_v2_receipt(&receipt),
            })
        {
            return Some(Self::StatusOnly(protocol));
        }
        None
    }

    pub(super) fn protocol(&self) -> Option<FirstSendProtocol> {
        match self {
            Self::Pending => None,
            Self::CanSend(_, None) => Some(FirstSendProtocol::V1),
            Self::CanSend(_, Some(_)) => Some(FirstSendProtocol::V2),
            Self::StatusOnly(protocol) => Some(*protocol),
        }
    }

    pub(super) fn can_send(&self) -> bool {
        matches!(self, Self::CanSend(..))
    }
}

// Match the strict wire shapes the dialog understands. A negative status is
// not an attempt or reservation, so it doesn't qualify a status-only binding.
fn inspectable_receipt(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    match (value["status"].as_str(), fields.len()) {
        (Some("reserved" | "unknown"), 1) => true,
        (Some("acknowledged"), 2) => matches!(
            value["stopReason"].as_str(),
            Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled")
        ),
        (Some("prior-attempt"), 2) => {
            matches!(value["outcome"].as_str(), Some("acknowledged" | "unknown"))
        }
        _ => false,
    }
}

fn turn_number(value: &Value) -> Option<u64> {
    value
        .as_u64()
        .filter(|&turn| (1..=9_007_199_254_740_991).contains(&turn))
}

fn stop_reason(value: &Value) -> bool {
    matches!(
        value.as_str(),
        Some("end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled")
    )
}

fn attempt_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| !id.trim().is_empty())
}

fn inspectable_v2_receipt(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    let keys = |required: &[&str], optional: &[&str]| {
        required.iter().all(|key| fields.contains_key(*key))
            && fields
                .keys()
                .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
    };
    let optional = |key: &str, valid: fn(&Value) -> bool| fields.get(key).is_none_or(valid);
    if turn_number(&value["turn"]).is_none() {
        return false;
    }
    let prior_keys = ["priorTurn", "priorStopReason", "priorAttemptID"];
    match value["status"].as_str() {
        Some("reserved" | "not-attempted") => {
            let fresh = value["status"] == "not-attempted";
            (if fresh {
                keys(&["status", "turn", "priorTurn"], &prior_keys)
            } else {
                keys(&["status", "turn", "attemptID"], &prior_keys)
                    && attempt_id(&value["attemptID"])
            }) && optional("priorTurn", |v| turn_number(v).is_some())
                && optional("priorStopReason", stop_reason)
                && optional("priorAttemptID", attempt_id)
        }
        Some("unknown") => {
            keys(&["status", "turn"], &["attemptID"]) && optional("attemptID", attempt_id)
        }
        Some("acknowledged") => {
            keys(
                &["status", "turn", "stopReason", "multiTurn"],
                &["attemptID"],
            ) && stop_reason(&value["stopReason"])
                && value["multiTurn"].is_boolean()
                && optional("attemptID", attempt_id)
        }
        Some("prior-attempt") => {
            keys(&["status", "turn", "outcome"], &[])
                && matches!(value["outcome"].as_str(), Some("unknown" | "acknowledged"))
        }
        _ => false,
    }
}

#[derive(Clone)]
pub(super) struct FirstSendPolicy {
    pub(super) id: String,
    pub(super) revision: String,
    pub(super) disclosure: String,
}

impl FirstSendPolicy {
    fn from_capability(protocol: FirstSendProtocol, value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        let fields = if protocol == FirstSendProtocol::V2 {
            4 + usize::from(value.contains_key("approvalMode"))
        } else {
            2
        };
        if value.len() != fields || value.get("canSend")?.as_bool() != Some(true) {
            return None;
        }
        let policy = value.get("policy")?.as_object()?;
        if policy.len() != 3 {
            return None;
        }
        let id = policy.get("id")?.as_str()?;
        let revision = policy.get("revision")?.as_str()?;
        let disclosure = policy.get("disclosure")?.as_str()?;
        if !valid_identifier(id, 64)
            || revision.len() != 64
            || !revision.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
            || disclosure.trim().is_empty()
            || disclosure.encode_utf16().count() > 512
            // Rust strings already exclude surrogates. Reject Cc and Cf to
            // match the wire contract without introducing another dependency.
            || disclosure.chars().any(|c| c.is_control() || matches!(c,
                '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' |
                '\u{890}'..='\u{891}' | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' |
                '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' |
                '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}' |
                '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}' |
                '\u{1d173}'..='\u{1d17a}' | '\u{e0001}' | '\u{e0020}'..='\u{e007f}'))
        {
            return None;
        }
        Some(Self {
            id: id.into(),
            revision: revision.into(),
            disclosure: disclosure.into(),
        })
    }
}

pub(super) fn send_v2_contract(doc: &Value) -> bool {
    SessionProjection::supports_external_restore(doc)
        && [
            ("capability", "sendCapability"),
            ("review", "sendReview"),
            ("confirm", "sendConfirm"),
            ("status", "sendStatus"),
        ]
        .into_iter()
        .all(|(segment, op)| {
            doc["paths"][format!("{SEND_ROOT}{segment}")]["post"]["operationId"]
                == format!("experimental.externalSession.{op}")
        })
}

pub(super) fn send_approvals_contract(doc: &Value) -> bool {
    send_v2_contract(doc)
        && [
            ("approval-pending", "sendApprovalPending"),
            ("approval-reply", "sendApprovalReply"),
        ]
        .into_iter()
        .all(|(segment, op)| {
            doc["paths"][format!("{SEND_ROOT}{segment}")]["post"]["operationId"]
                == format!("experimental.externalSession.{op}")
        })
}

fn first_send_contract(doc: &Value) -> bool {
    SessionProjection::supports_external_restore(doc)
        && [
            ("capability", "firstSendCapability"),
            ("review", "firstSendReview"),
            ("confirm", "firstSendConfirm"),
            ("status", "firstSendStatus"),
        ]
        .into_iter()
        .all(|(segment, op)| {
            doc["paths"][format!("{FIRST_SEND_ROOT}{segment}")]["post"]["operationId"]
                == format!("experimental.externalSession.{op}")
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn v2_approval_mode_requires_both_correct_approval_posts_and_known_mode() {
        use FirstSendProtocol::V2;
        let mut doc = super::super::tests::restore_doc();
        for (segment, op) in [
            ("capability", "Capability"),
            ("review", "Review"),
            ("confirm", "Confirm"),
            ("status", "Status"),
            ("approval-pending", "ApprovalPending"),
            ("approval-reply", "ApprovalReply"),
        ] {
            doc["paths"][format!("{}{segment}", V2.root())] = json!({ "post": { "operationId": format!("experimental.externalSession.send{op}") } });
        }
        let mut cap = json!({ "canSend": true, "nextTurn": 1, "multiTurn": true, "approvalMode": "reject-effect-v1",
            "policy": { "id": "codex.interactive", "revision": "a".repeat(64), "disclosure": "Operator policy." } });
        let qualify = |doc: &Value, cap: &Value| {
            FirstSendAccess::qualify(V2, cap, send_approvals_contract(doc), || {
                panic!("not a denial")
            })
        };
        assert!(send_approvals_contract(&doc));
        assert!(
            matches!(qualify(&doc, &cap), Some(FirstSendAccess::CanSend(_, Some(turn)))
                if turn.approval_mode.map(ApprovalMode::as_str) == Some("reject-effect-v1"))
        );
        for segment in ["approval-pending", "approval-reply"] {
            let mut partial = doc.clone();
            let path = format!("{}{segment}", V2.root());
            partial["paths"].as_object_mut().unwrap().remove(&path);
            assert!(send_v2_contract(&partial));
            assert!(!send_approvals_contract(&partial));
            assert!(qualify(&partial, &cap).is_none());
            partial["paths"][path] = json!({ "post": { "operationId": "wrong" } });
            assert!(qualify(&partial, &cap).is_none());
        }
        for invalid in [json!(true), json!("reject-effect-v2"), Value::Null] {
            cap["approvalMode"] = invalid;
            assert!(qualify(&doc, &cap).is_none());
        }
        cap["approvalMode"] = json!("reject-effect-v1");
        cap["interactiveApprovals"] = json!(true);
        assert!(qualify(&doc, &cap).is_none());
        cap.as_object_mut().unwrap().remove("approvalMode");
        assert!(qualify(&doc, &cap).is_none());
        cap.as_object_mut().unwrap().remove("interactiveApprovals");
        assert!(
            matches!(qualify(&doc, &cap), Some(FirstSendAccess::CanSend(_, Some(turn)))
            if turn.approval_mode.is_none())
        );
    }

    #[test]
    fn positive_capability_requires_exact_safe_policy() {
        let policy = json!({ "id": "codex.text-only", "revision": "a".repeat(64), "disclosure": "Server policy." });
        let signed = json!({ "canSend": true, "policy": policy });
        let parsed = FirstSendPolicy::from_capability(FirstSendProtocol::V1, &signed).unwrap();
        assert_eq!(parsed.id, "codex.text-only");
        assert_eq!(parsed.revision, "a".repeat(64));
        assert_eq!(parsed.disclosure, "Server policy.");
        assert!(matches!(
            FirstSendAccess::qualify(FirstSendProtocol::V1, &signed, false, || panic!(
                "positive needs no status"
            )),
            Some(FirstSendAccess::CanSend(_, None))
        ));
        for (key, value) in [
            ("id", json!(".invalid")),
            ("revision", json!("A".repeat(64))),
            ("disclosure", json!("Bad\u{202e}policy")),
            ("disclosure", json!("🦉".repeat(257))),
            ("extra", json!(true)),
        ] {
            let mut reply = signed.clone();
            reply["policy"][key] = value;
            assert!(
                FirstSendAccess::qualify(FirstSendProtocol::V1, &reply, false, || panic!(
                    "malformed positive isn't a denial"
                ))
                .is_none()
            );
        }
    }

    #[test]
    fn exact_denial_exposes_only_inspectable_receipts() {
        let denied = json!({ "canSend": false });
        for receipt in [
            json!({ "status": "unknown" }),
            json!({ "status": "reserved" }),
            json!({ "status": "prior-attempt", "outcome": "unknown" }),
            json!({ "status": "acknowledged", "stopReason": "end_turn" }),
        ] {
            assert!(matches!(
                FirstSendAccess::qualify(FirstSendProtocol::V1, &denied, false, || Some(receipt)),
                Some(FirstSendAccess::StatusOnly(FirstSendProtocol::V1))
            ));
        }
        for receipt in [
            json!({ "status": "not-started" }),
            json!({ "status": "not-attempted" }),
            json!({ "status": "acknowledged" }),
            json!({ "status": "acknowledged", "stopReason": "other" }),
            json!({ "status": "prior-attempt", "outcome": "reserved" }),
            json!({ "status": "reserved", "extra": true }),
            json!(["unknown"]),
        ] {
            assert!(
                FirstSendAccess::qualify(FirstSendProtocol::V1, &denied, false, || Some(receipt))
                    .is_none()
            );
        }
        assert!(FirstSendAccess::qualify(FirstSendProtocol::V1, &denied, false, || None).is_none());
        for invalid in [
            json!({ "canSend": false, "policy": null }),
            json!({"canSend": "false"}),
            json!({}),
        ] {
            assert!(
                FirstSendAccess::qualify(FirstSendProtocol::V1, &invalid, false, || panic!(
                    "not an exact denial"
                ))
                .is_none()
            );
        }
    }
}
