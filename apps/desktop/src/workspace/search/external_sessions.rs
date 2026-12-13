//! Home's scoped external ACP session list and lazy wrapper-session opens.

use std::collections::{HashMap, HashSet};

use opencode_kit::client::acp::{AcpOpenResult, AcpSessionList};
use opencode_kit::client::{AcpBackend, AcpEndpoint, AcpExternalSession, Server};
use opencode_kit::servers::ServerKey;
use rune::machine::{Attempt, Effects, Seq};
use rune::{TextEdit, Tx};

use crate::{App, Route, Source};

pub(crate) static EXTERNAL_SESSIONS: opencode_kernel::Slot<ExternalSessions> = opencode_kernel::Slot::new();

const MAX_ALL_PROJECT_DIRS: usize = 8;
pub(crate) const SELECT_ATTACH_PROJECT: &str = "Select a project on the left before attaching by ID";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Scope {
    pub server: ServerKey,
    pub selected_dir: Option<String>,
    pub directories: Vec<String>,
}

impl Scope {
    pub fn attach_needs_project(&self) -> bool {
        self.selected_dir.is_none() && self.directories.len() > 1
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ExternalEntry {
    pub backend_id: String,
    pub backend_name: String,
    pub directory: String,
    pub account_context: Option<String>,
    pub session: AcpExternalSession,
}

impl ExternalEntry {
    fn new(
        backend_id: &str,
        backend_name: &str,
        dir: &str,
        account_context: Option<String>,
        session: AcpExternalSession,
    ) -> Self {
        let cwd = opencode_kit::path::trim(session.cwd.trim());
        Self {
            backend_id: backend_id.to_owned(),
            backend_name: backend_name.to_owned(),
            directory: if cwd.is_empty() { dir } else { cwd }.to_owned(),
            account_context,
            session,
        }
    }

    pub fn identity(&self) -> EntryKey<'_> {
        (&self.backend_id, &self.directory, &self.session.session_id)
    }

    pub fn open_key(&self) -> String {
        format!("{}\0{}\0{}", self.backend_id, self.directory, self.session.session_id)
    }

    pub fn key(&self, data: &ReadyData) -> String {
        let base = format!("ext-row-{}-{}", self.backend_id, self.session.session_id);
        if data.entries.iter().any(|e| e.backend_id == self.backend_id && e.session.session_id == self.session.session_id && e.directory != self.directory) {
            format!("{base}:{}", opencode_search::query::percent_encode(&self.directory))
        } else {
            base
        }
    }
}

pub(crate) type EntryKey<'a> = (&'a str, &'a str, &'a str);

#[derive(Clone)]
struct MoreTarget {
    backend_id: String,
    backend_name: String,
    directory: String,
    cursor: String,
}

type CursorKey = (String, String, String);

impl MoreTarget {
    fn key(&self) -> CursorKey {
        (self.backend_id.clone(), self.directory.clone(), self.cursor.clone())
    }

    fn page(&self, server: &Server) -> Result<AcpSessionList, opencode_kit::wire_error::WireError> {
        server.list_acp_sessions(&self.backend_id, &self.directory, Some(&self.cursor))
    }
}

#[derive(Default)]
pub(crate) struct ReadyData {
    pub backends: Vec<AcpBackend>,
    pub entries: Vec<ExternalEntry>,
    pub unlistable_backends: Vec<AcpBackend>,
    pub partial_error: Option<String>,
    pub open_error: Option<String>,
    more_targets: Vec<MoreTarget>,
    seen_cursors: HashSet<CursorKey>,
}

impl ReadyData {
    fn more_for(&self, backend: Option<&str>) -> impl Iterator<Item = &MoreTarget> {
        self.more_targets.iter().filter(move |t| backend.is_none_or(|b| t.backend_id == b))
    }

    pub fn has_more(&self, backend: Option<&str>) -> bool {
        self.more_for(backend).next().is_some()
    }

    pub fn filtered_entries(&self, query: &str, backend: Option<&str>) -> Vec<&ExternalEntry> {
        let q = query.trim().to_lowercase();
        let mut out: Vec<_> = self.entries.iter()
            .filter(|e| backend.is_none_or(|b| e.backend_id == b) && (q.is_empty() || matches_external_query(e, &q)))
            .collect();
        out.sort_by(|a, b| b.session.updated_ms.cmp(&a.session.updated_ms)
            .then_with(|| a.backend_name.cmp(&b.backend_name))
            .then_with(|| a.session.session_id.cmp(&b.session.session_id))
            .then_with(|| a.directory.cmp(&b.directory)));
        out
    }
}

pub(crate) struct OpenPending {
    attempt: Attempt,
    pub key: String,
    from_attach: bool,
    background: bool,
}

#[derive(Default)]
pub(crate) enum State {
    #[default]
    Disabled,
    Loading { scope: Scope, attempt: Attempt, previous: Option<ReadyData> },
    Ready { scope: Scope, data: ReadyData, load_more: Option<Attempt>, open: Option<OpenPending> },
    Unsupported { scope: Scope },
    Failed { scope: Scope, message: String },
}

enum Event<'a> {
    LeftHome,
    Invalidate(&'a ServerKey),
    Sync(Scope),
    Refresh(Scope),
    LoadMore { scope: Scope, backend: Option<String> },
    Open { scope: Scope, request: Result<OpenRequest, String> },
    Resolved { scope: Scope, attempt: Attempt, result: Completion },
}

enum Completion {
    Load(Result<AcpEndpoint<ReadyData>, String>),
    More(MoreData),
    Open(Result<AcpOpenResult, String>),
}

#[derive(Default)]
struct MoreData {
    entries: Vec<ExternalEntry>,
    consumed: HashSet<CursorKey>,
    next: Vec<MoreTarget>,
    error: Option<String>,
}

struct OpenRequest {
    key: String,
    backend: String,
    directory: String,
    id: String,
    title: Option<String>,
    account_context: Option<String>,
    from_attach: bool,
    background: bool,
}

enum Effect {
    Redraw,
    ResetControls,
    ValidateBackendFilter,
    Load { scope: Scope, attempt: Attempt },
    More { scope: Scope, attempt: Attempt, targets: Vec<MoreTarget> },
    Open { scope: Scope, attempt: Attempt, request: OpenRequest },
    Opened { id: String, from_attach: bool, background: bool },
}

impl State {
    fn scope(&self) -> Option<&Scope> {
        match self {
            Self::Disabled => None,
            Self::Loading { scope, .. } | Self::Ready { scope, .. } | Self::Unsupported { scope } | Self::Failed { scope, .. } => Some(scope),
        }
    }

    pub fn data(&self) -> Option<&ReadyData> {
        match self {
            Self::Ready { data, .. } => Some(data),
            Self::Loading { previous, .. } => previous.as_ref(),
            _ => None,
        }
    }

    pub fn opening(&self) -> Option<&OpenPending> {
        match self {
            Self::Ready { open, .. } => open.as_ref(),
            _ => None,
        }
    }

    fn accepts(&self, scope: &Scope, attempt: Attempt, result: &Completion) -> bool {
        self.scope() == Some(scope) && match (self, result) {
            (Self::Loading { attempt: want, .. }, Completion::Load(_)) => *want == attempt,
            (Self::Ready { load_more: Some(want), .. }, Completion::More(_)) => *want == attempt,
            (Self::Ready { open: Some(want), .. }, Completion::Open(_)) => want.attempt == attempt,
            _ => false,
        }
    }

    fn step(&mut self, seq: &mut Seq, event: Event<'_>) -> Effects<Effect> {
        match event {
            Event::LeftHome => {
                *self = Self::Disabled;
                Effects::one(Effect::ResetControls)
            }
            Event::Invalidate(server) => {
                if self.scope().is_some_and(|scope| &scope.server == server) {
                    return self.step(seq, Event::LeftHome);
                }
                Effects::none()
            }
            Event::Sync(scope) if self.scope() != Some(&scope) => {
                let attempt = seq.next();
                *self = Self::Loading { scope: scope.clone(), attempt, previous: None };
                let mut effects = Effects::one(Effect::ResetControls);
                effects.push(Effect::Load { scope, attempt });
                effects
            }
            Event::Refresh(scope) if self.scope() == Some(&scope)
                && !matches!(self, Self::Loading { .. } | Self::Ready { open: Some(_), .. }) =>
            {
                let previous = match std::mem::take(self) {
                    Self::Ready { data, .. } => Some(data),
                    _ => None,
                };
                let attempt = seq.next();
                *self = Self::Loading { scope: scope.clone(), attempt, previous };
                Effects::one(Effect::Load { scope, attempt })
            }
            Event::LoadMore { scope, backend } => {
                let Self::Ready { scope: current, data, load_more, .. } = self else { return Effects::none() };
                if *current != scope || load_more.is_some() {
                    return Effects::none();
                }
                let targets: Vec<_> = data.more_for(backend.as_deref()).cloned().collect();
                if targets.is_empty() {
                    return Effects::none();
                }
                let attempt = seq.next();
                *load_more = Some(attempt);
                data.partial_error = None;
                Effects::one(Effect::More { scope, attempt, targets })
            }
            Event::Open { scope, request } => {
                let Self::Ready { scope: current, data, open, .. } = self else { return Effects::none() };
                if *current != scope || open.is_some() {
                    return Effects::none();
                }
                let request = match request {
                    Ok(request) => request,
                    Err(message) => {
                        data.open_error = Some(message);
                        return Effects::one(Effect::Redraw);
                    }
                };
                let attempt = seq.next();
                *open = Some(OpenPending {
                    attempt, key: request.key.clone(), from_attach: request.from_attach, background: request.background,
                });
                data.open_error = None;
                Effects::one(Effect::Open { scope, attempt, request })
            }
            Event::Resolved { scope, attempt, result } if self.accepts(&scope, attempt, &result) => match result {
                Completion::Load(result) => {
                    *self = match result {
                        Ok(AcpEndpoint::Supported(data)) => Self::Ready { scope, data, load_more: None, open: None },
                        Ok(AcpEndpoint::Unsupported) => Self::Unsupported { scope },
                        Err(message) => Self::Failed { scope, message },
                    };
                    Effects::one(Effect::ValidateBackendFilter)
                }
                Completion::More(result) => {
                    let Self::Ready { data, load_more, .. } = self else { unreachable!() };
                    *load_more = None;
                    data.more_targets.retain(|target| !result.consumed.contains(&target.key()));
                    data.seen_cursors.extend(result.consumed);
                    data.more_targets.extend(result.next.into_iter().filter(|target| !data.seen_cursors.contains(&target.key())));
                    merge_entries(&mut data.entries, result.entries);
                    data.partial_error = result.error;
                    Effects::one(Effect::Redraw)
                }
                Completion::Open(result) => {
                    let Self::Ready { data, open, .. } = self else { unreachable!() };
                    let pending = open.take().expect("matched open attempt");
                    match result {
                        Ok(opened) => Effects::one(Effect::Opened {
                            id: opened.session_id, from_attach: pending.from_attach, background: pending.background,
                        }),
                        Err(message) => {
                            data.open_error = Some(message);
                            Effects::one(Effect::Redraw)
                        }
                    }
                }
            },
            _ => Effects::none(),
        }
    }
}

#[derive(Default)]
pub(crate) struct ExternalSessions {
    version: u64,
    // The user's preference survives leaving Home; State::Disabled has no active scope or jobs.
    pub enabled: bool,
    state: State,
    seq: Seq,
    pub backend_filter: Option<String>,
    pub attach_backend: Option<String>,
    pub attach_input: TextEdit,
}

pub(crate) fn version(s: &App) -> u64 {
    s.kernel.slots.get(&EXTERNAL_SESSIONS).version
}

pub(crate) fn view_scope(s: &App) -> Option<Scope> {
    if !s.kernel.slots.get(&EXTERNAL_SESSIONS).enabled || !matches!(*s.source, Source::Live { .. }) {
        return None;
    }
    current_scope(s)
}

impl ExternalSessions {
    pub(crate) fn state_for(&self, scope: &Scope) -> Option<&State> {
        (self.state.scope() == Some(scope)).then_some(&self.state)
    }

    fn touch(&mut self) {
        self.version = self.version.wrapping_add(1);
    }

    pub(crate) fn attach_edited(&mut self) {
        if let State::Ready { data, .. } = &mut self.state {
            data.open_error = None;
        }
        self.touch();
    }
}

fn current_scope(s: &App) -> Option<Scope> {
    let server = crate::projects::home::server(s);
    if *s.route != Route::Home || s.project_navigation() || &server != crate::servers::runtime::active(s) {
        return None;
    }
    let selected_dir = crate::projects::home::selection(s).directory
        .map(|dir| opencode_kit::path::trim(dir.trim()).to_owned())
        .filter(|dir| !dir.is_empty());
    let directories = selected_dir.as_ref().map_or_else(|| target_directories(s, &server), |dir| vec![dir.clone()]);
    Some(Scope { server, selected_dir, directories })
}

fn target_directories(s: &App, server: &ServerKey) -> Vec<String> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut collect = |dirs: &mut Vec<String>, raw: &str| {
        let dir = opencode_kit::path::trim(raw.trim());
        if !dir.is_empty() && dirs.len() < MAX_ALL_PROJECT_DIRS && seen.insert(opencode_servers::home::same_directory_key(dir)) {
            dirs.push(dir.to_owned());
        }
    };
    for proj in s.used_projects() {
        collect(&mut dirs, &proj.directory);
    }
    if dirs.is_empty() {
        for proj in &s.projects {
            collect(&mut dirs, &proj.directory);
        }
    }
    if dirs.is_empty() {
        for tab in s.tabs.iter().filter(|tab| &tab.server == server) {
            collect(&mut dirs, &tab.directory);
        }
    }
    if dirs.is_empty() {
        collect(&mut dirs, &s.default_dir);
    }
    dirs.sort();
    dirs
}

impl App {
    pub(crate) fn poll_external_sessions(&mut self, tx: &mut Tx) -> bool {
        let ext = self.kernel.slots.untracked(&EXTERNAL_SESSIONS);
        if !ext.enabled {
            return false;
        }
        if *self.route == Route::Home && self.settings_open() {
            // Settings may temporarily check out its own server. Keep Home's pending attempt
            // eligible for a background open, but never navigate over Settings on completion.
            return false;
        }
        match view_scope(self) {
            Some(scope) if ext.state.scope() != Some(&scope) => self.step_external(Event::Sync(scope), tx),
            None if ext.state.scope().is_some() => self.step_external(Event::LeftHome, tx),
            _ => false,
        }
    }

    pub(crate) fn invalidate_external_sessions(&mut self, server: &ServerKey) {
        let ext = self.kernel.slots.untracked(&EXTERNAL_SESSIONS);
        if ext.state.scope().is_some_and(|scope| &scope.server == server) {
            self.step_external(Event::Invalidate(server), &mut Tx::default());
        }
    }

    pub(crate) fn toggle_external_sessions(&mut self, tx: &mut Tx) {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        ext.enabled = !ext.enabled;
        ext.touch();
        if ext.enabled {
            self.poll_external_sessions(tx);
        } else {
            self.step_external(Event::LeftHome, tx);
        }
        tx.instant();
    }

    fn external_state_for_press(&self, scope: &Scope) -> Option<&State> {
        if self.settings_open() || view_scope(self).as_ref() != Some(scope) {
            return None;
        }
        self.kernel.slots.get(&EXTERNAL_SESSIONS).state_for(scope)
    }

    pub(crate) fn set_external_backend_filter(&mut self, scope: &Scope, backend: Option<String>, tx: &mut Tx) {
        if self.external_state_for_press(scope).and_then(State::data)
            .is_some_and(|data| backend.as_ref().is_none_or(|id| data.backends.iter().any(|b| &b.id == id)))
        {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.backend_filter = backend;
            ext.touch();
            tx.instant();
        }
    }

    pub(crate) fn toggle_external_attach(&mut self, scope: &Scope, tx: &mut Tx) {
        let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope) else { return };
        let Some(backend) = data.unlistable_backends.first().or_else(|| data.backends.first()).map(|b| b.id.clone()) else { return };
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        ext.attach_backend = ext.attach_backend.is_none().then_some(backend);
        ext.attach_edited();
        if ext.attach_backend.is_some() {
            tx.focus("home-external-attach-input", false);
        }
        tx.instant();
    }

    pub(crate) fn set_external_attach_backend(&mut self, scope: &Scope, backend: String, tx: &mut Tx) {
        if let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope)
            && data.backends.iter().any(|b| b.id == backend)
        {
            let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
            ext.attach_backend = Some(backend);
            ext.attach_edited();
            tx.instant();
        }
    }

    pub(crate) fn reload_external_sessions(&mut self, scope: &Scope, tx: &mut Tx) {
        if self.external_state_for_press(scope).is_some() {
            self.step_external(Event::Refresh(scope.clone()), tx);
        }
    }

    pub(crate) fn load_more_external_sessions(&mut self, scope: &Scope, tx: &mut Tx) {
        if self.external_state_for_press(scope).is_some() {
            let backend = self.kernel.slots.get(&EXTERNAL_SESSIONS).backend_filter.clone();
            self.step_external(Event::LoadMore { scope: scope.clone(), backend }, tx);
        }
    }

    pub(crate) fn submit_external_attach(&mut self, scope: &Scope, tx: &mut Tx) {
        if !self.can_write() || !matches!(self.external_state_for_press(scope), Some(State::Ready { open: None, .. })) {
            return;
        }
        let ext = self.kernel.slots.get(&EXTERNAL_SESSIONS);
        let Some(backend) = ext.attach_backend.clone() else { return };
        let id = ext.attach_input.text.trim();
        let request = if scope.attach_needs_project() {
            Err(SELECT_ATTACH_PROJECT.to_owned())
        } else if id.is_empty() {
            Err("Enter an external session ID.".to_owned())
        } else if let Some(directory) = scope.directories.first() {
            Ok(OpenRequest {
                key: "home-external-attach-open".into(),
                backend,
                directory: directory.clone(),
                id: id.to_owned(),
                title: None,
                account_context: None,
                from_attach: true,
                background: false,
            })
        } else {
            Err("Select a project before attaching an external session.".to_owned())
        };
        self.step_external(Event::Open { scope: scope.clone(), request }, tx);
    }

    pub(crate) fn open_external_entry(&mut self, scope: &Scope, entry: &ExternalEntry, background: bool, tx: &mut Tx) {
        if !self.can_write() {
            return;
        }
        let Some(State::Ready { data, open: None, .. }) = self.external_state_for_press(scope) else { return };
        // A row from a prior refresh cannot submit if it disappeared from the active list.
        let Some(entry) = data.entries.iter().find(|e| e.identity() == entry.identity()) else { return };
        let request = OpenRequest {
            key: entry.open_key(),
            backend: entry.backend_id.clone(),
            directory: entry.directory.clone(),
            id: entry.session.session_id.clone(),
            title: entry.session.title.clone(),
            account_context: entry.account_context.clone(),
            from_attach: false,
            background,
        };
        self.step_external(Event::Open { scope: scope.clone(), request: Ok(request) }, tx);
    }

    fn resolve_external(&mut self, scope: Scope, attempt: Attempt, result: Completion, tx: &mut Tx) {
        // Read-only check first: even obtaining the mutable tracked slot would stamp a stale reply.
        if view_scope(self).as_ref() == Some(&scope) && self.kernel.slots.untracked(&EXTERNAL_SESSIONS).state.accepts(&scope, attempt, &result) {
            self.step_external(Event::Resolved { scope, attempt, result }, tx);
        }
    }

    fn step_external(&mut self, event: Event<'_>, tx: &mut Tx) -> bool {
        let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
        let effects = ext.state.step(&mut ext.seq, event);
        let mut changed = false;
        for effect in effects {
            changed = true;
            match effect {
                Effect::Redraw => {}
                Effect::ResetControls => {
                    let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                    ext.backend_filter = None;
                    ext.attach_backend = None;
                    ext.attach_input.clear();
                }
                Effect::ValidateBackendFilter => {
                    let ext = self.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                    let backends = ext.state.data().map(|data| data.backends.as_slice()).unwrap_or_default();
                    if ext.backend_filter.as_ref().is_some_and(|id| !backends.iter().any(|b| &b.id == id)) {
                        ext.backend_filter = None;
                    }
                    if ext.attach_backend.as_ref().is_some_and(|id| !backends.iter().any(|b| &b.id == id)) {
                        ext.attach_backend = None;
                    }
                }
                Effect::Load { scope, attempt } => self.job(move |server| {
                    let result = Completion::Load(fetch(server, &scope.directories));
                    Box::new(move |s, tx| s.resolve_external(scope, attempt, result, tx))
                }),
                Effect::More { scope, attempt, targets } => self.job(move |server| {
                    let result = Completion::More(fetch_more(server, targets));
                    Box::new(move |s, tx| s.resolve_external(scope, attempt, result, tx))
                }),
                Effect::Open { scope, attempt, request } => self.job(move |server| {
                    let result = Completion::Open(
                        server
                            .open_acp_session(
                                &request.backend,
                                &request.directory,
                                &request.id,
                                request.title.as_deref(),
                                request.account_context.as_deref(),
                            )
                            .map_err(|err| err.to_string()),
                    );
                    Box::new(move |s, tx| s.resolve_external(scope, attempt, result, tx))
                }),
                Effect::Opened { id, from_attach, background } => {
                    if from_attach {
                        self.kernel.slots.get_mut(&EXTERNAL_SESSIONS).attach_input.clear();
                    }
                    if background {
                        self.open_in_background(&id);
                    } else if *self.route == Route::Home && !self.settings_open() {
                        self.clear_home_search(false, tx);
                        self.open(&id, tx);
                    }
                }
            }
        }
        if changed {
            self.kernel.slots.get_mut(&EXTERNAL_SESSIONS).touch();
            tx.instant();
        }
        changed
    }
}

fn fetch(server: &Server, directories: &[String]) -> Result<AcpEndpoint<ReadyData>, String> {
    let mut data = ReadyData::default();
    let mut discovered = false;
    let mut backend_ids = HashSet::new();
    let mut listable = HashSet::new();
    let mut unlistable = HashSet::new();
    for dir in directories {
        let backends = match server.list_acp_backends(Some(dir)) {
            Ok(AcpEndpoint::Supported(backends)) => backends,
            Ok(AcpEndpoint::Unsupported) => continue,
            Err(err) => {
                data.partial_error.get_or_insert_with(|| format!("{dir}: {err}"));
                continue;
            }
        };
        discovered = true;
        let mut local_ids = HashSet::new();
        for backend in backends.into_iter().filter(|b| local_ids.insert(b.id.clone())) {
            match server.list_acp_sessions(&backend.id, dir, None) {
                Ok(page) if page.supports_list => {
                    listable.insert(backend.id.clone());
                    if let Some(cursor) = page.next_cursor {
                        data.more_targets.push(MoreTarget { backend_id: backend.id.clone(), backend_name: backend.name.clone(), directory: dir.clone(), cursor });
                    }
                    let account_context = page.account_context;
                    merge_entries(
                        &mut data.entries,
                        page.sessions
                            .into_iter()
                            .map(|s| ExternalEntry::new(&backend.id, &backend.name, dir, account_context.clone(), s)),
                    );
                }
                Ok(_) => { unlistable.insert(backend.id.clone()); }
                Err(err) => { data.partial_error.get_or_insert_with(|| format!("{} ({dir}): {err}", backend.name)); }
            }
            if backend_ids.insert(backend.id.clone()) {
                data.backends.push(backend);
            }
        }
    }
    if !discovered && !directories.is_empty() {
        return data.partial_error.map_or(Ok(AcpEndpoint::Unsupported), Err);
    }
    data.unlistable_backends = data.backends.iter().filter(|b| unlistable.contains(&b.id) && !listable.contains(&b.id)).cloned().collect();
    Ok(AcpEndpoint::Supported(data))
}

fn fetch_more(server: &Server, targets: Vec<MoreTarget>) -> MoreData {
    let mut out = MoreData::default();
    for mut target in targets {
        match target.page(server) {
            Ok(page) => {
                out.consumed.insert(target.key());
                if page.supports_list {
                    let account_context = page.account_context;
                    out.entries.extend(
                        page.sessions.into_iter().map(|s| {
                            ExternalEntry::new(&target.backend_id, &target.backend_name, &target.directory, account_context.clone(), s)
                        }),
                    );
                    if let Some(cursor) = page.next_cursor {
                        target.cursor = cursor;
                        out.next.push(target);
                    }
                }
            }
            // Failed targets stay in ReadyData, so the same page is retryable.
            Err(err) => { out.error.get_or_insert_with(|| format!("{} ({}): {err}", target.backend_name, target.directory)); }
        }
    }
    out
}

fn merge_entries(existing: &mut Vec<ExternalEntry>, incoming: impl IntoIterator<Item = ExternalEntry>) {
    let key = |e: &ExternalEntry| (e.backend_id.clone(), opencode_servers::home::same_directory_key(&e.directory), e.session.session_id.clone());
    let mut seen: HashSet<_> = existing.iter().map(key).collect();
    existing.extend(incoming.into_iter().filter(|entry| seen.insert(key(entry))));
}

fn short_prefix(id: &str, max: usize) -> String {
    id.chars().take(max).collect()
}

pub(crate) fn short_tail(id: &str, max: usize) -> String {
    match id.char_indices().rev().nth(max) {
        Some((i, c)) => format!("…{}", &id[i + c.len_utf8()..]),
        None => id.to_owned(),
    }
}

fn base_title(session: &AcpExternalSession) -> String {
    match session.title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => t.to_owned(),
        None => format!("Session {}", short_prefix(&session.session_id, 8)),
    }
}

pub(crate) fn disambiguated_titles<'a>(entries: &[&'a ExternalEntry]) -> HashMap<EntryKey<'a>, String> {
    let mut groups = HashMap::<String, Vec<&ExternalEntry>>::new();
    for &entry in entries {
        groups.entry(base_title(&entry.session)).or_default().push(entry);
    }
    let mut labels = HashMap::with_capacity(entries.len());
    for (title, matches) in groups {
        if let [entry] = matches.as_slice() {
            labels.insert(entry.identity(), title);
            continue;
        }
        for &entry in &matches {
            let id = &entry.session.session_id;
            let mut len = 8;
            while len < id.chars().count() && matches.iter().any(|other| other.session.session_id != *id && short_prefix(&other.session.session_id, len) == short_prefix(id, len)) {
                len += 4;
            }
            let prefix = short_prefix(id, len);
            let label = if matches.iter().any(|other| other.session.session_id == *id && other.directory != entry.directory) {
                format!("{title} ({prefix} · {})", entry.directory)
            } else {
                format!("{title} ({prefix})")
            };
            labels.insert(entry.identity(), label);
        }
    }
    labels
}

fn matches_external_query(entry: &ExternalEntry, query: &str) -> bool {
    let session = &entry.session;
    session.title.as_deref().is_some_and(|title| title.to_lowercase().contains(query))
        || session.session_id.to_lowercase().contains(query)
        || entry.backend_name.to_lowercase().contains(query)
        || entry.backend_id.to_lowercase().contains(query)
        || opencode_kit::path::basename(&entry.directory).to_lowercase().contains(query)
}
