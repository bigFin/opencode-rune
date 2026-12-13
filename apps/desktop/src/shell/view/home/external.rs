//! Native All-sessions (`Route::Home`) external ACP filter bar, inline attach-by-ID control,
//! and unified day-grouped external session rows.

use std::collections::HashMap;

use rune::{El, Key, Tx, col, icon, row, text};
use session_view::focus::FocusExt;

use super::{HOME, HOME_MED, ROW_GAP, opens_in_background};
use crate::App;
use crate::external_sessions::{
    EXTERNAL_SESSIONS, ExternalEntry, LoadPhase, disambiguated_titles, short_tail,
};
use crate::palette::Pal;
use crate::view::{UI_MED, UI_SMALL};
use rune_theme_opencode::icons as ic;

fn chip(p: &Pal, key: impl Into<String>, label: impl Into<String>, active: bool, disabled: bool) -> El {
    let label_str: String = label.into();
    let mut r = row()
        .key(key.into())
        .role("button")
        .label(label_str.clone())
        .h(26.0)
        .px(9.0)
        .gap(5.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .fill(if active { p.pressed } else { p.layer1 });
    if !disabled {
        r = r.hover(if active { p.pressed } else { p.hover }).press(p.pressed);
    }
    let ink = if disabled {
        p.faint
    } else if active {
        p.text
    } else {
        p.muted
    };
    r.child(text(label_str).font(if active { UI_MED } else { UI_SMALL }).color(ink))
}

/// Filter bar sitting right below the All-sessions search field:
/// one quiet "External sessions" toggle chip when off; harness filter pills, Refresh,
/// and inline "Attach by ID" expansion when on.
pub(super) fn filter_bar(s: &App, p: &Pal) -> Option<El> {
    if !matches!(*s.source, crate::Source::Live { .. }) {
        return None;
    }
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    let busy = ext.phase == LoadPhase::Loading || ext.opening_key.is_some();

    let mut toggle = row()
        .key("home-external-toggle")
        .role("button")
        .label("External sessions")
        .h(26.0)
        .px(9.0)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .fill(if ext.enabled { p.pressed } else { p.layer1 })
        .hover(if ext.enabled { p.pressed } else { p.hover })
        .press(p.pressed)
        .on_press_tx(|s: &mut App, tx: &mut Tx| s.toggle_external_sessions(tx))
        .child(icon(&ic::CONSOLE, 14.0).color(if ext.enabled { p.text } else { p.icon_muted }))
        .child(text("External sessions").font(if ext.enabled { UI_MED } else { UI_SMALL }).color(if ext.enabled { p.text } else { p.muted }));

    if ext.enabled && !ext.entries.is_empty() {
        toggle = toggle.child(
            text(ext.entries.len().to_string())
                .font(UI_SMALL)
                .color(p.faint),
        );
    }

    let mut bar = row()
        .key("home-external-bar")
        .w_full()
        .flex_wrap()
        .gap(6.0)
        .center_y()
        .child(toggle);

    if ext.enabled {
        if !ext.backends.is_empty() {
            let all_active = ext.backend_filter.is_none();
            bar = bar.child(
                chip(p, "home-external-backend-all", "All", all_active, false)
                    .on_press_tx(|s: &mut App, tx: &mut Tx| s.set_external_backend_filter(None, tx)),
            );
            for backend in &ext.backends {
                let id = backend.id.clone();
                let active = ext.backend_filter.as_deref() == Some(backend.id.as_str());
                bar = bar.child(
                    chip(p, format!("home-external-backend-{}", backend.id), backend.name.clone(), active, false)
                        .on_press_tx(move |s: &mut App, tx: &mut Tx| s.set_external_backend_filter(Some(id.clone()), tx)),
                );
            }
        }

        let mut refresh = chip(p, "home-external-refresh", "Refresh", false, busy);
        if !busy {
            refresh = refresh.on_press_tx(|s: &mut App, tx: &mut Tx| s.reload_external_sessions(tx));
        }
        bar = bar.child(refresh);

        if !ext.backends.is_empty() {
            bar = bar.child(
                chip(p, "home-external-attach-toggle", "Attach by ID", ext.attach_open, false)
                    .on_press_tx(|s: &mut App, tx: &mut Tx| s.toggle_external_attach(tx)),
            );
        }
    }

    let mut wrap = col().key("home-external-wrap").w_full().pb(8.0).gap(6.0).child(bar);

    if ext.enabled {
        if ext.attach_open && !ext.backends.is_empty() {
            let mut attach_col = col()
                .key("home-external-attach-box")
                .w_full()
                .padding(10.0)
                .gap(8.0)
                .radius(8.0)
                .fill(p.layer1);

            if ext.backends.len() > 1 {
                let mut picker = row().key("home-external-attach-backends").w_full().flex_wrap().gap(6.0).center_y();
                picker = picker.child(text("Harness:").font(UI_SMALL).color(p.muted));
                for backend in &ext.backends {
                    let id = backend.id.clone();
                    let selected = ext.attach_backend.as_deref() == Some(backend.id.as_str());
                    picker = picker.child(
                        chip(p, format!("home-external-attach-backend-{}", backend.id), backend.name.clone(), selected, false)
                            .on_press_tx(move |s: &mut App, tx: &mut Tx| s.set_external_attach_backend(id.clone(), tx)),
                    );
                }
                attach_col = attach_col.child(picker);
            }

            let can_submit = !ext.attach_input.text.trim().is_empty() && ext.opening_key.is_none() && s.can_write();
            let input_row = row()
                .key("home-external-attach-row")
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    row()
                        .key("home-external-attach-field")
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .h(32.0)
                        .px(10.0)
                        .center_y()
                        .radius(6.0)
                        .fill(p.search_bg)
                        .child(
                            session_view::style::field(&ext.attach_input, HOME)
                                .key("home-external-attach-input")
                                .label("Paste external session ID")
                                .single_line()
                                .grow(1.0)
                                .shrink()
                                .h(24.0)
                                .color(p.text)
                                .placeholder("Paste external session ID…", p.faint)
                                .caret(p.text, p.selection)
                                .selection_style(p.field_selection)
                                .on_edit(|s: &mut App| &mut s.kernel.slots.get_mut(&EXTERNAL_SESSIONS).attach_input)
                                .on_input_change(|s: &mut App, tx: &mut Tx| {
                                    let ext = s.kernel.slots.get_mut(&EXTERNAL_SESSIONS);
                                    ext.open_error = None;
                                    ext.version = ext.version.wrapping_add(1);
                                    tx.instant();
                                })
                                .on_input_key(|s: &mut App, ev, tx| {
                                    if ev.key == Key::Enter && !ev.mods.shift {
                                        s.submit_external_attach(tx);
                                        return true;
                                    }
                                    false
                                }),
                        ),
                )
                .child({
                    let label = if ext.opening_key.is_some() { "Opening…" } else { "Open session" };
                    let mut btn = chip(p, "home-external-attach-open", label, can_submit, !can_submit);
                    if can_submit {
                        btn = btn.on_press_tx(|s: &mut App, tx: &mut Tx| s.submit_external_attach(tx));
                    }
                    btn
                });

            attach_col = attach_col
                .child(input_row)
                .child(
                    text("Attaches without sending a prompt. Project matching depends on the harness.")
                        .font(UI_SMALL)
                        .color(p.faint)
                        .wrap(),
                );
            wrap = wrap.child(attach_col);
        }

        if let Some(err) = ext.open_error.as_deref().or(ext.partial_error.as_deref()) {
            wrap = wrap.child(
                text(err.to_owned())
                    .key("home-external-error")
                    .font(UI_SMALL)
                    .color(p.danger)
                    .wrap()
                    .px(4.0),
            );
        }

        match &ext.phase {
            LoadPhase::Loading => {
                wrap = wrap.child(
                    text("Loading external sessions…")
                        .key("home-external-status")
                        .font(UI_SMALL)
                        .color(p.muted)
                        .px(4.0),
                );
            }
            LoadPhase::Unsupported => {
                wrap = wrap.child(
                    text("This OpenCode server does not support external ACP session listing.")
                        .key("home-external-status")
                        .font(UI_SMALL)
                        .color(p.danger)
                        .wrap()
                        .px(4.0),
                );
            }
            LoadPhase::Error(msg) => {
                wrap = wrap.child(
                    text(msg.clone())
                        .key("home-external-status")
                        .font(UI_SMALL)
                        .color(p.danger)
                        .wrap()
                        .px(4.0),
                );
            }
            LoadPhase::Ready => {
                if !s.can_write() {
                    wrap = wrap.child(
                        text("Server is read-only: you can browse external sessions, but opening is disabled.")
                            .key("home-external-readonly")
                            .font(UI_SMALL)
                            .color(p.muted)
                            .wrap()
                            .px(4.0),
                    );
                } else if ext.backends.is_empty() {
                    wrap = wrap.child(
                        text("No ACP harnesses are enabled on this server.")
                            .key("home-external-status")
                            .font(UI_SMALL)
                            .color(p.muted)
                            .px(4.0),
                    );
                } else if !ext.unlistable_backends.is_empty() {
                    let names: Vec<&str> = ext.unlistable_backends.iter().map(|b| b.name.as_str()).collect();
                    wrap = wrap.child(
                        text(format!("{} does not advertise session listing — use Attach by ID.", names.join(", ")))
                            .key("home-external-unlistable")
                            .font(UI_SMALL)
                            .color(p.faint)
                            .wrap()
                            .px(4.0),
                    );
                }
            }
            LoadPhase::Idle => {}
        }
    }

    Some(wrap)
}

/// Returns filtered external sessions bucketed into the same 3 day groups as Home's native list
/// (`0 = Today`, `1 = Yesterday`, `2 = Earlier`), plus disambiguated display labels and `has_more`.
pub(super) fn bucketed_entries(
    s: &App,
) -> ([Vec<&ExternalEntry>; 3], HashMap<(&str, &str), String>, bool) {
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    if !ext.enabled {
        return ([Vec::new(), Vec::new(), Vec::new()], HashMap::new(), false);
    }
    let query = s.search.text.trim();
    let filtered = ext.filtered_entries(query);
    let labels = disambiguated_titles(&filtered);
    let now_ms = s.now_minute_ms();
    let day = |ms: i64| crate::view::sidebar::recent_view::local_day_cached(ms, now_ms);
    let (today, yesterday) = (day(now_ms), day(now_ms.saturating_sub(86_400_000)));
    let mut buckets: [Vec<&ExternalEntry>; 3] = Default::default();
    for entry in filtered {
        let bucket = match entry.session.updated_ms {
            Some(ms) => match day(ms) {
                d if d == today => 0,
                d if d == yesterday => 1,
                _ => 2,
            },
            None => 2,
        };
        buckets[bucket].push(entry);
    }
    let has_more = ext.has_more_for_filter() && query.is_empty();
    (buckets, labels, has_more)
}

/// Renders one external harness session row in Home's native 36 pt list-row style.
pub(super) fn external_row(
    s: &App,
    p: &Pal,
    entry: &ExternalEntry,
    label: &str,
    show_project: bool,
    stacked: bool,
) -> El {
    let ext = s.kernel.slots.get(&EXTERNAL_SESSIONS);
    let opening = ext.opening_key.as_deref() == Some(&format!("{}\0{}", entry.backend_id, entry.session.session_id));
    let project = s
        .projects
        .iter()
        .find(|proj| opencode_kit::path::same(opencode_kit::path::trim(&proj.directory), opencode_kit::path::trim(&entry.directory)));
    let folder = opencode_kit::path::basename(&entry.directory);
    let proj_name = project
        .map(|p| p.name.clone())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| if folder.is_empty() { entry.directory.clone() } else { folder.to_owned() });
    let avatar = super::avatar(s, p, project, &proj_name, false, false);
    let (title_font, project_font) = if stacked { (HOME_MED.lh(16.0), HOME.lh(16.0)) } else { (HOME_MED, HOME) };
    let title_el = text(label.to_owned())
        .font(title_font)
        .color(p.text)
        .truncate()
        .shrink()
        .min_w(0.0)
        .dir(rune::Direction::Auto);
    let project_el = show_project.then(|| {
        text(proj_name)
            .key("ext-project")
            .font(project_font)
            .color(p.muted)
            .truncate()
            .shrink()
            .min_w(0.0)
            .dir(rune::Direction::Auto)
    });

    let labels = if stacked && show_project {
        col().key("labels").grow(1.0).shrink().min_w(0.0).self_start().mt(8.0).child(title_el).children(project_el)
    } else {
        let mut r = row().key("labels").grow(1.0).shrink().min_w(0.0).gap(ROW_GAP).center_y().child(title_el);
        if let Some(proj) = project_el {
            r = r.child(proj);
        }
        r
    };

    let badge_text = if opening {
        "Opening…".to_owned()
    } else {
        entry.backend_name.clone()
    };
    let tail = short_tail(&entry.session.session_id, 8);
    let badge = row()
        .key("ext-badge")
        .gap(6.0)
        .center_y()
        .child(
            row()
                .key("ext-harness-pill")
                .h(20.0)
                .px(6.0)
                .center_y()
                .radius(4.0)
                .fill(p.layer1)
                .child(text(badge_text).font(UI_SMALL).color(p.muted)),
        )
        .child(
            text(tail)
                .key("ext-id-tail")
                .font(UI_SMALL)
                .color(p.faint)
                .dir(rune::Direction::Ltr),
        );

    let backend_id = entry.backend_id.clone();
    let directory = entry.directory.clone();
    let session_id = entry.session.session_id.clone();
    let title_opt = entry.session.title.clone();
    let key = format!("ext-row-{}-{}", entry.backend_id, entry.session.session_id);
    let a11y_label = format!("{} ({})", label, entry.backend_name);

    row()
        .key(key)
        .role("button")
        .label(a11y_label)
        .w_full()
        .h(if stacked && show_project { 48.0 } else { 36.0 })
        .px(12.0)
        .gap(ROW_GAP)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .pointer_buttons([rune::PointerButton::Middle])
        .on_press_tx(move |s: &mut App, tx: &mut Tx| {
            let background = opens_in_background(tx);
            s.open_external_session(
                backend_id.clone(),
                directory.clone(),
                session_id.clone(),
                title_opt.clone(),
                background,
                false,
                tx,
            );
        })
        .child(avatar)
        .child(labels)
        .child(badge)
}

/// Merge OpenCode sessions and external harness sessions chronologically (newest first) within a day.
#[allow(clippy::too_many_arguments)]
pub(super) fn append_day_rows<'a>(
    s: &App,
    p: &Pal,
    mut list: El,
    native_rows: &[&'a opencode_kit::model::SessionInfo],
    external_rows: &[&'a ExternalEntry],
    ext_labels: &HashMap<(&'a str, &'a str), String>,
    show_project: bool,
    stacked: bool,
    row_of: &impl Fn(&opencode_kit::model::SessionInfo) -> El,
) -> El {
    enum MergedRow<'b> {
        Native(&'b opencode_kit::model::SessionInfo),
        External(&'b ExternalEntry),
    }
    let mut merged: Vec<(i64, usize, MergedRow<'a>)> = Vec::with_capacity(native_rows.len() + external_rows.len());
    for (idx, &ses) in native_rows.iter().enumerate() {
        merged.push((s.recent_page.active_ms(ses), idx, MergedRow::Native(ses)));
    }
    let ext_base = merged.len();
    for (idx, &ext_entry) in external_rows.iter().enumerate() {
        merged.push((ext_entry.session.updated_ms.unwrap_or(i64::MIN), ext_base + idx, MergedRow::External(ext_entry)));
    }
    merged.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    for (_, _, item) in merged {
        match item {
            MergedRow::Native(ses) => {
                list = list.child(row_of(ses).mb(1.0));
            }
            MergedRow::External(ext_entry) => {
                let key = (ext_entry.backend_id.as_str(), ext_entry.session.session_id.as_str());
                let label = ext_labels.get(&key).map(String::as_str).unwrap_or(ext_entry.session.session_id.as_str());
                list = list.child(external_row(s, p, ext_entry, label, show_project, stacked).mb(1.0));
            }
        }
    }
    list
}

/// Quiet pagination row at the bottom of the All-sessions list when more external pages exist.
pub(super) fn load_more_row(s: &App, p: &Pal) -> El {
    let loading = s.kernel.slots.get(&EXTERNAL_SESSIONS).loading_more;
    let label = if loading { "Loading more external sessions…" } else { "Load more external sessions" };
    let mut r = row()
        .key("home-external-more")
        .role("button")
        .label(label)
        .w_full()
        .h(32.0)
        .px(12.0)
        .mt(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .child(text(label).font(UI_SMALL).color(if loading { p.faint } else { p.muted }));
    if !loading {
        r = r
            .hover(p.hover)
            .press(p.pressed)
            .on_press_tx(|s: &mut App, tx: &mut Tx| s.load_more_external_sessions(tx));
    }
    r
}
