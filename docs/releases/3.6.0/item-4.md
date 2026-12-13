# Draft merge request — item 4: the fileInbox relay

Branch: `file-relay-inbox`, based on item 3 (`2f29309`).
Feature commit: `95aaaaf`.

## What this changes and why

The fileInbox path already carried the controls security required: the receiver's owner names who
may send (`fileSenders`, never implied by `message`), the hub must also have granted that sender
`fileInbox`, the frame is authorized as its real origin on both roles, the file lands in the
receiver's quarantine (never its working tree), a per-sender `fileMaxBytes` and a 50 MB hard
ceiling apply, and the receiver verifies a SHA-256 and refuses a mismatch. The by-message relay
is not added anywhere.

What was missing was the receipt item 4 asks for. A successful `sendFile` returned only the
delivery hash and a `readBack` flag, so the sender could not say *what it sent* and *what the
receiver got* as two values. Now:

1. **`sentSha256` and `receiverSha256`** are on the result beside `sha256`/`readBack`. The first
   is computed over the bytes streamed; the second is what the receiver computed from the file in
   its quarantine. On success they are equal by construction — the sender refuses a difference.
2. **A mismatch fails and names both hashes**, and keeps them on the failure result; a pre-3.5.2
   receiver still returns no read-back hash, so the result says `readBack: false` rather than
   implying a verified delivery.
3. **`link_send_file` says it** on both surfaces (pi extension and MCP), e.g. `the sender computed
   <a> and the receiver recomputed <b> from its own disk; the two match`.

## Evidence

Test file: `tests/regression/file-inbox-relay.test.mjs` — real mutual-TLS hub and two seats, plus
a real `TransferReceiver` for the tamper case.

- **unpermitted**: the receiver's owner has not named the sender → `sendFile` fails and the inbox
  is empty (nothing is written).
- **permitted**: the sender's result names its own sha and the receiver's read-back sha, they
  equal the file's sha256, `readBack: true`, and the bytes are in the quarantine byte-exact and
  not in the receiver's workspace.
- **tampered**: an offer promising one digest is followed by a chunk carrying other bytes → the
  receiver answers `ok: false`, `SHA-256 verification mismatch`, and its staging file is
  discarded rather than renamed into place.

Failing run, with `src/link-node.ts`, `index.ts` and `src/mcp-server.ts` at the parent commit
(test kept):

```
ℹ tests 3
ℹ pass 2
ℹ fail 1
✖ permitted: the sender's receipt names its own sha and the receiver's read-back sha, and they match
```

The tamper and unpermitted cases pass on the parent too — they pin controls that already existed
and must not regress.

Passing run:

```
✔ REGRESSION WO-002 G: a file lands in the inbox only for a permitted sender, with two hashes
ℹ tests 3
ℹ pass 3
ℹ fail 0
```

Also run:

- `npx tsc --noEmit` — clean.
- `npm test` — 33/33.
- `tests/integration/node-mesh.test.mjs` — 11/11 (both real file transfers).
- `file-relay-between-seats`, `transfer-sender`, `transfer-receiver-offer`, `outbound-exposure`,
  `r2-core-relay-compact-file` — 29/29.
- `npm run test:regression` — 671 tests, 648 pass, 4 fail, 12 cancelled. The four are this
  clone's pre-existing failures (missing `git archive 2c3693e` object and install-path checks);
  `presence-and-receipts` contributes the cancellations and cannot run here.

## Known limits / not verified

- The tamper test drives `TransferReceiver` directly; the end-to-end path is covered for the
  permitted and unpermitted cases, not by a hostile peer over the wire (that would need a fake
  sender node speaking the protocol).
- The size ceiling is exercised by the existing `over the cap is refused` test in
  `file-relay-between-seats` (`fileMaxBytes = 1000`), not re-tested here.
- The by-message relay remains absent, as security ruled; nothing in this change adds a path that
  pushes a file without the receiver's own grant.
- Not verified: nothing is pushed, so there is no CI link.

## Reviewer checklist

- [ ] `sentSha256` describes the streamed bytes and `receiverSha256` the read-back; `sha256` stays
      the delivery hash for older callers.
- [ ] A failed transfer still reports `sentSha256`, and a mismatch reports both.
- [ ] The tool text names both hashes, not just one.
- [ ] No new send path: only `file_offer`/`file_chunk` through the receiver's gate.
