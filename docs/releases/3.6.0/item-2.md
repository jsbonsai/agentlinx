# Draft merge request — item 2: queryable audit

Branch: `queryable-audit`, based on item 1 (`receipts-and-holds-visible`, `c1aef32`).
Feature commit: `d3d3f37`.

## What this changes and why

`agentlinx log` could filter by pair, time and type, but a message's own story was split: the hub
audited `message_held` / `message_released` / `message_denied` / `message_hold_expired`, and the
send and the delivery lived only in the 0600 thread journal, which is per session and carries the
body. So "what happened to message X" could not be answered from the audit log, and there was no
query by id at all.

1. **Two records close the path.** The hub now audits `message_sent` (id, pair, sender, `chars`)
   before the owner gate, and `message_delivered` (id, pair) when a frame actually reaches a live
   target. Both are metadata only: the journal still holds the body.
2. **`agentlinx log --id <message-id>`** selects one message's records. A released hold is re-sent
   under a fresh id, and `message_released` already names both (`heldId`, `messageId`), so the
   query follows that pair in either direction until nothing new matches — `--id <held id>` and
   `--id <released id>` both return the whole path.
3. **Output stays bounded.** `--limit` remains the newest-N control (default 200) and is now
   capped at 2000; each printed record is truncated to 160 characters; `--pair`, `--since`,
   `--type` and `--limit` still combine and the file is only ever read.
4. The new event types are declared in `AuditEventType` and added to the event table in
   `docs/security.md`, which the union-completeness test enforces.

## Evidence

Test file: `tests/regression/audit-message-path.test.mjs` (real mutual-TLS nodes, no models).

Failing run, with only `src/` and `bin/` at `main` (test file kept):

```
ℹ tests 2
ℹ pass 0
ℹ fail 2
✖ sent -> held -> released -> delivered, by --id, and never the body
✖ --pair with --since keeps the thread and excludes the old record; --limit caps
```

Passing run:

```
✔ REGRESSION WO-002 D: one message's path is reconstructable from audit.log alone
ℹ tests 2
ℹ pass 2
ℹ fail 0
```

The test drives a real hold and release and asserts the exact record sequence
`message_sent, message_held, message_released, message_delivered`, that the release's two ids
differ and that the delivery uses the released id, that `--pair` + `--since 1h` excludes a
2-hour-old seeded record, that `--limit 1` returns one, and that neither the JSON nor the human
output contains the body marker.

Also run:

- `npx tsc --noEmit` — clean.
- `npm test` — 33/33 pass. `npm run test:integration` — 49/50 pass, 0 fail (1 cancelled by design).
- `npm run test:regression` — 639 pass / 5 fail. Four are the clone's pre-existing failures (a
  `git archive 2c3693e` object the scrubbed history lost, three install-path checks); the fifth
  (`deny <numeric-id> …`) is a known load-sensitive flake in this suite and passes alone (20/20).
  The first run of this branch did catch one real regression — the event-table check — which is
  fixed here.

## Volume tradeoff (accepted by the CTO before merge)

A chat-heavy room gets two extra audit lines per delivered chat/direct message. The alternative
was a query surface over the 0600 journal, which would put message content behind `log`; the
metadata lines were accepted as the right price. Added before merge: **a size guard**. Past 75%
of the hard cap, `audit.log` writes one `audit_rotate_suggested` record (`sizeBytes`,
`capBytes`, `keep`) per path per process, so a maintainer can archive the file first. It never
rotates anything; the hard cap still owns rotation.

## Known limits / not verified

- A sender's own audit log does not record its sends (that is item 1's `receipts.json`), so
  `log --id` on a client seat answers for relayed events only.
- `message_sent` is emitted only by a hub. A sender's own machine records its send in
  `receipts.json` (item 1), not in its audit log, so `log --id` on a client seat answers nothing
  for its own sends unless the hub's log is the one read.
- Not verified: the `presence-and-receipts` suite still cannot run in this clone (missing git
  object), and nothing was pushed, so there is no CI run.

## Reviewer checklist

- [ ] No new record carries message text (`chars` only).
- [ ] `--id` follows `heldId`/`messageId` and does not scan the whole file more than once per
      iteration.
- [ ] The union and the docs table both gained exactly `message_sent` and `message_delivered`.
- [ ] Existing `log --pair/--since/--type/--limit` behaviour is unchanged (the WO-003 test passes).
