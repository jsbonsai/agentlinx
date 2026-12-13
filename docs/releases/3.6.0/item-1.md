# Draft merge request — item 1: receipts and holds are visible

Branch: `receipts-and-holds-visible`, based on `main` at `2645ca4`.
Feature commit: `54fc372`.

## What this changes and why

A sender could not answer "what became of my message?" from its own machine: the hub kept
receipts in memory and only the room owner's CLI could read them, after a local RPC. A peer seat
on another host saw a `held` or `stopped` sentence and nothing else, and the owner gate named
`agentlinx resume <name> <name>` as a placeholder instead of the command that lifts it.

1. **The sender keeps a metadata-only record.** `src/receipt-outbox.ts` writes
   `<state dir>/receipts.json` (0600, atomic write): `accepted` on send, then every hub receipt
   the seat sees — `delivered`, `read`, `held`, `expired`, `rejected`. `agentlinx receipts <id>`
   falls back to that file when no hub answers this machine, so the answer needs no connection
   and wakes no agent. A receipt that arrives after the sender's wait ended (a hold that expired
   later) updates the same record. Ids, peer names, states and short reason codes only; never
   message text.
2. **The owner gate names its own command.** The `threadWarnAt` warning (45 of 50) and the
   refusal at `THREAD_STOP_AT` (50) carry the exact `agentlinx resume "<a>" "<b>"`, with the pair
   bound from the authenticated connection; `classifyRefusal` also names `agentlinx release <id>`
   for a hold, so `releases` is actionable rather than a placeholder.
3. **`status --json` shows the hold per pair.** `threads[].heldMessages[]` = id, chars, heldAt,
   expiresAt, next to `count` and `sinceOwner`.
4. **Expiry is its own state.** A hold or offline-queue expiry is `expired`, not a generic
   rejection.
5. A released hold now sends the sender a late positive receipt, so its own record turns
   `held -> delivered`.

No wire or protocol change: receipts are still the hub's own sentences (`delivered`, `held for
the owner`, ...), and the 140-character message field is untouched.

## Evidence

Test file: `tests/regression/sender-receipts-and-limits.test.mjs` (real mutual-TLS nodes, no
models, no agent woken). It covers the late-receipt path, the 45 warning with the exact command,
the 50 stop, and the CLI reading the sender's own record.

Failing run, with only `src/` and `bin/` reverted to the parent commit (test file kept):

```
✖ REGRESSION WO-002 A/B: the sender's own receipt record (71.2ms)
✖ REGRESSION WO-002 C: warned at 45, stopped at 50 with the resume command (62.3ms)
ℹ tests 3
ℹ pass 0
ℹ fail 3
✖ A: accepted then held at once, and the CLI names the exact release command
✖ B: a hold that expires turns the sender's record to expired, not silently held
✖ the 45th message warns the sender, the 49th holds, the 50th stops and names resume
```

Passing run:

```
✔ REGRESSION WO-002 A/B: the sender's own receipt record (1687.7ms)
✔ REGRESSION WO-002 C: warned at 45, stopped at 50 with the resume command (251.6ms)
ℹ tests 3
ℹ pass 3
ℹ fail 0
```

Project runner, not a bare `node --test`:

```
node --import tsx --import ./tests/helpers/isolate-env.mjs --test tests/regression/sender-receipts-and-limits.test.mjs
```

Also run:

- `npx tsc --noEmit` — clean.
- `npm test` — 50/50 pass.
- `npm run smoke` — `✓ smoke passed`.
- `npm run ci` — unit and integration green; regression 638/661 with four failures that
  reproduce on an unmodified checkout of this clone (a `git archive 2c3693e` object the scrubbed
  history no longer has, and three install-path checks). Not caused by this change.

## Known limits / not verified

- `tests/regression/presence-and-receipts.test.mjs` cannot run in this clone at all: its
  `before()` unpacks a pre-3.5.5 peer from `git archive 2c3693e`, which is no longer an object
  here. The receipt assertions in that suite were reviewed by reading, not executed.
- The sender's record is written synchronously on each send and each receipt; it is a small
  append-in-place document capped at 500 ids / 7 days. If that ever shows up as hot, it should
  become a single-writer queue.
- Nothing was pushed; there is no CI run link for this branch.

## Reviewer checklist

- [ ] `receipts.json` is 0600 and contains no message text (grep the test's assertion).
- [ ] A `delivered`/`read` receipt's event list is unchanged for existing callers.
- [ ] The stop refusal still classifies as `thread-stop` (the sentence gained a suffix; matching
      is by `includes`).
- [ ] `status --json` gained `heldMessages[]` only; `held` and `stopped` are unchanged.
