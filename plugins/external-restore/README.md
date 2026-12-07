# External restore picker (not registered)

This directory has no `plugin.toml` or window entry point. It exposes
`registerExternalRestore(ctx, hooks)` for a caller with explicit transport and
guarded navigation, and `registerExternalRestoreWithServer(ctx, openBoundTab)`
to supply the Rune HTTP transport without supplying navigation. Neither is
called automatically.

The hooks use these **in-memory** values, not wire schemas:

- `discover({server, directory, projectId?})` returns `{status: "ok", server,
  directory, projectId?, adapters: [{id, label, canList}]}` for the configured
  harnesses.
- `list({server, directory, adapterId})` returns `{status: "ok", server,
  directory, adapterId, sessions: [{externalId, directory, title?, updatedAt?}]}`.
  Each row must belong to the captured directory. If listing fails, the picker
  lets the user enter an exact ID. `updatedAt` is display text.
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

`api.js` implements the catalog GET `/api/experimental/external-session` and
the open POST `/api/experimental/external-session/open` from OpenCode commit
`3d02e4aa6b2013c5775bcda328466de05648af10`. Each request uses the captured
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
again. The current API does not list sessions or request workspace placement;
its adapters only allow exact-ID entry.

The open response must also confirm the selected IDs and `readOnly: true`,
`history: "unavailable"`. These fields confirm the opener response, **not**
that the destination view is persistently read-only. Do not add a manifest
or enable the command until the session view can verify that metadata and
block ordinary composer submission. Rune's existing `Tabs.Open`
returns a tab ID when it **queues** an open, not when the target route is
confirmed. Its normal session view also enables the ordinary composer; the
caller must not substitute an unguarded `Tabs.Open(binding)` for `openBoundTab`.
The real integration needs a verified safe view that identifies the external
binding and explains unavailable replay. This picker does not implement a
composer or any prompt send. Cancel discards the picker result; it cannot undo
an already-dispatched restore.

See [the native read-only integration gate](RUNE-READ-ONLY.md) for the staged
session read model and the route, composer, and shortcut wiring that remains.

## Run the recording fixtures

From the Rune repository root, with Node.js 22 or newer:

```sh
node --test plugins/external-restore/{recording,api}.test.cjs
```

The fixtures record picker and dialog calls and assert the exact
`Server.RequestAsync` arguments, project matching, and fail-closed response
handling. They do not start a native Rune window, server, or harness process,
or verify real navigation. The `.cjs` fixtures are not Rune plugin scripts.
