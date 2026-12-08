# How AgentLinx is verified

Nothing about AgentLinx counts as working because someone, human or model, says it does. A claim
counts when a check produced machine-readable evidence for it, and a check counts only after it
has been seen to fail on a known-bad input. This page lists the apparatus, what each part proves,
and what none of it covers.

## The pieces

| Piece | Run it | Proves | Its negative control |
|---|---|---|---|
| Unit, integration, fuzz and regression tests | `npm run ci` | Behaviour of the CLI, the MCP servers and the node, against real TLS nodes and real child processes (no mocks) | Each security regression test fails on the code before its fix (for example `tests/regression/search-secrets.test.mjs` fails 4 of 4 on the old `src/inspection.ts`) |
| Smoke | `npm run smoke` | The packed CLI starts, wires a throwaway home and answers over MCP | |
| Real-app harness | `node scripts/verify-real-apps.mjs --lifecycle <tgz>` | Real Claude Code, Codex, Antigravity and omp sessions load the server, deliver round trips both ways with a fresh random code per trial (judged from the hub's journal and each app's own trace), read a peer's file, and uninstall cleanly | A trial whose receiver does not exist must fail every oracle; `--self-test <run>` replays the oracles on recorded evidence and shows each one able to fail |
| VM lab | `node scripts/vm-lab.mjs --tarball <tgz>` | The packed package across three computers (Alpine VMs from RAM, each its own kernel, keys and IP) on a private LAN with no internet: `up --network lan` binds only the LAN address and loopback, the printed join line works from another machine, messages and `link_exec` reads go both ways, `.env` is refused, the key exchange between the two kernels is X25519MLKEM768, a used join line is refused on a third machine, and floods of unknown keys do not keep the owner's agents out (F25) | rc-1, which predates the F25 and F26 fixes, fails exactly the two F25 checks and the wording check and passes the other 36 of 39; the release candidate passes 39 of 39 on the same lab |
| Wire trace | `AGENTLINX_DEBUG_LOG=<file>` on an MCP server | The exact JSON-RPC frames an app received, independent of what its transcript shows | `tests/regression/wire-trace.test.mjs`: no file appears when the variable is unset; the test fails if outbound frames are not traced |
| Launch gate | `node scripts/launch-gate.mjs` | All of the above that does not need a model, in a fixed order, plus the homepage: it builds exactly what is committed, renders with no console errors and no third-party requests, and every checkable claim on it matches the code and the run data | `--self-test` breaks a copy of the page eleven ways (wrong tool count, hold wording, Node floor, lifetime, banned phrases, an unknown flag, an extra tick, and so on) and every claim check must catch its mutation; it also runs a command that leaks a background process and one that hangs, which must be flagged and killed with everything under them; the render detector is checked against a control page with a third-party request, a console error and a 404 in every run |

## Contracts

- **No skips.** A check that cannot run is a FAIL that says why (no browser, no Node at a path, no
  tools/list answer). "Not checked" is never a pass. The same holds inside the test suite: the
  gate runs it with `OMP_LINK_TEST_NETWORK=1`, so the tests that bind a LAN address (they cover
  `--network lan`) run too, parses every skipped test by name, and fails unless each one is a
  listed platform exception (`PLATFORM_SKIPS`: no tailnet on the host, a case-sensitive
  filesystem, a host that has a LAN address). The report names each allowed skip. On the launch
  machine the tailnet test is one of them, so `--network tailscale` is not exercised there.
- **The real home directory is evidence.** The gate hashes every path AgentLinx or its tests could
  write under `$HOME` before and after the test suites; any change fails. Tests run with a
  throwaway home (`tests/helpers/isolate-env.mjs`).
- **A run leaves nothing behind.** Each suite runs in its own process group; a timeout kills the
  whole group, anything of a run still alive after it exits is a FAIL, and a postflight stage
  checks that the ports are free again and no process started during the gate survives it. A
  synchronous infinite loop cannot be stopped by `node --test`'s own timeout (timers never run), so
  only a wall-clock limit on the whole group catches one.
- **Results are only trusted on a quiet machine.** The gate refuses to run while ports 47900,
  47910 or 47980 are taken or another test, smoke or harness run is going in this repo (a stale
  process can be acknowledged by pid with `--ack-stray`, and the report says so).
- **Committed build output equals the sources.** `ui-dist/` (shipped in the npm package) and
  `site/` (served by GitHub Pages) are rebuilt and must not change.
- **The homepage shows release evidence or says DRAFT.** Its replay and test results are
  generated by `scripts/homepage-replay.mjs` from one real-app run. The generator refuses a run
  that is not verdict PASS, full scope, from a clean tree, with the package's sha256 recorded,
  unless `--draft` is given, and then the page carries a DRAFT banner the gate fails on.
- **"Tested" is computed, twice.** An app is ticked only when every round trip it took part in
  delivered, its in-app load check passed and its read of a peer's file passed. The page's renderer
  (`web/site/render.ts`) and the gate compute this independently and must agree.
- **A release candidate is one package.** `--rc-run <run> --rc-tarball <tgz>` checks that the run
  tested that exact file (sha256), started from a clean tree, included all four apps and passed its
  own self-test (one stated exception: an app that could not run, carried from an earlier run with
  `--rc-carry`, item 14), and that the tree under test still packs to exactly that file (`npm pack` is
  byte-reproducible; a mismatch names the differing files). Packing is the definition of what
  ships: an earlier list of "shipped" paths missed README, CHANGELOG, setup.sh and the plugin
  manifest.

## Claims about other products

These are on the homepage and cannot be checked by code. Sources, read 2026-12-06:

- Claude Code agent teams: one session is the team lead that spawns Claude Code teammates;
  experimental, off by default (code.claude.com/docs/en/agent-teams).
- Claude Desktop takes skills as an uploaded ZIP under Customize > Skills (Anthropic support
  article 12512180, "Use skills in Claude").
- Cursor's desktop app was renamed Grok Build on 2026-11-30 (reported by The New Stack, Engadget
  and others; the vendor's own announcement was not retrieved).
- Official Node builds with OpenSSL 3.5, which post-quantum key exchange needs: 22.20.0 (22.19
  has 3.0.17) and 24.5.0 (24.4.1 has 3.0.16), from nodejs.org/dist/index.json.

## Not covered

- Two physical computers. The VM lab gives each "computer" its own kernel, keys and address on a
  virtual LAN; it does not cover Wi-Fi, NAT between the machines, firewalls, or a host whose
  first private address is a container bridge or VPN rather than the LAN.
- macOS and Windows. Everything above runs on Linux.
- Tailscale mode on a machine without a running tailnet (the launch machine): its bind test is
  an allowed skip there, and the VM lab has no Tailscale scenario yet.
- OpenCode, Pi, Claude Desktop and Grok Build: `up` wires them, no real session of them is tested.
- The model's judgement. The harness proves the tools work when called; whether an agent calls
  them well is the skills' job and is not measured.

## Review log, 2026-12-06

What the apparatus caught on the launch weekend, in order, so the next change knows what to fear:

1. Claude Code hands the model `structuredContent` instead of the text when both are present;
   every multi-room result carried `{pendingMessages}`, so `link_exec` output never reached Claude.
   Caught by reading real-app traces; now pinned by the harness's peer-file read check (fails on
   the old build, passes on the fix) and visible directly with the wire trace.
2. `search_text` returned the contents of `.env` files and keys that `read_file` refused. Caught by
   an independent audit of the homepage's claims against the code.
3. Fourteen homepage claims were false or overstated (tool count, owner-gate wording, Node floor,
   uninstall scope, "any app"), several also in the README and both skills. Each now has a gate
   check, and the gate's self-test shows each check failing on the false version.
4. The gate's own first draft had four blind claim checks (a claim stated twice passed if one copy
   was right). Caught by the gate's self-test before it was trusted.
5. A test process of `quickstart-truth.test.mjs` had been spinning one core for 36 hours, orphaned
   when whatever ran it was stopped. Its stack, taken through the inspector, and the source it had
   loaded showed the hub's collision-suffix loop (`uniqueDisplayName`) before commit 3319899:
   a name inside another device's `<device>.` namespace counted as taken, no suffix leaves a
   namespace, and the loop had no bound, so one `client_hello` hung the hub for good. 3319899 had
   already fixed it (such names move out of the namespace; the loop is bounded), and the squatter
   case in `quickstart-truth.test.mjs` covers it, but a recurrence would show as a hung run, not a
   failure, and the pinned core had been under every timing-sensitive test since (open flake
   F27). Hence the process-group rule above. The gate's leak detector itself first missed a leaked
   child that held the output pipe; its self-test caught that.
6. F25: a flood of unknown keys locked the owner's own agents out of their room. The hub's
   per-address connection budget (60 a minute) came before the certificate check, and every
   process on the hub's machine shares one address. `tests/regression/known-device-admission.test.mjs`
   reproduced it (the paired device got `4429`), and so did the VM lab on rc-1 (the owner's new
   agent stayed "detached"); both pass on the fix, which gives paired devices and the hub's own
   key a budget no stranger can spend.
7. The VM lab's first runs lost a VM at random: its guest agent opened the virtio-serial port
   twice, and the kernel allows one open per port, so whichever open came second failed. Seen as
   a VM that never said hello in one run and two that never read a request in another (97 bytes,
   the first request, queued unread on their sockets). The port is now opened once, and the host
   asks for the hello instead of only waiting for it.
8. After that fix, one VM in twelve still went silent mid-run (rc-2's first lab run: the laptop
   stopped answering right after its internet was cut; its console showed no panic and no OOM).
   The evidence could not tell a dead agent from a dead channel, so the apparatus was changed
   rather than guessed at: the guest agent now reads with an explicit loop that logs and retries
   a zero-byte read (a read stream treats one as end of file and stops for good, and a virtio port
   returns zero bytes while the host side is not connected), its diagnostics go to the serial
   console the host records, a request that times out is followed by a hello probe that says
   which of the two failed, and a run stopped by a signal still writes its report (ABORTED).
   It has not recurred in the six VMs since (rc-2 39/39, rc-1 control 36/39, no zero-byte read
   logged), so its cause is still unknown; the next occurrence will say which side failed.
9. The full gate on rc-2 failed the harness self-test: 5 of 288 corruptions did not flip their
   oracle. omp had moved from 19.4.1 to 19.4.7 between runs and now calls MCP tools natively
   (`mcp__agentlinx_link_wait` as the tool name) as well as through its bash tool; the "not
   AgentLinx's tool" corruption only rewrote bash command lines, so it left native calls alone.
   The oracle was right (it counts only a call named `mcp__agentlinx_…`); the corruption now
   renames native calls too, and the self-test passes 288 of 288 on rc-2 and on rc-1.
10. GitHub CI, which the launch weekend had not been reading: both macOS jobs had failed since at
    least b93b99b on one test that hard-coded Linux's Claude Desktop path (the product uses the
    macOS one; the test now follows the same rule). Then Node 24 on Ubuntu failed C1 twice: every
    racer lost with `EADDRINUSE` and the losers' joins were refused, so nothing held the port as a
    listener. A loopback hub binds one listener, so the race cannot produce that by itself; the
    likely cause is another socket on the 4-core runner taking the port between `freePort()` and
    the bind (a simulation with an explicitly bound client socket did not reproduce it, so this is
    not proven). Such a round now runs again on a fresh port, at most twice, and says so.
11. A security review from the owner's CTO agent asked whether link_exec could read secrets
    beyond `.env`. A live probe on rc-2 (real nodes, read granted, target started in a fake
    `$HOME`) refused `/etc`, escapes, `~/.ssh` and key extensions, and returned shell history,
    `~/.config` tokens, extensionless keys and app auth files. The probe's first run was itself
    wrong: its control file read as missing, because the default workspace is registered per
    process by the last node constructed, so the reader's folder was served. With the control
    readable, the result above stood. Default invites refused everything (capability gate).
    Fixed for rc-3: inspection refuses a home folder, a parent of it or `/`.
12. The CTO agent then ran rc-2 on a real LAN (hub in a container under systemd, a Pi and a Claude
    Code member on another machine): attach, both-way messages, restarts of the app and of the
    hub, and an outsider refused all passed. It found that `agentlinx invite`'s first paste line
    named the old `omp-link` CLI, that `join` without `--omp-dir` exited 2, and that `serve
    --bind` was an unknown flag. Fixed for rc-4, each with a test that fails on rc-3. The rc-3
    real-app run failed 2 of 86: Antigravity's account hit its weekly quota mid-run (429,
    "Individual quota reached", reset in about 6 days). Not a product fault, and still not a pass:
    an app that cannot run leaves the release without full evidence.
13. Correction to item 11's scope, from reading the code after the CTO agent's step (e) on rc-4:
    `agentlinx mcp --rooms` (what `connect` wires) already refused `$HOME` and `/` as a launch
    workspace in rc-2 and fell back to an empty folder, and a `serve`/`up` hub shares an empty
    folder of its own. Checked in rc-2's packed source: the gap reached agents whose workspace is the
    folder they were started in (the omp/Pi in-agent extension, and the single-room `agentlinx-mcp`
    without `--rooms`, which `connect` never registers but a hand-made MCP config can), started in
    `$HOME`, and an explicit `--workspace` naming a parent of home. My probe drove LinkNode
    directly, which is those agents' path; I generalised from it to "agents" without checking the
    others.
    Step (e) on rc-4, on a real LAN: capability gate before the grant, 20 of 20 secret names refused
    inside the project, 21 of 21 escapes refused with no content returned, exec refused, the parent
    of home refused by every action with the new message. Seven findings, none in containment,
    are listed in SECURITY.md §4 and docs/troubleshooting.md for 3.5.1.
14. rc-4's release evidence carries Antigravity from rc-3 (owner's decision; see the homepage
    line and scripts/homepage-replay.mjs --carry). The first full gate on rc-4 failed 1 of 72: the
    "all four apps took part" check had not been taught the carried rule. It now counts an app that
    ran, or one whose carried line was checked against its own run in the same gate. That check
    recomputes from the carried run's own receipts how many of its trials the quota stopped, and
    requires that it failed nowhere else and that its load and read checks passed; a control that
    points it at the wrong run, or omits `--rc-carry`, fails.
15. After rc-4 was certified, the CTO agent's review found that `--link-wake` exempted any sender
    named `claude-*` from the wake budget, and names are self-chosen. The fix (exemption by the
    hub-verified device: this machine's own agents and the hub's) went into rc-5, which the owner
    chose to wait for. rc-5 differs from rc-4 in six packed files (the fix, its skill text and the
    changelog). Its test, `tests/regression/wake-exempt-by-device.test.mjs`, was shown able to fail:
    the same scenario on rc-4's rule woke the agent on all three messages. rc-5 was then certified
    from scratch: VM lab, real apps on Claude Code, Codex and omp, Antigravity carried from rc-3
    (now 9 differing files, among them `src/link-node.ts`, which gained one recorded field), and
    the full gate.
16. rc-6 is rc-5 with the upstream credited correctly (pi-link by Andrés Villalobos; NOTICE, README,
    package.json: text only). Its first real-app run delivered every round trip but failed on one
    anomaly, omp's model calling a tool omp does not have; the harness now counts that as a
    recovered model error, with self-test controls both ways (commit 4e815db), and the second
    run on the same package passed clean. Then the full gate.

