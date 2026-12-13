# Re-running the 3.6.0 checks without me

Every branch is local (nothing is pushed). Commits are listed oldest last within each item.
Branches are stacked: item 2 is based on item 1, item 3 on item 2, item 4 on item 3, item 5 on
item 4 — but they can also be read independently, each item commit touches one area.

| Item | Branch | Feature commit | Notes / MR body |
|---|---|---|---|
| 1 — receipts and visible holds | `receipts-and-holds-visible` | `54fc372` | `c1aef32` → `item-1.md` |
| 2 — queryable audit + rotation guard | `queryable-audit` | `d3d3f37` (log `--id`), `9a5bcde` (rotate guard) | `6558047` → `item-2.md` |
| 3 — ask and answer | `ask-and-answer` | `77ca784` | `2f29309` → `item-3.md` |
| 4 — fileInbox relay receipt | `file-relay-inbox` | `95aaaaf` | `50776f9` → `item-4.md` |
| 5 — identity rename | `identity-rename` | `fc4353c` (includes `item-5.md`) | — |

## One command that runs everything

```bash
cd <repo>
git checkout identity-rename
npx tsc --noEmit && npm test && npm run smoke \
  && node --import tsx --import ./tests/helpers/isolate-env.mjs --test \
     tests/regression/sender-receipts-and-limits.test.mjs \
     tests/regression/audit-message-path.test.mjs \
     tests/regression/audit-rotate-suggestion.test.mjs \
     tests/regression/ask-and-answer.test.mjs \
     tests/regression/file-inbox-relay.test.mjs \
     tests/regression/file-ack-compat.test.mjs \
     tests/regression/identity-rename.test.mjs
```

Expected: typecheck silent, `npm test` 33/33, smoke `✓ smoke passed`, and the seven files
`pass 20 / fail 0` (3 + 2 + 3 + 2 + 3 + 4 + 3 tests).

A single file (the project runner, never bare `node --test`, which fails with
`ERR_MODULE_NOT_FOUND`):

```bash
node --import tsx --import ./tests/helpers/isolate-env.mjs --test tests/regression/<file>.test.mjs
```

The wider suite, with this clone's pre-existing failures called out:

```bash
npm run test:regression   # 674 tests: 651 pass, 4 fail, 12 cancelled — see below
npm run test:integration  # 49/50 pass, 0 fail (1 cancelled by design)
```

The four regression failures on every branch (and on an unmodified checkout of this clone): the
scrubbed history no longer contains the `git archive 2c3693e` object that
`tests/regression/presence-and-receipts.test.mjs` unpacks, and three install-path checks fail in
this sandbox. The twelve cancellations all come from that one file. `deny <numeric-id> …` in
`s5b-cli-write-verbs` is a load-sensitive flake and passes alone (20/20).

## Proving a test fails without its change

Each item's commit message names its file. To see the failure, rewind only the sources and keep
the test, e.g.:

```bash
git checkout <branch>
git checkout HEAD~1 -- src bin            # or the specific files named in the commit message
node --import tsx --import ./tests/helpers/isolate-env.mjs --test tests/regression/<file>.test.mjs
git checkout HEAD -- src bin              # restore
```

The failure counts recorded in each `NOTES-ITEM*.md` were produced exactly this way.

## What I could not verify here

- Nothing is pushed: there is no CI run for any branch.
- `tests/regression/presence-and-receipts.test.mjs` cannot run in this clone (missing git
  object), so its receipt/presence assertions were read, not executed.
- The fleet's live hub was never touched; only test hubs on random loopback ports.
