# Rune external first send (explicit opt-in)

This is a separate text-only dialog for a guarded, already-open external
session. The ordinary composer remains unavailable on the wrapper.
Selecting or restoring a session never opens this dialog or sends a prompt.
Enable `--external-session-restore --external-first-send` in an attended
Rune window to let the selected live server qualify the exact restored
adapter, such as `codex-acp`. Both flags are off by default. A headless run
still needs the rooted `--harness-writes` opt-in. Rune uses the selected
connection's authentication, does not follow redirects, and refuses to
qualify an authenticated plaintext server outside loopback.

The separate `--external-first-send-fixture` flag still requires
`--external-session-restore`, rooted `--harness-writes`, an explicitly
selected, unauthenticated `http://127.0.0.1:<port>` server, and the synthetic
`fixture-first-send` adapter.

## Integration seam

An isolated fixture can call `registerFirstSendFixture(ctx, hooks)` once per
window. It returns `null` without an explicit `fixtureEnabled()` result of
`true`. Put the returned `openFromGuardedAction()` behind a deliberate action
on the already verified read-only view. Do not call it from a picker event,
restore completion or unqualified direct link. The fixture remains opt-in;
leave the real server's adapter approval and flags alone.

The hook `readBinding()` must return `null` unless the selected live connection
still qualifies: the route guard has verified the read-only wrapper, the
selected server advertises the marker and all four POST operations for the
negotiated send protocol,
and the wrapper matches the saved external adoption in the selected project's
directory on that server. It returns the in-memory
tuple `{server, directory, projectId, sessionId, adapterId, externalId, stamp,
canSend}` with `policyId`, `policyRevision`, and `policyDisclosure` only when
`canSend` is true. A missing `protocolVersion` means v1 (`first-send-*`). Rune
prefers v2 (`send-*`) when the server advertises it. The native binding also
provides `multiTurn` and, for a positive v2 capability, `nextTurn`.
`approvalMode: "reject-effect-v1"` is present only for a live v2 operator grant
whose capability names that mode and whose OpenAPI document advertises both
`send-approval-pending` and `send-approval-reply`. Rune refuses unknown modes
and the old `interactiveApprovals` field. A fresh capability must agree with
the native binding about the mode before Rune offers a draft.
`server` is Rune's explicit live server key. Keep the opaque
IDs exact. `stamp` must change when the route or connection changes, including
when a connection is replaced under the same key or when switching away and
back. Notify `bindingChanged` when that proof changes. This prototype checks
the full tuple and stamp again before acting and after asynchronous replies.
Do not implement the hook with only a cached picker result or only a marker:
the marker does not contain the adapter or opaque external ID.

The native `ExternalRestore` service supplies this current-binding proof
only after verifying the exact marked handoff. A positive capability must
carry a valid policy; a denied capability can qualify only for reading an
existing attempt or reservation, or for a v2 slot with prior-turn history.
After restoring the wrapper again, use **View external send status** (v2)
or **View first-send status** (v1) to inspect that receipt even if the old plugin VM
or connection is gone. It never offers the draft or send controls. The
ordinary dock stays read-only, including for direct opens.

## Review and recovery

- The selected connection receives the bare DTOs from the external send HTTP
  contract, using one explicitly encoded `directory` query and
  the existing authentication. `Review draft` sends the exact text to that
  OpenCode server to prepare a short-lived review; it does not contact the
  external harness. No ordinary prompt, Stop, or transcript action is exposed.
- The native multiline field has no submit handler. The distinct review
  dialog shows the exact destination, plain-text reviewed policy disclosure,
  and draft with quoted lines. The native grant, dialog capability, and review
  must agree on policy ID, revision, and disclosure. The dialog
  requests initial focus on **Cancel** using the native `autofocus` prop.
  Cancel or Escape discards that review and keeps the draft. Closing the
  editor or leaving the guarded route clears its draft. **Send once** echoes
  only the reviewed policy ID and revision with the token and exact draft.
  V2 also sends the review's attempt ID and turn. The dialog consumes the
  active review locally before dispatch; it cannot reuse
  expired reviews, stale actions, or tokens this window has already shown.
- With `approvalMode: "reject-effect-v1"`, Rune sends the mode with the review
  request and requires a separate approval token that **Send once** echoes.
  While Rune awaits that send, it checks for a command approval on the same
  binding. The dialog shows the complete command, working directory, and any
  reason as plain text. A request must specify `rejectEffect`: `decline`
  focuses **Deny** and refuses only that command; `cancel` focuses **Deny and
  stop turn** and stops the turn in the external harness. Neither undoes prior
  work. **Allow once** runs only the displayed command and grants no future
  permission. Neither choice is retried, even if the response is lost. A
  cancelled acknowledgement can permit **Compose next message** if the server
  allows another turn and the next slot is verified. Closing the dialog,
  leaving the guarded route, or losing the server connection discards the
  token and stops polling without deciding the request or stopping the turn.
  Rune does not log or save the token or command approval details. V1 and v2
  without the approval mode do not poll.
- A typed busy refusal is pre-dispatch. Read status after the writer releases,
  then deliberately prepare a fresh review. If a policy changed or could not
  be verified, the old proof cannot be reused, even after a status read.
  Correct the policy and restore the exact session before taking a fresh
  review. A lost or untrusted confirm reply
  triggers only a separate status read on the still-current binding. If the
  route has changed, no follow-up request is sent by that journey. Negative
  or unavailable status never releases a local uncertain attempt. The
  window remembers that lock across wrapper recreation for the same target;
  the server, not the window, owns the durable fence.
- In v2, an acknowledgement on a status read resolves a local uncertainty
  only when both the attempt ID and turn match. The reply is not recoverable
  from status. A direct acknowledgement may show a bounded plain-text reply
  for the current dialog only. Closing the dialog, leaving the route, or
  choosing **Compose next message** discards it. That next-turn action checks
  a fresh capability and status before offering a blank draft and fresh review.
  It is never offered on a status-only binding or for an unresolved attempt.
- In v1, a prior attempt blocks sending. In either protocol, an ACP
  acknowledgement reports a stop reason, not task success. No raw server
  error, bearer review token, draft, or ephemeral reply is written to a log.
  The recording fixture checks request structure and whether the synthetic
  draft and review token matched.

## Verification

```sh
node --test plugins/external-restore/*.test.cjs
node scripts/guardrails/plugin-props.mjs
```

These checks exercise the transport, controller, and dialog contributions
with a recording `Server.RequestAsync` and dialog host. The native prop path
is `ui.field` in `apps/desktop/src/plugin_host/ui/{nodes,code_field}.rs` and
`ui.button` in `crates/opencode-plugin-runtime/src/ui_nodes.rs`. The stock
`Dialog.ConfirmAsync` is not used: its native renderer focuses Confirm.

The recording checks do not prove native focus, multiline keyboard input,
scrolling long reviews, or host/HTTP composition. In an isolated fixture, verify that
Enter inserts a newline in the editor, the review starts on Cancel and Enter
there only cancels, Escape retains the draft, and deliberate Send produces
one exact fixture attempt. Also check that a server switch invalidates the
review and that a lost reply produces only a separate status read. Do not use
a real adapter, real account, or production server for that exercise.
