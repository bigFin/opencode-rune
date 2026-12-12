//! Experimental external ACP session discovery and lazy-open endpoints:
//! - `GET /api/experimental/acp/backends`
//! - `GET /api/experimental/acp/backends/:backend/sessions`
//! - `POST /api/experimental/acp/backends/:backend/sessions/open`

use std::time::Duration;

use serde_json::{Value, json};

use super::{Server, encode_component};
use crate::integration::location_query;
use crate::wire_error::{WireError, WireKind};

/// Outcome of calling an experimental ACP endpoint that older servers may not implement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AcpEndpoint<T> {
    Supported(T),
    /// Server answered 404/405/501 on the route: external ACP endpoints are unavailable.
    Unsupported,
}

/// One enabled ACP harness returned by `GET /api/experimental/acp/backends`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpBackend {
    pub id: String,
    pub name: String,
    pub provider_id: String,
}

/// One external session summary returned by `GET /api/experimental/acp/backends/:backend/sessions`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpExternalSession {
    pub session_id: String,
    pub cwd: String,
    pub title: Option<String>,
    pub updated_at: Option<String>,
    pub updated_ms: Option<i64>,
}

/// Response payload from `GET /api/experimental/acp/backends/:backend/sessions`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpSessionList {
    pub supports_list: bool,
    pub sessions: Vec<AcpExternalSession>,
    pub next_cursor: Option<String>,
}

/// Response payload from `POST /api/experimental/acp/backends/:backend/sessions/open`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcpOpenResult {
    pub created: bool,
    pub backend_id: String,
    pub external_session_id: String,
    pub session_id: String,
    pub directory: Option<String>,
}

pub fn is_acp_endpoint_unsupported(err: &WireError) -> bool {
    match &err.kind {
        WireKind::Status { status: 404, tag, .. } => {
            !matches!(tag.as_deref(), Some("BackendNotFoundError" | "LocationNotFoundError"))
        }
        WireKind::Status { status: 405 | 501, .. } => true,
        _ => false,
    }
}

fn non_empty(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Parses an RFC 3339 / ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`) into
/// Unix epoch milliseconds without pulling in extra date crates.
pub fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: i64 = s[5..7].parse().ok()?;
    let day: i64 = s[8..10].parse().ok()?;
    let hour: i64 = s[11..13].parse().ok()?;
    let minute: i64 = s[14..16].parse().ok()?;
    let second: i64 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &s[19..];
    let mut millis: i64 = 0;
    if let Some(after_dot) = rest.strip_prefix('.') {
        let digits = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        let frac = &after_dot[..digits];
        let mut scale = 100i64;
        for ch in frac.bytes().take(3) {
            millis += i64::from(ch - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[digits..];
    }
    let offset_secs: i64 = if rest == "Z" || rest == "z" {
        0
    } else if let Some(sign) = rest.bytes().next().filter(|&c| c == b'+' || c == b'-') {
        let tz = &rest[1..];
        if tz.len() != 5 || tz.as_bytes()[2] != b':' {
            return None;
        }
        let tz_h: i64 = tz[0..2].parse().ok()?;
        let tz_m: i64 = tz[3..5].parse().ok()?;
        if tz_h > 23 || tz_m > 59 {
            return None;
        }
        let secs = tz_h * 3600 + tz_m * 60;
        if sign == b'+' { secs } else { -secs }
    } else {
        return None;
    };

    // Howard Hinnant's civil-from-days inverse (`days_from_civil`), valid for all proleptic Gregorian dates.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days.checked_mul(86_400)?
        .checked_add(hour * 3600 + minute * 60 + second)?
        .checked_sub(offset_secs)?;
    secs.checked_mul(1000)?.checked_add(millis)
}

fn parse_backends(v: &Value) -> Vec<AcpBackend> {
    v.get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = non_empty(item, "id")?;
                    let name = non_empty(item, "name").unwrap_or_else(|| id.clone());
                    let provider_id = non_empty(item, "providerID").unwrap_or_else(|| id.clone());
                    Some(AcpBackend { id, name, provider_id })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_session_list(v: &Value) -> AcpSessionList {
    let data = v.get("data").unwrap_or(&Value::Null);
    let supports_list = data.get("supportsList").and_then(Value::as_bool).unwrap_or(false);
    let next_cursor = non_empty(data, "nextCursor");
    let sessions = data
        .get("sessions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let session_id = non_empty(item, "sessionId")?;
                    let cwd = non_empty(item, "cwd").unwrap_or_default();
                    let title = non_empty(item, "title");
                    let updated_at = non_empty(item, "updatedAt");
                    let updated_ms = updated_at.as_deref().and_then(parse_rfc3339_ms);
                    Some(AcpExternalSession { session_id, cwd, title, updated_at, updated_ms })
                })
                .collect()
        })
        .unwrap_or_default();
    AcpSessionList { supports_list, sessions, next_cursor }
}

fn parse_open_result(
    path: &str,
    v: &Value,
    fallback_backend: &str,
    fallback_external: &str,
) -> Result<AcpOpenResult, WireError> {
    let session = v.get("session").unwrap_or(&Value::Null);
    let Some(session_id) = non_empty(session, "id") else {
        return Err(WireError::new(
            "POST",
            path,
            WireKind::Shape("ACP open response omitted session.id".to_owned()),
        ));
    };
    let directory = session.get("location").and_then(|loc| non_empty(loc, "directory"));
    Ok(AcpOpenResult {
        created: v.get("created").and_then(Value::as_bool).unwrap_or(false),
        backend_id: non_empty(v, "backendID").unwrap_or_else(|| fallback_backend.to_owned()),
        external_session_id: non_empty(v, "externalSessionId").unwrap_or_else(|| fallback_external.to_owned()),
        session_id,
        directory,
    })
}

impl Server {
    /// `GET /api/experimental/acp/backends` for `dir`.
    pub fn list_acp_backends(&self, dir: Option<&str>) -> Result<AcpEndpoint<Vec<AcpBackend>>, WireError> {
        let path = format!("/api/experimental/acp/backends{}", location_query(dir));
        match self.get(&path) {
            Ok(v) => Ok(AcpEndpoint::Supported(parse_backends(&v))),
            Err(e) if is_acp_endpoint_unsupported(&e) => Ok(AcpEndpoint::Unsupported),
            Err(e) => Err(e),
        }
    }

    /// `GET /api/experimental/acp/backends/:backend/sessions` for `dir` and optional `cursor`.
    pub fn list_acp_sessions(&self, backend_id: &str, dir: &str, cursor: Option<&str>) -> Result<AcpSessionList, WireError> {
        let mut path = format!(
            "/api/experimental/acp/backends/{}/sessions{}",
            encode_component(backend_id),
            location_query(Some(dir)),
        );
        if let Some(cur) = cursor.filter(|c| !c.is_empty()) {
            let sep = if path.contains('?') { '&' } else { '?' };
            path.push_str(&format!("{sep}cursor={}", encode_component(cur)));
        }
        let v = self.get(&path)?;
        Ok(parse_session_list(&v))
    }

    /// `POST /api/experimental/acp/backends/:backend/sessions/open` for `dir`.
    pub fn open_acp_session(
        &self,
        backend_id: &str,
        dir: &str,
        session_id: &str,
        title: Option<&str>,
    ) -> Result<AcpOpenResult, WireError> {
        let trimmed = session_id.trim();
        let path = format!(
            "/api/experimental/acp/backends/{}/sessions/open{}",
            encode_component(backend_id),
            location_query(Some(dir)),
        );
        let body = match title.map(str::trim).filter(|t| !t.is_empty()) {
            Some(t) => json!({ "sessionId": trimmed, "title": t }),
            None => json!({ "sessionId": trimmed }),
        };
        let v = self.write_within("POST", &path, Some(body), Duration::from_secs(30))?;
        parse_open_result(&path, &v, backend_id, trimmed)
    }
}

/// First `max` Unicode scalar values of an external session ID.
pub fn short_prefix(id: &str, max: usize) -> String {
    let chars: Vec<char> = id.chars().collect();
    if chars.len() <= max {
        id.to_owned()
    } else {
        chars[..max].iter().collect()
    }
}

/// Last `max` Unicode scalar values of an external session ID, prefixed with `…` if truncated.
pub fn short_tail(id: &str, max: usize) -> String {
    let chars: Vec<char> = id.chars().collect();
    if chars.len() <= max {
        id.to_owned()
    } else {
        let tail: String = chars[chars.len() - max..].iter().collect();
        format!("…{tail}")
    }
}

/// Display title for an external ACP session, falling back to a short session-ID label when blank.
pub fn base_title(session: &AcpExternalSession) -> String {
    match session.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => t.to_owned(),
        None => format!("Session {}", short_prefix(&session.session_id, 8)),
    }
}

/// Disambiguate colliding external session titles by appending the shortest unique ID prefix
/// (starting at 8 chars, expanding in 4-char steps until distinct from every same-title sibling).
pub fn disambiguated_titles<'a>(
    items: &[(&'a str, &'a AcpExternalSession)],
) -> std::collections::HashMap<(&'a str, &'a str), String> {
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for &(_, session) in items {
        *counts.entry(base_title(session)).or_insert(0) += 1;
    }
    let mut labels = std::collections::HashMap::with_capacity(items.len());
    for &(backend_id, session) in items {
        let title = base_title(session);
        let key = (backend_id, session.session_id.as_str());
        if counts.get(&title).copied().unwrap_or(0) <= 1 {
            labels.insert(key, title);
            continue;
        }
        let id = session.session_id.as_str();
        let siblings: Vec<&str> = items
            .iter()
            .filter(|&&(other_backend, other_session)| {
                (other_backend, other_session.session_id.as_str()) != key && base_title(other_session) == title
            })
            .map(|&(_, other_session)| other_session.session_id.as_str())
            .collect();
        let id_len = id.chars().count();
        let mut len = 8usize;
        while len < id_len && siblings.iter().any(|other| short_prefix(other, len) == short_prefix(id, len)) {
            len += 4;
        }
        labels.insert(key, format!("{title} ({})", short_prefix(id, len)));
    }
    labels
}

/// Case-insensitive substring match against title, session ID, backend ID/name, or folder basename.
pub fn matches_external_query(
    backend_id: &str,
    backend_name: &str,
    directory: &str,
    session: &AcpExternalSession,
    query_lower: &str,
) -> bool {
    let folder = crate::path::basename(directory).to_lowercase();
    session
        .title
        .as_deref()
        .is_some_and(|t| t.to_lowercase().contains(query_lower))
        || session.session_id.to_lowercase().contains(query_lower)
        || backend_name.to_lowercase().contains(query_lower)
        || backend_id.to_lowercase().contains(query_lower)
        || folder.contains(query_lower)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rfc3339_timestamps_to_epoch_ms() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:01.25Z"), Some(1250));
        assert_eq!(parse_rfc3339_ms("2026-12-12T19:33:15.185178+00:00"), Some(1_797_103_995_185));
        assert_eq!(parse_rfc3339_ms("2026-12-12T14:33:15.185-05:00"), Some(1_797_103_995_185));
        assert_eq!(parse_rfc3339_ms("not-a-timestamp"), None);
    }

    #[test]
    fn parses_backends_sessions_and_open_envelopes() {
        let backends = parse_backends(&json!({
            "data": [{ "id": "codex", "name": "Codex", "providerID": "codex" }]
        }));
        assert_eq!(backends.len(), 1);
        assert_eq!(backends[0].name, "Codex");

        let list = parse_session_list(&json!({
            "data": {
                "supportsList": true,
                "nextCursor": "page-2",
                "sessions": [{
                    "sessionId": "ext-1",
                    "cwd": "/repo/a",
                    "title": "Fix auth",
                    "updatedAt": "2026-12-12T04:00:00Z"
                }]
            }
        }));
        assert!(list.supports_list);
        assert_eq!(list.next_cursor.as_deref(), Some("page-2"));
        assert_eq!(list.sessions.len(), 1);
        assert!(list.sessions[0].updated_ms.is_some());

        let opened = parse_open_result(
            "/api/experimental/acp/backends/codex/sessions/open",
            &json!({
                "created": false,
                "backendID": "codex",
                "externalSessionId": "ext-1",
                "session": { "id": "ses_123", "location": { "directory": "/repo/a" } }
            }),
            "codex",
            "ext-1",
        )
        .unwrap();
        assert!(!opened.created);
        assert_eq!(opened.session_id, "ses_123");
        assert_eq!(opened.directory.as_deref(), Some("/repo/a"));
    }

    #[test]
    fn disambiguates_duplicate_titles_and_formats_short_tails() {
        let a = AcpExternalSession {
            session_id: "sameprefix_1111".to_owned(),
            cwd: "/repo/a".to_owned(),
            title: Some("Fix auth".to_owned()),
            updated_at: None,
            updated_ms: Some(100),
        };
        let b = AcpExternalSession {
            session_id: "sameprefix_2222".to_owned(),
            cwd: "/repo/a".to_owned(),
            title: Some("Fix auth".to_owned()),
            updated_at: None,
            updated_ms: Some(200),
        };
        let c = AcpExternalSession {
            session_id: "unique_9999".to_owned(),
            cwd: "/repo/a".to_owned(),
            title: Some("Docs".to_owned()),
            updated_at: None,
            updated_ms: Some(300),
        };
        let d = AcpExternalSession {
            session_id: "abcdef123456".to_owned(),
            cwd: "/repo/a".to_owned(),
            title: None,
            updated_at: None,
            updated_ms: Some(400),
        };
        let items = vec![("codex", &a), ("codex", &b), ("agy", &c), ("dsh", &d)];
        let labels = disambiguated_titles(&items);
        assert_eq!(labels.get(&("codex", "sameprefix_1111")).map(String::as_str), Some("Fix auth (sameprefix_1)"));
        assert_eq!(labels.get(&("codex", "sameprefix_2222")).map(String::as_str), Some("Fix auth (sameprefix_2)"));
        assert_eq!(labels.get(&("agy", "unique_9999")).map(String::as_str), Some("Docs"));
        assert_eq!(labels.get(&("dsh", "abcdef123456")).map(String::as_str), Some("Session abcdef12"));
        assert_eq!(short_tail("ext-1", 8), "ext-1");
        assert_eq!(short_tail("01a269c4-7123-7000-8000-abcdef123456", 8), "…ef123456");
    }

    #[test]
    fn matches_external_query_across_title_id_backend_and_folder() {
        let s = AcpExternalSession {
            session_id: "sess-scroll-055".to_owned(),
            cwd: "/tmp/project-alpha".to_owned(),
            title: Some("Refactor parser #55".to_owned()),
            updated_at: None,
            updated_ms: Some(100),
        };
        assert!(matches_external_query("codex", "Codex", "/tmp/project-alpha", &s, "#55"));
        assert!(matches_external_query("codex", "Codex", "/tmp/project-alpha", &s, "scroll-055"));
        assert!(matches_external_query("codex", "Codex", "/tmp/project-alpha", &s, "codex"));
        assert!(matches_external_query("codex", "Codex", "/tmp/project-alpha", &s, "alpha"));
        assert!(!matches_external_query("codex", "Codex", "/tmp/project-alpha", &s, "antigravity"));
    }
}
