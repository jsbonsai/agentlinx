# Contributing to AgentLinx

AgentLinx lets agents in different apps (Claude Code, Codex, Antigravity, omp and anything else
that takes an MCP server) message each other and read each other's code, on one computer or
across several. It is an MCP server, two agent skills and a CLI, and it handles keys, other
people's machines and source code, so changes to it are held to a high standard of evidence.
This file gives you the house rules and the method behind them.

Read these before changing code:

- [AGENTS.md](AGENTS.md): the architecture map and the numbered invariants a change must not
  break.
- [SECURITY.md](SECURITY.md): the threat model. It outranks everything else here.
- [docs/verification.md](docs/verification.md): the test apparatus, what each part proves and
  what none of it covers.
- [HANDOFF.md](HANDOFF.md): status, the debugging guide and the backlog.

## How we decide something works

These rules came out of real mistakes. Each one was added after something that "worked" turned
out not to.

1. **Only evidence counts.** "It works", from a person or a model, is not evidence, and that
   includes your own. A claim counts once a check has produced machine-readable output that
   shows it: an exit code, a tool result, a log line, a hash.
2. **A check counts only after you have seen it fail.** Every new check needs a negative control:
   a known-bad input that it must reject. A test that passes on the code before your fix pins
   nothing. A detector that has never been seen to fire may be blind.
3. **Reproduce first, then fix.** For a bug, write the test that fails on today's code, run it,
   and watch it fail for the reason you expect. Then fix it, and watch the same test pass. Put
   both results in the commit message or the PR.
4. **Skipped is not passed.** A check that cannot run is a failure that says why. The launch gate
   counts every skipped test by name and fails unless each one is a listed platform exception.
5. **Review your own success hard.** When something passes, ask what the check would do if the
   feature were broken. Look for checks that pass when a claim is stated twice and one copy is
   right, detectors that wait on the wrong event, and oracles that read text the model wrote
   instead of what the machine did.
6. **Build tools, not one-off fixes.** When the same kind of problem shows up twice, stop fixing
   cases one by one: build a check, a trace or a harness that finds the whole class, and keep it
   in the repository.
7. **Say what is not covered.** Every report ends with what it did not test. docs/verification.md
   keeps the list for the project.

## Toolchain

- **Node 22.18 or later** (`package.json` `engines`), and npm. CI runs Node 22 and 24 on Linux and
  macOS. Shebangs are `#!/usr/bin/env node`. Bump `package.json` and both version fields in
  `package-lock.json` together.
- **No build step for the CLI, the runtime or the tests.** `npm run typecheck` (`tsc --noEmit`) is
  the only compile step. The shipped CLI files (`bin/*.mjs`, `src/command-registry.mjs`) are
  hand-written ESM. The TypeScript under `src/` loads through Node's built-in type stripping, plus
  a small resolve hook in `bin/ts-loader.mjs`, and the tests run it under `node --import tsx`.
- **No linter, formatter, bundler or new test framework, and none is wanted.** Match the style of
  the file you are editing.
- **The one exception is the web UI.** `web/` is its own workspace with its own build:
  - `npm run build:web` writes `ui-dist/`, which is committed and shipped in the package.
  - `npm run build:site` writes the homepage into `site/`, which is committed and served by
    GitHub Pages but never shipped in the package.

  If you change anything under `web/`, rebuild and commit the output in the same commit. Design
  tokens live in `web/src/styles/tokens.css`.
- **One runtime dependency, `ws`, pinned to an exact version.** Discuss any other dependency
  before adding it.

## Code conventions

- **Imports:** ESM with NodeNext. Relative imports carry a `.js` extension even though the file is
  `.ts`, and Node builtins always take the `node:` prefix.
- **Errors:** return result objects at every boundary (`{ ok, error, closeCode }`,
  `{ allowed, reason }`). Throwing is for programmer errors.
- **Types:** `strict`, plus `noUnusedLocals` and `noUnusedParameters`. Use real types in new code;
  the existing `any` is limited to untyped sockets, caught errors and open wire payloads.
- **stdout in MCP processes:** nothing may write to stdout except JSON-RPC frames. Diagnostics go
  to stderr or to the wire trace.
- **Git and the filesystem:** new git calls go through `safeGitExecFile` and `isSensitivePath`
  (AGENTS.md, invariant 16).
- **Writing keys and config:** identity, paired devices and config are written with
  `atomicWriteSecureFile` (temporary file, mode 0600, rename), never `fs.writeFileSync`.
- **Audit:** record security decisions with `appendAuditLog`.
- **Command surface:** commands, flags and help text live in `src/command-registry.mjs` and only
  there. Copy, both in the product and in docs, uses the industry's words (MCP server, skills,
  agents, tools); no invented metaphors.

## Test tiers

| Tier | Command | What it proves | Runtime |
|---|---|---|---|
| Typecheck, security, integration, fuzz, regression | `npm run ci` | The node, the CLI and the MCP servers, against real mutual-TLS nodes and real child processes; no mocks | minutes |
| Smoke | `npm run smoke` | The CLI starts, wires a throwaway home and answers over MCP | about a minute |
| VM lab | `node scripts/vm-lab.mjs --tarball <tgz>` | The packed package across separate computers on a private LAN with no internet (below) | about 10 minutes |
| Real-app harness | `node scripts/verify-real-apps.mjs --lifecycle <tgz>` | Real Claude Code, Codex, Antigravity and omp sessions use the server, both ways, and uninstall cleanly | an hour or more; uses model credits |
| Launch gate | `node scripts/launch-gate.mjs` | Everything above that needs no model, in a fixed order, on every supported Node, plus the homepage claims | about 5 minutes |

Before every commit, run `npm run ci`. Also run `npm run smoke` if you touched the CLI, the MCP
servers or `src/multi/`.

### Writing tests

- **The runner:** tests use the built-in `node:test` with `node:assert`. Test files are
  `*.test.mjs` and import the TypeScript through `.js` specifiers.
- **Real nodes, never mocks:** every node in a test is a real `LinkNode` speaking mutual TLS.
- **Each finding gets a regression test:** `tests/regression/<name>.test.mjs`, which fails on the
  code before the fix. Start it with a comment that says what broke, how it was found and the rule
  now in force. `tests/regression/known-device-admission.test.mjs` is an example.
- **Cover the refusals:** denial paths matter more than happy paths. A suite that only pairs with
  full permissions cannot detect an authorization bypass.
- **Keep out of the real home directory:** every npm test script loads
  `tests/helpers/isolate-env.mjs`, which gives the run a throwaway home and clears the network
  variables. Still pass `customOmpDir: fs.mkdtempSync(...)` to every node and call
  `setCustomAuditLogPath(...)` in `before()`. The launch gate hashes the real home before and
  after the suites and fails on any change.
- **Ports:** hubs bind `port: 0` and read back `hub.port`; add no hardcoded ports. Do not run the
  suite while a room of your own is up on the default port 47900; the gate's preflight refuses to
  start if one is.
- **Faults in child processes:** crash and lifecycle faults run in a child process
  (`tests/helpers/child.mjs`) and are judged on its exit code.
- **Process-global state:** exec grants are global to the process, so call `revokeAllGrants()` in
  `before()` and `after()`.
- **Ordered suites:** `tests/integration/node-mesh.test.mjs` is ordered. Append new cases at the
  end.
- **Tests that leave loopback:** a few cases bind a LAN address or sweep the LAN, and they skip
  unless `OMP_LINK_TEST_NETWORK=1` (or `CI=true`). The gate always sets the variable.

### Process hygiene

- A run leaves nothing behind: no processes, no files outside its temporary directories, no open
  ports. The gate runs each suite in its own process group, kills the group on timeout, and
  checks for leftovers when the suite's process exits.
- Never kill processes by a name pattern (`pkill -f node`); you will kill your own shell, editor
  or agent. Kill by PID or by process group.

## Debugging

- **Wire trace:** set `AGENTLINX_DEBUG_LOG=<file>` on an MCP server to record the exact JSON-RPC
  frames an app received. Read it before concluding anything from an app's transcript: some apps
  show the model `structuredContent` instead of the text, and a transcript can hide that.
- **A process that hangs or spins:** send it `SIGUSR1` to open the inspector, attach with any CDP
  client, call `Debugger.pause`, and read the paused call stack (`Debugger.getScriptSource` for
  the code). This found an infinite loop in name allocation that no log showed.
- **The machine's own view:** `agentlinx status`, `agentlinx doctor`, the room's `up.log`, and
  `audit.log` under `~/.agentlinx` show what the hub saw and decided.
- **Write it down:** the debugging guide in HANDOFF.md collects what each symptom has meant
  before. Add yours.

## The VM lab

`scripts/vm-lab.mjs` tests the packed package across separate computers without separate
hardware.

- **The VMs:** each "computer" is an Alpine Linux VM that boots from the network image into RAM.
  There is no disk image, so nothing persists. Each VM has its own kernel, hostname, keys and IP
  address.
- **The networks:**
  - The VMs share a private LAN (a user-space VDE switch, 10.77.0.0/24) and nothing else.
  - Each VM also gets a NAT link to install Node and the package under test. The lab switches that
    link off before the first check, so every check runs with no internet.
- **The control channel:** the host steers each VM over a virtio-serial port
  (`scripts/vm-lab/guest-agent.mjs`). It needs no network, so the networks can be cut without
  losing control.
- **The agents:** a scripted MCP client (`scripts/vm-lab/mcp-agent.mjs`) plays each agent app. It
  starts the server with the command `up` prints and calls the tools over JSON-RPC. No model is
  involved: the lab tests AgentLinx across machines, and the real-app harness tests the apps.

The `lan` scenario runs three VMs:

- **hub** runs `agentlinx up --network lan --grant read`.
- **laptop** pastes the printed join line.
- **stranger** never pairs.

The run checks each of the following, PASS or FAIL with evidence:

- the hub binds the LAN address and loopback, nothing else;
- the join line works from another computer;
- messages go both ways;
- `link_exec` reads a file and the git log across machines and refuses `.env`;
- the key exchange between the two kernels is post-quantum (`X25519MLKEM768`);
- a used join line is refused on a third computer;
- floods of unknown keys from the LAN, and from the hub's own machine, do not keep the owner's
  new agents out (finding F25).

The report lands in `~/.cache/agentlinx-vm/runs/<time>/report.md`, with every command's output
next to it. Each VM's serial console is kept as `<vm>.console.log`, including the guest agent's
own log (`lab-agent` lines: every request it received and finished), so a VM that goes silent
still shows what it last did. A run stopped by a signal writes its report as ABORTED. `--scenario boot` boots one VM and stops, to check the plumbing.

**Requirements:**

- Linux with KVM (`/dev/kvm`, with your user allowed to open it).
- `gpg`, `tar`, and internet for the first run.
- QEMU (`qemu-system-x86_64` built with VDE support) and `vde_switch`.
  - With root: install your distribution's QEMU and VDE packages, for example `qemu-system-x86`
    and `vde2`.
  - Without root: download the distribution packages, unpack them into one directory, and point
    `AGENTLINX_QEMU_ROOT` at it. The lab looks for `usr/bin/qemu-system-x86_64` there, sets
    `LD_LIBRARY_PATH` to its `usr/lib` and loads firmware from `usr/share/qemu`. The default
    location is `~/.cache/agentlinx-vm/qemu`.

**Trust:** the lab downloads Alpine's netboot files once and checks their signature against
Alpine's release key, by fingerprint, before it uses them. If the signature does not verify, the
lab stops.

**Cleaning up:** the VMs die with the lab however it ends, even on SIGKILL (QEMU runs with
`-run-with exit-with-parent=on`), and everything inside them goes too. The run
directory keeps only the evidence. `rm -rf ~/.cache/agentlinx-vm` removes the downloads, the
QEMU tree and every report.

**Not covered:** macOS and Windows, Tailscale networks, real agent apps (the real-app harness
covers those), and networks with NAT between the computers.

## Releases

The release candidate is one exact file, and everything certifies that file.

1. Commit everything. The tree must be clean.
2. Run the launch gate on the commit: `node scripts/launch-gate.mjs`.
3. Pack it: `npm pack`. Packing is byte-reproducible, so the same commit always gives the same
   sha256.
4. Run the real-app harness and the VM lab on that tarball. Their reports record its sha256.
5. Regenerate the homepage evidence from that run (`scripts/homepage-replay.mjs`), rebuild the
   site, and run the gate with `--rc-run <run> --rc-tarball <tgz>`. It packs the tree again and
   fails if the bytes differ from the tested tarball.
6. Publish that file: `npm publish <tgz>`.

Any change to a file that goes into the package, even a README typo, makes a new package. The
tests certified the old one, so run them again.

## Pull requests

A pull request needs:

- `npm run ci` passing, and `npm run smoke` when it applies;
- a test that failed before the change and passes after it, with both results quoted;
- docs updated wherever behavior changed, including each doc that states the old rule;
- a CHANGELOG entry for anything a user would notice;
- for UI work, the rebuilt `ui-dist/` or `site/` in the same commit.

## Security

Do not open a public issue for a vulnerability. Follow the private process in
[SECURITY.md](SECURITY.md).
