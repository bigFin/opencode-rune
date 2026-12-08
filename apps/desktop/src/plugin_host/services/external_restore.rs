//! Private, opt-in handoff for the external restore picker. This is not a general Tabs API.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use opencode_kernel::Slot;
use opencode_kit::client::Server;
use opencode_kit::model::{ComposerAccess, SessionProjection, SessionReadMarker};
use opencode_kit::servers::ServerKey;
use rune::{Tracked, Tx};

use super::{
    Data, HostCtx, JsResult, Val, arg_opt_str, arg_str, async_method, method, record, with_app,
};
use crate::plugin_host::{cx, requests, tasks};
use crate::session::meta::access;
use crate::{App, Source, servers::runtime};

pub(super) const PLUGIN: &str = "external-restore";
const DIALOG: &str = "picker";
const DEADLINE: Duration = Duration::from_secs(5);
const FIRST_SEND_ADAPTER: &str = "fixture-first-send";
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
    vm: u64,
    nonce: String,
    policy: Option<FirstSendPolicy>,
}

#[derive(Clone)]
struct FirstSendPolicy {
    id: String,
    revision: String,
    disclosure: String,
}

impl FirstSendPolicy {
    fn from_capability(value: &serde_json::Value) -> Option<Self> {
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
        if id.len() > 64
            || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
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
        Some(Self { id: id.into(), revision: revision.into(), disclosure: disclosure.into() })
    }
}

/// The proof belongs to one actual navigation, not to a `Tracked` write. A
/// mechanical reopen of the same visible route may rewrite that cell.
pub(crate) fn forget_first_send(app: &mut App) {
    if fixture_enabled() && app.kernel.slots.untracked(&FIRST_SEND).is_some() {
        *app.kernel.slots.get_mut(&FIRST_SEND) = None;
    }
}

fn fixture_enabled() -> bool {
    opted_in() && crate::harness_writes() && crate::flag("--external-first-send-fixture")
}

fn fixture_server(server: &Server) -> bool {
    let Some(raw) = server.base.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    raw.parse::<u16>()
        .is_ok_and(|port| port > 0 && raw == port.to_string())
        && crate::arg("--server").as_deref() == Some(server.base.as_str())
        && server.auth_header().is_none()
}

impl FirstSendBinding {
    fn is_current(&self, app: &App) -> bool {
        let Source::Live { server, .. } = &*app.source else {
            return false;
        };
        let scope = &self.scope;
        fixture_enabled()
            && fixture_server(server)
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

fn first_send_contract(doc: &serde_json::Value) -> bool {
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

fn qualify_first_send(
    app: &mut App,
    scope: Scope,
    local: String,
    external: String,
    server: Server,
    vm: u64,
    nonce: String,
) {
    let binding = FirstSendBinding {
        scope,
        local,
        external,
        vm,
        nonce,
        policy: None,
    };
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
        let path = format!(
            "{FIRST_SEND_ROOT}capability?directory={}",
            super::js::encode_uri(&binding.scope.directory)
        );
        let body = serde_json::json!({
            "sessionID": binding.local, "adapterID": FIRST_SEND_ADAPTER, "externalSessionID": binding.external
        });
        let policy = server
            .plugin_request("POST", &path, Some(body), None, &[], Some(DEADLINE))
            .ok()
            .and_then(|(status, json, _)| match (status, json) {
                (200, Some(value)) => FirstSendPolicy::from_capability(&value),
                _ => None,
            });
        deliver(Box::new(move |app, tx| {
            let Some(policy) = policy else { return };
            if binding.is_current(app)
                && app
                    .kernel
                    .slots
                    .untracked(&FIRST_SEND)
                    .as_ref()
                    .is_some_and(|slot| slot.nonce == binding.nonce)
            {
                if let Some(slot) = app.kernel.slots.get_mut(&FIRST_SEND) {
                    slot.policy = Some(policy);
                }
                tx.instant();
                eprintln!("first-send fixture: exact binding ready");
            }
        }));
    });
}

fn first_send_binding(app: &App) -> Option<&FirstSendBinding> {
    if !fixture_enabled() {
        return None;
    }
    app.kernel
        .slots
        .get(&FIRST_SEND)
        .as_ref()
        .filter(|binding| binding.policy.is_some() && binding.is_current(app))
}

pub(crate) fn offers_first_send(app: &App) -> bool {
    first_send_binding(app).is_some()
}

pub(crate) fn open_first_send(app: &mut App, tx: &mut Tx) {
    if offers_first_send(app)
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
    method(ctx, obj, "FirstSendFixtureEnabled", move |_, _| {
        Ok(Val::bool(bundled && fixture_enabled()))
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
            let Some(policy) = &binding.policy else { return Ok(Val::NULL) };
            Ok(record(ctx, 10, |r| {
                r.str("server", &super::session::server_id(&binding.scope.key));
                r.str("directory", &binding.scope.directory);
                r.str("projectId", &binding.scope.project);
                r.str("sessionId", &binding.local);
                r.str("adapterId", FIRST_SEND_ADAPTER);
                r.str("externalId", &binding.external);
                r.str("stamp", &binding.nonce);
                r.str("policyId", &policy.id);
                r.str("policyRevision", &policy.revision);
                r.str("policyDisclosure", &policy.disclosure);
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
            let external = external.filter(|external| {
                bundled
                    && fixture_enabled()
                    && fixture_server(&server)
                    && adapter.as_deref() == Some(FIRST_SEND_ADAPTER)
                    && !external.trim().is_empty()
                    && external.len() <= 4096
                    && external != &id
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
                        if let Some(external) = external {
                            qualify_first_send(app, scope, id, external, server, vm, nonce);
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
