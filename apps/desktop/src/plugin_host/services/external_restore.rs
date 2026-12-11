//! Private, opt-in handoff for the external restore picker. This is not a general Tabs API.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use opencode_kernel::Slot;
use opencode_kit::client::Server;
use opencode_kit::model::{ComposerAccess, SessionProjection, SessionReadMarker};
use opencode_kit::servers::ServerKey;
use rune::{Tracked, Tx};
use serde_json::Value;

use super::{
    Data, HostCtx, JsResult, Val, arg_opt_str, arg_str, async_method, method, record, with_app,
};
use crate::plugin_host::{cx, requests, tasks};
use crate::session::meta::access;
use crate::{App, Source, servers::runtime};

pub(super) const PLUGIN: &str = "external-restore";
const DIALOG: &str = "picker";
const DEADLINE: Duration = Duration::from_secs(5);
const FIXTURE_ADAPTER: &str = "fixture-first-send";
const FIRST_SEND_ROOT: &str = "/api/experimental/external-session/first-send-";
const FIRST_SEND_COMMAND: &str = "external-restore.first-send";
static FIRST_SEND: Slot<Option<FirstSendBinding>> = Slot::new();

pub(crate) fn register_first_send_slot(builder: &mut opencode_kernel::KernelBuilder<App>) {
    builder.register_slot(&FIRST_SEND);
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Scope {
    key: ServerKey,
    directory: String,
    project: String,
    route: u64,
    connection: u64,
    epoch: u64,
}

#[derive(Clone)]
struct FirstSendBinding {
    scope: Scope,
    local: String,
    external: String,
    adapter: String,
    vm: u64,
    nonce: String,
    access: FirstSendAccess,
}

#[derive(Clone)]
enum FirstSendAccess {
    Pending,
    CanSend(FirstSendPolicy),
    StatusOnly,
}

impl FirstSendAccess {
    fn qualify(capability: &Value, read_status: impl FnOnce() -> Option<Value>) -> Option<Self> {
        if let Some(policy) = FirstSendPolicy::from_capability(capability) {
            return Some(Self::CanSend(policy));
        }
        let denied = capability.as_object()?.len() == 1 && capability["canSend"] == false;
        if denied && read_status().is_some_and(|receipt| inspectable_receipt(&receipt)) {
            return Some(Self::StatusOnly);
        }
        None
    }

    fn can_send(&self) -> bool {
        matches!(self, Self::CanSend(_))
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

#[derive(Clone)]
struct FirstSendPolicy {
    id: String,
    revision: String,
    disclosure: String,
}

impl FirstSendPolicy {
    fn from_capability(value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        if value.len() != 2 || value.get("canSend")?.as_bool() != Some(true) {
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

/// The proof belongs to one actual navigation, not to a `Tracked` write. A
/// mechanical reopen of the same visible route may rewrite that cell.
pub(crate) fn forget_first_send(app: &mut App) {
    if app.kernel.slots.untracked(&FIRST_SEND).is_some() {
        *app.kernel.slots.get_mut(&FIRST_SEND) = None;
    }
}

#[derive(Clone, Copy)]
struct FirstSendOptIn {
    fixture: bool,
    operator: bool,
}

impl FirstSendOptIn {
    fn current() -> Self {
        Self::from_flags(
            opted_in(),
            crate::flag("--external-first-send-fixture"),
            crate::flag("--external-first-send"),
            crate::harness_writes(),
            crate::attended(),
        )
    }

    fn from_flags(
        restore: bool,
        fixture: bool,
        operator: bool,
        writes: bool,
        attended: bool,
    ) -> Self {
        Self {
            fixture: restore && fixture && writes,
            operator: restore && operator && attended,
        }
    }

    fn enabled(self) -> bool {
        self.fixture || self.operator
    }

    fn allows(self, server: &Server, adapter: &str, explicit_base: Option<&str>) -> bool {
        valid_identifier(adapter, 256)
            && ((self.operator && operator_server(server))
                || (self.fixture
                    && adapter == FIXTURE_ADAPTER
                    && fixture_server(server, explicit_base)))
    }
}

fn valid_identifier(id: &str, max: usize) -> bool {
    id.len() <= max
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn fixture_server(server: &Server, explicit_base: Option<&str>) -> bool {
    let Some(raw) = server.base.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    raw.parse::<u16>()
        .is_ok_and(|port| port > 0 && raw == port.to_string())
        && explicit_base == Some(server.base.as_str())
        && server.auth_header().is_none()
}

fn operator_server(server: &Server) -> bool {
    // Use the HTTP client's URL parser, rather than inferring the destination
    // from the spelling of a prefix. Server supplies auth and forbids redirects.
    let Ok(uri) = server.base.parse::<ureq::http::Uri>() else {
        return false;
    };
    let Some(authority) = uri.authority() else {
        return false;
    };
    if authority.as_str().contains('@') || uri.query().is_some() || server.base.contains('#') {
        return false;
    }
    match uri.scheme_str() {
        Some("https") => true,
        Some("http") => {
            let host = authority.host();
            let ip = host
                .strip_prefix('[')
                .and_then(|h| h.strip_suffix(']'))
                .unwrap_or(host);
            server.auth_header().is_none()
                || host.eq_ignore_ascii_case("localhost")
                || ip
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|addr| addr.is_loopback())
        }
        _ => false,
    }
}

impl FirstSendBinding {
    fn is_current(&self, app: &App) -> bool {
        let Source::Live { server, .. } = &*app.source else {
            return false;
        };
        let scope = &self.scope;
        first_send_allowed(server, &self.adapter)
            && runtime::active(app) == &scope.key
            && !runtime::signed_out(&scope.key)
            && !crate::reconnect::down(app)
            && !app.settings_open()
            && app.opening.is_none()
            // A replacement VM has lost the controller's in-memory review and uncertainty locks.
            && app.plugins.running().any(|(_, plugin)| plugin.half.is_builtin(PLUGIN)
                && plugin.half.adopted_vm.get() == Some(self.vm))
            && server.connection_id() == scope.connection
            && access::connection_epoch(app, &scope.key) == scope.epoch
            && matches!(&*app.route, crate::Route::Session { server, id } if server == &scope.key && id == &self.local)
            && app.project_at(&scope.directory).is_some_and(|p| p.id == scope.project && p.directory == scope.directory)
            && access::status(app) == ComposerAccess::ReadOnly
    }
}

fn first_send_allowed(server: &Server, adapter: &str) -> bool {
    let opt_in = FirstSendOptIn::current();
    let explicit_base = (opt_in.fixture && adapter == FIXTURE_ADAPTER)
        .then(|| crate::arg("--server"))
        .flatten();
    opt_in.allows(server, adapter, explicit_base.as_deref())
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

fn qualify_first_send(app: &mut App, binding: FirstSendBinding, server: Server) {
    if !binding.is_current(app) {
        return;
    }
    *app.kernel.slots.get_mut(&FIRST_SEND) = Some(binding.clone());
    let deliver = app.deliverer();
    tasks::run(move || {
        if !server
            .get_timeout("/openapi.json", DEADLINE)
            .is_ok_and(|doc| first_send_contract(&doc))
        {
            return;
        }
        let directory = super::js::encode_uri(&binding.scope.directory);
        let read = |operation| {
            let path = format!("{FIRST_SEND_ROOT}{operation}?directory={directory}");
            let body = serde_json::json!({
                "sessionID": &binding.local, "adapterID": &binding.adapter, "externalSessionID": &binding.external
            });
            let (status, json, _) = server
                .plugin_request("POST", &path, Some(body), None, &[], Some(DEADLINE))
                .ok()?;
            (status == 200).then_some(json).flatten()
        };
        let Some(access) = read("capability")
            .and_then(|capability| FirstSendAccess::qualify(&capability, || read("status")))
        else {
            return;
        };
        deliver(Box::new(move |app, tx| {
            if binding.is_current(app)
                && app
                    .kernel
                    .slots
                    .untracked(&FIRST_SEND)
                    .as_ref()
                    .is_some_and(|slot| slot.nonce == binding.nonce)
            {
                if let Some(slot) = app.kernel.slots.get_mut(&FIRST_SEND) {
                    slot.access = access;
                }
                tx.instant();
            }
        }));
    });
}

fn first_send_binding(app: &App) -> Option<&FirstSendBinding> {
    if !FirstSendOptIn::current().enabled() {
        return None;
    }
    app.kernel
        .slots
        .get(&FIRST_SEND)
        .as_ref()
        .filter(|binding| {
            !matches!(binding.access, FirstSendAccess::Pending) && binding.is_current(app)
        })
}

pub(crate) fn first_send_label(app: &App) -> Option<&'static str> {
    let binding = first_send_binding(app)?;
    Some(if binding.access.can_send() {
        "Review first external message"
    } else {
        "View first-send status"
    })
}

pub(crate) fn open_first_send(app: &mut App, tx: &mut Tx) {
    if first_send_binding(app).is_some()
        && app
            .plugins
            .listed()
            .any(|(_, plugin)| plugin.half.is_builtin(PLUGIN))
    {
        crate::plugin_host::run_command(app, FIRST_SEND_COMMAND, tx);
    }
}

impl Scope {
    fn current(app: &App) -> Option<(Self, &Server)> {
        let Source::Live {
            server,
            requests: Some(_),
            ..
        } = &*app.source
        else {
            return None;
        };
        if app.opening.is_some() || app.settings_open() || crate::reconnect::down(app) {
            return None;
        }
        let key = runtime::active(app);
        if runtime::signed_out(key)
            || matches!(&*app.route, crate::Route::Session { server, .. } if server != key)
        {
            return None;
        }
        let directory = app.composer_directory();
        if directory.is_empty() {
            return None;
        }
        let project = app.project_at(&directory)?.id.clone();
        if project.is_empty() {
            return None;
        }
        Some((
            Self {
                key: key.clone(),
                directory,
                project,
                route: Tracked::version(&app.route),
                connection: server.connection_id(),
                epoch: access::connection_epoch(app, key),
            },
            server,
        ))
    }

    /// Stays stable for this route and connection, not for a switch away and back.
    fn stamp(&self) -> String {
        serde_json::json!([
            self.key.as_str(),
            self.directory,
            self.project,
            self.route,
            self.connection,
            self.epoch
        ])
        .to_string()
    }

    fn is_current(&self, app: &App) -> bool {
        Self::current(app).is_some_and(|(current, _)| &current == self)
    }
}

fn picker_is_current(app: &App, nonce: &str) -> bool {
    app.plugins.dialog.as_ref().is_some_and(|d| {
        d.plugin.as_ref() == PLUGIN
            && d.id == DIALOG
            && matches!(&d.data, Data::String(n) if n == nonce)
    })
}

fn local_id(id: &str) -> bool {
    id.len() <= 256
        && id.strip_prefix("ses_").is_some_and(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        })
}

fn opted_in() -> bool {
    cfg!(not(target_arch = "wasm32")) && crate::flag("--external-session-restore")
}

pub(super) fn eligible(app: &App) -> bool {
    opted_in()
        && Scope::current(app).is_some_and(|(_, server)| {
            access::external_restore_supported(app, server.connection_id())
        })
}

fn commit(
    app: &mut App,
    tx: &mut Tx,
    scope: &Scope,
    nonce: &str,
    id: &str,
    verified: bool,
    bundled: bool,
) -> bool {
    if !verified || !scope.is_current(app) || !picker_is_current(app, nonce) {
        return false;
    }
    if !access::open_confirmed_external(app, &scope.key, id, bundled, tx) {
        return false;
    }
    // Only close this instance, not a replacement dialog. Doing it here also prevents the
    // successful route change from racing JS's context-changed listener.
    if picker_is_current(app, nonce) {
        // Move focus to the new destination rather than the modal's original control
        // (which can be New session). The status has no Enter action.
        tx.focus(access::READ_ONLY_STATUS_FOCUS, tx.focus_visible());
        requests::dismiss_dialog(app, tx);
    }
    true
}

pub(super) fn build(ctx: &mut HostCtx<'_>, obj: Val, bundled: bool) -> JsResult<()> {
    method(ctx, obj, "Enabled", |_, _| Ok(Val::bool(opted_in())));
    method(ctx, obj, "FirstSendEnabled", move |_, _| {
        Ok(Val::bool(bundled && FirstSendOptIn::current().enabled()))
    });
    method(ctx, obj, "FirstSendFixtureEnabled", move |_, _| {
        Ok(Val::bool(bundled && FirstSendOptIn::current().fixture))
    });
    method(ctx, obj, "FirstSendBinding", move |ctx, _| {
        with_app("ExternalRestore.FirstSendBinding", |app| {
            let Some(binding) = bundled
                .then(|| first_send_binding(app))
                .flatten()
                .filter(|binding| binding.vm == ctx.vm_id())
            else {
                return Ok(Val::NULL);
            };
            Ok(record(
                ctx,
                if binding.access.can_send() { 11 } else { 8 },
                |r| {
                    r.str("server", &super::session::server_id(&binding.scope.key));
                    r.str("directory", &binding.scope.directory);
                    r.str("projectId", &binding.scope.project);
                    r.str("sessionId", &binding.local);
                    r.str("adapterId", &binding.adapter);
                    r.str("externalId", &binding.external);
                    r.str("stamp", &binding.nonce);
                    r.bool("canSend", binding.access.can_send());
                    if let FirstSendAccess::CanSend(policy) = &binding.access {
                        r.str("policyId", &policy.id);
                        r.str("policyRevision", &policy.revision);
                        r.str("policyDisclosure", &policy.disclosure);
                    }
                },
            ))
        })
    });
    method(ctx, obj, "Eligible", |_, _| {
        cx::read(cx::Dep::ExternalRestore);
        with_app("ExternalRestore.Eligible", |app| {
            Ok(Val::bool(eligible(app)))
        })
    });
    method(ctx, obj, "Scope", |ctx, _| {
        with_app("ExternalRestore.Scope", |app| {
            let Some((scope, _)) = Scope::current(app).filter(|_| opted_in()) else {
                return Ok(Val::NULL);
            };
            static NONCE: AtomicU64 = AtomicU64::new(1);
            let nonce = NONCE.fetch_add(1, Ordering::Relaxed).to_string();
            Ok(record(ctx, 5, |r| {
                r.str("server", &super::session::server_id(&scope.key));
                r.str("directory", &scope.directory);
                r.str("projectId", &scope.project);
                r.str("stamp", &scope.stamp());
                r.str("nonce", &nonce);
            }))
        })
    });
    async_method(ctx, obj, "EligibleAsync", |ctx, args, done| {
        let stamp = arg_str(ctx, args, 0)?;
        let origin = cx::with_app(|app| {
            let (scope, server) = Scope::current(app).filter(|_| opted_in())?;
            (scope.stamp() == stamp).then(|| (scope, server.clone(), app.deliverer()))
        })
        .flatten();
        if let Some((scope, server, deliver)) = origin {
            tasks::run(move || {
                let capabilities = server
                    .get_timeout("/openapi.json", DEADLINE)
                    .ok()
                    .filter(SessionProjection::supports_external_restore)
                    .map(|doc| {
                        if doc["paths"]["/api/experimental/external-session/list"]["post"]["operationId"]
                            == "experimental.externalSession.list"
                        {
                            "list"
                        } else {
                            "exact"
                        }
                    });
                deliver(Box::new(move |app, _| {
                    done.complete(match capabilities.filter(|_| scope.is_current(app)) {
                        Some(mode) => Data::String(mode.into()),
                        None => Data::Nil,
                    });
                }));
            });
        } else {
            done.complete(Data::Nil);
        }
        Ok(())
    })?;
    async_method(ctx, obj, "OpenAsync", move |ctx, args, done| {
        let stamp = arg_str(ctx, args, 0)?;
        let nonce = arg_str(ctx, args, 1)?;
        let id = arg_str(ctx, args, 2)?;
        let adapter = arg_opt_str(ctx, args, 3)?;
        let external = arg_opt_str(ctx, args, 4)?;
        let vm = ctx.vm_id();
        let origin = cx::with_app(|app| {
            let (scope, server) = Scope::current(app).filter(|_| opted_in())?;
            (local_id(&id) && scope.stamp() == stamp && picker_is_current(app, &nonce))
                .then(|| (scope, server.clone(), app.deliverer()))
        })
        .flatten();
        if let Some((scope, server, deliver)) = origin {
            let adapter = adapter.filter(|adapter| bundled && first_send_allowed(&server, adapter));
            let external = external.filter(|external| {
                !external.trim().is_empty() && external.len() <= 4096 && external != &id
            });
            tasks::run(move || {
                let verified = server.read_session_access(&id).is_ok_and(|json| {
                    SessionReadMarker::confirms_external(
                        &json,
                        &id,
                        &scope.project,
                        &scope.directory,
                    )
                });
                deliver(Box::new(move |app, tx| {
                    let committed = commit(app, tx, &scope, &nonce, &id, verified, bundled);
                    if committed {
                        forget_first_send(app);
                        if let (Some(adapter), Some(external)) = (adapter, external) {
                            qualify_first_send(
                                app,
                                FirstSendBinding {
                                    scope,
                                    local: id,
                                    external,
                                    adapter,
                                    vm,
                                    nonce,
                                    access: FirstSendAccess::Pending,
                                },
                                server,
                            );
                        }
                    }
                    done.complete(Data::Bool(committed));
                }));
            });
        } else {
            done.complete(Data::Bool(false));
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::{
        FirstSendAccess, FirstSendOptIn, FirstSendPolicy, Server, operator_server, valid_identifier,
    };
    use serde_json::json;

    #[test]
    fn positive_capability_requires_exact_safe_policy() {
        let policy = json!({ "id": "codex.text-only", "revision": "a".repeat(64), "disclosure": "Server policy." });
        let signed = json!({ "canSend": true, "policy": policy });
        let parsed = FirstSendPolicy::from_capability(&signed).unwrap();
        assert_eq!(parsed.id, "codex.text-only");
        assert_eq!(parsed.revision, "a".repeat(64));
        assert_eq!(parsed.disclosure, "Server policy.");
        assert!(matches!(
            FirstSendAccess::qualify(&signed, || panic!("positive needs no status")),
            Some(FirstSendAccess::CanSend(_))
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
                FirstSendAccess::qualify(&reply, || panic!("malformed positive isn't a denial"))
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
                FirstSendAccess::qualify(&denied, || Some(receipt)),
                Some(FirstSendAccess::StatusOnly)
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
            assert!(FirstSendAccess::qualify(&denied, || Some(receipt)).is_none());
        }
        assert!(FirstSendAccess::qualify(&denied, || None).is_none());
        for invalid in [
            json!({ "canSend": false, "policy": null }),
            json!({"canSend": "false"}),
            json!({}),
        ] {
            assert!(FirstSendAccess::qualify(&invalid, || panic!("not an exact denial")).is_none());
        }
    }

    #[test]
    fn adapter_id_is_exact_ascii_and_bounded() {
        for id in [
            "codex-acp",
            "fixture-first-send",
            "A1.b_c-2",
            &"z".repeat(256),
        ] {
            assert!(valid_identifier(id, 256));
        }
        for id in [
            "",
            "codex-acp\n",
            " codex-acp",
            "_codex",
            "codex/acp",
            "codéx",
            &"z".repeat(257),
        ] {
            assert!(!valid_identifier(id, 256));
        }
    }

    #[test]
    fn authenticated_operator_requires_tls_or_loopback() {
        for base in [
            "https://server.example",
            "http://127.0.0.1:3131",
            "http://[::1]:3131",
            "http://localhost:3131",
        ] {
            assert!(
                operator_server(&Server::anonymous(base).with_password("synthetic")),
                "{base}"
            );
        }
        for base in [
            "http://server.example",
            "http://localhost.example:3131",
            "http://127.0.0.1@server.example",
            "http://server.example/localhost",
            "http://127.0.0.1\\@server.example",
            "ftp://localhost",
            "//localhost",
        ] {
            assert!(
                !operator_server(&Server::anonymous(base).with_password("synthetic")),
                "{base}"
            );
        }
        assert!(operator_server(&Server::anonymous("http://server.example")));
    }

    #[test]
    fn fixture_and_operator_have_separate_explicit_gates() {
        for flags in [
            (false, true, true, true, true),
            (true, false, false, true, true),
            (true, true, false, false, true),
            (true, true, true, false, false),
        ] {
            assert!(
                !FirstSendOptIn::from_flags(flags.0, flags.1, flags.2, flags.3, flags.4).enabled()
            );
        }
        let operator = FirstSendOptIn::from_flags(true, false, true, false, true);
        let fixture = FirstSendOptIn::from_flags(true, true, false, true, true);
        let base = "http://127.0.0.1:3131";
        let local = Server::anonymous(base);
        assert!(operator.operator && !operator.fixture);
        assert!(operator.allows(
            &Server::anonymous("https://server.example"),
            "codex-acp",
            None
        ));
        assert!(fixture.fixture && !fixture.operator);
        assert!(fixture.allows(&local, "fixture-first-send", Some(base)));
        assert!(!fixture.allows(&local, "codex-acp", Some(base)));
        assert!(!fixture.allows(&local, "fixture-first-send", None));
        assert!(!fixture.allows(&local, "fixture-first-send", Some("http://127.0.0.1:3131/")));
        assert!(!fixture.allows(
            &local.with_password("synthetic"),
            "fixture-first-send",
            Some(base)
        ));
        for base in [
            "http://127.0.0.1:03131",
            "http://127.0.0.1:0",
            "http://localhost:3131",
            "http://[::1]:3131",
            "https://127.0.0.1:3131",
        ] {
            assert!(
                !fixture.allows(&Server::anonymous(base), "fixture-first-send", Some(base)),
                "{base}"
            );
        }
    }
}
