//! Native All-sessions (`Route::Home`) external ACP sessions state and background fetch worker.
//!
//! When the user enables the "External sessions" filter in All sessions, this module discovers
//! enabled ACP harnesses (`GET /api/experimental/acp/backends`), loads their saved sessions for
//! the selected project (or across recent projects when viewing All projects), and lazily opens
//! or reuses an OpenCode wrapper session (`POST .../sessions/open`) on click — with zero modals
//! or popups.

use std::collections::{HashMap, HashSet};

use opencode_kit::client::{AcpBackend, AcpEndpoint, AcpExternalSession};
use opencode_kit::servers::ServerKey;
use rune::{TextEdit, Tx};

use crate::{App, Route, Source};

pub(crate) static EXTERNAL_SESSIONS: opencode_kernel::Slot<ExternalSessions> = opencode_kernel::Slot::new();

const MAX_ALL_PROJECT_DIRS: usize = 8;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum LoadPhase {
    #[default]
    Idle,
    Loading,
    Ready,
    Unsupported,
    Error(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ExternalEntry {
    pub backend_id: String,
    pub backend_name: String,
    pub directory: String,
    pub session: AcpExternalSession,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct MoreTarget {
    pub backend_id: String,
    pub backend_name: String,
    pub directory: String,
    pub cursor: String,
}

#[derive(Default)]
pub(crate) struct ExternalSessions {
    pub version: u64,
    pub enabled: bool,
    pub backend_filter: Option<String>,
    pub scope_key: String,
    pub seq: u64,
    pub phase: LoadPhase,
    pub loading_more: bool,
    pub backends: Vec<AcpBackend>,
    pub entries: Vec<ExternalEntry>,
    pub unlistable_backends: Vec<AcpBackend>,
    pub more_targets: Vec<MoreTarget>,
    pub seen_cursors: HashSet<(String, String, String)>,
    pub attach_open: bool,
    pub attach_backend: Option<String>,
    pub attach_input: TextEdit,
    pub opening_key: Option<String>,
    pub open_error: Option<String>,
    pub partial_error: Option<String>,
}

impl ExternalSessions {
    fn touch(&mut self) {
        self.version = self.version.wrapping_add(1);
    }

    pub fn filtered_entries<'a>(&'a self, query: &str) -> Vec<&'a ExternalEntry> {
        let q = query.trim().to_lowercase();
        let mut out: Vec<&ExternalEntry> = self
            .entries
            .iter()
            .filter(|entry| {
                if let Some(ref b) = self.backend_filter
                    && entry.backend_id != *b
                {
                    return false;
                }
                q.is_empty() || matches_query(entry, &q)
            })
            .collect();
        // Newest first, preserving stable tie-breaking by title/session ID.
        out.sort_by(|a, b| {
            b.session
                .updated_ms
                .unwrap_or(i64::MIN)
                .cmp(&a.session.updated_ms.unwrap_or(i64::MIN))
                .then_with(|| a.backend_name.cmp(&b.backend_name))
                .then_with(|| a.session.session_id.cmp(&b.session.session_id))
        });
        out
    }

    pub fn has_more_for_filter(&self) -> bool {
        self.more_targets.iter().any(|t| match &self.backend_filter {
            Some(b) => t.backend_id == *b,
            None => true,
        })
    }
}

pub(crate) fn version(s: &App) -> u64 {
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    ext.version
}

pub(crate) use opencode_kit::client::acp::short_tail;

pub(crate) fn disambiguated_titles<'a>(entries: &[&'a ExternalEntry]) -> HashMap<(&'a str, &'a str), String> {
    let items: Vec<(&'a str, &'a AcpExternalSession)> =
        entries.iter().map(|entry| (entry.backend_id.as_str(), &entry.session)).collect();
    opencode_kit::client::acp::disambiguated_titles(&items)
}

pub(crate) fn matches_query(entry: &ExternalEntry, query_lower: &str) -> bool {
    opencode_kit::client::acp::matches_external_query(
        &entry.backend_id,
        &entry.backend_name,
        &entry.directory,
        &entry.session,
        query_lower,
    )
}

pub(crate) fn merge_entries(existing: &mut Vec<ExternalEntry>, incoming: Vec<ExternalEntry>) {
    let mut seen: HashSet<(String, String)> = existing
        .iter()
        .map(|e| (e.backend_id.clone(), e.session.session_id.clone()))
        .collect();
    for item in incoming {
        let key = (item.backend_id.clone(), item.session.session_id.clone());
        if seen.insert(key) {
            existing.push(item);
        }
    }
}

fn push_dir(dirs: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    let dir = raw.trim();
    if !dir.is_empty() && dirs.len() < MAX_ALL_PROJECT_DIRS && seen.insert(dir.to_owned()) {
        dirs.push(dir.to_owned());
    }
}

fn target_directories(s: &App) -> Vec<String> {
    if let Some(proj) = s.home_selected() {
        let dir = proj.directory.trim();
        if !dir.is_empty() {
            return vec![dir.to_owned()];
        }
    }
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    for proj in s.used_projects() {
        push_dir(&mut dirs, &mut seen, &proj.directory);
    }
    if dirs.is_empty() {
        for proj in &s.projects {
            push_dir(&mut dirs, &mut seen, &proj.directory);
        }
    }
    if dirs.is_empty() {
        for tab in &s.tabs {
            push_dir(&mut dirs, &mut seen, &tab.directory);
        }
    }
    if dirs.is_empty() {
        let default_dir = (*s.default_dir).trim().to_owned();
        if !default_dir.is_empty() {
            push_dir(&mut dirs, &mut seen, &default_dir);
        }
    }
    dirs
}

fn current_scope_key(s: &App) -> (ServerKey, Vec<String>, String) {
    let server_key = crate::projects::home::server(s);
    let dirs = target_directories(s);
    let selected = s.home_selected().map_or("", |p| p.directory.as_str());
    let key = format!("{}\0{}\0{}", server_key.as_str(), selected, dirs.join("\x1f"));
    (server_key, dirs, key)
}

impl App {
    pub(crate) fn poll_external_sessions(&mut self, tx: &mut Tx) -> bool {
        if *self.route != Route::Home || self.settings_open() {
            return false;
        }
        let enabled = self.kernel.slots.untracked(&EXTERNAL_SESSIONS).enabled;
        if !enabled {
            return false;
        }
        let live = matches!(*self.source, Source::Live { .. });
        if !live {
            return false;
        }
        let (_, _, scope_key) = current_scope_key(self);
        let unchanged = self.kernel.slots.untracked(&EXTERNAL_SESSIONS).scope_key == scope_key;
        if unchanged {
            return false;
        }
        self.reload_external_sessions(tx);
        true
    }

    pub(crate) fn toggle_external_sessions(&mut self, tx: &mut Tx) {
        let now_enabled = {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.enabled = !ext.enabled;
            ext.open_error = None;
            if !ext.enabled {
                ext.seq = ext.seq.wrapping_add(1);
                ext.phase = LoadPhase::Idle;
                ext.loading_more = false;
                ext.opening_key = None;
                ext.attach_open = false;
                ext.scope_key.clear();
            }
            ext.touch();
            ext.enabled
        };
        tx.instant();
        if now_enabled {
            self.reload_external_sessions(tx);
        }
    }

    pub(crate) fn set_external_backend_filter(&mut self, backend_id: Option<String>, tx: &mut Tx) {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        if ext.backend_filter != backend_id {
            ext.backend_filter = backend_id;
            ext.touch();
            tx.instant();
        }
    }

    pub(crate) fn toggle_external_attach(&mut self, tx: &mut Tx) {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        ext.attach_open = !ext.attach_open;
        ext.open_error = None;
        if ext.attach_open && ext.attach_backend.is_none() {
            ext.attach_backend = ext
                .unlistable_backends
                .first()
                .or_else(|| ext.backends.first())
                .map(|b| b.id.clone());
        }
        ext.touch();
        tx.instant();
        if ext.attach_open {
            tx.focus("home-external-attach-input", false);
        }
    }

    pub(crate) fn set_external_attach_backend(&mut self, backend_id: String, tx: &mut Tx) {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        if ext.attach_backend.as_deref() != Some(backend_id.as_str()) {
            ext.attach_backend = Some(backend_id);
            ext.open_error = None;
            ext.touch();
            tx.instant();
        }
    }

    pub(crate) fn reload_external_sessions(&mut self, tx: &mut Tx) {
        let (server_key, dirs, scope_key) = current_scope_key(self);
        let seq = {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.seq = ext.seq.wrapping_add(1);
            ext.scope_key = scope_key;
            ext.loading_more = false;
            ext.more_targets.clear();
            ext.seen_cursors.clear();
            ext.open_error = None;
            ext.partial_error = None;
            if dirs.is_empty() {
                ext.phase = LoadPhase::Ready;
                ext.backends.clear();
                ext.entries.clear();
                ext.unlistable_backends.clear();
                ext.touch();
                tx.instant();
                return;
            }
            if !matches!(*self.source, Source::Live { .. }) {
                ext.phase = LoadPhase::Error("Connect to an OpenCode server to load external sessions.".to_owned());
                ext.touch();
                tx.instant();
                return;
            }
            ext.phase = LoadPhase::Loading;
            ext.touch();
            ext.seq
        };
        tx.instant();

        self.job(move |server| {
            let first_dir = dirs.first().map(String::as_str);
            let backends_res = server.list_acp_backends(first_dir);
            match backends_res {
                Err(err) => {
                    let msg = err.to_string();
                    Box::new(move |s: &mut App, tx: &mut Tx| {
                        let same_server = crate::projects::home::server(s) == server_key;
                        let ext = s.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                        if ext.seq != seq || !same_server {
                            return;
                        }
                        ext.phase = LoadPhase::Error(msg);
                        ext.backends.clear();
                        ext.entries.clear();
                        ext.unlistable_backends.clear();
                        ext.touch();
                        tx.instant();
                    })
                }
                Ok(AcpEndpoint::Unsupported) => Box::new(move |s: &mut App, tx: &mut Tx| {
                    let same_server = crate::projects::home::server(s) == server_key;
                    let ext = s.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                    if ext.seq != seq || !same_server {
                        return;
                    }
                    ext.phase = LoadPhase::Unsupported;
                    ext.backends.clear();
                    ext.entries.clear();
                    ext.unlistable_backends.clear();
                    ext.touch();
                    tx.instant();
                }),
                Ok(AcpEndpoint::Supported(backends)) => {
                    let mut entries = Vec::new();
                    let mut unlistable = Vec::new();
                    let mut more_targets = Vec::new();
                    let mut first_error: Option<String> = None;

                    for backend in &backends {
                        let mut any_listable = false;
                        let mut saw_unlistable = false;
                        for dir in &dirs {
                            match server.list_acp_sessions(&backend.id, dir, None) {
                                Ok(page) => {
                                    if !page.supports_list {
                                        saw_unlistable = true;
                                        break;
                                    }
                                    any_listable = true;
                                    if let Some(cursor) = page.next_cursor {
                                        more_targets.push(MoreTarget {
                                            backend_id: backend.id.clone(),
                                            backend_name: backend.name.clone(),
                                            directory: dir.clone(),
                                            cursor,
                                        });
                                    }
                                    let incoming = page
                                        .sessions
                                        .into_iter()
                                        .map(|session| ExternalEntry {
                                            backend_id: backend.id.clone(),
                                            backend_name: backend.name.clone(),
                                            directory: if session.cwd.is_empty() { dir.clone() } else { session.cwd.clone() },
                                            session,
                                        })
                                        .collect();
                                    merge_entries(&mut entries, incoming);
                                }
                                Err(err) => {
                                    if first_error.is_none() {
                                        first_error = Some(format!("{}: {}", backend.name, err));
                                    }
                                }
                            }
                        }
                        if saw_unlistable && !any_listable {
                            unlistable.push(backend.clone());
                        }
                    }

                    Box::new(move |s: &mut App, tx: &mut Tx| {
                        let same_server = crate::projects::home::server(s) == server_key;
                        let ext = s.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                        if ext.seq != seq || !same_server {
                            return;
                        }
                        ext.phase = LoadPhase::Ready;
                        if let Some(ref selected) = ext.backend_filter
                            && !backends.iter().any(|b| b.id == *selected)
                        {
                            ext.backend_filter = None;
                        }
                        if let Some(ref attach) = ext.attach_backend
                            && !backends.iter().any(|b| b.id == *attach)
                        {
                            ext.attach_backend = None;
                        }
                        if ext.attach_backend.is_none() {
                            ext.attach_backend = unlistable
                                .first()
                                .or_else(|| backends.first())
                                .map(|b| b.id.clone());
                        }
                        ext.backends = backends;
                        ext.entries = entries;
                        ext.unlistable_backends = unlistable;
                        ext.more_targets = more_targets;
                        ext.partial_error = first_error;
                        ext.touch();
                        tx.instant();
                    })
                }
            }
        });
    }

    pub(crate) fn load_more_external_sessions(&mut self, tx: &mut Tx) {
        let server_key = crate::projects::home::server(self);
        let (seq, targets) = {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            if !ext.enabled || ext.loading_more || ext.phase != LoadPhase::Ready {
                return;
            }
            let matching: Vec<MoreTarget> = ext
                .more_targets
                .iter()
                .filter(|t| match &ext.backend_filter {
                    Some(b) => t.backend_id == *b,
                    None => true,
                })
                .cloned()
                .collect();
            if matching.is_empty() {
                return;
            }
            ext.loading_more = true;
            ext.partial_error = None;
            ext.touch();
            (ext.seq, matching)
        };
        tx.instant();

        self.job(move |server| {
            let mut incoming = Vec::new();
            let mut consumed: Vec<(String, String, String)> = Vec::new();
            let mut next_targets: Vec<MoreTarget> = Vec::new();
            let mut first_error: Option<String> = None;

            for target in targets {
                match server.list_acp_sessions(&target.backend_id, &target.directory, Some(&target.cursor)) {
                    Ok(page) => {
                        consumed.push((target.backend_id.clone(), target.directory.clone(), target.cursor.clone()));
                        if page.supports_list
                            && let Some(next_cursor) = page.next_cursor
                            && next_cursor != target.cursor
                        {
                            next_targets.push(MoreTarget {
                                backend_id: target.backend_id.clone(),
                                backend_name: target.backend_name.clone(),
                                directory: target.directory.clone(),
                                cursor: next_cursor,
                            });
                        }
                        for session in page.sessions {
                            incoming.push(ExternalEntry {
                                backend_id: target.backend_id.clone(),
                                backend_name: target.backend_name.clone(),
                                directory: if session.cwd.is_empty() {
                                    target.directory.clone()
                                } else {
                                    session.cwd.clone()
                                },
                                session,
                            });
                        }
                    }
                    Err(err) => {
                        // Keep failed target so user can retry it.
                        next_targets.push(target.clone());
                        if first_error.is_none() {
                            first_error = Some(format!("{}: {}", target.backend_name, err));
                        }
                    }
                }
            }

            Box::new(move |s: &mut App, tx: &mut Tx| {
                let same_server = crate::projects::home::server(s) == server_key;
                let ext = s.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                if ext.seq != seq || !same_server {
                    return;
                }
                ext.loading_more = false;
                for c in &consumed {
                    ext.seen_cursors.insert(c.clone());
                }
                let consumed_set: HashSet<(String, String)> = consumed
                    .into_iter()
                    .map(|(b, d, _)| (b, d))
                    .collect();
                let mut kept: Vec<MoreTarget> = ext
                    .more_targets
                    .drain(..)
                    .filter(|t| !consumed_set.contains(&(t.backend_id.clone(), t.directory.clone())))
                    .collect();
                for t in next_targets {
                    let key = (t.backend_id.clone(), t.directory.clone(), t.cursor.clone());
                    if !ext.seen_cursors.contains(&key)
                        && !kept.iter().any(|k| k.backend_id == t.backend_id && k.directory == t.directory)
                    {
                        kept.push(t);
                    }
                }
                ext.more_targets = kept;
                merge_entries(&mut ext.entries, incoming);
                if first_error.is_some() {
                    ext.partial_error = first_error;
                }
                ext.touch();
                tx.instant();
            })
        });
    }

    pub(crate) fn submit_external_attach(&mut self, tx: &mut Tx) {
        let (backend_id, session_id) = {
            let ext = self.kernel.slots.get(&EXTERNAL_SESSIONS);
            let id = ext.attach_input.text.trim().to_owned();
            let backend = ext
                .attach_backend
                .clone()
                .or_else(|| ext.backends.first().map(|b| b.id.clone()));
            (backend, id)
        };
        let Some(backend_id) = backend_id else {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.open_error = Some("No enabled ACP harness is available on this server.".to_owned());
            ext.touch();
            tx.instant();
            return;
        };
        if session_id.is_empty() {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.open_error = Some("Enter an external session ID.".to_owned());
            ext.touch();
            tx.instant();
            return;
        }
        let Some(directory) = target_directories(self).into_iter().next() else {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.open_error = Some("Select a project before attaching an external session.".to_owned());
            ext.touch();
            tx.instant();
            return;
        };
        self.open_external_session(backend_id, directory, session_id, None, false, true, tx);
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn open_external_session(
        &mut self,
        backend_id: String,
        directory: String,
        session_id: String,
        title: Option<String>,
        background: bool,
        from_attach: bool,
        tx: &mut Tx,
    ) {
        if !self.can_write() {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.open_error = Some("This OpenCode server is read-only. Switch to a writable server to open an external session.".to_owned());
            ext.touch();
            tx.instant();
            return;
        }
        let server_key = crate::projects::home::server(self);
        let opening_key = format!("{backend_id}\0{session_id}");
        let seq = {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            if ext.opening_key.is_some() {
                return;
            }
            ext.opening_key = Some(opening_key);
            ext.open_error = None;
            ext.touch();
            ext.seq
        };
        tx.instant();

        self.job(move |server| {
            let res = server.open_acp_session(&backend_id, &directory, &session_id, title.as_deref());
            Box::new(move |s: &mut App, tx: &mut Tx| {
                let same_server = crate::projects::home::server(s) == server_key;
                let matches_scope = {
                    let ext = s.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                    if ext.seq != seq || !same_server {
                        ext.opening_key = None;
                        ext.touch();
                        false
                    } else {
                        ext.opening_key = None;
                        match &res {
                            Ok(_) => {
                                if from_attach {
                                    ext.attach_input.clear();
                                }
                                ext.open_error = None;
                            }
                            Err(err) => {
                                ext.open_error = Some(err.to_string());
                            }
                        }
                        ext.touch();
                        true
                    }
                };
                if !matches_scope {
                    tx.instant();
                    return;
                }
                if let Ok(opened) = res {
                    if background {
                        s.open_in_background(&opened.session_id);
                    } else {
                        s.clear_home_search(false, tx);
                        s.open(&opened.session_id, tx);
                    }
                }
                tx.instant();
            })
        });
    }
}
