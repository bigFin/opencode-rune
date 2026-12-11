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

mod send;
use send::{FirstSendAccess, FirstSendProtocol, send_approvals_contract};

pub(super) const PLUGIN: &str = "external-restore";
const DIALOG: &str = "picker";
const DEADLINE: Duration = Duration::from_secs(5);
const FIXTURE_ADAPTER: &str = "fixture-first-send";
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

fn qualify_first_send(app: &mut App, binding: FirstSendBinding, server: Server) {
    if !binding.is_current(app) {
        return;
    }
    *app.kernel.slots.get_mut(&FIRST_SEND) = Some(binding.clone());
    let deliver = app.deliverer();
    let operator = FirstSendOptIn::current().operator;
    tasks::run(move || {
        let Ok(doc) = server.get_timeout("/openapi.json", DEADLINE) else {
            return;
        };
        let Some(protocol) = FirstSendProtocol::negotiate(&doc) else {
            return;
        };
        // The fixture opt-in alone never grants interactive operator approvals.
        let approvals = operator && send_approvals_contract(&doc);
        let no_store = [("Cache-Control".into(), "no-store".into())];
        let headers = if protocol == FirstSendProtocol::V2 {
            &no_store[..]
        } else {
            &[]
        };
        let directory = super::js::encode_uri(&binding.scope.directory);
        let read = |operation| {
            let path = format!("{}{operation}?directory={directory}", protocol.root());
            let body = serde_json::json!({
                "sessionID": &binding.local, "adapterID": &binding.adapter, "externalSessionID": &binding.external
            });
            let (status, json, _) = server
                .plugin_request("POST", &path, Some(body), None, headers, Some(DEADLINE))
                .ok()?;
            (status == 200).then_some(json).flatten()
        };
        let Some(access) = read("capability").and_then(|capability| {
            FirstSendAccess::qualify(protocol, &capability, approvals, || read("status"))
        }) else {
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
    Some(
        match (binding.access.protocol()?, binding.access.can_send()) {
            (FirstSendProtocol::V1, true) => "Review first external message",
            (FirstSendProtocol::V1, false) => "View first-send status",
            (FirstSendProtocol::V2, true) => "Review external message",
            (FirstSendProtocol::V2, false) => "View external send status",
        },
    )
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
            let Some(protocol) = binding.access.protocol() else {
                return Ok(Val::NULL);
            };
            let fields = match &binding.access {
                FirstSendAccess::CanSend(_, Some(turn)) => {
                    14 + usize::from(turn.approval_mode.is_some())
                }
                FirstSendAccess::CanSend(_, None) => 13,
                _ => 10,
            };
            Ok(record(ctx, fields, |r| {
                r.str("server", &super::session::server_id(&binding.scope.key));
                r.str("directory", &binding.scope.directory);
                r.str("projectId", &binding.scope.project);
                r.str("sessionId", &binding.local);
                r.str("adapterId", &binding.adapter);
                r.str("externalId", &binding.external);
                r.str("stamp", &binding.nonce);
                r.bool("canSend", binding.access.can_send());
                r.num("protocolVersion", protocol as u8 as f64);
                if let FirstSendAccess::CanSend(policy, turn) = &binding.access {
                    r.str("policyId", &policy.id);
                    r.str("policyRevision", &policy.revision);
                    r.str("policyDisclosure", &policy.disclosure);
                    if let Some(turn) = turn {
                        r.num("nextTurn", turn.number as f64);
                        if let Some(mode) = turn.approval_mode {
                            r.str("approvalMode", mode.as_str());
                        }
                    }
                }
                r.bool("multiTurn", matches!(&binding.access, FirstSendAccess::CanSend(_, Some(turn)) if turn.multi_turn));
            }))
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
        FirstSendAccess, FirstSendOptIn, FirstSendProtocol, Server, Value, operator_server,
        send::send_v2_contract, valid_identifier,
    };
    use serde_json::json;

    pub(super) fn restore_doc() -> Value {
        json!({
            "openapi": "3.1.0", "info": { "title": "OpenCode", "version": "fixture" },
            "paths": {
                "/api/session/{sessionID}": { "get": { "operationId": "session.get", "responses": {
                    "200": { "content": { "application/json": { "schema": { "type": "object", "required": ["data"],
                        "properties": { "data": { "$ref": "#/components/schemas/Session.ReadInfo" } }
                    } } } }
                } } },
                "/api/experimental/external-session": { "get": { "operationId": "experimental.externalSession.catalog" } },
                "/api/experimental/external-session/open": { "post": { "operationId": "experimental.externalSession.open" } }
            },
            "components": { "schemas": { "Session.ReadInfo": { "properties": { "experimental": {
                "required": ["readOnly"], "properties": { "readOnly": { "enum": [true] } }
            } } } } }
        })
    }

    #[test]
    fn v2_requires_all_four_post_operations_and_restore_then_wins_over_v1() {
        use FirstSendProtocol::{V1, V2};
        let mut doc = restore_doc();
        let operations = [
            ("capability", "Capability"),
            ("review", "Review"),
            ("confirm", "Confirm"),
            ("status", "Status"),
        ];
        for (segment, suffix) in operations {
            doc["paths"][format!("{}{segment}", V1.root())] = json!({ "post": { "operationId": format!("experimental.externalSession.firstSend{suffix}") } });
        }
        assert_eq!(FirstSendProtocol::negotiate(&doc), Some(V1));
        assert!(!send_v2_contract(&doc));
        for (segment, suffix) in operations {
            doc["paths"][format!("{}{segment}", V2.root())] = json!({ "post": { "operationId": format!("experimental.externalSession.send{suffix}") } });
        }
        assert!(send_v2_contract(&doc));
        assert_eq!(FirstSendProtocol::negotiate(&doc), Some(V2));
        for (segment, _) in operations {
            let mut broken = doc.clone();
            broken["paths"][format!("{}{segment}", V2.root())] =
                json!({ "post": { "operationId": "wrong" } });
            assert!(!send_v2_contract(&broken));
            assert_eq!(FirstSendProtocol::negotiate(&broken), Some(V1));
        }
        for (segment, _) in operations {
            doc["paths"]
                .as_object_mut()
                .unwrap()
                .remove(&format!("{}{segment}", V1.root()));
        }
        assert_eq!(FirstSendProtocol::negotiate(&doc), Some(V2));
        doc["paths"]["/api/experimental/external-session/open"] = Value::Null;
        assert!(!send_v2_contract(&doc));
        assert_eq!(FirstSendProtocol::negotiate(&doc), None);
    }

    #[test]
    fn v2_qualifies_only_exact_positive_capabilities() {
        use FirstSendProtocol::V2;
        let cap = json!({ "canSend": true, "nextTurn": 2, "multiTurn": true,
            "policy": { "id": "codex.text-only", "revision": "a".repeat(64), "disclosure": "Server policy." } });
        let access =
            FirstSendAccess::qualify(V2, &cap, false, || panic!("positive needs no status"))
                .unwrap();
        assert!(access.can_send());
        assert_eq!(access.protocol(), Some(V2));
        let FirstSendAccess::CanSend(policy, Some(turn)) = access else {
            panic!("expected v2 grant")
        };
        assert_eq!(turn.number, 2);
        assert!(turn.multi_turn);
        assert!(turn.approval_mode.is_none());
        assert_eq!(policy.id, "codex.text-only");
        for (key, value) in [
            ("nextTurn", json!(0)),
            ("nextTurn", json!(1.5)),
            ("nextTurn", json!(9_007_199_254_740_992_u64)),
            ("multiTurn", json!(1)),
            ("policy", json!({})),
            ("unexpected", json!(true)),
        ] {
            let mut invalid = cap.clone();
            invalid[key] = value;
            assert!(
                FirstSendAccess::qualify(V2, &invalid, false, || panic!(
                    "invalid positive isn't denial"
                ))
                .is_none()
            );
        }
    }

    #[test]
    fn v2_denial_qualifies_status_only_with_an_inspectable_receipt() {
        use FirstSendProtocol::V2;
        let denied = json!({ "canSend": false });
        for receipt in [
            json!({ "status": "unknown", "turn": 1 }),
            json!({ "status": "reserved", "turn": 1, "attemptID": "a" }),
            json!({ "status": "acknowledged", "turn": 2, "stopReason": "end_turn", "multiTurn": false }),
            json!({ "status": "prior-attempt", "outcome": "unknown", "turn": 1 }),
            json!({ "status": "not-attempted", "turn": 2, "priorTurn": 1, "priorStopReason": "end_turn", "priorAttemptID": "a" }),
        ] {
            assert!(matches!(
                FirstSendAccess::qualify(V2, &denied, false, || Some(receipt)),
                Some(FirstSendAccess::StatusOnly(V2))
            ));
        }
        for receipt in [
            json!({ "status": "not-started" }),
            json!({ "status": "not-attempted", "turn": 2 }),
            json!({ "status": "not-attempted", "turn": 2, "priorTurn": 0 }),
            json!({ "status": "reserved", "turn": 1 }),
            json!({ "status": "unknown", "turn": 2, "attemptID": null }),
            json!({ "status": "acknowledged", "turn": 2, "stopReason": "end_turn", "multiTurn": true, "replyText": "no" }),
        ] {
            assert!(FirstSendAccess::qualify(V2, &denied, false, || Some(receipt)).is_none());
        }
        assert!(FirstSendAccess::qualify(V2, &denied, false, || None).is_none());
        assert!(
            FirstSendAccess::qualify(
                V2,
                &json!({ "canSend": false, "extra": true }),
                false,
                || panic!("not exact denial")
            )
            .is_none()
        );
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
