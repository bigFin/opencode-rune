//! Session projection and composer access policy for the opener-only external restore.
//! A cached row may withhold access, but only an authoritative GET can clear an adopted view.

use serde_json::Value;

/// A successful, recognized OpenAPI document can establish how omission is interpreted.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SessionProjection {
    Marked,
    Stock,
    #[default]
    Unknown,
}

impl SessionProjection {
    /// External discovery needs both restore operations as well as the read-only projection.
    pub fn supports_external_restore(doc: &Value) -> bool {
        let paths = &doc["paths"];
        Self::from_openapi(doc) == Self::Marked
            && paths["/api/experimental/external-session"]["get"]["operationId"]
                == "experimental.externalSession.catalog"
            && paths["/api/experimental/external-session/open"]["post"]["operationId"]
                == "experimental.externalSession.open"
    }

    /// Match the TUI's compatibility rule, not an HTTP error, version or discovery flag.
    pub fn from_openapi(doc: &Value) -> Self {
        let version = doc["openapi"].as_str().unwrap_or_default();
        let valid_version = version.strip_prefix("3.0.").or_else(|| version.strip_prefix("3.1."))
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()));
        let paths = &doc["paths"];
        let schemas = &doc["components"]["schemas"];
        let get = &paths["/api/session/{sessionID}"]["get"];
        let envelope = &get["responses"]["200"]["content"]["application/json"]["schema"];
        let data = &envelope["properties"]["data"]["$ref"];
        let required = |schema: &Value, key: &str| schema["required"].as_array().is_some_and(|keys| keys.iter().any(|k| k == key));
        if !valid_version || !doc["info"]["title"].is_string() || !doc["info"]["version"].is_string()
            || !paths.is_object() || !schemas.is_object() || get["operationId"] != "session.get"
            || envelope["type"] != "object" || !required(envelope, "data")
        {
            return Self::Unknown;
        }
        let marker = &schemas["Session.ReadInfo"]["properties"]["experimental"];
        if data == "#/components/schemas/Session.ReadInfo" && required(marker, "readOnly")
            && marker["properties"]["readOnly"]["enum"].as_array().is_some_and(|v| v.as_slice() == [Value::Bool(true)])
        {
            return Self::Marked;
        }
        let restore = "/api/experimental/external-session";
        let has_restore = paths.as_object().is_some_and(|p| p.keys().any(|key| key == restore ||
            key.strip_prefix(restore).is_some_and(|suffix| suffix.starts_with('/'))));
        let stock = &schemas["Session.Info"];
        if !has_restore && data == "#/components/schemas/Session.Info" && schemas.get("Session.ReadInfo").is_none()
            && stock["type"] == "object" && stock["properties"].get("experimental").is_none()
            && ["id", "projectID", "cost", "tokens", "time", "location"].iter().all(
                |key| required(stock, key) && stock["properties"][*key].is_object())
        {
            return Self::Stock;
        }
        Self::Unknown
    }

    pub fn policy(self, known_read_only: bool) -> SessionReadPolicy {
        if known_read_only || self == Self::Unknown {
            SessionReadPolicy::AdoptedUnqualified
        } else {
            SessionReadPolicy::AdoptedQualified
        }
    }
}

/// Marker on any server record, including a list row. Absence is not proof of writability.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SessionReadMarker {
    /// A synthesized or saved row that never carried the wire projection.
    #[default]
    Unread,
    Omitted,
    ReadOnly,
    Unrecognized,
}

impl SessionReadMarker {
    /// A fresh, exact read of a root wrapper in the caller's pinned project and directory.
    /// This is not the restore operation's response or a cached session-list row.
    pub fn confirms_external(body: &Value, id: &str, project: &str, directory: &str) -> bool {
        let data = &body["data"];
        get_marker(body, id) == Some(Self::ReadOnly)
            && data["projectID"] == project
            && data["location"]["directory"] == directory
            && data["location"]["workspaceID"].is_null()
            && data["parentID"].is_null()
    }

    pub fn from_record(record: &Value) -> Self {
        if !record.is_object() {
            return Self::Unrecognized;
        }
        match record.get("experimental") {
            None => Self::Omitted,
            Some(value) if value.get("readOnly") == Some(&Value::Bool(true)) => Self::ReadOnly,
            Some(_) => Self::Unrecognized,
        }
    }
}

/// Applies only to this server connection. An absent marker, a catalog response and a version
/// string alone do not qualify a server: older builds can already create wrappers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionReadPolicy {
    /// Ordinary preexisting views on an unqualified server keep their normal behavior,
    /// except when a marker is seen.
    Legacy,
    /// Explicitly adopted view; protect it even if the selected server cannot confirm omission.
    AdoptedUnqualified,
    /// Adopted view on a server independently known to supply this read projection.
    AdoptedQualified,
}

/// This is one route or connection attempt, not just a session ID. The caller issues a new
/// generation before the first frame on a reopen, route change or connection replacement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionReadTicket<Server> {
    pub server: Server,
    pub session_id: String,
    pub generation: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComposerAccess {
    Legacy,
    Checking,
    Writable,
    ReadOnly,
    Unverified,
}

impl ComposerAccess {
    pub fn allows_composer(self) -> bool {
        matches!(self, Self::Legacy | Self::Writable)
    }
}

enum Phase {
    Awaiting {
        policy: SessionReadPolicy,
        cached: SessionReadMarker,
    },
    Settled(ComposerAccess),
}

/// Pure view guard. Wire routing, ticket generation, persistence, and mutation gates are owned
/// by the caller, which must check access at both render and action time.
pub struct SessionAccess<Server> {
    ticket: SessionReadTicket<Server>,
    phase: Phase,
}

impl<Server: Eq> SessionAccess<Server> {
    pub fn begin(
        ticket: SessionReadTicket<Server>,
        policy: SessionReadPolicy,
        cached: SessionReadMarker,
    ) -> Self {
        Self {
            ticket,
            phase: Phase::Awaiting { policy, cached },
        }
    }

    pub fn access(&self) -> ComposerAccess {
        match self.phase {
            Phase::Awaiting {
                policy: SessionReadPolicy::Legacy,
                cached,
            } if matches!(
                cached,
                SessionReadMarker::Unread | SessionReadMarker::Omitted
            ) =>
            {
                ComposerAccess::Legacy
            }
            Phase::Awaiting { .. } => ComposerAccess::Checking,
            Phase::Settled(access) => access,
        }
    }

    /// Apply a successful exact `GET /api/session/:sessionID` body for this ticket, or `None`
    /// for transport/non-success. List, SSE, and cached data must never be supplied here.
    /// Returns false for another server, session, generation, or a duplicate completion.
    pub fn complete_get(
        &mut self,
        ticket: &SessionReadTicket<Server>,
        body: Option<&Value>,
    ) -> bool {
        if &self.ticket != ticket {
            return false;
        }
        let Phase::Awaiting { policy, cached } = self.phase else {
            return false;
        };
        let marker = body.and_then(|json| get_marker(json, &ticket.session_id));
        let access = match (marker, policy, cached) {
            (Some(SessionReadMarker::ReadOnly), _, _) => ComposerAccess::ReadOnly,
            (_, _, SessionReadMarker::ReadOnly) => ComposerAccess::Unverified,
            (Some(SessionReadMarker::Omitted), SessionReadPolicy::AdoptedQualified, _) => {
                ComposerAccess::Writable
            }
            (
                Some(SessionReadMarker::Omitted) | None,
                SessionReadPolicy::Legacy,
                SessionReadMarker::Unread | SessionReadMarker::Omitted,
            ) => ComposerAccess::Legacy,
            _ => ComposerAccess::Unverified,
        };
        self.phase = Phase::Settled(access);
        true
    }
}

fn nonblank(value: &Value) -> bool {
    value.as_str().is_some_and(|text| !text.trim().is_empty())
}

fn get_marker(body: &Value, id: &str) -> Option<SessionReadMarker> {
    // Unlike the lenient display parser, recognize the get envelope and required fields, so a
    // flat legacy record, list, or partial reply cannot clear the gate on marker omission.
    let data = body.get("data")?;
    let tokens = &data["tokens"];
    let time = &data["time"];
    if id.trim().is_empty()
        || data["id"].as_str()? != id
        || !nonblank(&data["projectID"])
        || !nonblank(&data["location"]["directory"])
        || !data["cost"].is_number()
        || !time["created"].is_i64()
        || !time["updated"].is_i64()
        || !["input", "output", "reasoning"]
            .iter()
            .all(|key| tokens[*key].is_number())
        || !["read", "write"]
            .iter()
            .all(|key| tokens["cache"][*key].is_number())
    {
        return None;
    }
    Some(SessionReadMarker::from_record(data))
}

#[cfg(test)]
mod tests {
    use super::ComposerAccess::{Checking, Unverified, Writable};
    use super::SessionReadMarker::{Omitted, ReadOnly, Unread, Unrecognized};
    use super::SessionReadPolicy::{AdoptedQualified, AdoptedUnqualified, Legacy as Preexisting};
    use super::{ComposerAccess, SessionAccess, SessionReadMarker, SessionReadTicket};
    use serde_json::{Value, json};

    fn ticket(
        server: &'static str,
        id: &'static str,
        generation: u64,
    ) -> SessionReadTicket<&'static str> {
        SessionReadTicket {
            server,
            session_id: id.to_owned(),
            generation,
        }
    }

    fn info() -> Value {
        json!({ "data": {
            "id": "ses_local",
            "projectID": "project-fixture",
            "location": { "directory": "/fixture" },
            "cost": 0,
            "time": { "created": 100, "updated": 100 },
            "tokens": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } },
        } })
    }

    fn marker(field: Value) -> Value {
        let mut body = info();
        body["data"]["experimental"] = field;
        body
    }

    #[test]
    fn parses_projected_marker_not_omission_or_legacy_defaults() {
        assert_eq!(SessionReadMarker::default(), Unread);
        assert_eq!(SessionReadMarker::from_record(&info()["data"]), Omitted);
        assert_eq!(
            SessionReadMarker::from_record(&marker(json!({"readOnly": true}))["data"]),
            ReadOnly
        );
        for bad in [
            Value::Null,
            json!({}),
            json!({"readOnly": false}),
            json!({"readOnly": "true"}),
        ] {
            assert_eq!(
                SessionReadMarker::from_record(&marker(bad)["data"]),
                Unrecognized
            );
        }
    }

    #[test]
    fn handoff_requires_an_exact_marked_root_in_the_pinned_location() {
        let exact = |v: &Value| SessionReadMarker::confirms_external(v, "ses_local", "project-fixture", "/fixture");
        let marked = marker(json!({ "readOnly": true }));
        assert!(exact(&marked));
        assert!(!exact(&info()));
        for (field, value) in [
            ("id", json!("ses_sibling")), ("parentID", json!("ses_parent")),
            ("projectID", json!("other-project")), ("time", Value::Null),
            ("location", json!({ "directory": "/elsewhere" })),
            ("location", json!({ "directory": "/fixture", "workspaceID": "other" })),
        ] {
            let mut changed = marked.clone();
            changed["data"][field] = value;
            assert!(!exact(&changed), "{field}");
        }
    }

    #[test]
    fn adopted_first_frame_waits_even_with_cached_omission_then_qualified_get_enables() {
        let t = ticket("a", "ses_local", 1);
        for cached in [Unread, Omitted, Unrecognized] {
            let mut gate = SessionAccess::begin(t.clone(), AdoptedQualified, cached);
            assert_eq!(gate.access(), Checking);
            assert!(!gate.access().allows_composer());
            assert!(gate.complete_get(&t, Some(&info())));
            assert_eq!(gate.access(), Writable);
            assert!(gate.access().allows_composer());
        }
    }

    #[test]
    fn fresh_positive_get_blocks_even_when_cached_row_omitted_and_reopen_starts_protected() {
        let t = ticket("a", "ses_local", 1);
        let read = marker(json!({"readOnly": true}));
        for policy in [Preexisting, AdoptedQualified, AdoptedUnqualified] {
            let mut gate = SessionAccess::begin(t.clone(), policy, Omitted);
            assert!(gate.complete_get(&t, Some(&read)));
            assert_eq!(gate.access(), ComposerAccess::ReadOnly);
            assert!(!gate.access().allows_composer());
            assert!(!gate.complete_get(&t, Some(&info())));
        }
        let reopened = ticket("a", "ses_local", 2);
        let mut gate = SessionAccess::begin(reopened.clone(), AdoptedQualified, ReadOnly);
        assert_eq!(gate.access(), Checking);
        assert!(gate.complete_get(&reopened, Some(&info())));
        assert_eq!(gate.access(), Unverified);
    }

    #[test]
    fn unqualified_adopted_omission_is_protected_but_preexisting_legacy_stays_enabled() {
        let t = ticket("a", "ses_local", 1);
        let mut adopted = SessionAccess::begin(t.clone(), AdoptedUnqualified, Unread);
        assert_eq!(adopted.access(), Checking);
        assert!(adopted.complete_get(&t, Some(&info())));
        assert_eq!(adopted.access(), Unverified);
        for reply in [None, Some(info())] {
            let mut legacy = SessionAccess::begin(t.clone(), Preexisting, Unread);
            assert!(legacy.access().allows_composer());
            assert!(legacy.complete_get(&t, reply.as_ref()));
            assert!(legacy.access().allows_composer());
        }
    }

    #[test]
    fn wrong_server_session_and_generation_do_not_complete_current_read() {
        let current = ticket("a", "ses_local", 7);
        let mut gate = SessionAccess::begin(current.clone(), AdoptedQualified, Omitted);
        for stale in [
            ticket("b", "ses_local", 7),
            ticket("a", "ses_other", 7),
            ticket("a", "ses_local", 6),
        ] {
            assert!(!gate.complete_get(&stale, Some(&info())));
            assert_eq!(gate.access(), Checking);
        }
        assert!(gate.complete_get(&current, Some(&info())));
        assert_eq!(gate.access(), Writable);
    }

    #[test]
    fn malformed_unrecognized_failed_and_wrong_id_never_clear_adopted_gate() {
        let t = ticket("a", "ses_local", 1);
        let mut wrong = info();
        wrong["data"]["id"] = json!("ses_other");
        let mut partial = info();
        partial["data"]["time"] = Value::Null;
        for response in [
            None,
            Some(wrong),
            Some(partial),
            Some(info()["data"].clone()),
            Some(json!({"data": [info()["data"].clone()]})),
            Some(json!({"data": {"id": "ses_local"}})),
            Some(marker(Value::Null)),
            Some(marker(json!({"readOnly": false}))),
            Some(marker(json!({"readOnly": "true"}))),
        ] {
            let mut gate = SessionAccess::begin(t.clone(), AdoptedQualified, Unread);
            assert!(gate.complete_get(&t, response.as_ref()));
            assert_eq!(gate.access(), Unverified);
            assert!(!gate.access().allows_composer());
        }
    }

    #[test]
    fn manual_retry_after_failed_get_requires_fresh_ticket() {
        let first = ticket("a", "ses_local", 1);
        let retry = ticket("a", "ses_local", 2);
        let mut gate = SessionAccess::begin(first.clone(), AdoptedQualified, Unread);
        assert!(gate.complete_get(&first, None));
        assert_eq!(gate.access(), Unverified);
        gate = SessionAccess::begin(retry.clone(), AdoptedQualified, Unread);
        assert_eq!(gate.access(), Checking);
        assert!(!gate.complete_get(&first, Some(&info())));
        assert!(gate.complete_get(&retry, Some(&info())));
        assert_eq!(gate.access(), Writable);
    }

    #[test]
    fn recognizes_stock_and_marker_but_never_qualifies_partial_restore_or_unknown() {
        use super::SessionProjection::{self, Marked, Stock, Unknown};
        let mut projection = json!({
            "openapi": "3.1.0", "info": { "title": "OpenCode", "version": "fixture" },
            "paths": { "/api/session/{sessionID}": { "get": { "operationId": "session.get",
                "responses": { "200": { "content": { "application/json": { "schema": {
                    "type": "object", "required": ["data"], "properties": {
                        "data": { "$ref": "#/components/schemas/Session.Info" }
                    }
                }}}}}
            }}},
            "components": { "schemas": { "Session.Info": { "type": "object",
                "required": ["id", "projectID", "cost", "tokens", "time", "location"],
                "properties": { "id": {}, "projectID": {}, "cost": {}, "tokens": {}, "time": {}, "location": {} }
            }}}
        });
        assert_eq!(SessionProjection::from_openapi(&projection), Stock);
        let route = "/api/experimental/external-session/open";
        projection["paths"][route] = json!({ "post": {} });
        assert_eq!(SessionProjection::from_openapi(&projection), Unknown);
        projection["paths"]["/api/session/{sessionID}"]["get"]["responses"]["200"]["content"]["application/json"]
            ["schema"]["properties"]["data"]["$ref"] = json!("#/components/schemas/Session.ReadInfo");
        projection["components"]["schemas"]["Session.ReadInfo"] = json!({ "properties": {
            "experimental": { "required": ["readOnly"], "properties": { "readOnly": { "enum": [true] } } }
        } });
        assert_eq!(SessionProjection::from_openapi(&projection), Marked);
        assert!(!SessionProjection::supports_external_restore(&projection));
        projection["paths"]["/api/experimental/external-session"] =
            json!({ "get": { "operationId": "experimental.externalSession.catalog" } });
        assert!(!SessionProjection::supports_external_restore(&projection));
        projection["paths"][route] =
            json!({ "post": { "operationId": "experimental.externalSession.open" } });
        assert!(SessionProjection::supports_external_restore(&projection));
        assert_eq!(SessionProjection::from_openapi(&Value::Null), Unknown);
        assert_eq!(Stock.policy(false), AdoptedQualified);
        assert_eq!(Marked.policy(true), AdoptedUnqualified);
        assert_eq!(Unknown.policy(false), AdoptedUnqualified);
    }
}
