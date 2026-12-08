# Rune external first send (guarded fixture only)

This is a separate text-only dialog for a guarded, already-open external
session. The ordinary composer remains unavailable on the wrapper.
Selecting or restoring a session never opens this dialog or sends a prompt.
The bundled restore picker can expose it only in the rooted, opted-in
loopback fixture, for the synthetic `fixture-first-send` adapter. There is
no production adapter approval.

## Integration seam

An isolated fixture can call `registerFirstSendFixture(ctx, hooks)` once per
window. It returns `null` without an explicit `fixtureEnabled()` result of
`true`. Put the returned `openFromGuardedAction()` behind a deliberate action
on the already verified read-only view. Do not call it from a picker event,
restore completion or unqualified direct link. The fixture remains opt-in;
leave the real server's adapter approval and flags alone.

The hook `readBinding()` must return `null` unless the selected live connection
still qualifies: the route guard has verified the read-only wrapper, the
selected server advertises the marker and the four first-send POST operations,
the wrapper matches the saved external adoption, and the placement is the
canonical local project, not a remote workspace. It returns the in-memory
tuple `{server, directory, projectId, sessionId, adapterId, externalId, stamp,
policyId, policyRevision, policyDisclosure}`. `server` is Rune's explicit live server key. Keep the opaque
IDs exact. `stamp` must change when the route or connection changes, including
when a connection is replaced under the same key or when switching away and
back. Notify `bindingChanged` when that proof changes. This prototype checks
the full tuple and stamp again before acting and after asynchronous replies.
Do not implement the hook with only a cached picker result or only a marker:
the marker does not contain the adapter or opaque external ID.

The native `ExternalRestore` service supplies this current-binding proof
only after verifying the exact marked handoff and validating the positive
capability policy. The existing read-only dock stays in force for all other
inputs and for direct opens.

## Review and recovery

- The selected connection receives only the four bare DTOs from the external
  first-send HTTP contract, using one explicitly encoded `directory` query and
  the existing authentication. `Review draft` sends the exact text to that
  OpenCode server to prepare a short-lived review; it does not contact the
  external harness. No ordinary prompt, tool approval, Stop, or transcript
  action is exposed.
- The native multiline field has no submit handler. The distinct review
  dialog shows the exact destination, plain-text reviewed policy disclosure,
  and draft with quoted lines. The native grant, dialog capability, and review
  must agree on policy ID, revision, and disclosure. The dialog
  requests initial focus on **Cancel** using the native `autofocus` prop.
  Cancel or Escape discards that review and keeps the draft. Closing the
  editor or leaving the guarded route clears its draft. **Send once** echoes
  only the reviewed policy ID and revision with the token and exact draft. It
  consumes the active review locally before dispatch; it cannot reuse
  expired reviews, stale actions, or tokens this window has already shown.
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
- A prior attempt blocks sending. An ACP acknowledgement reports a bounded
  stop reason, not task success. No raw server error, bearer review token or
  draft is written to a log. The recording fixture retains only structural
  checks and whether the synthetic text and token matched.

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
