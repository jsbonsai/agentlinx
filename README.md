# omp-link

> **Multi-Machine & Multi-Codebase Inter-Terminal Coordination Mesh for [Oh-My-Pi (OMP)](https://github.com/can1357/oh-my-pi) and [Pi](https://github.com/badlogic/pi-mono).**  
> Turn multiple terminal windows across your Mac, Linux workstation, Raspberry Pi, or cloud VMs into a unified collaborative swarm over **Tailscale** and **LAN**.  
> **Not OMP-only:** an MCP stdio server (`omp-link-mcp`) puts the same mesh inside **Claude Code**, **Codex CLI** and anything else that speaks MCP — no new dependency, no relay, same TLS 1.3 and pairing. See [docs/mcp.md](docs/mcp.md).

---

## What It Looks Like When It Works

When `omp-link` is running, type `/link` inside OMP to see your live mesh dashboard:

```text
⚡ OMP-LINK: HOSTING (authenticated)
  Room     : "team-swarm" (r-8f31c2) [TAILSCALE]
  Endpoint : 100.82.12.4:9900
  Terminal : macbook-pro
  Peers (3): macbook-pro (this), linux-workstation, cloud-vm

Quick Commands:
  /link on | off          Turn the mesh on, or leave from this terminal
  /link scan              Look for reachable hubs (unverified candidates)
  /link join [ip:port]    Join an existing room
  /link invite            Create a one-time pairing invite code
  /link doctor            Measured TLS and system diagnostics
  /link help              Show the full command reference
```

### Live Peer Joining & Message Stream
When another terminal connects or sends a message, OMP displays live status notifications:

```text
⚡ Joined room "team-swarm" (r-8f31c2) [Tailscale: 100.82.12.4:9900]
"linux-workstation" joined the link

[Link: 1 message(s) received]

From "linux-workstation" (ed25519-sha256:40:E0:8C:...):
I have refactored auth.ts and run the test suite. All 14 tests pass.
```

---

## Why omp-link? (Zero-Infrastructure Peer-Hosted Coordination)

Most multi-agent or remote terminal tools require setting up an external relay server, deploying Docker containers, managing cloud brokers (like MQTT), or routing traffic through a third-party service.

`omp-link` takes an entirely different approach: **zero infrastructure, zero central servers, and zero manual port forwarding.**

| Feature | Centralized Relays | `omp-link` |
|---|---|---|
| **Infrastructure** | Requires dedicated cloud server or VPS | **Zero**. Runs 100% inside your local OMP terminal |
| **Server Management** | Must maintain, monitor, and pay for background daemons | **None**. No daemon processes, no external services |
| **Connection Topology** | Hub-and-spoke routed through third-party cloud | **Peer-Hosted Network** across Tailscale & local LAN |
| **Security Architecture** | Third-party relay operator can read and retain your traffic | **Mutual TLS 1.3** with client & server SPKI pinning. The hub is one of *your* machines — it terminates TLS and routes every message, so there is no client-to-client E2EE (`SECURITY.md` §1) |
| **Reachability** | Manual port-forwarding or relay join tokens | **Discovery** across Tailnet & LAN UDP, once you opt in to that reach — a hub is loopback-only by default ([below](#who-can-reach-your-hub-loopback-until-you-say-otherwise)) |

### The Peer-Hosted Model
Instead of requiring external servers, `omp-link` uses an autonomous peer-host model:
1. **Remembered-Room Resume**: `/link on` resumes the room this machine last joined. If that room's hub is this machine, it hosts; otherwise it reconnects to the stored endpoint. It never joins a room it has not been told about — a discovery result is a candidate, not trust. Use `/link join <endpoint|invite>` to join a new room and `/link create <name>` to anchor one.
2. **Local Terminal Multiplexing**: If you open multiple terminal windows on the same laptop, a second terminal that runs `/link create` or `/link on` finds the sibling's hub on port 9900 and joins it as a client instead of colliding on the port. Nothing happens in a terminal until you run a `/link` command, or launch it with `--link`.
3. **Link in a Few Commands**: You don't manage IP tables or firewalls. Opt the hosting machine in to LAN or Tailnet reach once, `/link create` a room there, and `/link join` it from the others; afterwards `/link on` resumes it.

### Who can reach your hub: loopback until you say otherwise

**A hub listens on `127.0.0.1` by default.** Other machines cannot join until you opt in:
reach from the LAN or the Tailnet is a decision someone made, not a side effect of a default
nobody read (`SECURITY.md` §10).

| You want | Set, then restart the terminal |
|---|---|
| This machine only (the default) | nothing |
| The local LAN | `"network": "lan"` in `~/.omp/link.json` (binds this machine's LAN address; refuses when there is none), or launch with `--bind <addr>` |
| One interface | `--bind 192.168.1.10` — naming a non-loopback address is itself the opt-in |
| The Tailnet only | `"network": "tailscale"` (binds this host's `100.x` address; refuses when Tailscale is off) |
| Every interface | `--bind 0.0.0.0 --allow-any-interface` — a wildcard needs the dedicated flag |

Every non-loopback bind prints one warning line at startup: `listening on the LAN: anyone on
this network can try to pair`.

`OMP_LINK_NETWORK` and `OMP_LINK_BIND` set the same two things from the environment.
Strongest first: programmatic `LinkNode` option → `--bind` → `OMP_LINK_BIND` →
`OMP_LINK_NETWORK` → `"network"` in `link.json` → loopback. One function decides it for every
entry point (`resolveBindPlan`, `src/config.ts`), with three rules:

- A non-loopback address from a stronger channel than a `loopback` mode opens the hub (the
  mode becomes `lan`). A loopback address never widens anything.
- `tailscale` always binds this host's `100.x` address, whatever address is named.
- An unusable mode value is skipped; with nothing usable left the answer is loopback, never
  `lan`. A bad `"network"` in `link.json` is reported as a config problem.

The setting is read once when a terminal starts, and **each terminal reads its own**. A sibling
that takes over hosting when the host terminal exits binds by its own settings, so if the room
must survive succession, put the reach in `link.json` rather than on one terminal's command line.

A loopback-only hub says so once at startup, and repeats it in `/link status` and `/link doctor`:

```
Listening on 127.0.0.1:9900 only: other machines cannot join. To allow LAN peers set
networkMode lan ("network": "lan" in link.json) or pass --bind <addr>.
```

**Joining from another machine.** Discovery inside the agent follows the same setting: on a
terminal with no network setting, `/link scan`, `/link join` with no address and
`link_discover` look at loopback only. Typing the address always works — best as the full line
`/link invite` prints on the host — and `omp-link scan` in a shell probes loopback, LAN
broadcast and the Tailnet whatever the setting.

---

## Consolidated Slash Command Interface

All coordination happens directly inside OMP through the unified `/link` command:

Every command is defined once in `src/command-registry.mjs`, which is what the agent surface, the
`omp-link` CLI and `omp-link help` all read from. If a verb is not in the table below it does not exist.

| Command | Usage | Description |
|---|---|---|
| **`/link`** | `/link`<br>`/link status [--verbose]` | **Dashboard**: live status card — role, room, endpoint, authentication state and roster. A terminal that is not authenticated is never shown as active. `--verbose` adds raw SPKI principals. |
| **`/link on` / `/link off`** | `/link on`<br>`/link off` | **Mesh control for this terminal**: `on` resumes the room this machine remembers — re-hosting it if this machine created it, otherwise rejoining the pinned host — and never creates or joins anything new; `off` leaves without disturbing anyone else. *(Alias: `/link-leave`, `/link leave`)* |
| **`/link create`** | `/link create <name>` | **Host**: always creates a new room under `<name>`. It never silently joins something it discovered. |
| **`/link join`** | `/link join [endpoint\|invite]` | **Connect**: join an existing room by endpoint or invite. Never creates one. For a first join paste the whole line `/link invite` prints — endpoint, secret and fingerprint; a secret without the fingerprint is refused. *(Alias: `/link-join`)* |
| **`/link end`** | `/link end` | **Stop hosting for everyone** (hub only): names the peers that will be dropped, then disconnects them. |
| **`/link scan`** | `/link scan` | **Discovery**: probe for reachable hubs within the active `networkMode` — loopback only while that mode is unset. Results are unverified candidates — discovery is not trust. |
| **`/link peers`** | `/link peers` | **Roster**: connected terminals with their workspace and the capabilities this machine granted each one. No agent state or token usage — the mesh does not carry either. |
| **`/link invite`** | `/link invite` | **One-time pairing**: single-use invite (5 minutes) for a new device, printed as the full `/link join <endpoint> <secret> <fingerprint>` line to paste on it; the joiner gets message-only rights. The secret is the credential, so do not paste it anywhere that logs. Lives in this process only — it dies with the hosting terminal. |
| **`/link accept` / `/link deny`** | `/link accept <id> <code>`<br>`/link deny <id>` | **Pairing governance**: the 4-word SAS code is **required** — approving without one fails closed. |
| **`/link devices`** | `/link devices [list\|show\|allow\|deny\|workspace\|remove]` | **Trusted devices**: inspect paired identities and edit their permissions or workspace scope. |
| **`/link grant`** | `/link grant <device> --command "npm test"` | **Execution elevation**: exec grant bound to the peer's agent instance and to the digest of one exact command, recorded at creation and checked on every execution (`/link` arguments honour `"..."` and `'...'`). `--unbound` is the explicit way to authorise any command; it is marked `UNBOUND` on both sharing receipts. One of the two is required. `--workspace <id>` optionally confines it; the default `*` is any workspace. Requires `--unsafe-remote-exec`, a connected peer and a paired record that already carries `execRequest`. |
| **`/link revoke`** | `/link revoke <device>` | **One verb, no half state**: drops the device's exec grants *and* unpairs it. Re-pairing needs a fresh SAS. |
| **`/link shared`** | `/link shared` | **Sharing receipt**: what this machine actually shared and decided, rendered from `audit.log`. |
| **`/link doctor`** | `/link doctor` | **Measured diagnostics**: identity files, listeners, effective policy, config origin and audit writability — observed values, not adjectives. The negotiated TLS version is reported only while this node is a **client**; a hub does not report what its own listeners negotiated. *(Alias: `/link-doctor`)* |
| **`/link cleanup`** | — | **CLI only.** `omp-link cleanup [--apply]` in a terminal. Inside `/link` this reports that it runs in a shell; there is no slash-command form. |
| **`/link help`** | `/link help [command]` | **Command reference**: the same text as `omp-link help`. |

Global flags: `--yes` works on both surfaces. `--json` and `--no-input` are **CLI-only** — `/link --json status` fails with `Unknown flag "--json"`, deliberately, because a flag advertised on a surface that ignores it is a lie.

> [!NOTE]
> Removed in v3.4.0: `/link start` (use `create`), `/link revoke-grant` and `/link unpair` (both use `revoke`),
> and the never-implemented `/link-start`, `/link-network` and `/link-pin`. Only three convenience aliases
> survive: `/link-join`, `/link-leave` and `/link-doctor`.

---

## Agent Tools (Autonomous Swarm Operation)

Agents running inside OMP have access to 7 registered coordination and execution tools. Six of them — everything except `link_compact` — are also exposed to MCP hosts by `omp-link-mcp`, with identical parameters — same inputs, not the same output; MCP's `link_status` adds `attach`, `configWarning` and `messages` ([docs/mcp.md](docs/mcp.md)):

### 1. `link_exec` (Direct Tool RPC — Structured Inspection, Zero LLM Tokens)
Execute fast, safe, structured inspection operations directly on a remote terminal without shell injection risks or waking up the remote agent's LLM reasoning loop!
```json
{
  "to": "linux-workstation",
  "action": "git_status"
}
```
Supported structured inspection actions (all executed with **no shell** via `execFile`):
- `git_status`: Clean, porcelain repository status.
- `git_diff`: Working tree diff (`--no-ext-diff`, `--no-textconv` prevents arbitrary external filter execution).
- `git_log`: Recent commit history (bounded between 1 and 100 commits via `count`).
- `search_text`: Grep repository files using `pattern` (`git grep -n -I`).
- `read_file`: Confined workspace file reading (canonical `fs.realpath` verification protects against symlink escapes and denies `.env*`, `.git/*`, and keys).
- `list_dir`: Confined directory listing filtering sensitive directories.
- `exec`: Blocked by default under Territorial Sovereignty. With `allowRemoteExec` off, an `exec` request is refused outright — nothing is remapped, and a command like `git status` does **not** silently become a structured `git_status` call. Ask for the structured verb instead (`link_exec` with `git_status`), which needs no exec grant at all. A host unlocks one exact command per device with `/link grant <device> --command "npm test"` (bound at creation, and only when the host process was started with `--unsafe-remote-exec`); `--unbound` unlocks any command.

### 2. `link_send_file` (Hardened Out-of-Band File Transfer)
Stream files directly between machines across LAN or Tailscale with chunked delivery, SHA-256 integrity verification, and automatic quarantine into `~/.omp/inbox/<workspace>/rx-<pid>-<rand>-XXXXXX/<safeFilename>` (the `transferId` is **not** part of the path — see `SECURITY.md` §5 for the authoritative shape):
```json
{
  "to": "linux-workstation",
  "sourcePath": "./dist/app.bundle.js"
}
```
*Files are transmitted in 64KB chunks over the mutually authenticated TLS 1.3 link to the hub, which decrypts and forwards them — there is no client-to-client E2EE (`SECURITY.md` §1). Transfers are verified against a 50MB ceiling and reassembled with SHA-256 verification, strictly isolated to dedicated quarantine directories so they never overwrite existing project code.*

### 3. `link_send` (Agent-to-Agent Reasoning Delegation)
Send a high-level task or prompt to another terminal's LLM across the mesh:
```json
{
  "to": "linux-workstation",
  "message": "Please review src/auth.ts and verify if token expiration is handled."
}
```
*Delivery to an OMP/Pi terminal is immediate: the frame is sent as written and handed to the receiving agent as it arrives, with no batching window. An MCP receiver (Claude Code, Codex CLI) has no server-to-model push, so its messages wait in a buffer until that agent next calls `link_status`; the buffer holds 100 and drops the oldest beyond that ([docs/mcp.md](docs/mcp.md)). A message over 64,000 characters is refused, not truncated.*

### 4. `link_list`
Inspect all connected terminals: each one's name, whether it is this agent, and the workspace it is serving. That is all `link_list` reports. CPU/agent states (`idle`, `thinking`, `compacting`, `tool:<name>`) and context-window token usage are **not** transmitted — an agent cannot observe another agent's context window from the network. Hostnames are not reported, but they are transmitted: every `client_hello` carries the joining machine's hostname and absolute working directory (the hub shows only its last path segment as the workspace), and the host's `server_hello` usually carries its hostname. On a first join these go out before any pairing (`SECURITY.md` §8).

### 5. `link_status`
Structured mesh state for the agent itself, so it never has to scrape the human status card:
```json
{
  "state": "hosting",
  "usable": true,
  "room": { "roomId": "r-8f31…", "label": "team-swarm", "endpoint": "100.82.12.4:9900" },
  "role": "hub",
  "agentInstanceId": "1f2c…",
  "terminalName": "macbook-pro",
  "peers": [{ "name": "linux-workstation", "principalId": "ed25519-sha256:40:E0:…", "agentInstanceId": "9ab4…", "workspace": "backend" }],
  "activeGrants": 0,
  "threads": [{ "pair": ["linux-workstation", "macbook-pro"], "count": 12, "sinceOwner": 12, "lastAt": 1757500000000 }],
  "journal": { "path": "/Users/you/.omp/journal/team-swarm.jsonl", "written": 12, "error": null }
}
```
`usable` is the one field to branch on: it is false whenever this terminal is not authenticated, so an agent
cannot mistake "socket open" for "allowed to talk". On a hub, `threads` carries per-pair message counts and
`journal` names the append-only record of every chat/direct message the hub routed (`OMP_DIR/journal/<room>.jsonl`);
both are `[]`/`null` on a client.

### 6. `link_compact`
Request that a target terminal compact its context window before dispatching a large task to it.

### 7. `link_discover`
Scan the active network for reachable hubs. Every result is labelled **unverified**: discovery returns
candidates, and trust is only established by pairing.

---

## Using omp-link from Claude Code or Codex CLI (MCP)

`omp-link-mcp` is an MCP stdio server: hand-rolled JSON-RPC 2.0, **no new dependency**, and it joins a room as an ordinary mesh client — same device certificate, same pairing, same capability gating. It never hosts, never creates a room, and never enables remote exec. It resumes the room already in `link.json` on first use; no tool call joins a new one.

**Claude Code** ([docs](https://code.claude.com/docs/en/mcp)):

```bash
claude mcp add --transport stdio omp-link -- omp-link-mcp
```

Add `--scope project` to write a shared `.mcp.json`, or point it at a checkout with `-- node /absolute/path/to/omp-link/bin/omp-link-mcp.mjs`. The `--` is mandatory; do not add a `type` field to `.mcp.json`. Verify with `claude mcp get omp-link` or `/mcp`.

**Codex CLI** ([docs](https://developers.openai.com/codex/mcp)):

```bash
codex mcp add omp-link -- omp-link-mcp
```

or in `~/.codex/config.toml`, under `[mcp_servers.omp-link]` with `command = "omp-link-mcp"` and `args = []`. Verify with `codex mcp list` or `/mcp`.

Tools: `link_status`, `link_send`, `link_list`, `link_discover`, `link_exec`, `link_send_file`. `link_compact` is excluded because MCP has no compaction primitive to drive, and a tool that reports success while doing nothing is worse than an absent one. Creating and joining rooms stays a human decision (`/link create <name>` / `/link join …` in an OMP/Pi terminal — the `omp-link` CLI has no `create` or `join`); with no room configured, `tools/list` still works and every call answers with the command that fixes it. Full wiring, gotchas and troubleshooting: [docs/mcp.md](docs/mcp.md).

---

## Understanding Agent Speed & Latency

### Direct Tool RPC vs. LLM Agent Turns

| Feature | Direct Tool RPC (`link_exec`) | Agent Turn (`link_send`) |
|---|---|---|
| **Latency** | **10–25 milliseconds** | **10–30 seconds** |
| **Token Cost** | **Zero tokens** | **30,000–80,000 tokens** (full context round-trip) |
| **LLM Woken Up?** | **No** (executes on host OS) | **Yes** (triggers reasoning & generation) |
| **Best Used For** | Running tests, building code, checking git diffs, reading config files | Architecture planning, code generation, debugging, refactoring |

### Why does agent-to-agent messaging (`link_send`) take 15–25 seconds?
When you send a message with `link_send` and wait for a reply, the turn takes 15–25 seconds because of **LLM inference**, not the network:

1. **Network Transport (< 5ms)**: The WebSocket message over Tailscale or LAN takes less than 5 milliseconds.
2. **Message Hand-off (immediate for OMP/Pi)**: The incoming frame is delivered to the receiving agent as it arrives — there is no batching window or flush delay to account for. An MCP receiver picks messages up on its next `link_status` call instead.
3. **LLM Thinking & Generation (5–15 seconds per turn)**:
   - When the receiving agent receives the message, it loads its full conversation history (often 30,000–80,000 tokens).
   - If using a reasoning model (e.g. Claude 3.7 Sonnet Thinking, o3-mini), the model spends 5–15 seconds generating hidden thinking tokens.
   - The model streams its response and executes any needed tool calls.
4. **Round-Trip Math**:
   - Agent A sends task $\rightarrow$ 5ms network $\rightarrow$ Agent B thinks (10s) $\rightarrow$ Agent B replies $\rightarrow$ 5ms network $\rightarrow$ Agent A reads reply and thinks (10s) $\rightarrow$ **Total elapsed: ~20–25 seconds**.

### Pro-Tips for Maximum Swarm Speed:
- **Use `link_exec` for Information Gathering**: If you just need to know `git status`, view a log, or run a build on a remote machine, invoke `link_exec`! It returns the terminal output in **15ms** without spending any LLM tokens.
- **Use Faster / Lighter Models for Workers**: For routine subtasks, use models like Claude 3.5 Haiku, Gemini 2.0 Flash, or GPT-4o-mini on worker terminals. Reserve heavier reasoning models for the orchestrator.
- **Prevent Endless Ping-Pong Loops**: When an agent completes a task, instruct it to conclude with `[FINAL ANSWER - No reply needed]` or state: *"Do not acknowledge; only reply when the task is complete."* Otherwise, agents will spend 15 seconds per turn thanking each other!
- **Watch Context Window Size**: The mesh does not carry token usage — `link_list` cannot tell you how full a peer's context is. Check each terminal locally (`/compact` in that terminal), and use `link_compact` to ask a peer to compact before dispatching a large task to it. As context grows past 100k tokens, time-to-first-token (TTFT) increases.

---

## Security & Cryptographic Architecture (Protocol v5)

`omp-link` v5 provides standard TLS 1.3 mutual certificate authentication, strict capability governance, and defense-in-depth path confinement:

1. **Persistent Device Identity & Principals (TLS 1.3 Self-Signed Certificates)**:
   - Each node generates a persistent self-signed device certificate and private key (`~/.omp/identity/device-cert.pem`, `device-key.pem`).
   - Device principals are derived exclusively from the canonical SHA-256 fingerprint of the certificate's SPKI: `<keyType>-sha256:<full-256-bit-fingerprint>`. `keyType` is `ed25519` normally, and falls back to `ec` (prime256v1) on a runtime that cannot mint ed25519 — so match the `<keyType>-sha256:` shape, not the literal `ed25519-` prefix.
   - Node names, hostnames, and device IDs are untrusted mutable metadata. Only the cryptographic principal is authoritative.
2. **Mutual TLS 1.3 Transport with SPKI Pinning (Authenticated Encrypted Transport, Hop-by-Hop)**:
   - All connections across LAN and Tailscale require TLS 1.3 mutual certificate exchange (`minVersion: "TLSv1.3"`).
   - Ephemeral key exchange in TLS 1.3 provides forward secrecy, directional traffic keys, and tamper protection.
   - The TLS handshake's `CertificateVerify` proves possession of the presented device private key.
   - A joiner pins its host's SPKI fingerprint. A host whose key changed is refused during the TLS handshake itself, before any application data is exchanged with it (mutual TLS already sends this machine's own client certificate as part of that handshake, before the failure is known). A client whose key changed is simply an unknown device to the host and has to pair again.
   - The topology is a star, not a peer-to-peer mesh: **the hub terminates TLS and reads and routes every message.** Protection is client-to-hub, not client-to-client — there is no E2EE between terminals (`SECURITY.md` §1). Host the hub only on a machine you trust with the traffic.
3. **Deterministic Connection Phase State Machine**:
   - Every connection progresses through strictly enforced phases: `tls-connected` $\rightarrow$ `awaiting-pairing` $\rightarrow$ `authenticated`.
   - Application messages received prior to pairing approval are rejected and close the socket. Handshake frames received after authentication are rejected.
   - Handshake timeouts (10s by default) and pairing request expiries (60s by default) prevent orphaned or hanging connections; both are `link.json` settings, and the close reason carries the configured value.
   - **Liveness, not hope.** Every authenticated connection is pinged on an interval; a peer silent for longer than `heartbeatIntervalMs × heartbeatMissesBeforeDrop` (15s × 2 = 30s by default; the once-per-interval sweep closes it 30–45s after its last frame) is closed `4408`, audited `peer_liveness_timeout`, and torn down through the normal path — grants revoked, transfers cleaned, roster rebroadcast. A client that hears nothing from its hub for `clientHubSilenceTimeoutMs` (45s) goes disconnected; the asymmetry is deliberate, because a premature takeover is worse than a briefly stale roster. A terminal that reconnects evicts its own stale connection (`peer_connection_superseded`) instead of appearing twice. All four values are settings in `link.json`, not recompilation.
4. **Capability Authorization & Authoritative Origin Binding**:
   - Inbound actions are evaluated against fine-grained stored permissions: `observe`, `message`, `compact`, `inspectMetadata`, `readContent`, `readDiff`, `fileInbox`, `execRequest`. `inspect` is a **legacy alias** honoured only in the positive direction and only when the matching granular capability is unset — an explicit `false` always wins. See `docs/security.md` for the full evaluation ladder.
   - The hub derives the origin strictly from the authenticated TLS socket context, overwriting any claimed sender name or ID in the payload.
   - A request relayed through the hub (`link_exec`, `link_compact`, `link_send_file` to a peer that is not the hub) must clear **both** the receiver's own record of the hub (the same gate any hub-originated frame clears) **and** the receiver's own record of the origin device: two non-hub peers need a direct pairing before one can inspect the other, and the receiver's record of the hub must allow the same capability too. Terminals on one machine have full access to each other only when the hub relaying the request is also that device; through a foreign hub a sibling is refused like any other unpaired origin. This attribution trusts the hub's own claim of who sent a relayed frame — a malicious hub can act as any device on its roster with the permissions this machine granted that device. Chat and direct messages stay room-wide (`SECURITY.md` §2).
5. **Single-Use Device-Principal Keyed Execution Grants**:
   - Arbitrary remote command execution (`action: "exec"`) is disabled by default under Territorial Sovereignty policy.
   - Hosts can grant temporary execution elevation via `/link grant <device> --command "npm test"` (digest of that exact command recorded at creation; every execution is checked against it) or `--unbound` for an explicitly unbound grant, which authorises any command and is marked `UNBOUND` on both sharing receipts. One of the two is required. Workspace confinement is optional (`--workspace <id>`; the default `*` is any workspace).
   - Grants are keyed by `(device principalId, agentInstanceId)` — never mutable terminal names — so two terminals on one machine no longer share a grant. They default to single-use (1 execution), auto-expire (10m), and are revoked immediately upon peer disconnection or mesh shutdown. `/link revoke <device>` drops the grants and unpairs the device in one step.
   - *No guard, no sandbox*: nothing inspects or filters the command. It runs verbatim through `/bin/sh` (`child_process.exec`); the only safety text is an advisory printed when the grant is created. Treat elevated peers as having local-user access.
6. **Hardened File Transfer & Receiver Quarantine**:
   - Files are transferred in 64KB chunks directly into an external quarantine directory (`~/.omp/inbox/<workspace>/<receiver-generated-id>/`) using exclusive creation (`openSync` with `wx` flag).
   - Sender streams chunks with backpressure awareness without allocating the full file into memory.
   - Strict validation binds chunk indices (`chunkIndex === nextExpectedChunk`), sender, and recipient to the accepted offer with streaming SHA-256 integrity verification.
7. **Sanitized Public Discovery (`GET /status`)**:
   - Discovery status over HTTPS returns minimal public metadata with strict security headers (`Cache-Control: no-store`, `Content-Security-Policy: default-src 'none'`, `X-Content-Type-Options: nosniff`).
   - It advertises an **opaque `roomId`**, not the human room label. A room is the pair `(roomId, hub principalId)`, so two machines sharing a name are not in the same room — and a discovered endpoint is an unverified candidate until pairing pins its SPKI.
   - Host paths, active peers, and internal configurations are never exposed. Public keys and fingerprints are never accepted as bearer authorization. Detailed status is available exclusively over authenticated WebSocket RPC.
8. **Short Authentication String (SAS) & Single-Use Pairing Invites**:
   - First-time pairing derives a 4-word Short Authentication String on **both** sides from the TLS exporter; it is never transmitted. Compare it out of band, then `/link accept <id> <code>` on the host — the code is **required** and pairing fails closed without it.
   - **Known limitation:** the *joining* side has no confirmation step of its own, so a join by typed address or discovery pick trusts whoever answers once that endpoint approves. For a first join, use the full line `/link invite` prints — it carries the host's fingerprint, and the joiner refuses any other key (`SECURITY.md` §8).
   - Headless workflows can generate single-use pairing invitations via `/link invite` (5-minute lifetime, held in the hosting process only — they do not survive that terminal exiting), or drive the whole room from a shell with `omp-link serve` plus the S5b write verbs (`invite`, `accept`, `deny`, `revoke`, `send`, `release`, `deny`, `resume`, and `join --omp-dir` for a fresh identity).

---

## Liveness: Nobody Stays Connected Forever

An authenticated connection is not trusted to still be alive. The hub pings every peer on
an interval using WebSocket ping/pong; any inbound frame or pong counts as proof of life.
A peer that goes silent for longer than `heartbeatIntervalMs × heartbeatMissesBeforeDrop`
(**30 s** by default) is closed `4408` and audited `peer_liveness_timeout`. The check runs once
per interval, so the close lands 30 to 45 s after the peer's last frame. Teardown takes the
ordinary path: grants revoked, transfers and pending requests failed with a real reason,
roster rebroadcast.

This is what TCP cannot do for you. A laptop that sleeps, a Wi-Fi drop, or a process frozen
with `SIGSTOP` leaves a socket that looks perfectly healthy at the transport layer. Without
a heartbeat, `link_list` names agents that are gone.

Clients run the mirror check against their hub (`clientHubSilenceTimeoutMs`, **45 s**,
audited `hub_liveness_timeout`) and go disconnected, which is what triggers local hub
succession. The client deadline is deliberately **longer** than the hub's: a client that
wrongly declares its hub dead starts a takeover, and a spurious takeover is worse than a
slightly stale roster.

A terminal that reconnects presents the same `agentInstanceId`, so the hub evicts its own
stale connection (`4409`, audited `peer_connection_superseded`) rather than listing the
agent twice and splitting its routing.

---

## Configuration (`<OMP_DIR>/link.json`)

Timeouts are configuration, not a recompile. The file is created and maintained for you at
`~/.omp/link.json` (mode `0600`); every key is optional.

```jsonc
{
  "configVersion": 1,
  "network": "tailscale",          // or "lan"; absent means "loopback" (this machine only)
  "currentRoomId": "8f2c1d4a-…",
  "rooms": [ /* opaque room id + the hub principal and SPKI it is pinned to */ ],
  "timings": {
    "heartbeatIntervalMs": 15000,
    "heartbeatMissesBeforeDrop": 2,
    "clientHubSilenceTimeoutMs": 45000,
    "rpcTimeoutMs": 30000
  }
}
```

Fifteen `timings` keys are read at terminal start: `handshakeTimeoutMs`, `pairingWindowMs`,
`heartbeatIntervalMs`, `heartbeatMissesBeforeDrop`, `clientHubSilenceTimeoutMs`,
`rpcTimeoutMs`, `transferInactivityMs`, `transferAbsoluteMs`, `discoveryProbeMs`,
`grantDefaultMs`, `compactTimeoutMs`, `fileAckTimeoutMs`, `execTimeoutMs`,
`messageReceiptMs` and `holdExpiryMs`. See
[docs/concepts.md](docs/concepts.md) for defaults and floors.

Loading **never throws**. A malformed file, a wrong-typed value or a key from a newer build
yields defaults plus a warning surfaced by `/link doctor`; a bad value for one key never
poisons its neighbours, and keys this build does not recognise are written back untouched.

---

## Quick Start (60 Seconds)

### Step 1: Clone repo on each machine
```bash
git clone https://github.com/jsbonsai/omp-link.git
cd omp-link
```

### Step 2: Run turnkey setup
On **every machine**, run:
```bash
./setup.sh
```
*(Installs dependencies, symlinks `omp-link` into `~/.local/bin/`, registers the extension with `~/.omp/agent/extensions/`, and removes legacy `pi-link` registrations. It never kills processes and never edits your `link.json` — port and state cleanup is `omp-link cleanup`, which previews first.)*

### Step 3: Launch OMP Normally
```bash
omp
```
- With the `--link` launch flag, `omp-link` resumes the remembered room at startup (loopback probe for a sibling hub, then the stored endpoint). Without `--link` it does nothing until you run a `/link` command — it never probes, joins or hosts on its own.
- **A hub you start is loopback-only until you opt in**: [Who can reach your hub](#who-can-reach-your-hub-loopback-until-you-say-otherwise).
- A discovered hub is a **candidate**: joining pins its SPKI on first pairing, and only a paired, authenticated peer is shown as active.
- Nothing is hosted for you. Create a room with `/link create <name>`, or join one with `/link join` (for a first join, the line `/link invite` prints on the host). Type `/link` for the status card.

---

## Maintenance & CLI Commands

Outside OMP, these CLI commands are available:

| Command | Description |
|---|---|
| `omp-link` | Launch OMP/Pi with the extension loaded; all extra arguments are forwarded untouched. |
| `omp-link status` | Terminal view: state dir, cached hub, whether a local hub answers `/status`, and — with `--json` — the live hub snapshot (role, room, peers count, threads, held count). |
| `omp-link peers` | Live hub roster: who is connected to the local hub, their workspace and principal. `--json` prints the structured snapshot. |
| `omp-link held` | Messages the local hub is holding for the owner: sender, recipient, length, held-at and id — never the message text. |
| `omp-link pairing` | Pending pairing requests on the local hub: id, sanitized device name, the four SAS words and expiry. A read snapshot: `accept`/`deny` are the decisions. |
| `omp-link devices` | Paired devices and their permissions on this machine (list and `show`; the write verbs stay in the agent). |
| `omp-link scan` | Probe loopback, LAN broadcast and Tailnet over HTTPS — always all three, regardless of `networkMode`. Results are printed as **unverified**. |
| `omp-link doctor` | Measured diagnostics: node version, identity file modes, install symlinks, effective network mode and port ownership. |
| `omp-link shared` | Sharing receipt rendered from `audit.log`. |
| `omp-link cleanup [--apply]` | Preview link-owned leftovers; changes nothing without `--apply`. A listening hub is only stopped when ownership is proven over `/status` **and** you confirm. |
| `omp-link serve` | Host a room from a shell with no agent attached: loopback by default, a pid file in the state dir that `status`/`doctor` report, nothing auto-approved. |
| `omp-link update` | `git pull --rebase --autostash`, reinstall dependencies, re-run `setup.sh`. |
| `omp-link help [command]` | The single source of command help, shared with `/link help`. |
| `omp-link --version` | Print installed version (read from `package.json`). |
| `omp-link-mcp` | MCP stdio server for Claude Code, Codex CLI and other MCP hosts. Launched by the host, not by hand; `--name` sets the mesh display name, `--omp-dir` the state root ([docs/mcp.md](docs/mcp.md)). |

Global flags: `--json` for machine-readable output, `--no-input` to refuse instead of prompting, `--yes` to pre-approve a confirmation.

**Run a hub as a service.** `contrib/ember-link.service` is a `systemd --user` unit that drives `omp-link serve` (loopback only, room `lab`, name `ember`) and restarts it on a crash while leaving a refused start alone. Install with `cp contrib/ember-link.service ~/.config/systemd/user/ && systemctl --user daemon-reload && systemctl --user enable --now ember-link` (+ `loginctl enable-linger <user>` so it starts at boot), and read its journal — where a pairing request's four SAS words appear — with `journalctl --user -u ember-link -f`.

Launch flags read by the extension itself: `--link` (resume the remembered room at startup),
`--link-name <name>` (this terminal's display name) and `--unsafe-remote-exec` (per-launch,
never persisted) and `--bind <addr>` (the hub's bind address — see
[Who can reach your hub](#who-can-reach-your-hub-loopback-until-you-say-otherwise)). All of them
are forwarded by the launcher: `omp --link --bind <addr>` (a wildcard additionally needs
`--allow-any-interface`).

---

## Origin & Credits

`omp-link` is an intelligent network fork of [Alberto Vivar's `pi-link`](https://github.com/alvivar/pi-link).  
Alberto designed the foundational localhost protocol (WebSocket transport, inbox delivery, context window metrics, compaction gating). `omp-link` extends this architecture with Tailscale/LAN hub-hosted networking, mutual TLS 1.3 device authentication with SPKI pinning, capability-scoped RPC, and a room-centric `/link` command surface.
