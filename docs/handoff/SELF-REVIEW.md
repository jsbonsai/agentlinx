# AgentLinx handoff pack: SELF-REVIEW

A review by the seat that took AgentLinx from extraction (2026-12-03) to a certified 3.5.0
(rc-6, 2026-12-08), written for whoever takes over. Facts are in [`HANDOFF.md`](HANDOFF.md); this
is what went well, what went wrong, and what to do differently.

## What was delivered

- Six release candidates, each a single tarball certified by sha256 through the VM lab, real
  apps, the homepage replay and the full launch gate. rc-6 is the publish target.
- Fixes that came from evidence rather than review alone:
  - inspection refusing the home folder and its parents (rc-3, from a live probe);
  - invite and join and `serve --bind` fixes (rc-4, from the CTO agent's LAN run);
  - wake exemption by device (rc-5, from the CTO agent's review);
  - upstream attribution corrected to pi-link by Andrés Villalobos (rc-6).
- A launch gate that refuses to count SKIP, BLOCKED or carried evidence it cannot recheck from
  receipts. Each new check came with a negative control.
- A homepage rendered only from the release run's receipts.

## What went wrong, and the lesson

1. **Generalised from one path.** rc-2's secret-read probe drove `LinkNode` directly. I
   reported it as "agents", but the MCP `--rooms` path already refused `$HOME`. The scope was
   corrected in `docs/verification.md` item 13. *Lesson: a probe proves the path it drives;
   name that path in the claim.*
2. **A security rule keyed on a name.** The wake exemption for `claude-*` shipped in rc-4 and
   was certified. Names are self-chosen. The CTO agent caught it, not my review. *Lesson: any
   rule that grants something must key on the hub-verified `originPrincipalId`. Grep for name
   comparisons in every decision path before certifying.*
3. **Upstream credit wrong in a certified build.** rc-5 credited the wrong upstream. That cost
   a full re-certification (rc-6). *Lesson: check NOTICE, README and package.json authorship
   against the git history before the first rc, not after.*
4. **Gate checks not taught a rule the owner had decided.** rc-4's first full gate failed on
   "all four apps took part", because carrying Antigravity was decided but not encoded.
   *Lesson: an owner decision that changes what counts as evidence becomes a gate rule, with a
   control, in the same change.*
5. **Harness classifier gap.** rc-6's first real-app run failed on omp's model calling a
   nonexistent tool. The product was fine; the harness had no class for it. Fixed with controls
   both ways. *Lesson: an anomaly is investigated to its cause before anything is reclassified,
   and the reclassification needs a test that would catch a real failure.*
6. **Fragile working state.** A reboot wiped the scratchpad helpers mid-release. *Lesson: keep
   release tooling in a durable workspace from the start.*
7. **Too much prose to the owner.** The owner asked for short, decision-first messages. *Lesson:
   one recommendation per decision, the rest in files.*

## What I would do next, in order

1. After the owner publishes: run `verify-publish.sh`, send one publish-result message to the
   CTO agent, and update the homepage only if the served package differs.
2. 3.5.1:
   - the extension's reconnect to a remote hub;
   - a wake-budget delivered-not-woken notice to the sender;
   - tool re-registration on resume;
   - the `getOmpDir` order.

   These four hurt the fleet daily. Each needs a regression test with real nodes that fails on
   3.5.0.
3. The C2 takeover stall: reproduce under load on Node 24 before touching code.
4. Finish the rename deliberately (root `HANDOFF.md` §12); the wire strings need a v6 bump, so
   leave them.

## Confidence

- **High:** the certified tarball's content and hashes, the security pipeline order, the wake
  fix.
- **Medium:**
  - delivery semantics under hub restarts with many members (tested in suites, light in the
    field);
  - the multi-room server in long daily use.
- **Low:** Windows (untested); Pi versions other than the one in dev dependencies.
