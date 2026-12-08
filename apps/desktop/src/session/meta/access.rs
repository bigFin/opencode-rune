//! Native composer boundary for existing sessions (stock and external wrappers).

use opencode_kernel::Slot;
use opencode_kit::model::{
    ComposerAccess, SessionAccess, SessionProjection, SessionReadMarker, SessionReadTicket,
};
use opencode_kit::servers::ServerKey;
use rune::{Tracked, Tx};
use std::collections::HashMap;
use std::time::Duration;

use crate::{App, Route, Source, servers::runtime, storage};

type Ticket = SessionReadTicket<ServerKey>;

#[derive(Clone, Debug, PartialEq, Eq)]
struct Target {
    server: ServerKey,
    id: String,
    route: u64,
    connection: u64,
}

#[derive(Default)]
pub(crate) struct Access {
    sequence: u64,
    view: Option<View>,
    projection: Option<(u64, Capabilities)>,
    outbox: HashMap<(ServerKey, String), (u64, Ticket, ComposerAccess)>,
    connection_epochs: HashMap<ServerKey, u64>,
    // Display-only proof for the last bundled picker handoff. Never saved with
    // tabs, and never used to grant composer or first-send access.
    history_unavailable: Option<(ServerKey, String, u64)>,
}

struct View {
    target: Target,
    ticket: Ticket,
    phase: Phase,
}

enum Phase {
    Checking,
    Checked(ComposerAccess),
}

pub(crate) static ACCESS: Slot<Access> = Slot::new();
pub(crate) const READ_ONLY_STATUS_FOCUS: &str = "read-only-session-status";

#[derive(Clone, Copy, Default)]
struct Capabilities {
    projection: SessionProjection,
    external_restore: bool,
}

/// The command consumes the same OpenAPI read as the composer guard. This does not
/// start discovery or infer support from a server version, tab, or adapter name.
pub(crate) fn external_restore_supported(s: &App, connection: u64) -> bool {
    s.kernel.slots.get(&ACCESS).projection
        .is_some_and(|(id, capabilities)| id == connection && capabilities.external_restore)
}

fn target(s: &App) -> Option<Target> {
    let Route::Session { id, server } = &*s.route else {
        return None;
    };
    let Source::Live {
        server: connection, ..
    } = &*s.source
    else {
        return None;
    };
    if runtime::active(s) != server || id.trim().is_empty() {
        return None;
    }
    Some(Target {
        server: server.clone(),
        id: id.clone(),
        route: Tracked::version(&s.route),
        connection: connection.connection_id(),
    })
}

impl Access {
    fn begin(&mut self, target: Target) -> Ticket {
        self.outbox
            .remove(&(target.server.clone(), target.id.clone()));
        self.sequence += 1;
        let ticket = Ticket {
            server: target.server.clone(),
            session_id: target.id.clone(),
            generation: self.sequence,
        };
        self.view = Some(View {
            target,
            ticket: ticket.clone(),
            phase: Phase::Checking,
        });
        ticket
    }

    fn status(&self, target: &Target) -> ComposerAccess {
        match &self.view {
            Some(View {
                target: routed,
                phase: Phase::Checked(access),
                ..
            }) if routed == target => *access,
            _ => ComposerAccess::Checking,
        }
    }

    fn complete(&mut self, target: &Target, ticket: &Ticket, access: ComposerAccess) -> bool {
        if let Some(view) = &mut self.view
            && &view.target == target
            && &view.ticket == ticket
            && matches!(view.phase, Phase::Checking)
        {
            view.phase = Phase::Checked(access);
            return true;
        }
        false
    }
}

fn remembered_key(server: &ServerKey, id: &str) -> String {
    format!(
        "readOnlySession:{}",
        serde_json::json!([server.as_str(), id])
    )
}

fn remember(s: &App, server: &ServerKey, id: &str) {
    if s.live() {
        // One row per exact server/ID, visible from the boot packet and shared by windows.
        storage::set(
            "opencode.settings",
            &remembered_key(server, id),
            "true".into(),
        );
    }
}

pub(crate) fn connection_epoch(s: &App, server: &ServerKey) -> u64 {
    s.kernel.slots.untracked(&ACCESS).connection_epochs.get(server).copied().unwrap_or_default()
}

/// The private restore handoff already checked an exact positive GET in this turn. Enroll it
/// before changing the route, so neither the renderer nor an off-route writer can see an
/// unrestricted target. No draft or delayed navigation can be returned as success.
pub(crate) fn open_confirmed_external(
    s: &mut App, server: &ServerKey, id: &str, bundled: bool, tx: &mut Tx,
) -> bool {
    if !s.live() || id.is_empty() || runtime::active(s) != server || &runtime::current() != server {
        return false;
    }
    remember(s, server, id);
    *s.opening = None;
    s.open_now(id, tx);
    s.open_page(id, tx);
    s.land_place(id, tx);
    s.fetch_info(id);
    let confirmed = matches!(&*s.route, Route::Session { server: routed, id: local } if routed == server && local == id)
        && status(s) == ComposerAccess::ReadOnly;
    // The bundled picker only hands off a binding whose open response
    // explicitly said history is unavailable. A read-only marker alone
    // neither carries that field nor proves how this view was opened.
    if confirmed && let Some(target) = target(s) {
        s.kernel.slots.get_mut(&ACCESS).history_unavailable =
            bundled.then_some((target.server, target.id, target.connection));
    }
    confirmed
}

/// Use the history explanation only on the confirmed wrapper's own empty
/// view, not while another transcript is held or when messages are present.
pub(crate) fn explains_external_history(s: &App) -> bool {
    let Some((server, id, connection)) = &s.kernel.slots.get(&ACCESS).history_unavailable else {
        return false;
    };
    let Source::Live { server: live, .. } = &*s.source else {
        return false;
    };
    runtime::active(s) == server
        && live.connection_id() == *connection
        && matches!(&*s.route, Route::Session { server: routed, id: shown } if routed == server && shown == id)
        && s.painted_session().is_some_and(|(_, count)| count == 0)
}

pub(crate) fn observe(s: &App, info: &opencode_kit::model::SessionInfo) {
    if info.read_marker == SessionReadMarker::ReadOnly {
        remember(s, runtime::active(s), &info.id);
    }
}

fn remembered(server: &ServerKey, id: &str) -> bool {
    storage::text("opencode.settings", &remembered_key(server, id)).is_some()
}

fn cached(s: &App, server: &ServerKey, id: &str) -> SessionReadMarker {
    if remembered(server, id) {
        return SessionReadMarker::ReadOnly;
    }
    if runtime::active(s) != server {
        return SessionReadMarker::Unread;
    }
    s.session(id)
        .map_or(SessionReadMarker::Unread, |info| info.read_marker)
}

pub(crate) fn status(s: &App) -> ComposerAccess {
    if !s.live() || !matches!(&*s.route, Route::Session { .. }) {
        return ComposerAccess::Legacy;
    }
    let Some(target) = target(s) else {
        return ComposerAccess::Checking;
    };
    let access = s.kernel.slots.get(&ACCESS).status(&target);
    if cached(s, &target.server, &target.id) == SessionReadMarker::ReadOnly {
        return ComposerAccess::ReadOnly;
    }
    access
}

/// An action is checked against its own destination, not an unrelated foreground tab.
pub(crate) fn allows_target(s: &App, server: &ServerKey, id: &str) -> bool {
    if !s.live() {
        return true;
    }
    if matches!(&*s.route, Route::Session { server: routed, id: current } if routed == server && current == id)
    {
        return status(s).allows_composer();
    }
    !matches!(
        cached(s, server, id),
        SessionReadMarker::ReadOnly | SessionReadMarker::Unrecognized
    )
}

pub(crate) fn allows_session(s: &App, id: &str) -> bool {
    allows_target(s, runtime::active(s), id)
}

pub(crate) fn allows_start(s: &App, id: &str) -> bool {
    // Rune-generated create IDs are not preexisting session reads. A known wrapper still wins.
    !matches!(
        cached(s, runtime::active(s), id),
        SessionReadMarker::ReadOnly | SessionReadMarker::Unrecognized
    )
}

/// The outbox can load a saved prompt before this window has ever opened its target.
/// Keep it queued until an exact read on its own selected connection qualifies it.
pub(crate) fn outbox_ready(s: &mut App, id: &str) -> bool {
    if !allows_session(s, id) {
        return false;
    }
    if !s.live()
        || matches!(&*s.route, Route::Session { server, id: routed }
        if server == runtime::active(s) && routed == id)
    {
        return true;
    }
    let Source::Live { server, .. } = &*s.source else {
        return false;
    };
    let connection = server.connection_id();
    let key = (runtime::active(s).clone(), id.to_owned());
    let slot = s.kernel.slots.get_mut(&ACCESS);
    if let Some((origin, _, access)) = slot.outbox.get(&key)
        && *origin == connection
    {
        return access.allows_composer();
    }
    slot.sequence += 1;
    let ticket = Ticket {
        server: key.0.clone(),
        session_id: key.1.clone(),
        generation: slot.sequence,
    };
    slot.outbox.insert(
        key.clone(),
        (connection, ticket.clone(), ComposerAccess::Checking),
    );
    let reuse = slot
        .projection
        .filter(|(id, _)| *id == connection)
        .map(|(_, projection)| projection);
    s.job(move |server| {
        let (result, capabilities) = read(server, &ticket, reuse);
        Box::new(move |s, _| {
            if runtime::active(s) != &key.0
                || !matches!(&*s.source, Source::Live { server, .. } if server.connection_id() == connection)
                || s.kernel.slots.untracked(&ACCESS).outbox.get(&key)
                    != Some(&(connection, ticket.clone(), ComposerAccess::Checking))
            {
                return;
            }
            let decision = apply(s, &ticket, result.as_ref(), capabilities.projection);
            let slot = s.kernel.slots.get_mut(&ACCESS);
            slot.outbox.insert(key, (connection, ticket, decision));
            if capabilities.projection != SessionProjection::Unknown {
                slot.projection = Some((connection, capabilities));
            }
            if decision.allows_composer() {
                s.pump_outbox();
            }
        })
    });
    false
}

fn read(
    server: &opencode_kit::client::Server,
    ticket: &Ticket,
    reuse: Option<Capabilities>,
) -> (Option<serde_json::Value>, Capabilities) {
    let result = server.read_session_access(&ticket.session_id).ok();
    let capabilities = reuse.unwrap_or_else(|| {
        server
            .get_timeout("/openapi.json", Duration::from_secs(5))
            .ok()
            .as_ref()
            .map_or_else(Capabilities::default, |doc| Capabilities {
                projection: SessionProjection::from_openapi(doc),
                external_restore: SessionProjection::supports_external_restore(doc),
            })
    });
    (result, capabilities)
}

fn apply(
    s: &App,
    ticket: &Ticket,
    result: Option<&serde_json::Value>,
    projection: SessionProjection,
) -> ComposerAccess {
    let marker = cached(s, &ticket.server, &ticket.session_id);
    let mut read = SessionAccess::begin(
        ticket.clone(),
        projection.policy(marker == SessionReadMarker::ReadOnly),
        marker,
    );
    read.complete_get(ticket, result);
    let access = read.access();
    if access == ComposerAccess::ReadOnly {
        remember(s, &ticket.server, &ticket.session_id);
    }
    access
}

/// A reconnect or dropped stream can point the same server key at a replacement instance.
pub(crate) fn connection_changed(s: &mut App) {
    let server = runtime::active(s).clone();
    let Source::Live {
        server: connection, ..
    } = &*s.source
    else {
        return;
    };
    let connection = connection.connection_id();
    let slot = s.kernel.slots.get_mut(&ACCESS);
    *slot.connection_epochs.entry(server.clone()).or_default() += 1;
    if slot.history_unavailable.as_ref().is_some_and(|(owner, _, _)| owner == &server) {
        slot.history_unavailable = None;
    }
    slot.outbox.retain(|(key, _), _| key != &server);
    if slot.projection.is_some_and(|(id, _)| id == connection) {
        slot.projection = None;
    }
    if slot
        .view
        .as_ref()
        .is_some_and(|view| view.target.server == server)
    {
        slot.view = None;
    }
}

pub(crate) fn retry(s: &mut App, tx: &mut Tx) {
    if let Some(target) = target(s)
        && s.kernel.slots.get(&ACCESS).status(&target) == ComposerAccess::Unverified
    {
        connection_changed(s);
        poll(s, tx);
    }
}

pub(crate) fn poll(s: &mut App, tx: &mut Tx) -> bool {
    let Some(target) = target(s) else {
        return false;
    };
    if (s.persists() && !storage::is_ready())
        || s.queue.starts.has(&target.id)
        || s.kernel
            .slots
            .untracked(&ACCESS)
            .view
            .as_ref()
            .is_some_and(|v| v.target == target)
    {
        return false;
    }
    if s.session(&target.id)
        .is_some_and(|row| row.read_marker == SessionReadMarker::ReadOnly)
    {
        remember(s, &target.server, &target.id);
    }
    let slot = s.kernel.slots.get_mut(&ACCESS);
    let reuse = slot
        .projection
        .filter(|(id, _)| *id == target.connection)
        .map(|(_, capability)| capability);
    let ticket = slot.begin(target.clone());
    s.composer.focused = false;
    tx.instant();
    s.job(move |server| {
        let (result, capabilities) = read(server, &ticket, reuse);
        Box::new(move |s, tx| {
            if self::target(s).as_ref() != Some(&target) {
                return;
            }
            let status = apply(s, &ticket, result.as_ref(), capabilities.projection);
            let slot = s.kernel.slots.get_mut(&ACCESS);
            if !slot.complete(&target, &ticket, status) {
                return;
            }
            if capabilities.projection != SessionProjection::Unknown {
                slot.projection = Some((target.connection, capabilities));
            }
            slot.outbox.insert(
                (target.server, target.id),
                (target.connection, ticket, status),
            );
            if status.allows_composer()
                && s.has_composer()
                && crate::auto_focus_composer(tx)
                && !s.settings_open()
                && !s.dock_shown()
                && tx.focused().is_none()
            {
                s.composer.focused = true;
                tx.focus("prompt", tx.focus_visible());
            }
            if status.allows_composer() {
                s.pump_outbox();
            }
            tx.instant();
        })
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use opencode_kit::client::{Server, Write};
    use opencode_kit::model::SessionInfo;

    fn live() -> (App, std::sync::mpsc::Receiver<Write>) {
        let mut app = App::empty();
        let (tx, rx) = std::sync::mpsc::channel();
        *app.source = Source::Live {
            server: Server::anonymous("http://127.0.0.1:1"),
            requests: None,
            writes: Some(tx),
            allow_send: true,
        };
        *app.route = Route::session(runtime::active(&app).clone(), "ses_current");
        (app, rx)
    }

    fn settle(app: &mut App, answer: ComposerAccess) -> (Target, Ticket) {
        let dest = target(app).unwrap();
        let slot = app.kernel.slots.get_mut(&ACCESS);
        let ticket = slot.begin(dest.clone());
        assert!(slot.complete(&dest, &ticket, answer));
        (dest, ticket)
    }

    #[test]
    fn direct_and_reopened_route_is_protected_before_poll() {
        let (mut app, _) = live();
        assert!(!app.has_composer());
        let (old, ticket) = settle(&mut app, ComposerAccess::Writable);
        assert!(app.has_composer());
        *app.route = Route::Home;
        crate::restore::RestoreHost::set_route(
            &mut app,
            crate::restore::RestoreRoute::Session {
                server: old.server.clone(),
                id: old.id.clone(),
            },
        );
        assert_ne!(target(&app), Some(old.clone()));
        assert!(!app.has_composer());
        let new = target(&app).unwrap();
        let slot = app.kernel.slots.get_mut(&ACCESS);
        slot.begin(new.clone());
        assert!(!slot.complete(&old, &ticket, ComposerAccess::Writable));
        assert_eq!(slot.status(&new), ComposerAccess::Checking);
    }

    #[test]
    fn same_id_on_another_server_and_connection_replacement_do_not_reuse_access() {
        let (mut app, _) = live();
        let (old, _) = settle(&mut app, ComposerAccess::Writable);
        *app.route = Route::session(ServerKey::new("second"), &old.id);
        assert!(!app.has_composer());
        *app.route = Route::session(old.server, &old.id);
        let (prior, _) = settle(&mut app, ComposerAccess::Writable);
        if let Source::Live { server, .. } = &mut *app.source {
            *server = server.clone().with_password("test-only");
        }
        assert_ne!(target(&app).unwrap().connection, prior.connection);
        assert!(!app.has_composer());
        settle(&mut app, ComposerAccess::Writable);
        connection_changed(&mut app);
        assert!(!app.has_composer());
    }

    #[test]
    fn protected_target_rejects_send_steer_and_edit_without_blocking_unrelated_writer() {
        let (mut app, writes) = live();
        let id = "ses_current";
        for access in [
            ComposerAccess::Checking,
            ComposerAccess::ReadOnly,
            ComposerAccess::Unverified,
        ] {
            settle(&mut app, access);
            app.composer.text = "leave the draft alone".into();
            app.submit_mode(crate::send::SubmitMode::Alternate, &mut Tx::default());
            assert_eq!(app.composer.text, "leave the draft alone");
            assert!(
                app.write_quiet(Write::Prompt {
                    session: id.into(),
                    text: "blocked".into()
                })
                .is_err()
            );
            assert!(
                app.write_quiet(Write::Deliver {
                    session: id.into(),
                    item: "msg_test".into(),
                    delivery: opencode_kit::model::Delivery::Steer,
                })
                .is_err()
            );
            assert!(!app.edit_queued(id, "msg_test"));
            assert!(!crate::quote::QuoteHost::can_send_comment(&app));
            assert!(crate::quote::QuoteHost::quote_session(&app).is_none());
            assert!(!crate::type_to_compose::can_paste_in(
                &app,
                &Some(id.into()),
                false
            ));
            app.attach_path(&std::env::current_dir().unwrap().join("Cargo.toml"));
            assert!(!app.composer_ext.attach.any());
            assert!(writes.try_recv().is_err());
        }
        assert!(
            app.write_quiet(Write::Prompt {
                session: "ses_other".into(),
                text: "ordinary".into()
            })
            .unwrap_or(false)
        );
        assert!(
            matches!(writes.try_recv(), Ok(Write::Prompt { session, .. }) if session == "ses_other")
        );
        settle(&mut app, ComposerAccess::Writable);
        assert!(
            app.write_quiet(Write::Prompt {
                session: id.into(),
                text: "ordinary".into()
            })
            .unwrap_or(false)
        );
        assert!(matches!(writes.try_recv(), Ok(Write::Prompt { session, .. }) if session == id));
    }

    #[test]
    fn remembered_target_and_cached_positive_deny_writes_without_affecting_same_id_elsewhere() {
        let (mut app, _) = live();
        let server = runtime::active(&app).clone();
        remember(&app, &server, "ses_adopted_fixture");
        assert!(!allows_target(&app, &server, "ses_adopted_fixture"));
        assert!(allows_target(
            &app,
            &ServerKey::new("second"),
            "ses_adopted_fixture"
        ));
        assert!(!allows_start(&app, "ses_adopted_fixture"));
        app.sessions.push(SessionInfo {
            id: "ses_current".into(),
            read_marker: SessionReadMarker::ReadOnly,
            ..Default::default()
        });
        settle(&mut app, ComposerAccess::Writable);
        assert!(!app.has_composer());
    }

    fn body(id: &str) -> serde_json::Value {
        serde_json::json!({ "data": {
            "id": id, "projectID": "project-fixture", "location": { "directory": "/fixture" },
            "cost": 0, "time": { "created": 100, "updated": 100 },
            "tokens": { "input": 0, "output": 0, "reasoning": 0, "cache": { "read": 0, "write": 0 } }
        }})
    }

    #[test]
    fn delayed_authoritative_get_keeps_the_direct_route_protected() {
        use std::io::{BufRead, BufReader, Write as _};
        use std::net::TcpListener;
        use std::sync::{Arc, mpsc};

        let (mut app, writes) = live();
        let session = "ses_wire_fixture";
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (requested, get) = mpsc::channel();
        let (release, waiting) = mpsc::channel();
        let limit = Duration::from_secs(3);
        let server = std::thread::spawn(move || {
            for (path, code, json) in [
                (format!("/api/session/{session}"), "200 OK", {
                    let mut json = body(session);
                    json["data"]["experimental"] = serde_json::json!({ "readOnly": true });
                    json.to_string()
                }),
                ("/openapi.json".into(), "404 Not Found", "{}".into()),
            ] {
                let (mut tcp, _) = listener.accept().unwrap();
                tcp.set_read_timeout(Some(limit)).unwrap();
                let mut reader = BufReader::new(&tcp);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert_eq!(line.trim_end(), format!("GET {path} HTTP/1.1"));
                loop {
                    line.clear();
                    assert_ne!(reader.read_line(&mut line).unwrap(), 0);
                    if line == "\r\n" {
                        break;
                    }
                }
                if path.starts_with("/api/session/") {
                    requested.send(()).unwrap();
                    waiting.recv_timeout(limit).unwrap();
                }
                write!(tcp, "HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}", json.len()).unwrap();
            }
        });
        let Source::Live {
            server: selected, ..
        } = &mut *app.source
        else {
            unreachable!()
        };
        *selected = Server::anonymous(&url);
        *app.route = Route::session(runtime::active(&app).clone(), session);
        let (wake, reply) = mpsc::channel();
        *app.waker = Some(Arc::new(move || {
            wake.send(()).ok();
        }));
        let mut tx = Tx::default();
        assert_eq!(status(&app), ComposerAccess::Checking);
        assert!(poll(&mut app, &mut tx));
        get.recv_timeout(limit).unwrap();
        assert_eq!(status(&app), ComposerAccess::Checking);
        assert!(!app.has_composer());
        release.send(()).unwrap();
        reply.recv_timeout(limit).unwrap();
        assert!(app.poll_server_jobs(&mut tx));
        server.join().unwrap();
        assert_eq!(status(&app), ComposerAccess::ReadOnly);
        assert!(!app.has_composer());
        assert!(writes.try_recv().is_err());
    }

    #[test]
    fn adopted_omission_never_unlocks_and_ordinary_retry_can_recover() {
        let (mut app, _) = live();
        *app.route = Route::session(runtime::active(&app).clone(), "ses_adopted_retry");
        let target = target(&app).unwrap();
        let initial = app.kernel.slots.get_mut(&ACCESS).begin(target.clone());
        assert_eq!(
            apply(&app, &initial, None, SessionProjection::Stock),
            ComposerAccess::Unverified
        );
        settle(&mut app, ComposerAccess::Unverified);
        let retry = app.kernel.slots.get_mut(&ACCESS).begin(target.clone());
        let ordinary = body(&target.id);
        assert_eq!(
            apply(&app, &retry, Some(&ordinary), SessionProjection::Stock),
            ComposerAccess::Writable
        );
        assert!(!app.kernel.slots.get_mut(&ACCESS).complete(
            &target,
            &initial,
            ComposerAccess::Writable
        ));
        let mut adopted = ordinary.clone();
        adopted["data"]["experimental"] = serde_json::json!({ "readOnly": true });
        assert_eq!(
            apply(&app, &retry, Some(&adopted), SessionProjection::Unknown),
            ComposerAccess::ReadOnly
        );
        assert_eq!(
            apply(&app, &retry, Some(&ordinary), SessionProjection::Unknown),
            ComposerAccess::Unverified
        );
        assert_eq!(
            apply(&app, &retry, Some(&ordinary), SessionProjection::Stock),
            ComposerAccess::Unverified
        );
    }

    #[test]
    fn outbox_pumps_only_the_authorized_background_destination() {
        use crate::send_failed::{Sent, enqueue_prompt};
        use opencode_kit::client::Prompt;
        use opencode_ui::prompt_history::Entry;

        let (mut app, writes) = live();
        settle(&mut app, ComposerAccess::ReadOnly);
        let protected = "ses_adopted_outbox";
        let ordinary = "ses_ordinary_outbox";
        let server = runtime::active(&app).clone();
        // First queue both while disconnected from the writer, as a restored outbox would.
        let Source::Live {
            server: connection,
            writes: writer,
            ..
        } = &mut *app.source
        else {
            unreachable!()
        };
        let connection = connection.connection_id();
        let writer = writer.take();
        for (id, message) in [(protected, "msg_protected"), (ordinary, "msg_ordinary")] {
            let prompt = Prompt {
                id: Some(message.into()),
                ..Default::default()
            };
            let sent = Sent::new(
                id,
                message,
                Entry::of(&rune::TextEdit::new("")),
                vec![],
                vec![],
                false,
            )
            .with_prompt(&prompt);
            assert!(enqueue_prompt(
                &mut app,
                sent,
                Write::Send {
                    session: id.into(),
                    prompt
                }
            ));
        }
        remember(&app, &server, protected);
        let ticket = Ticket {
            server: server.clone(),
            session_id: ordinary.into(),
            generation: 1,
        };
        app.kernel.slots.get_mut(&ACCESS).outbox.insert(
            (server, ordinary.into()),
            (connection, ticket, ComposerAccess::Writable),
        );
        let Source::Live {
            writes: active_writer,
            ..
        } = &mut *app.source
        else {
            unreachable!()
        };
        *active_writer = writer;
        assert!(app.pump_outbox());
        assert!(
            matches!(writes.try_recv(), Ok(Write::Send { session, .. }) if session == ordinary)
        );
        assert!(writes.try_recv().is_err());
    }
}
