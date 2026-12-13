# Draft merge request — item 3: ask and answer

Branch: `ask-and-answer`, based on item 2 (`9a5bcde`).
Feature commit: `77ca784`.

## What this changes and why

`link_ask` / `link_reply` already shipped the behaviour item 3 asks for: one question, a small set
of allowed answers, a wait that ends as a clear "no answer" instead of hanging, and an answer
accepted only from the peer that was asked, bound to the ask id (`REPLY <id>: <choice>`), with a
late answer still binding to its id for `askLateAnswerSec`. What was missing was the record an
operator can query afterwards, and real-node coverage of the timeout.

1. **Asks are auditable.** `ask_sent`, `ask_answered` and `ask_expired` carry `askId`, `peer`,
   `timeoutSec`, the number of allowed answers and the chosen choice — never the question text.
   They join the event table in `docs/security.md`, so `agentlinx log --id <ask id>` (item 2)
   reconstructs the decision.
2. **The acceptance is pinned on real seats.** Two mutual-TLS nodes, brokers wired the way the
   extension and the MCP server wire theirs:
   - a peer that never answers makes `ask` return `answered: false`, `reason: "timeout"` and a
     `no answer from "<peer>" within 1s` detail, on its own timer (measured ~1.0s, not a hang),
     with the question actually delivered as `ASK <id>: … [choices: yes | no]`;
   - an answering peer's choice resolves the ask before the timeout and the returned id is the
     question's id;
   - an off-list choice is refused by `prepareReply` with nothing sent, and the ask remains
     answerable with a listed one.

## Evidence

```
✔ REGRESSION WO-002 F: ask and answer, with a clear no-answer inside the timeout
ℹ tests 2
ℹ pass 2
ℹ fail 0
```

Failing run, with only `src/ask.ts` and `src/audit.ts` at the parent commit (test kept):

```
ℹ tests 2
ℹ pass 0
ℹ fail 2
```

Also run:

- `npx tsc --noEmit` — clean.
- `npm test` — 33/33.
- `node --import tsx --import ./tests/helpers/isolate-env.mjs --test tests/regression/wo005-gaps.test.mjs`
  — 15/15, including the existing late-answer and pass-through-timeout cases.
- `npm run test:regression` — 668 tests, 645 pass, 4 fail, 12 cancelled. The four are this clone's
  pre-existing failures (missing `git archive 2c3693e` object and install-path checks); the
  `presence-and-receipts` file contributes the cancellations and cannot run here.

## Known limits / not verified

- The "no answer" wording lives in two surfaces (`index.ts`, `src/mcp-server.ts`); this change
  does not unify them, and the test drives the broker, not either tool's text.
- A free-text ask (no choices) is still allowed: the answer is then whatever the peer sends, so
  "a small set of allowed answers" is opt-in. The tool clamps to 12 choices and the message field
  cap still applies to the ASK text.
- The ask id is 8 hex characters (one UUID slice); the log and the late-answer map use the same
  string, so no mismatch is possible, but it is not globally unique across a long-lived fleet.
- Not verified: nothing was pushed, so there is no CI run.

## Reviewer checklist

- [ ] No `ask_*` record carries the question text.
- [ ] `ask_expired` is written once, at the timeout, before the asker is resolved.
- [ ] An answered ask writes `ask_answered` with the choice as the peer listed it (case preserved
      from the list, not the raw reply).
- [ ] The union and `docs/security.md` gained exactly three types.
