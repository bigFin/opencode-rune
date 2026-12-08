# External session picker

The bundled picker uses the native external-restore opt-in and guarded
navigation. It can browse scoped Codex listings even when the server cannot
create new wrappers. A browse-only row only selects an ID; it never sends a
request. Existing local wrappers are reopened from the ordinary OpenCode
session list, not by restoring them again. Antigravity remains manual exact-ID.

The hooks use these **in-memory** values, not wire schemas:

- `discover({server, directory, projectId?})` returns `{status: "ok", server,
  directory, projectId?, adapters: [{id, label, canList, canRestore}]}` for the
  configured harnesses. Listing and exact restore are independent.
- `list({server, directory, adapterId})` returns `{status: "ok", server,
  directory, adapterId, sessions: [{externalId, directory, title?, updatedAt?}]}`.
  Each row must belong to the captured directory. If listing fails, the picker
  only offers exact ID entry if the adapter advertises exact restore.
  `updatedAt` is display text.
- `restore({server, directory, projectId?, adapterId, externalId})` returns
  `{status: "restored", server, directory, projectId?, adapterId, externalId, sessionId}`
  only for a confirmed binding. The client adapter must verify the actual
  response and must not fill in missing confirmation from its request.
  For refusals, it can return `busy`, `not-found`, `unsupported`, `unavailable`,
  or `timeout` in `status`; all other results fail closed.
- `openBoundTab(binding, isCurrent)` uses the verified local `sessionId` and
  explicit `server` (never the external ID). It must check `isCurrent()` before
  committing navigation, and return `true` only for an observed, safe open of
  that binding. A missing or failed acknowledgement offers navigation retry
  with the same binding, not another restore.

## HTTP transport

`api.js` implements the external-session catalog GET and the `/list` and
`/open` POSTs. Each request uses the captured
Rune server key and only `?directory=<encoded captured directory>` for scope.
It uses the existing connection and authentication; it neither retries nor
switches servers. The explicit GET timeout also bypasses Rune's retrying
`get_text_ready` helper.

The response must confirm the exact directory, `workspaceID: null`, and the
project ID when Rune knows it from a routed session on the same server and
directory. If Rune doesn't know the ID, the validated catalog supplies the
expected ID for the open response. A canonicalized path that differs from
the captured string is refused rather than guessed. An empty catalog shows
no harness; if the server was still starting, reopening the picker can check
again. Refresh and explicit Open each re-read the scoped catalog before any
list refresh or restore. Open never dispatches when that check fails or no
longer confirms the selected path. Responses from a dismissed or superseded
picker never advance it. The server remains authoritative if availability
changes after the check.

The open response must also confirm the selected IDs and `readOnly: true`,
`history: "unavailable"`. These fields confirm the opener response, **not**
that the destination view is persistently read-only. The native handoff must
verify that marker on the exact local session and keep the ordinary composer
blocked. The picker does not send a prompt. Cancel discards the picker result; it cannot undo
an already-dispatched restore.

See [the native read-only integration gate](RUNE-READ-ONLY.md) and the
[fixture-only first-send restrictions](RUNE-FIRST-SEND.md).

## Run the recording fixtures

From the Rune repository root, with Node.js 22 or newer:

```sh
node --test plugins/external-restore/{recording,api}.test.cjs
```

The fixtures record picker and dialog calls and assert the exact
`Server.RequestAsync` arguments, project matching, and fail-closed response
handling. They do not start a native Rune window, server, or harness process,
or verify real navigation. The `.cjs` fixtures are not Rune plugin scripts.
