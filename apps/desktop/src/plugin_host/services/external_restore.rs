//! Private, opt-in handoff for the external restore picker. This is not a general Tabs API.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use opencode_kit::client::Server;
use opencode_kit::model::{SessionProjection, SessionReadMarker};
use opencode_kit::servers::ServerKey;
use rune::{Tracked, Tx};

use super::{Data, HostCtx, JsResult, Val, arg_str, async_method, method, record, with_app};
use crate::plugin_host::{cx, requests, tasks};
use crate::session::meta::access;
use crate::{App, Source, servers::runtime};

pub(super) const PLUGIN: &str = "external-restore";
const DIALOG: &str = "picker";
const DEADLINE: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq, Eq)]
struct Scope {
    key: ServerKey,
    directory: String,
    project: String,
    route: u64,
    connection: u64,
    epoch: u64,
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
) -> bool {
    if !verified || !scope.is_current(app) || !picker_is_current(app, nonce) {
        return false;
    }
    if !access::open_confirmed_external(app, &scope.key, id, tx) {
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

pub(super) fn build(ctx: &mut HostCtx<'_>, obj: Val) -> JsResult<()> {
    method(ctx, obj, "Enabled", |_, _| Ok(Val::bool(opted_in())));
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
    async_method(ctx, obj, "OpenAsync", |ctx, args, done| {
        let stamp = arg_str(ctx, args, 0)?;
        let nonce = arg_str(ctx, args, 1)?;
        let id = arg_str(ctx, args, 2)?;
        let origin = cx::with_app(|app| {
            let (scope, server) = Scope::current(app).filter(|_| opted_in())?;
            (local_id(&id) && scope.stamp() == stamp && picker_is_current(app, &nonce))
                .then(|| (scope, server.clone(), app.deliverer()))
        })
        .flatten();
        if let Some((scope, server, deliver)) = origin {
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
                    done.complete(Data::Bool(commit(app, tx, &scope, &nonce, &id, verified)));
                }));
            });
        } else {
            done.complete(Data::Bool(false));
        }
        Ok(())
    })
}
