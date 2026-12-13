//! Experimental external ACP session discovery and lazy-open endpoints:
//! - `GET /api/experimental/acp/backends`
//! - `GET /api/experimental/acp/backends/:backend/sessions`
//! - `POST /api/experimental/acp/backends/:backend/sessions/open`

use std::time::Duration;

use serde_json::Value;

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
    pub account_context: Option<String>,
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

/// Preserves opaque server-issued strings (session IDs, pagination cursors, account tokens) verbatim.
fn non_empty_raw(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Parses an RFC 3339 / ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`) into
/// Unix epoch milliseconds without pulling in extra date crates.
pub fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    fn digits(bytes: &[u8]) -> Option<i64> {
        bytes.iter().try_fold(0, |n, &b| b.is_ascii_digit().then(|| n * 10 + i64::from(b - b'0')))
    }

    let b = raw.as_bytes();
    if b.len() < 20 || !b.is_ascii() {
        return None;
    }
    if b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let year = digits(&b[..4])?;
    let month = digits(&b[5..7])?;
    let day = digits(&b[8..10])?;
    let hour = digits(&b[11..13])?;
    let minute = digits(&b[14..16])?;
    let second = digits(&b[17..19])?;
    let days_in_month = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => 28 + i64::from(year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)),
        _ => return None,
    };
    if !(1..=days_in_month).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &b[19..];
    let mut millis: i64 = 0;
    if let [b'.', after_dot @ ..] = rest {
        let count = after_dot.iter().take_while(|b| b.is_ascii_digit()).count();
        if count == 0 {
            return None;
        }
        let mut scale = 100i64;
        for &ch in after_dot[..count].iter().take(3) {
            millis += i64::from(ch - b'0') * scale;
            scale /= 10;
        }
        rest = &after_dot[count..];
    }
    let offset_secs = match rest {
        [b'Z' | b'z'] => 0,
        [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
            let hours = digits(&[*h1, *h2])?;
            let minutes = digits(&[*m1, *m2])?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            let secs = hours * 3600 + minutes * 60;
            if *sign == b'+' { secs } else { -secs }
        }
        _ => return None,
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
    let next_cursor = non_empty_raw(data, "nextCursor");
    let account_context = non_empty_raw(data, "accountContext");
    let sessions = data
        .get("sessions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let session_id = non_empty_raw(item, "sessionId").filter(|s| !s.trim().is_empty())?;
                    let cwd = non_empty(item, "cwd").unwrap_or_default();
                    let title = non_empty(item, "title");
                    let updated_at = non_empty_raw(item, "updatedAt");
                    let updated_ms = updated_at.as_deref().and_then(parse_rfc3339_ms);
                    Some(AcpExternalSession { session_id, cwd, title, updated_at, updated_ms })
                })
                .collect()
        })
        .unwrap_or_default();
    AcpSessionList { supports_list, sessions, next_cursor, account_context }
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
        external_session_id: non_empty_raw(v, "externalSessionId").unwrap_or_else(|| fallback_external.to_owned()),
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
    /// Preserves `session_id` verbatim so server-issued opaque IDs round-trip unchanged.
    pub fn open_acp_session(
        &self,
        backend_id: &str,
        dir: &str,
        session_id: &str,
        title: Option<&str>,
        account_context: Option<&str>,
    ) -> Result<AcpOpenResult, WireError> {
        let path = format!(
            "/api/experimental/acp/backends/{}/sessions/open{}",
            encode_component(backend_id),
            location_query(Some(dir)),
        );
        let mut obj = serde_json::Map::new();
        obj.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
        if let Some(t) = title.map(str::trim).filter(|t| !t.is_empty()) {
            obj.insert("title".to_owned(), Value::String(t.to_owned()));
        }
        if let Some(ctx) = account_context.filter(|c| !c.is_empty()) {
            obj.insert("accountContext".to_owned(), Value::String(ctx.to_owned()));
        }
        let v = self.write_within("POST", &path, Some(Value::Object(obj)), Duration::from_secs(30))?;
        parse_open_result(&path, &v, backend_id, session_id)
    }
}
