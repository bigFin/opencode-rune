# Rune read-only session view: native integration gate

OpenCode commit `d01f047804971a34bce48241a804e096b3cb6370` projects
`experimental: { readOnly: true }` on ordinary `session.get` and `session.list`
records for external wrappers, even when discovery is disabled. Rune retains
that marker and uses it to guard the session dock and its actions. The picker
is still unregistered. `Tabs.Open` acknowledges a queued request, not a
scope-checked session route commit; do not use it for external restore.

## Native guard

`session/meta/access.rs` checks the route version, server key, exact local
session ID, and live connection identity. A new route is protected even before
the polling system starts its read. A completed exact GET can enable composition
only after the selected connection has advertised the marker or recognized stock
OpenAPI contract. Cached rows and observations can withhold access, never grant
it. Rune remembers positive markers by server key and session ID, even after
closing the tab; later omission doesn't clear them.

The whole mutating composer dock is replaced while access is pending, read-only,
or unverified. The ordinary transcript stays available. Send, queue, and file
attachment entry points check again rather than relying on missing UI. A saved
outbox row for a different session waits for its own exact read; it does not
inherit the foreground session's decision. Existing rows stay queued if that
read doesn't qualify; reopening the destination and using Retry, or reconnecting,
can trigger a new read.

## Constraints for future navigation work

1. **Enroll the destination before its first frame.** Put one read guard in a
   window `StateSlot`. Create its ticket from the server key, exact local
   session ID, and a fresh route/connection generation, before the route
   becomes visible or focus can reach `prompt`. In Desktop, start at
   `session/meta/open.rs` (`open`, `open_now`) and
   `workspace/lifecycle/restore.rs::set_route`; launch `boot.rs::connect`
   opens an already-visible restored route later. `shell/tabs/actions.rs::select_tab` switches
   server before it calls `open`; `workspace/servers/runtime.rs::switch` and
   reconnect/connection replacement must invalidate old tickets, including
   when a replacement uses the same key. Recover adoption for persisted tabs
   in `tabs.info` or an equivalent server-and-ID-keyed record that survives
   closing the tab. For a direct URL on a qualified server, enroll even if
   the tab isn't saved or listed. An adopted deep link must retain its server:
   the existing `workspace/system/deep_links/session.rs` probes several
   servers for legacy links and is not an authority for an adopted target.

2. **Read through the selected connection.** Add a dedicated ticketed
   request/reply near `Request::Info` / `Request::Lookup` in
   `opencode-kit/src/client/{wire,worker}.rs`, or a window job with equivalent
   ticket checks. Send `GET /api/session/<encoded local session ID>` only to
   that server and pass the successful envelope (or failure) to
   `SessionAccess::complete_get`. `Incoming::Info` currently merges into a
   shared display cache and does not return the originating request's
   generation; `Request::Lookup` also suppresses transient failures. Do not
   unlock from either, from a list row, from SSE, or from an HTTP success
   that does not describe the target session. Mint a new ticket on explicit
   retry and on each re-entry. A known positive marker must not be erased by
   a later cache row that omits it.

3. **Use one access decision in the renderer and action boundaries.**
   `shell/view/composer.rs::composer_dock` builds the queue separately from
   the editor and does not consult `App::has_composer`. Replace the whole
   mutating dock for protected sessions with a noninteractive status that
   distinguishes checking, read-only and unverified; keep the transcript
   readable. Include access in the composer's region inputs. Use the same
   decision in `shell/menus/add_menu.rs::has_composer` and before autofocus
   in `open_now`. At action time, reject before any mutation in
   `session/inbox/send.rs::submit_mode` (before the held-submit and alternate
   steer logic), the standalone `session/inbox/queue` delivery/edit/steer
   boundaries, and `session/composer/attachments.rs` attachment entry points.
   Audit clipboard/paste (including the Windows async image path), drag/drop,
   plugin composer mutations, and inputs already queued from the previous
   route; hiding widgets alone doesn't gate them. A delivery action must
   check its target, not the tab currently focused, so an adopted tab cannot
   block unrelated ordinary outbox work. Keep the server's own read-only
   enforcement independent of the UI.

Only a fresh, matching get with an omitted marker may clear an **adopted,
qualified** view. Establish qualification independently for the selected
connection; catalog availability, server version alone and marker omission
cannot do it. On an unqualified older server, a known adopted ID remains
protected even if the marker is omitted. Existing unenrolled legacy sessions
keep their current behavior unless a marker is seen. An unknown wrapper on
an older server that supplies neither a marker nor an adopted ID cannot be
distinguished from an ordinary legacy session by the client; that server is
not eligible for unrestricted external restore.

Before enabling the opener, use a disposable native window to exercise a
direct link and a restored tab before the GET settles, two servers with the
same session ID, stale/failed GET and manual retry, positive wrapper reads,
qualified ordinary reads and unqualified legacy sessions. Verify no attach,
send, or steer can be triggered by keyboard, drop, or a stale callback while
protected. The marker has no external ID or adapter label; don't invent
conversation metadata from it.

## Verify the staged model offline

The tests live alongside `SessionAccess` and exercise the actual model.
With a populated Rune workspace cache, run
`cargo test --offline --locked -p opencode-kit --lib model::session_access::tests`.
To run the same tests with only the cached Rust toolchain and `serde_json`,
run this from the Rune checkout in Bash:

```sh
(
    set -eu
    scratch=$(mktemp -d /tmp/opencode/rune-read-model.XXXXXXXX)
    trap 'rm -rf "$scratch"' EXIT
    mkdir "$scratch/src"
    cat > "$scratch/Cargo.toml" <<'EOF'
[package]
name = "rune-read-model-fixture"
version = "0.0.0"
edition = "2024"

[dependencies]
serde_json = "=1.0.154"
EOF
    printf '#[path = "%s/crates/opencode-kit/src/model/session_access.rs"]\nmod session_access;\n' \
        "$PWD" > "$scratch/src/lib.rs"
    CARGO_TARGET_DIR="$scratch/target" cargo test --offline --manifest-path "$scratch/Cargo.toml" --lib
)
```

This standalone check does not compile the full model crate or a native UI.
The desktop route and action tests live beside `session/meta/access.rs`;
run them with `cargo test --locked -p opencode-desktop --lib
session::meta::access::tests` in the isolated checkout.
