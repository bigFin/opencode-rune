//! A cursor belongs to one backend, request directory and opaque account context.
//! See packages/protocol/src/groups/acp.ts and packages/core/src/session/acp/external.ts.
use super::*;
use opencode_kit::client::acp::AcpErrorKind;
use opencode_kit::wire_error::WireError;

const MAX_TARGETS: usize = 32;
const MAX_ROWS: usize = 1024;
const MAX_PAGES: usize = 64;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 512;
const LIMIT: &str = "External session limit reached. Select a project or refresh to narrow the list.";

#[derive(Clone, PartialEq, Eq)]
struct Target {
    backend: String,
    directory: String,
}

pub(super) struct Request {
    index: usize,
    target: Target,
    cursor: String,
    account: Option<String>,
}

#[derive(Default)]
enum Pagination {
    #[default]
    End,
    More {
        cursor: String,
        history: Vec<String>,
    },
}

struct Listing {
    target: Target,
    name: String,
    // Also needed for manual attach on empty, final and unlistable pages.
    account: Option<String>,
    pagination: Pagination,
    entries: Vec<ExternalEntry>,
}

impl Listing {
    fn request(&self, index: usize) -> Option<Request> {
        let Pagination::More { cursor, .. } = &self.pagination else { return None };
        Some(Request { index, target: self.target.clone(), cursor: cursor.clone(), account: self.account.clone() })
    }

    fn bytes(&self) -> usize {
        self.target.backend.capacity()
            + self.name.capacity()
            + self.target.directory.capacity()
            + self.entries.capacity() * size_of::<ExternalEntry>()
            + self.entries.iter().map(|entry| entry.bytes()).sum::<usize>()
            + optional_bytes(&self.account)
            + match &self.pagination {
                Pagination::End => 0,
                Pagination::More { cursor, history } => {
                    cursor.capacity() + history.capacity() * size_of::<String>() + history.iter().map(String::capacity).sum::<usize>()
                }
            }
    }

    fn append(&mut self, page: AcpSessionList, mut rows: usize, mut bytes: usize) -> Result<(), &'static str> {
        // Exhaustion, limits and cycles all drop the old chain and disable Load more.
        let previous = std::mem::take(&mut self.pagination);
        if !page.supports_list {
            return Ok(());
        }
        let mut seen: HashSet<&str> = self.entries.iter().map(|e| e.session.session_id.as_str()).collect();
        let mut accepted = Vec::new();
        let mut limited = false;
        for (index, session) in page.sessions.iter().enumerate() {
            if !seen.insert(&session.session_id) {
                continue;
            }
            let cost = session_bytes(session)
                + self.target.backend.len()
                + self.name.len()
                + self.target.directory.len()
                + size_of::<Row>()
                + 3 * size_of::<usize>();
            if rows == 0 || cost > bytes {
                limited = true;
                break;
            }
            rows -= 1;
            bytes -= cost;
            accepted.push(index);
        }
        drop(seen);
        let mut sessions = page.sessions;
        self.entries.reserve_exact(accepted.len());
        // Move accepted rows without copying wire strings. Indices stay valid in reverse order.
        for index in accepted.into_iter().rev() {
            self.entries.push(Arc::new(Row {
                backend_id: self.target.backend.clone(),
                backend_name: self.name.clone(),
                directory: self.target.directory.clone(),
                session: sessions.swap_remove(index),
            }));
        }
        if limited {
            return Err(LIMIT);
        }
        let Some(cursor) = page.next_cursor else { return Ok(()) };
        let headroom = bytes.checked_sub(cursor.capacity()).ok_or(LIMIT)?;
        let history = match previous {
            Pagination::End => Vec::new(),
            Pagination::More { cursor: used, mut history } => {
                if cursor == used || history.contains(&cursor) {
                    return Ok(());
                }
                // Page one had no cursor. The used token's bytes are already charged,
                // but moving it into history needs one more slot alongside the new token.
                if history.len() + 2 >= MAX_PAGES || size_of::<String>() > headroom {
                    return Err(LIMIT);
                }
                history.reserve_exact(1);
                history.push(used);
                history
            }
        };
        self.pagination = Pagination::More { cursor, history };
        Ok(())
    }
}

fn optional_bytes(s: &Option<String>) -> usize {
    s.as_ref().map_or(0, String::capacity)
}

#[cfg(feature = "perf-monitor")]
impl ExternalSessions {
    /// Heap retained by the slot at export time. Keep these costs separate from the
    /// listing's MAX_BYTES budget; the shared server key belongs to the server store.
    pub(super) fn retained_bytes(&self) -> usize {
        let (undo, redo) = self.attach_input.history_len();
        // Rune exposes history lengths, not allocation sizes. Use the same estimate as Switcher.
        let controls = self.attach_input.text.capacity()
            + (undo + redo) * 64
            + optional_bytes(&self.backend_filter)
            + optional_bytes(&self.attach_backend);
        let arc_header = 2 * size_of::<usize>();
        let scope = self.state.scope().map_or(0, |s| {
            arc_header
                + size_of::<ScopeData>()
                + optional_bytes(&s.selected_dir)
                + s.directories.capacity() * size_of::<String>()
                + s.directories.iter().map(String::capacity).sum::<usize>()
        });
        let listing = self.state.listing().map_or(0, |_| arc_header + size_of::<Attempt>());
        let data = self.state.data().map_or(0, |d| size_of::<ReadyData>() + d.bytes());
        let pending = self.state.opening().map_or(0, |p| size_of::<OpenPending>() + p.key.capacity());
        let failure = match &self.state {
            State::Failed { message, .. } => message.capacity(),
            _ => 0,
        };
        controls + scope + listing + data + pending + failure
    }
}

fn session_bytes(s: &AcpExternalSession) -> usize {
    s.session_id.capacity() + s.cwd.capacity() + optional_bytes(&s.title) + optional_bytes(&s.updated_at)
}
impl Row {
    fn bytes(&self) -> usize {
        size_of::<Row>()
            + 2 * size_of::<usize>()
            + self.backend_id.capacity()
            + self.backend_name.capacity()
            + self.directory.capacity()
            + session_bytes(&self.session)
    }
}

#[derive(Default)]
pub(crate) struct ReadyData {
    pub backends: Vec<AcpBackend>,
    pub unlistable_backends: Vec<AcpBackend>,
    pub partial_error: Option<String>,
    pub open_error: Option<String>,
    listings: Vec<Listing>,
}

impl ReadyData {
    pub fn entries(&self) -> impl Iterator<Item = &ExternalEntry> {
        self.listings.iter().flat_map(|l| &l.entries)
    }
    pub fn count(&self) -> usize {
        self.listings.iter().map(|l| l.entries.len()).sum()
    }
    pub fn has_more(&self, backend: Option<&str>) -> bool {
        self.listings.iter().any(|l| matches!(l.pagination, Pagination::More { .. }) && backend.is_none_or(|b| l.target.backend == b))
    }
    pub(super) fn account_context(&self, backend: &str, directory: &str) -> Option<&str> {
        self.listings.iter().find(|l| l.target.backend == backend && l.target.directory == directory)?.account.as_deref()
    }
    pub(super) fn same_accounts(&self, other: &Self) -> bool {
        self.listings.len() == other.listings.len()
            && self.listings.iter().all(|l| other.listings.iter().any(|r| l.target == r.target && l.account == r.account))
    }
    pub(super) fn requests(&self, backend: Option<&str>) -> Vec<Request> {
        self.listings
            .iter()
            .enumerate()
            .filter(|(_, l)| backend.is_none_or(|b| l.target.backend == b))
            .filter_map(|(index, listing)| listing.request(index))
            .collect()
    }
    pub(super) fn bytes(&self) -> usize {
        self.listings.capacity() * size_of::<Listing>()
            + self.listings.iter().map(Listing::bytes).sum::<usize>()
            + optional_bytes(&self.partial_error)
            + optional_bytes(&self.open_error)
            + (self.backends.capacity() + self.unlistable_backends.capacity()) * size_of::<AcpBackend>()
            + self.backends.iter().chain(&self.unlistable_backends).map(backend_bytes).sum::<usize>()
    }
    fn append(&mut self, index: usize, page: AcpSessionList) {
        let rows = MAX_ROWS.saturating_sub(self.count());
        let bytes = MAX_BYTES.saturating_sub(self.bytes());
        if let Err(limit) = self.listings[index].append(page, rows, bytes) {
            self.record_partial_error(limit.to_owned());
        }
    }

    pub(super) fn record_partial_error(&mut self, message: String) {
        if self.partial_error.is_some() {
            return;
        }
        let capped = cap_error(message, MAX_BYTES.saturating_sub(self.bytes()));
        if !capped.is_empty() {
            self.partial_error = Some(capped);
        }
    }

    pub(super) fn set_open_error(&mut self, message: String) {
        self.open_error = None;
        let capped = cap_error(message, MAX_BYTES.saturating_sub(self.bytes()));
        self.open_error = (!capped.is_empty()).then_some(capped);
    }

    pub(super) fn merge(&mut self, batch: Batch) -> Result<(), Reset> {
        for (index, result) in batch? {
            match result {
                Reply::Page(page) => self.append(index, page),
                // A target-local failure owns neither the cursor nor a concurrent open.
                Reply::Failed(error) => self.record_partial_error(error),
            }
        }
        Ok(())
    }
}

fn cap_error(mut message: String, headroom: usize) -> String {
    let limit = headroom.min(MAX_ERROR_BYTES);
    if limit == 0 {
        return String::new();
    }
    if message.len() > limit {
        let mut end = limit;
        while end > 0 && !message.is_char_boundary(end) {
            end -= 1;
        }
        message.truncate(end);
    }
    message.shrink_to_fit();
    message
}

fn backend_bytes(b: &AcpBackend) -> usize {
    b.id.capacity() + b.name.capacity() + b.provider_id.capacity()
}

pub(super) enum Reset {
    Restart,
    Failed(String),
}

/// The first-page fetch never automatically retries, even if a fresh request also returns 400.
pub(super) fn failure(err: WireError) -> Result<String, Reset> {
    match AcpErrorKind::from(&err) {
        AcpErrorKind::Transient => Ok(explanation(err)),
        AcpErrorKind::InvalidRequest => Err(Reset::Restart),
        _ => Err(Reset::Failed(explanation(err))),
    }
}

fn explanation(err: WireError) -> String {
    match AcpErrorKind::from(&err) {
        AcpErrorKind::Forbidden => {
            "External sessions are disabled or forbidden. Check experimental.acp_external_sessions on the server.".into()
        }
        AcpErrorKind::ProviderNotFound => "ACP provider not found. Refresh to discover available harnesses.".into(),
        AcpErrorKind::LocationNotFound => "ACP location not found. Refresh or select another project.".into(),
        _ => cap_error(err.kind.to_string(), MAX_ERROR_BYTES),
    }
}

pub(super) fn fetch(server: &Server, directories: &[String], live: &Weak<Attempt>) -> Result<AcpEndpoint<Box<ReadyData>>, String> {
    let mut data = Box::<ReadyData>::default();
    let mut supported = directories.is_empty();
    let mut any_session_ok = false;
    let mut forbidden_error: Option<String> = None;
    let mut backend_ids = HashSet::new();
    let mut listable = HashSet::new();
    let mut unlistable = HashSet::new();
    let mut targets = 0;
    'dirs: for dir in directories {
        if live.strong_count() == 0 {
            break;
        }
        let backends = match server.list_acp_backends(Some(dir)) {
            Ok(AcpEndpoint::Supported(backends)) => backends,
            Ok(AcpEndpoint::Unsupported) => continue,
            Err(err) if err.status() == Some(403) => {
                let reason = explanation(err);
                forbidden_error.get_or_insert_with(|| reason.clone());
                data.record_partial_error(format!("{dir}: {reason}"));
                continue;
            }
            Err(err) => {
                data.record_partial_error(format!("{dir}: {}", explanation(err)));
                continue;
            }
        };
        supported = true;
        let mut local_ids = HashSet::new();
        for backend in backends.into_iter().filter(|b| local_ids.insert(b.id.clone())) {
            if live.strong_count() == 0 {
                break 'dirs;
            }
            let entry_overhead = size_of::<Listing>() + 2 * size_of::<AcpBackend>() + 3 * backend_bytes(&backend) + dir.len();
            if targets == MAX_TARGETS || data.bytes().saturating_add(entry_overhead) > MAX_BYTES {
                data.record_partial_error(LIMIT.to_owned());
                break 'dirs;
            }
            targets += 1;
            match server.list_acp_sessions(&backend.id, dir, None) {
                Ok(mut page) => {
                    if data.bytes() + entry_overhead + optional_bytes(&page.account_context) > MAX_BYTES {
                        data.record_partial_error(LIMIT.to_owned());
                        break 'dirs;
                    }
                    any_session_ok = true;
                    if backend_ids.insert(backend.id.clone()) {
                        data.backends.reserve_exact(1);
                        data.backends.push(backend.clone());
                    }
                    if page.supports_list {
                        listable.insert(backend.id.clone());
                    } else {
                        unlistable.insert(backend.id.clone());
                    }
                    let index = data.listings.len();
                    data.listings.reserve_exact(1);
                    data.listings.push(Listing {
                        target: Target { backend: backend.id, directory: dir.clone() },
                        name: backend.name,
                        account: page.account_context.take(),
                        pagination: Pagination::End,
                        entries: Vec::new(),
                    });
                    data.append(index, page);
                }
                Err(err) if err.status() == Some(403) => {
                    let reason = explanation(err);
                    forbidden_error.get_or_insert_with(|| reason.clone());
                    data.record_partial_error(format!("{} ({dir}): {reason}", backend.name));
                }
                Err(err) => {
                    data.record_partial_error(format!("{} ({dir}): {}", backend.name, explanation(err)));
                }
            }
        }
    }
    if !supported || (!any_session_ok && data.partial_error.is_some()) {
        if let Some(reason) = forbidden_error {
            return Err(reason);
        }
        return data.partial_error.map_or(Ok(AcpEndpoint::Unsupported), Err);
    }
    let pending_unlistable: Vec<AcpBackend> =
        data.backends.iter().filter(|b| unlistable.contains(&b.id) && !listable.contains(&b.id)).cloned().collect();
    for backend in pending_unlistable {
        let cost = size_of::<AcpBackend>() + backend_bytes(&backend);
        if data.bytes().saturating_add(cost) > MAX_BYTES {
            data.record_partial_error(LIMIT.to_owned());
            break;
        }
        data.unlistable_backends.reserve_exact(1);
        data.unlistable_backends.push(backend);
    }
    Ok(AcpEndpoint::Supported(data))
}

pub(super) enum Reply {
    Page(AcpSessionList),
    Failed(String),
}

pub(super) type Batch = Result<Vec<(usize, Reply)>, Reset>;

pub(super) fn fetch_more(server: &Server, requests: Vec<Request>, live: &Weak<Attempt>) -> Batch {
    let mut remaining = MAX_BYTES;
    requests
        .into_iter()
        .take_while(|_| live.strong_count() != 0)
        .map(|request| {
            let target = request.target;
            let result = match server.list_acp_sessions(&target.backend, &target.directory, Some(&request.cursor)) {
                // A directory can disable ACP independently. Even a lone remaining
                // cursor says nothing about other listings or a pending open.
                Err(err) if err.status() == Some(403) => {
                    Reply::Failed(format!("{} ({}): {}", target.backend, target.directory, explanation(err)))
                }
                Err(err) => Reply::Failed(failure(err)?),
                // Compare the exact token from this target's request, including None vs Some("").
                // Never accept the changed account's cursor page, even if the IDs overlap.
                Ok(page) if request.account != page.account_context => return Err(Reset::Restart),
                Ok(page) => {
                    let cost = page.sessions.capacity() * size_of::<AcpExternalSession>()
                        + page.sessions.iter().map(session_bytes).sum::<usize>()
                        + optional_bytes(&page.next_cursor)
                        + optional_bytes(&page.account_context);
                    if cost > remaining {
                        return Err(Reset::Failed(LIMIT.to_owned()));
                    }
                    remaining -= cost;
                    Reply::Page(page)
                }
            };
            Ok((request.index, result))
        })
        .collect()
}
