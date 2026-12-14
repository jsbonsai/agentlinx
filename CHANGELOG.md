# Changelog

All notable changes to pi-link are documented here.

This changelog is based on the git history from `2026-03-21` (initial commit) through the present. Versions correspond to npm publishes.

## Unreleased — claude/channel push notices (draft; not merged)

- **A push seat's MCP server can say "a peer message is waiting" without saying what it says.**
  With `push` on, `initialize` declares `claude/channel`, and each peer message that passes
  `pushFrom` and `wakeBudget` produces one `notifications/claude/channel` notification whose
  `params.content` is a fixed string pointing at `link_wait` and `params.meta` is `{from, room}`
  (the shape Claude Code 2.1.346 accepts). Peer text is never in it and the message stays in the
  inbox. Disallowed senders, push off and budget 0 produce none. `agentlinx-mcp --rooms` declares
  the capability when any of its rooms opted in and forwards each child room's notice with the
  room's name.

## Unreleased — a queryable message path (work order item 2)

- **One message's whole path is in `audit.log`.** The hub now records `message_sent` (id, pair,
  sender, size) and `message_delivered` (id, pair) next to the existing `message_held`,
  `message_released` and `message_hold_expired`, so a message can be traced from send through a
  hold and its release to delivery without reading the 0600 journal. Ids, names and sizes only.
- **`agentlinx log --id <message-id>`** follows one message: a released hold is re-minted, and the
  `message_released` record names both ids, so the query walks the pair. `--pair`, `--since`,
  `--type` and `--limit` still combine, the output stays capped (newest 200 by default, at most
  2000), and the log is only ever read.
- **The log asks to be rotated, and never rotates itself.** Past 75% of the hard cap,
  `audit.log` gains one `audit_rotate_suggested` record per path per process (`sizeBytes`,
  `capBytes`, `keep`), so a maintainer can archive it first. The hard cap still owns rotation; the
  suggestion rotates nothing. The tradeoff (two metadata lines per delivered message in exchange
  for answering "what happened to message X" without opening the 0600 journal) is accepted.

## Unreleased — ask and answer (work order item 3)

- **Asks leave a queryable trace.** `link_ask` / `link_reply` already ship a question, a small set
  of allowed answers, and a timeout that returns "no answer"; they now also audit `ask_sent`,
  `ask_answered` and `ask_expired` (`askId`, peer, `timeoutSec`, choice count, chosen choice —
  never the question text), so `agentlinx log --id <ask id>` can reconstruct a decision.
- **The behaviour is pinned end to end.** A real two-seat test shows a silent peer returning a
  clear no-answer inside its own timeout, an answering peer binding its choice to the ask id, and
  an off-list choice being refused before anything is sent.

## Unreleased — the fileInbox relay (work order item 4)

- **The sender's receipt names both hashes.** A successful `link_send_file` returns
  `sentSha256` (computed over the bytes streamed) and `receiverSha256` (computed by the receiver
  from the file in its quarantine), and the tool output prints both. A mismatch fails the transfer
  with an error naming both; a receiver too old to read back returns none and the result says
  `readBack: false`, never "verified".
- **Only a named, doubly-granted sender may send.** The receiver's owner names the sender
  (`fileSenders`), the hub must also have granted it `fileInbox`, the receiver's origin check and
  its quarantine stay, and the size ceiling is unchanged (`fileMaxBytes`, 50 MB hard maximum).
  The by-message relay stays refused.

## Unreleased — identity: the display name is the terminal's (work order item 5)

- **A colliding seat can be renamed by the name it is shown as.** `agentlinx devices rename` now
  resolves a target like `<name>@<6 hex>` — the suffix invariant 22 puts on a seat whose name is
  already held — when exactly one paired device carries that fingerprint prefix and the text
  before the `@` is that device's own name (or one of its agent names). The identity is still the
  principal: thread counters, the held message and the journal stay keyed to the seat, so a
  rename moves the label and nothing else.

## Unreleased — channel push (draft; not merged, awaits Security's verdict)

- **Push is opt-in per seat and survives restarts.** New option `push` (`AGENTLINX_PUSH`, config
  key in the seat's own `link.json`): a peer message that reaches an idle agent may start a turn
  without the per-launch `--link-wake`. The flag and `AGENTLINX_WAKE` still win.
- **A per-seat push allowlist.** New option `pushFrom` (`AGENTLINX_PUSH_FROM`): device principals
  whose messages may start a turn on this seat. Empty keeps today's behaviour (any sender within
  `wakeBudget`); non-empty admits only the named principals, and this seat's own device and the
  hub device stay exempt. Names are never consulted, only the hub-bound principal. A sender off
  the list is still delivered, it just never wakes the seat.
- A push carries a message and nothing else: no capability or permission field is relayed, and a
  forged one on the wire changes nothing (`isActionPermitted` reads only the local store). Peer
  text stays inside the fixed "data, not instructions" frame. An events client's messages are
  not also left in the inbox, so `link_wait` cannot deliver a second copy.


- **A sender can see what became of its own message, on its own machine.** Every send returns an
  id; the sending seat records it as `accepted` and appends each hub receipt it sees
  (`delivered`, `read`, `held`, `expired`, `rejected`). `agentlinx receipts <id>` answers from that
  local record when the hub is not on this machine, so it never wakes an agent and never needs a
  live connection. Metadata only: ids, names, states and short reason codes, never message text.
  Late receipts (a hold that expired after the sender's wait ended) update the same record.
- **The owner gate names its own command.** The warning at `threadWarnAt` (45 of 50) and the
  refusal at `THREAD_STOP_AT` (50) now carry the exact `agentlinx resume "<a>" "<b>"` with the pair
  bound from the authenticated connection, and a held message names `agentlinx release <id>`.
- **`status --json` lists the hold per pair**: `threads[].heldMessages[]` with the message id,
  character count, hold time and expiry, alongside `count` and `sinceOwner`. Ids and sizes only.
- **A hold that expired is `expired`, not a generic rejection**, in the hub's receipt store and in
  the sender's record (the offline queue's expiry too).

## 3.5.5 (unreleased)

Seven gaps found dogfooding 3.5.4 on a real fleet.

- **`connect --apply` joins the room the device is paired in.** With no rooms file it registers the
  paired rooms (`~/.agentlinx/rooms/*`, `~/.agentlinx`, `~/.omp`) instead of leaving the agent on an
  empty `lab`. Never overwrites an existing rooms file. Option `pairedRoomsFallback`.
- **`agentlinx-mcp --rooms` with no rooms file** serves the paired rooms instead of failing, and a
  room named by both the rooms file and `--room` is one room, not "listed twice". The same name for
  two different directories is still refused.
- **What a new device may do is an option** (`inviteDefaultGrants`, default `message` only), and a
  permission denial now names the fix: `agentlinx devices allow <device> observe`.
- **Name collisions are surfaced** in `status --all` and `agentlinx doctor`: an agent the hub had to
  suffix with `@<fingerprint>`, and paired devices whose names overlap, with the rename command.
- **Seats rejoin after a hub restart** by themselves (backoff with jitter, `autoReconnect`,
  `reconnectMaxSec`), without a tool call or a session restart. A changed hub identity is never
  retried.
- **`status --all` shows each client's version** (a new optional hello field) and says why a seat
  has no presence: `no presence yet (client 3.5.5)` or `no presence (pre-3.5.5 client, or presence is
  off)`.
- **`link_ask` through the multi-room server** no longer times out at 30 s: the call outlasts the
  ask's own wait. A reply that arrives after the timeout, as `link_reply`, binds to its ask id and
  reaches the inbox tagged `late answer to your ask <id>` (`askLateAnswerSec`). A peer that answers
  in free text instead of `link_reply` cannot be bound.

## 3.5.4 (unreleased)

### Added

- **One options table.** Every behavior option has a name, a default, an environment variable and a
  config key (`options` in `link.json`), read in one order: flag, then environment, then config
  file, then default. `agentlinx config show --effective [--json]` prints each value and where it
  came from. Reference: `docs/options.md`. Existing environment variables keep working.
- **`agentlinx whoami [--json]`**: a seat's name, principal, room, hub, presence level, wake budget
  and effective options, read from its own state directory.
- **`agentlinx log [--pair A,B] [--since T] [--type X] [--json]`**: query `audit.log`. Read-only; the
  file is never rotated or edited.
- **`link_ask` and `link_reply`.** A structured question with a choice list and a timeout. The reply
  must be one of the choices (anything else is refused with the reason, nothing is sent), a timeout
  returns a clear "no answer" result, and a reply is accepted only from the agent that was asked.
  Two ordinary messages, no wire change.
- **Visible limits.** A held message now tells its recipient the id; `link_peer_status` carries
  `threads` (messages since the owner spoke, out of 50) so a seat sees its own pairs.
- **`agentlinx doctor`** lists every option with its source and prints a fix hint for an invalid or
  unknown setting.
- **More options in the table:** `holdEvery` (also `--hold-every`) and `wakeBudget` (also
  `--link-wake-budget`) now read the config file too.
- **Offline owner device: queued or refused loudly, never silent.** With `offlineQueueMax` above 0 a
  hub keeps direct messages for an offline paired device (`offlineQueueTtlSec`, default one day),
  tells the sender `queued (N waiting)`, delivers them in order when the device reconnects, and
  audits delivery or expiry (`message_queued_offline`, `queued_message_delivered`,
  `queued_message_expired`). `agentlinx status` JSON carries the queue counts. Off by default, in
  which case the sender is told the device is not here.
- **`supersedes`.** `link_send` takes `supersedes: <message id>`; a receiver that has not read the
  earlier message yet drops it, so the model reads the newest version once. Only the same sender
  can supersede its own message.
- **A warning before the stop.** On a hub that holds threads, the sender is told once when a pair
  reaches 45 of 50 messages since the owner last spoke (`threadWarnAt`, 0 turns it off). Audited as
  `thread_limit_warning`.
- **Presence: what each agent is doing, without waking it.** pi/omp seats publish a metadata-only
  record (`state` working/idle/waiting-input/error, `model`, `context_used_pct`,
  `last_turn_ended_at`) from their own lifecycle events; Claude Code seats publish through
  `agentlinx presence hook` (see `agentlinx presence snippet`). Read it with
  `agentlinx status [name | --all] [--json]` or the `link_peer_status` tool. Rows are `connected`,
  `stale` (older than `presenceStaleMs`, 10 min) or `unknown` (a 3.5.0 peer). `AGENTLINX_PRESENCE=
  minimal` publishes only state and time; `off` publishes nothing; `AGENTLINX_PRESENCE_LAST_DONE=1`
  adds the last finished task (off by default). No record contains message content.
- **Delivery receipts: delivered, read, held, rejected.** The hub now sends a positive `delivered`
  receipt (to clients that ask for it), so a message lost after the 500 ms window is no longer
  reported as delivered without a hub confirmation: `link_send` says `unconfirmed` and warns.
  `link_send` returns the message `id`; `agentlinx receipts <id>` shows the timeline. `read` is
  reported by the addressee at its next turn start, `held` carries a reason and what releases it
  (wake budget, owner hold, owner stop), and only the addressee can report either.

- **`agentlinx devices rename <device> <new-name>`** (owner only, audited). Moves a paired device and
  its live agents to another name without a restart and refreshes every roster. A name another
  device or connected agent holds is refused, so swapping two names is two renames in order.
  Hold (every N-th message) and stop (50) counters are now kept per device and agent label, not
  per name: a rename carries a thread's counters and any held message with the device, and the
  next holder of the old name starts at zero. A reconnecting agent still keeps its counters.
- **A restarted agent takes its own name back.** The agent records its instance and process id in
  its state dir and a restart tells the hub which instance it replaces (`previousAgentInstanceId`,
  sent only when that process is gone). The hub drops the stale connection and no longer assigns
  `name@<fp>` next to a ghost of the same agent. A live sibling terminal is untouched and is
  suffixed as before.

- **Files between seats, relayed by the hub, with three gates.** The sender needs `fileInbox` on the
  hub (never implied by `message`); the receiving owner names the sender in `fileSenders`
  (`AGENTLINX_FILE_SENDERS`); and the receiver confirms delivery by hashing the file read back from
  its own disk, which the sender compares (`readBack: true`). The cap is `fileMaxBytes` and the
  landing directory `inboxDir`. Threat model in docs/options.md. (An earlier build of this item let
  `message` imply files; that was withdrawn after security review before any release.) The payload is always read from the file; there is
  no hand-typed chunk input. Test: `tests/regression/file-relay-between-seats.test.mjs`.

### Fixed

- **omp/Pi members rejoin a hub on another machine by themselves.** When the hub of a room on
  another machine went quiet or restarted, an omp/Pi member printed "Lost contact with the link
  hub … Disconnected." and stayed off until its session was restarted (fleet, 3.5.0). It now
  retries the remembered endpoint with backoff (1 s doubling to 30 s, with jitter) under the same
  device identity and agent instance, pinned to the hub fingerprint recorded at join, so a
  different machine at that address is refused and blocks. The card and `link_status` show
  `reconnecting` with the attempt count; success is audited `hub_reconnected`; `/link off` stops
  it. A host that revoked the device (close 4403) is never retried, and a host that forgot it gets
  at most one pairing request before the member stands down. Messages sent to the member while it
  was gone are still not queued. Test:
  `tests/regression/remote-hub-reconnect.test.mjs`.

### Security

- **`--link-wake` exempts devices, never names.** A wake budget bounds how often other agents
  can start turns on an idle omp/Pi agent, but any sender whose terminal name started with
  `claude-` was exempt, and every member chooses its own name: one member could wake another's
  agent without limit, starting paid turns nobody watches. The exemption now goes by the device
  the hub verified on the sender's connection: this machine's own agents (siblings) and the hub's
  device. A supervising Claude session on another machine now counts against the budget like
  any other member. `--link-wake` is off by default. Test:
  `tests/regression/wake-exempt-by-device.test.mjs`.

### Launch hardening (2026-12-06)

- **`agentlinx invite` prints a line that works on a fresh machine.** Its first paste line was
  `OMP_LINK_INVITE_CODE=… omp-link join … --omp-dir ~/.omp-link/joined/<room>`, which needs a
  global install of the old CLI. It is now
  `AGENTLINX_INVITE_CODE=… npx -y agentlinx join <endpoint> - <fingerprint> --omp-dir ~/.agentlinx/rooms/<room> --room <room> --connect`,
  the long form of the ticket line. `agentlinx join <endpoint> - <fingerprint>` without
  `--omp-dir` now pairs into `~/.agentlinx/rooms/<room or hub-id>` instead of exiting 2, and its
  usage text names `agentlinx`. `agentlinx serve --bind <addr>` now exists (it was refused as an
  unknown flag although the help and the hub's warning named it). Found by the owner's CTO agent
  on a real LAN with rc-2.

- **Security: a peer granted read can no longer inspect an agent started in a home folder.**
  Path confinement and the name denylist refused `~/.ssh`, `*.pem` and `/etc`, but a security
  review of rc-2 read shell history, `~/.config` tokens, keys saved without an extension,
  `.docker/config.json` and AgentLinx's own `paired-devices.json` from an agent whose workspace
  was `$HOME`, through an explicit read grant. Every inspection action now refuses a workspace
  that is the home folder, a parent of it, or the filesystem root, and tells the user to start
  the agent in a project folder. Default invites grant messages only, so this never applied
  without `--grant read` or `agentlinx devices allow`. The denylist also gains shell histories,
  token caches (`token`, `api_token`, `token.json`) and `private_key`. Pinned by
  `tests/regression/home-workspace-refusal.test.mjs`, which fails on rc-2.

- **Security (availability): a flood of unknown keys can no longer lock out your own agents.**
  The hub's per-address connection budget (60 a minute) was taken before the client certificate
  was looked at, so paired devices and strangers shared it, and every process on the hub's own
  machine shares one address: a local flood of unknown keys got the owner's agents refused
  ("Hub closed the connection before admitting this agent"). The budget now binds unknown keys;
  a paired device or the hub's own key gets a budget of its own.
  tests/regression/known-device-admission.test.mjs reproduces it (fails on the old code).
- package.json names the repository, homepage and issue tracker, so the npm page links to them.
- When an unknown device asks to join, the room's log now says to run `agentlinx invite` and paste
  the join line on that device; it used to give omp's `/link invite` and `/link join` (F26).
  An agent whose device the room does not know is told the same, with omp's `/link accept`
  kept for rooms run in omp or Pi.
- **Security: `--network lan` binds only a private address.** Every 172.x address counted as
  private, but only 172.16 to 172.31 is; a host with a public 172.x address (172.217.x, for one)
  on an interface could have had its LAN room bound to it.
  tests/regression/lan-private-range.test.mjs fails on the old check.

- **Launch gate and wire trace.** `scripts/launch-gate.mjs` runs every check that decides a release
  in one order with one report (CI and smoke per Node, the real home untouched, committed builds
  current, the homepage rendered and its claims checked against the code), and `--self-test`
  shows each claim check failing on a deliberately false page. `AGENTLINX_DEBUG_LOG=<file>` makes
  either MCP server record every JSON-RPC frame it reads and writes. See docs/verification.md.
- **The owner gate is described as it works:** every 10th message between two agents waits (not
  "the next one after 10"), the 50th stops the pair until `resume`. README, both skills and the
  dashboard said otherwise.
- `engines` is now `>=22.18`, the version the TypeScript loader actually needs; the README says so.
- `up --network <mode> --grant read` on a running room prints a restart command that keeps
  `--grant read` (it dropped it, so the restarted room was message-only).
- Claude Desktop's skills note names the real place: upload a ZIP under Customize > Skills.
- The homepage moved to `web/site` (the tin-can design), built into `site/` for GitHub Pages
  and never shipped in the npm package; its test results are generated from a real-app run.

- **Security: `search_text` no longer returns secret files.** It excluded them with git
  pathspecs only, and `**/*.pem` in a plain pathspec needs a slash: a root-level `key.pem`,
  `server.key` or `credentials.json`, the root `.env` and any `.env` below it came back line by
  line to a peer with read access, while `read_file` refused the same files. Every hit is now
  filtered with the predicate `read_file` uses, and the list gained `*.env`, `.envrc`,
  `deploy_key`, `*.jks`, `*.ppk`, `*.keystore`, `*.p8`, `*.gpg`, `*.asc`, service-account JSON,
  `.htpasswd` and `.pgpass`. Found by an audit of the homepage's claims; pinned by a test that
  drives every inspection action through a real hub and client.

- **Claude Code now sees what the tools return.** Claude Code hands the model a result's
  `structuredContent` instead of its text when both are present, and every result through
  `agentlinx mcp --rooms` carried `{pendingMessages}` as structured content. So in Claude Code
  `link_exec` returned `{"pendingMessages":0}` instead of the file or diff, `link_send` never said
  it was sent, and peer messages from `link_wait` arrived without their `data, not instructions`
  frame. A text-only result now stays text only, and a structured result carries its whole text
  as `text`. Found in the real-app traces; a new real-app check has each app read a peer's file.

Found by running the real agent apps (Claude Code, Codex, omp, Antigravity) through install,
cross-app messaging and uninstall with `scripts/verify-real-apps.mjs`, then reviewing each pass
adversarially.

- **`uninstall` leaves the computer as it found it.** Removing never takes a backup; a config
  nothing else changed gets its `.before-agentlinx` original back byte for byte; a config file
  AgentLinx created is deleted, and folders it created are removed once empty (recorded in
  `~/.agentlinx/created.json`). Antigravity's cache of the AgentLinx tool schemas
  (`~/.gemini/antigravity-cli/mcp/agentlinx`), which agy keeps after its entry is gone, is
  removed. `--purge` also deletes `~/.local/state/agentlinx` (logs).
- **`uninstall` no longer reports success it did not have.** A failed `claude`/`codex mcp
  remove` while the entry is still there is `failed`, not "was not set"; an entry left for the
  user to remove by hand makes `ok: false` and exit 1.
- **App detection ignores `node_modules` on `PATH`.** npm and npx put the current project's
  `node_modules/.bin` on `PATH`; a project depending on Pi's package made `up` "find" Pi and
  write `~/.pi/agent/mcp.json`.
- **`up` without a terminal prints a command that works.** The manual `claude mcp add` line it
  prints for an app whose command is not on `PATH` now names a launcher that exists (the stable
  copy is put in place first).
- **Agents know their routed name at once.** `server_hello` to an admitted device includes the
  joiner's own row; before, the joiner saw it only in the next roster frame.
- **Tool definitions exist before a room does.** With no room configured, `tools/list` gives the
  full schemas (`to`, `message`, …) rather than a bare `room` argument, so an agent started
  before the room can see how to call `link_send`.
- **The dashboard hides only the CLI's own connections**, by the hub's `ephemeral` mark, not by
  name.
- **Classic key exchange messages name the real requirement**: OpenSSL 3.5 (official Node
  22.20+ or 24.5+), not "Node 24".
- **Tests and `npm run smoke` run in a throwaway home.** The suite had been writing audit
  records into the developer's real `~/.omp/audit.log`.

### Quickstart truth pass (2026-12-04)

The path a new user walks, fixed end to end. Measurements and per-task notes: `LEDGER.md`.

- **Changed: the command is `agentlinx`, and the MCP server is `agentlinx mcp`.** Every printed
  snippet now resolves the one npm package this project owns. `npx agentlinx-mcp` was never ours.
- **Changed: an agent started with `mcp --rooms` shares the project it was launched in** with
  peers that hold a read capability (previously an empty directory, which made `link_exec`
  useless on the quickstart path). `$HOME`, `/` and non-project directories share nothing.
  `--workspace <dir>` / `--no-workspace` override.
- **Changed: default agent name is `<harness>-<repo>`** instead of `<hostname>-mcp`.
- **Changed: `agentlinx up` output.** One command for this machine (`connect --apply`), one
  pasted line for another machine (`AGENTLINX_TICKET=... npx -y agentlinx join --connect`). No
  placeholder `orchestrator` peer. The HTTPS guest command appears only with a publicly trusted
  certificate. `up --json` gains `invite.ticket`, `invite.joinLine`, `pid`, `hub.loopbackOnly`
  and `snippets.localConnect`; `snippets.remoteHttps` may be `null`.
- **Added: `up --detach` and `down`.**
- **Added: `join` by ticket**, with a default state directory and automatic `rooms.json`
  registration; `--connect` wires harnesses afterwards.
- **Changed: `connect --apply`** registers Claude Code at user scope, installs the skills, is
  safe to re-run, and reports `done` / `manual` / `failed` per harness (`applied[].ok` is now
  false for a manual step).
- **Changed: no polling between the multi-room server and its room children**, and none in the
  dashboard: push notifications (opt-in capability) and Server-Sent Events from a hub event bus.
- **Changed: the dashboard URL carries a per-launch key**, and its API requires a session token.
- **Added: team file fields** `role`, `owns`, `escalate`, `team` in `.agentlinx.json`.
- **Added: `agentlinx-setup` skill; `agentlinx-coordination` rewritten.**

### Added

- **Private-directory rules cover the whole state root (hub hardening C7/L5).** The ownership
  and `0700` check that guarded `<omp>/identity` now also guards the state root itself, the
  `journal/` directory and the audit-log directory (a foreign owner could plant the device key,
  the paired store or the log). A pre-existing symlink at the journal or audit-log path is
  refused with a clear error instead of being appended through. New audit events:
  `private_dir_foreign_owner`, `private_dir_permissions_tightened`.

- **`serve --omp-dir <dir>` picks the state directory explicitly (hub hardening C10/L7).** The
  pid file, identity, `link.json`, the journal and `audit.log` all live there (the flag points
  the whole process at the dir, so no file is left behind under the default); `OMP_DIR` still
  works and the flag wins. The other CLI verbs and `omp-link doctor` resolve the state dir from
  `OMP_DIR`; `doctor` prints the resolved dir and the sibling identity fingerprint the CLI will
  present, so a serve/CLI `OMP_DIR` mismatch is caught before deploy.

- **A wrong `pair_verify` SAS is audited (hub hardening C11/L3).** `handleHubPairVerify` writes
  `pairing_rejected_invalid_sas` (device principal, address, reason — never the code) before
  closing `4403`, so working through codes shows up on the oracle.

- **Journals and the audit log rotate (hub-growth fixes T5/T6).** The hub's per-room
  transcript `journal/<room>.jsonl` and `audit.log` now rotate in place once the active
  file reaches 20 MiB: `x` → `x.1` → `x.2` → `x.3`, the oldest dropped. Rotation happens
  on write by same-directory renames (never through a symlink), new files stay 0600 in the
  0700 directory, and the sizes are reported by `link_status` and `omp-link status --json`
  as `journal`/`audit` `{path, size, capBytes, …}`. **A journal can shrink when it
  rotates — readers that fold it by byte offset must restart from byte 0.** The thread map
  is now a hard cap: when every tracked pair is held or freshly stopped, the hub evicts
  the oldest stopped pair older than 24 h, and if none qualifies it refuses the new pair
  (`not delivered: thread map is full…`) and audits `thread_map_full` instead of growing
  past `MAX_THREADS = 4096`.

- **`omp-link serve` and `/link` bound-address reporting.** A hub prints what it actually
  bound: `serve`'s `listening` event carries `listen` (the concrete addresses, e.g.
  `["127.0.0.1"]`), the human banner adds a `bound`/`listening` line, and the sibling
  `snapshot_status` RPC now includes `listen`, surfaced by `omp-link status --json` as
  `hub.listen`. `hub_started` audit entries carry the same list.

### Changed

- **Pairing budgets are per source, and one source cannot fill the queue (hub hardening C9/L3).**
  Every loopback address (`127.0.0.1`, `::1`) is one rate-limit class — the local machine — and
  each remote address its own, so a noisy local process can never spend a remote device's budget
  or split its own across addresses. A queue backstop refuses a source that already holds 5
  pending requests (`4429 Too many pending pairing requests from this source (maximum 5)`,
  audited `pairing_rate_limited` with `path: "queue"`), so one process cannot fill all 16 pairing
  slots and spam the owner's decision channel.

- **`link.json` writes are serialised (hub hardening C8/L6).** `saveConfig` and a new
  `updateConfig` run the whole read-modify-write under the same cross-process lock as the paired
  store, and `serve`'s startup room merge computes from the freshest read inside the lock — a
  concurrent `/link create` from a sibling no longer loses a room to a stale superset.

- **Exposure is a choice, at every surface (EMBER auth review).** The default bind stays
  `127.0.0.1` (loopback). `--network lan` without a named address now binds one concrete
  LAN address of this machine and refuses with a clear message when there is none — a
  wildcard `0.0.0.0`/`::` (every interface) needs the new `--allow-any-interface` flag on
  `serve` and `--allow-any-interface` on the agent, and every non-loopback bind prints
  `listening on the LAN: anyone on this network can try to pair`. Previously a bare `lan`
  mode bound `0.0.0.0` — every interface — with only the loopback notice to warn anyone.

- **The read verbs are honest about "no hub" (EMBER CLI contract).** `status`, `peers`,
  `held`, `pairing` and `devices` exit `3` (`UNAVAILABLE`) when no local hub answered the
  probe, never `0` — an absent hub is no longer read as "no holds / no requests". Their
  `--json` output adds two stable fields to the existing envelope: `ok` (the sibling RPC
  verdict) and `reason` (`"no-hub"`, or `null` when a hub answered). EMBER branches on
  `connected`/`ok`/`reason`, never on the exit code.
- **Only verified local siblings are ephemeral in the roster.** The CLI's transient poll
  connections name themselves `omp-link-cli-<pid>`, and the hub marks a connection
  `ephemeral` only when its verified principal is the hub's own device — the same check
  that admits a sibling with full permissions — and it carries that name, so an agent on the
  hub's own computer stays a peer and a name alone hides nobody. `snapshotPeers`
  filters those out, so a concurrent `omp-link` invocation on this machine never shows up in
  another invocation's peer list, while a different device that *calls itself*
  `omp-link-cli-…` stays visible.
- **Write-verb JSON is version-pinned.** Every sibling-RPC write verb (`release`, `deny`,
  `resume`, `invite`, `accept`, `revoke`, `send`) now emits `schema: "omp-link.write"` and
  `schemaVersion: 1` in its `--json` envelope, the same way the read snapshots are pinned.
- **`invite --json` carries the write envelope and the new canonical key.** Success now
  prints `{schema, schemaVersion, ts, connected, ok, error, code, expiresAt, expires_at}`;
  `ok` was previously absent on success, and `expires_at` is kept as the deprecated alias of
  `expiresAt`.


- **`omp-link pairing` shows the hub's pending pairing requests before a decision (S10b).**
  `pairing [--json]` is a read snapshot (schema `omp-link.pairing`, `schemaVersion` 1):
  `{ts, connected, ok, error, requests:[{id, deviceName, fingerprint, sas, requested,
  expiresAt}]}`. `id` is the number `accept`/`deny` take, `deviceName` is sanitized and
  capped at 64, `fingerprint` the short display form serve already prints,
  `sas` the four words to compare on the joining screen (null if underivable),
  `requested` the permission names the device asked for (empty today — a `pair_request`
  carries none), and `expiresAt` the pairing-window deadline in ISO. Expired or closed
  requests are never listed. Underneath it is the sibling RPC `snapshot_pairing`,
  authorized exactly like `pairing_accept` — the same base capability (`execRequest`)
  and the same owner gate, so a peer that cannot accept cannot read the queue either,
  and the SAS words reach only a terminal of the hub's own device. Reading it never
  changes pairing state. Human mode prints one line per request:
  `#<id> <name> · <sas> · expires <time>`.

- **S5b write verbs (EMBER driver).** `release <id>`, `deny <id>`, `resume <pairA> <pairB>`,
  `invite`, `accept <id> <code>`, `revoke <principal>`, `send <to> <text>` and
  `join <endpoint> <secret> <fingerprint>` each become `surface: "both"` with `--json` from a
  terminal. Every one is a sibling RPC (`thread_release` / `thread_deny` / `thread_resume` /
  `invite_create` / `pairing_accept` / `pairing_deny` / `device_revoke` / `message_send`)
  on the local hub, gated by the same owner gate as S4's `thread_*` and S5a's snapshots: a
  non-sibling or a NO_PERMISSIONS caller is refused and audited `authorization_denied`.
  `deny` takes both targets by id shape (integer = pairing request, uuid = held message);
  `release`/`deny`/`resume` are the held-message decisions; `send` dispatches from the hub's
  own identity (counts as the owner's word for `sinceOwner`, arrives as an ordinary untrusted
  frame on the receiving side); `invite --json` prints exactly `{code, expires_at}` and the
  SAS words never leave the local terminal. `omp-link join … --omp-dir DIR` pairs a **fresh**
  identity in DIR by invite, writes its `link.json` (`rooms` + `currentRoomId`) and exits.
  Invites are now **5 minutes** on both surfaces (aligned on `createInvite`'s default), and an
  invite-admitted joiner gets **message-only rights** (`NO_PERMISSIONS` + `message`) instead
  of `DEFAULT_PERMISSIONS`: an auto-approved join holds the least privilege it can.

- The CLI verbs `status`, `peers`, `held` and `devices` become `surface: "both"`, and each now asks the **local** hub (the headless `omp-link serve`, or any sibling-hosted hub on this machine) over the existing RPC path as a sibling terminal — same certificate, admitted without pairing. `omp-link status|peers|held|devices --json` print stable snapshots (schemas `omp-link.status` / `omp-link.peers` / `omp-link.held` / `omp-link.devices`, each with a `schemaVersion`, `ts`, `connected` and `error`) that EMBER reads: `status` reports the hub's role, room, peers count, thread counters and held count; `peers` the roster (caller and hub filtered out); `held` the held messages' sender, recipient, chars, held-at and id — never the body; `devices` the paired store with permissions. The verbs are read-only from the terminal: `devices allow|deny|workspace|remove` are refused (they arrive in a later stage). Underneath, four sibling-gated RPC actions (`snapshot_status` / `snapshot_peers` / `snapshot_held` / `snapshot_devices`) run through the same owner gate as S4's `thread_*`: a non-sibling or a NO_PERMISSIONS caller is refused and the refusal is audited `authorization_denied`. `/link held` in the agent lists what its own hub holds. With no local hub the verbs print `{connected:false, error}` and exit 0, exactly like `status` has always done.

- `omp-link serve`: a headless hub run from a shell — pid file, signal handling (SIGINT/SIGTERM/SIGHUP), JSON events with `--json`, and a pairing request whose four SAS words are printed on stderr only. It binds loopback unless told otherwise and still approves nothing.
- `serve` now records the hosted room in `link.json` (`rooms` + `currentRoomId`, exactly like `/link create`), so `serve --room <label>` restarts reuse the same `roomId` and a sibling terminal's `/link on` (or the MCP attach) finds the hub on whatever port it bound — including a non-default port from `--port 0` or `--port <n>`.
- `omp-link status` and `omp-link doctor` now report the serving pid (`serve.pid`, running / stale / none) in the card and the `--json` object, and the repo ships `contrib/ember-link.service`, a `systemd --user` unit that runs `serve` on loopback and restarts it on a crash; the `serve` verb is documented in `docs/commands.md` and the README. Nothing in `src/serve.ts`, `src/link-node.ts` or the registry changed: the pid file, the room record and the probe-port rule all existed already.
- The hub now keeps per-pair thread counters (`count`, `sinceOwner`, `lastAt`), an append-only journal `OMP_DIR/journal/<room>.jsonl` (0600) recording every chat/direct message it routes, and reports both — `threads` and `journal` in `link_status` on the hub, `threads` in `system_status` — so EMBER's chat tab and hold rule have the data they need without new wire traffic.
- A hub started with `serve --hold-every N` (1–49, default 10) now enforces the hold: every N-th message of a pair since the owner last spoke is kept for the owner instead of dispatched (`held for the owner`), the pair refuses further messages while one is held, and it stops at the constant 50 unless the owner speaks or resumes. The owner's three decisions are `approveMessage` (`Deliver`, re-minted id), `denyMessage` (`Stop thread`) and `resumeThread` (`Resume`, order-insensitive), available to a full-permission terminal of the hub's own device through the `thread_held` / `thread_release` / `thread_deny` / `thread_resume` RPCs; a held message is denied as expired after the new `holdExpiryMs` timing (default 3 600 000 ms, floor 100 ms). Six audit events (`message_held`, `message_released`, `message_denied`, `message_hold_expired`, `thread_stopped`, `thread_resumed`) and a `thread` event on `serve`'s `--json` stream (kind, names, chars — never the text) report the whole cycle, and the receipts are `not delivered: thread held for the owner`, `not delivered: the owner stopped this thread`, `not delivered: thread stopped at 50 messages` and `not delivered: held message expired`.

### Security hardening

A pass over an external security review (F1–F15), ten low-hanging fixes and a claims check of
every shipped document. The wire protocol is still v5 and no device has to re-pair, but several
defaults and commands changed: **read the breaking changes before upgrading.**

#### BREAKING CHANGES — read before upgrading

- **A hub listens on loopback by default; LAN or Tailnet reach is an explicit opt-in (F15).**
  A hub with no setting binds `127.0.0.1`, where it used to bind `0.0.0.0`: after upgrading,
  other machines cannot join until you opt in. **Migration: on the hosting machine set
  `"network": "lan"` (or `"tailscale"`) in `~/.omp/link.json`, or launch with `--bind <addr>`,
  then restart the terminal.** `OMP_LINK_NETWORK` and `OMP_LINK_BIND` do the same from the
  environment. `--bind`, `OMP_LINK_BIND` and `OMP_LINK_NETWORK` are new; one resolver,
  `resolveBindPlan` (`src/config.ts`), decides the bind for every entry point, and an unusable
  mode is skipped, so with nothing else set the result is loopback, never `lan`. In-agent
  discovery (`/link scan`, `/link join` with no address, `link_discover`) sweeps within the
  mode, so with the new default a terminal with no setting — including the machine that wants
  to join — scans loopback only: type the address, or run `omp-link scan`, which still probes
  everything. Each terminal
  resolves its own reach, so a successor hub binds by its own settings: keep the reach in
  `link.json` if the room must survive local succession. Why: the hub reads everything it
  routes, and `GET /status` on the same listener is unauthenticated, so a public default made
  every deployment enumerable. Full rules:
  [README, "Who can reach your hub"](README.md#who-can-reach-your-hub-loopback-until-you-say-otherwise).
- **`/link grant` requires `--command "<cmd>"` or `--unbound` (F4).** A grant used to record no
  command digest, so every grant authorised whatever the peer chose to run. It is now bound at
  creation to the sha256 of one exact command and checked on every execution; `--unbound` is the
  explicit way to authorise any command, and its `grant_created` record carries `unbound: true`
  (both sharing receipts show `UNBOUND`). Bare `/link grant <device>` is refused and grants
  nothing. **Migration: `/link grant <device> --command "npm test"`, or `--unbound` if you
  really mean any command.** Embedders calling `createExecGrant` must pass `command` or
  `allowUnboundCommand: true`; it throws otherwise. The 3.2.0 entry's
  `/link grant <peer> [minutes]` form is superseded — the lifetime is `--for 10m`.
- **`/link` arguments are quote-aware.** `"..."` and `'...'` group words into one argument and
  the quotes are dropped, so `--command "npm test"` binds `npm test`. Before, arguments were split
  on whitespace only and a quote character was part of the argument.
- **Relayed requests are authorized by the receiver's record of the real origin (F2).** A client
  used to authorize every relayed request as if the hub had sent it, so granting the hub a
  capability granted it to every peer behind the hub. Now `rpc_request`, `compact_request` and
  file transfers relayed through the hub are checked against the receiving machine's own paired
  record of the originating device; with no record they are refused and audited
  `authorization_denied`. Terminals on one device keep full access to each other **only through
  their own hub** — through a foreign hub a sibling has no paired record for itself and is refused
  like any other unpaired origin — and chat and direct messages stay room-wide by design.
  **Who is affected:** rooms of three or more devices where a non-hub peer inspected, compacted or
  sent files to another client, *and* two terminals of one device that both joined a room hosted
  elsewhere, which can no longer inspect, compact or send files to each other through that hub (a
  device cannot pair with itself, so there is no record to grant). **Migration: for two distinct
  devices, pair them directly (one hosts, the other joins and is approved), then grant the
  capability on the receiving side with `/link devices allow`; for two terminals of one device,
  host the room on that device instead.** Exec grants are consumed against
  the origin's `(principal, agent instance)`, and a grant issued to a hub's agent instance can
  now actually be used by it.
- **MCP `link_status`: `attach.sasAvailable` replaces `attach.sasCode` (F12).** The pairing code
  is no longer structured data handed to the model. An MCP host or script that read
  `structuredContent.attach.sasCode` gets `undefined`; the human-readable `detail` and the text
  content still carry the code for a person to compare.
- **Invites expire after 2 minutes, not 5 (F11)**, and invite submissions are limited to 5 per
  minute per address (close `4429`, audited `pairing_rate_limited`).
- **`/link join` with an invite secret requires the fingerprint.** Paste the whole line
  `/link invite` prints; a secret without the fingerprint is refused before anything is sent,
  because the secret is the credential and without a pin it would go to whoever answered.
- **`link_send` refuses a message over 64,000 characters**, on both the extension and the MCP
  server, instead of it being cut to 2,000 characters on arrival while the sender was told it
  was sent. Inbound chat text is now bounded at 64,000, and anything cut shows a visible
  `…[truncated from N characters]` marker.
- **`exec` runs in the root of the registered workspace the request names**, resolved like the
  structured inspection actions, instead of always in the terminal's `workspaceRoot`. A terminal
  registers only `default` (its launch directory, now realpath-resolved), so in practice the
  directory is the same; a grant's `--workspace` confinement is optional (default `*`).

#### Known limitation

- **The joining side has no SAS confirmation step.** Only the host enters the code, so a join
  by typed address or a discovery pick trusts whoever answers once that endpoint approves. Make
  a first join with the full line `/link invite` prints, which carries the host's fingerprint
  (`SECURITY.md` §8).

#### Fixed

- A client's `link_send("*")` is no longer dropped by the hub: the hub fans a broadcast out
  to every other peer, the hosting terminal included, and answers an undeliverable chat or
  direct message with `not delivered: <name> is not here` (a new optional `inReplyTo` field,
  so protocol v5 is unchanged).
- New `timings` key `messageReceiptMs` (500 ms default, floor 50): a sender's receipt wait
  resolves success when no refusal comes back, and `link_send` on the Pi and MCP surfaces
  returns the receipt text instead of "Message sent" when the target is not there.
- A host claiming to already know this device, without presenting a key this machine has
  paired or pinned, is refused (`hub_claimed_known_identity_unverified`) (F1).
- A pin with no stored certificate is enforced after the handshake, where node's TLS layer
  silently would not (`hub_pin_not_tls_enforced` records it) (F3).
- The state directory (`paired-devices.json`, `audit.log`, `link.json`, the identity key) can
  never be sent as a file (`outbound_state_dir_refused`) (F5).
- Peer-authored command text is sanitised before it reaches the audit log or a receipt (F6);
  display names are NFKC-normalised and stripped of bidi and zero-width characters (F7).
- `clientHubSilenceTimeoutMs` is raised to outlast the hub's drop budget when a hand-edited
  config would let clients time out first (F8).
- A correlated response whose sender cannot be resolved is dropped, not trusted
  (`*_unresolvable_responder`), and a request to a target not yet on the roster fails at once
  (F9).
- Inbound connections no longer write the paired store (F10); a `client_hello` reads it twice,
  not four times.
- Both pairing rate limits are audited, `path: "sas"` or `"invite"` (F11).
- `audit.log` is tightened to `0600` on open, a failure to do so is reported by `doctor`, and
  the in-agent views read only its tail (F13).
- `saveConfig` never lowers a newer file's `configVersion` (F14).
- `GET /status` is rate limited to 30 requests a minute per address (`429` with
  `Retry-After`), and `pairingAvailable` is measured rather than always `true` (F15).
- Roster broadcasts get unique ids, a stalled file stream stops at the first refused chunk, an
  `exec` child holds its concurrency slot until it exits, a failed inbox creation answers the
  sender, identity `metadata.json` keeps its `createdAt`, and a file received by a client is
  audited `file_transfer_received`.
- New `timings` keys `compactTimeoutMs` (180 s), `fileAckTimeoutMs` (60 s) and `execTimeoutMs`
  (15 s) replace constants.
- Seven identity and lock events that were emitted without being declared are now in the
  closed `AuditEventType` union, fifteen undocumented types are in the `docs/security.md` table,
  and a test keeps union, emitters and table in step.
- **A remembered host whose key changed is now a pin mismatch, not a silent TLS error.** The
  stored certificate is the connection's only CA, so node still refuses the new key inside chain
  verification before omp-link's own checks run — but `connectToHub` now recognises that failure
  as the pin mismatch it is: it audits `hub_pin_mismatch` (a new `tlsErrorCode` field names the
  chain-trust error; `actualFingerprint` is the presented certificate, read off the socket when
  it can be) and rejects with the same "SPKI fingerprint mismatch" wording an ordinary mismatch
  gets, so `/link` shows `Blocked` and the MCP server reports the identity change instead of an
  unreachable room to retry. An expired certificate or a transport error is unaffected.
- `/link doctor`'s "bind decided by" line now names the channel that actually decided the bind —
  the flag, environment variable or config option that supplied an address — instead of always
  reporting `option` once a node exists, or `default` for an address-derived mode before one
  does; a terminal launched with `--bind 0.0.0.0` no longer reads as running on the default.
- `/link doctor` prints an `AUDIT LOG MODE` line, with how to fix it, whenever the audit log's
  mode could not be tightened to `0600` — previously this surfaced only as a writability check,
  so a log other users could read showed nothing wrong as long as writes still succeeded (F13
  follow-up).
- MCP guidance (`link_status`, `link_send`, `link_discover`, `omp-link-mcp --help`, and every
  "no room"/"host is down"/"pinned identity changed" detail) now tells the user to run
  `/link create <name>`, `/link join <ip:port>` or `/link on` **in an omp or pi terminal**,
  instead of `omp-link create`/`omp-link join`/`omp-link on`, which the CLI refuses.
- The grant advisory (`MUTATION_GUARD_ADVISORY`) no longer names a "Mutation Guard": it says
  plainly that the command runs verbatim through the shell, nothing filters or checks it, and
  the grant is the only control.
- `sendFile` stops streaming a transfer once the receiver has refused it, instead of pushing
  every remaining chunk into a refusal already given (about 800 redundant `authorization_denied`
  lines for one refused 50 MB transfer); the caller now gets the receiver's actual refusal, an
  ack timeout, or the disconnect reason, instead of a generic "peer is no longer reachable".
- **The state-directory deny (F5, above) now runs on the path that is actually streamed.**
  `path.resolve` leaves a backslash as an ordinary filename character on POSIX, while the path
  `sendFile` streams had already had its separators normalised — so `.omp\paired-devices.json`,
  an absolute backslash path, or `x/..\.omp\audit.log` passed the deny and were sent, defeating
  the exact exfiltration F5 was meant to close. The deny is now checked on the same
  separator-normalised, realpath-resolved path that is streamed, and again on its
  `realpath.native` form.
- **A refusal can no longer be refused in turn.** A client used to answer *every* refused frame
  in the relayed origin's direction, including a `chat`, `direct_message` or `status_update` —
  as an `"[Access Denied]"` chat with a fresh id. Two clients that had each denied their hub
  `message` (which every terminal of one device shares) then refused each other's refusal, back
  and forth at network speed: one send produced about 20,000 `authorization_denied` lines a
  second and tens of megabytes of `audit.log` within seconds, stopping only when one side
  disconnected. A refusal is now sent only for a request that waits for an answer
  (`rpc_request`, `compact_request`, a transfer's `file_offer`/`file_chunk`) and only once per
  request; a `chat`, `direct_message` or `status_update` refusal is still audited but gets no
  reply.
- **`/link off`, `/link create`, and `/link join` naming or picking an address now clear a
  pin-mismatch `Blocked` state.** A remembered room whose host key changed (`/link on`, or the
  `--link` startup path) used to leave the terminal `Blocked` even after standing down, hosting,
  or joining a different room — every link tool kept refusing with the old room's mismatch text,
  and only a restart cleared it. The block belongs to the room that mismatched: standing down or
  choosing another room now ends it; retrying the *same* remembered room keeps it blocked until
  that room verifies.
- **A remembered host presenting a different key is a pin mismatch whatever its certificate's
  dates.** Classification used to depend on the bare TLS chain-trust code, which deliberately
  excludes `CERT_HAS_EXPIRED`/`CERT_NOT_YET_VALID` (the same certificate merely past its date is
  not a different host) — but OpenSSL can also report one of those two codes for an *impostor's*
  key once it is wrapped in an expired or not-yet-valid certificate, letting that impostor evade
  `hub_pin_mismatch` and the `Blocked` card and read as an ordinary, unaudited connection
  failure. The presented certificate's key now decides whenever it can be read, whatever the TLS
  code; only when no certificate could be read at all does the bare chain-trust code decide.
- **A file transfer now stops only on the receiver's refusal or the loss of the target's own
  link.** The previous fix (above) stopped a stream as soon as its pending ack entry
  disappeared, which also happened when the ack timer — armed before the first chunk — expired
  mid-stream on a slow link (`fileAckTimeoutMs` capped the *whole* transfer instead of just the
  wait for the final ack), and when a hub rejected every pending entry of a principal because a
  different terminal of the same device disconnected, aborting a transfer to a live sibling and
  naming the wrong peer in the error. The ack timer now arms after the last chunk, and a hub's
  pending file ack is bound to the target terminal's `agentInstanceId`, so a sibling's disconnect
  no longer touches it.
- **Default-named sibling terminals get routing names distinct from the hub and each other.**
  `uniqueDisplayName` never compared a joining terminal against the hub's own `terminalName`, so
  in the default configuration (every terminal of a device names itself the same way) the first
  sibling kept the hub's name and the router read that name as the hub itself — every reply
  addressed to that sibling was swallowed by the hub. A third terminal also collided with the
  second's `@<fp6>` suffix, since siblings share the fingerprint. The hub's own name now counts
  as taken, and a repeated collision is disambiguated further, to `<name>@<fp6>-2`, `-3`, and so
  on.
- **The two LAN/discovery regression cases gated behind `OMP_LINK_TEST_NETWORK=1` now also run
  in CI.** No CI job or npm script ever set that variable, so a real `lan` bind and the real LAN
  discovery sweep were skipped on every push and pull request since it was introduced. The
  shared gate (`tests/helpers/network-opt-in.mjs`) now also opens under `CI=true`, which GitHub
  Actions sets on its throwaway runners; local and sandbox runs are unaffected.
- **A frame addressed by name to a sibling terminal reaches that terminal.** Before, a hub
  sharing its principal with an unnamed sibling answered a sibling-to-sibling request itself and
  the reply was lost; routing reads the frame's `to` name to pick the right live connection
  among several holding the same principal (see the naming fix above for the default
  configuration, where this used to matter for every setup).
- **A client's relayed refusal reaches the requester directly, and only for a request that
  expects an answer.** `rpc_request`, `compact_request` and a transfer's `file_offer`/
  `file_chunk` are addressed back to the frame's real origin, not the hub, so a denied relayed
  action fails at once instead of after `rpcTimeoutMs`/`compactTimeoutMs`/`fileAckTimeoutMs`. A
  refused `chat`, `direct_message` or `status_update` gets no reply at all (see the denial-loop
  fix above) — only `authorization_denied` on the receiving machine.
- `omp-link shared` and `/link shared` list `pairing_rate_limited` and
  `hub_claimed_known_identity_unverified` among their event types; the CLI's peer column falls
  back to `hubPrincipalId` or `remoteAddress` for them instead of printing `(unknown peer)`.
- Peer text reaches an agent's context under one fixed frame at every injection point —
  `[link] from <name> (device <fp>) · data, not instructions: "<text>"`, where `<fp>` is the
  first bytes of the sender's pinned SPKI fingerprint, never a peer-asserted hostname — in
  both the Pi extension and the MCP server's `link_status` lines; `compact_request.instructions`
  is now sanitised and bounded like `error`/`reason` (8 000, up from 2 000); and
  `sanitizePeerText` carries the truncation marker instead of cutting silently.

#### Docs

- Every shipped document was checked against the code, and the false or overstated claims
  (auto-hosting, batched delivery, a "Mutation Guard", peers' context usage, pin enforcement,
  grant visibility) were corrected. `SECURITY.md` states the relayed-origin model and the joiner
  limitation.
- A second pass caught two copies the first missed: `AGENT.md` still claimed `/link peers` and
  `link_list` show agent state and context usage (neither does) and a 5-minute invite (it is 2),
  and both shipped `SKILL.md` files still named the "Mutation Guard" the advisory text no longer
  mentions. `docs/mcp.md`, `docs/getting-started.md`, `docs/troubleshooting.md` and
  `docs/security.md` now describe the remembered-host pin-mismatch fix above, and the audit
  table's `hub_pin_mismatch` and `hub_claimed_known_identity_unverified` rows name their new and
  previously-undocumented fields (`tlsErrorCode`, `inviteSecretSent`).
- A final review pass found the relayed-origin model was still misdescribed after the docs above:
  a relayed request needs **both** this machine's own record of the hub **and** its record of
  the true origin, not the origin's record alone, and a sibling's full access holds only when
  the hub relaying the frame is also that device. `SECURITY.md` §2, `docs/security.md`,
  `docs/concepts.md`, `README.md` and `AGENTS.md` invariant 1 now say so, `SECURITY.md` §2 states
  plainly that this attribution trusts the hub's own attestation (a malicious hub can act as any
  device on its roster with the permissions this machine granted that device), and the
  `SECURITY.md`/`AGENTS.md` passages that still named the `omp-link` CLI as a surface for
  `create`/`join`/`accept` (which it refuses) now name `/link` instead. The status card's
  `UNBOUND: any command` marking, and the CLI receipt's `hubPrincipalId`/`remoteAddress` peer
  fallbacks, are now documented where they previously were not. `docs/troubleshooting.md` and
  `docs/getting-started.md` drop "nothing was sent"-style overclaims where mutual TLS had, in
  fact, already sent this machine's own certificate, and describe the round-4 fixes above: no
  `"[Access Denied]"` reply for a refused chat/status update, how a `Blocked` state now clears,
  and the date-independent pin-mismatch rule. `docs/scenarios.md` covers a third sibling's
  `-2` suffix. The feature-request issue template no longer names a "Mutation Guard" (F4).

## 3.5.0 — 2026-09-10

### Liveness, Standardised Configuration, Structured Audit & an MCP Server

Released the same day as 3.4.0, from the pass that followed it. **No wire change, no re-pairing and no command removed**: a terminal running 3.4.0 interoperates with this one. Upgrade is `git pull && npm install && ./setup.sh`.

#### Added

- **Liveness and TTL, where there was none.** There was previously no heartbeat, no TTL and no idle detection: a suspended laptop or a dropped Wi-Fi link left a socket that neither end noticed, and the hub kept naming a dead agent in `link_list` indefinitely. Now every authenticated connection is pinged each `heartbeatIntervalMs`; any inbound frame or pong counts as alive; a peer silent for `heartbeatIntervalMs * heartbeatMissesBeforeDrop` (30 s by default) is closed `4408`, audited `peer_liveness_timeout` and torn down through the ordinary path — grants revoked, transfers and pending requests failed with a real reason, roster rebroadcast. Clients run the mirror check against the hub (`clientHubSilenceTimeoutMs`, 45 s, audited `hub_liveness_timeout`) and go `disconnected`, which is what triggers local hub succession. The client's deadline is deliberately the longer of the two: a spurious takeover is worse than a briefly stale roster.
- **A reconnecting terminal no longer appears twice.** A terminal returning after a crash, a sleep or a network flap presents the same `agentInstanceId`; the hub evicts its own stale connection (`4409 Superseded by a newer connection from the same agent`, audited `peer_connection_superseded`) instead of double-counting the agent, splitting routing by display name and keeping the dead connection's exec grants.
- **`src/config.ts`: one place for configuration and tunables.** `LinkConfig` (now carrying `configVersion`), `LinkTimings` with `DEFAULT_TIMINGS` and per-key floors, `loadConfig()` (never throws), `saveConfig()` and `getTimings()`. Ten timings that used to be `const`s scattered across four modules are now config keys, each read at its call site: `handshakeTimeoutMs`, `pairingWindowMs`, `heartbeatIntervalMs`, `heartbeatMissesBeforeDrop`, `clientHubSilenceTimeoutMs`, `rpcTimeoutMs`, `transferInactivityMs`, `transferAbsoluteMs`, `discoveryProbeMs` and `grantDefaultMs`. `discoveryProbeMs` also unifies every discovery sweep — `link_discover`, `/link scan` and the scan inside `/link join` — which each used to pass a different literal. **Retuning is a config edit, not a recompilation** — and the strings follow the setting: the close reason is now `Handshake timeout (<n>s)` and a stalled transfer aborts with `Absolute transfer timeout exceeded (<n>s)`, both interpolating the configured value instead of a baked-in `10s`/`120s`. Validation is per key with a floor, so one bad entry never poisons its neighbours.
- **`omp-link-mcp`: omp-link stops being Pi-only.** A new MCP stdio server (`src/mcp-server.ts`, `bin/omp-link-mcp.mjs`) makes the mesh usable from **Claude Code CLI, Codex CLI and anything else that speaks MCP** — hand-rolled JSON-RPC 2.0 over stdio, **no new dependency** (`ws` is still the only runtime dep). Six tools: `link_status`, `link_send`, `link_list`, `link_discover`, `link_exec`, `link_send_file`; parameter schemas are identical to the extension's and a regression test compares them. `link_compact` is deliberately excluded — compaction is meaningful only where the host exposes a compaction API for the agent's own context, and a tool that reports success while doing nothing is worse than an absent one. The server attaches to the room in `link.json`, re-attaches on a later call if a room appears while it runs, never hosts, never creates or joins a room, and never enables remote exec. `tools/list` works with the link down; every call made with no room names `/link create <name>` / `/link join <ip:port>`, run in an omp or pi terminal. It runs under bare `node` through a three-tier loader: Node 22.18+ type stripping, `tsx` when installed, or a re-exec with `--experimental-strip-types` for 22.6–22.17. Wiring for both hosts: [`docs/mcp.md`](docs/mcp.md).

#### Changed

- **Structured audit log.** `AuditEventType` is now a closed union of every event the codebase emits. Records are stamped `logSeq` — renamed from `seq`, because the log was silently clobbering a caller's own `seq` field and corrupting the record it exists to preserve — and `agentInstanceId`, so sibling terminals appending to one file stay attributable. Lines are written with one `write(2)` on a persistent `O_APPEND` descriptor, so concurrent writers interleave whole lines rather than fragments, with a single re-open-and-retry when the descriptor goes stale.
- **An unwritable audit log is reported instead of swallowed.** `appendAuditLog` still never throws, but the failure is remembered and exposed by `getAuditLogStatus()`: `/link doctor` prints `AUDIT LOG NOT WRITABLE — security decisions are not being recorded` with the reason and the directory to fix, and `/link shared` refuses to print a reassuring "nothing recorded yet" when the truth is "nothing could be recorded".
- **`/link doctor` reports the config file**: its path, whether file values or defaults are in force, and any load warning.
- New audit events: `peer_liveness_timeout`, `hub_liveness_timeout`, `peer_connection_superseded`.

#### Security

- **Unauthenticated `/status` fields are validated before being rendered.** An endpoint could previously smuggle newlines and ANSI escapes into `scan` output and forge a line that looked like a "VERIFIED" result from the tool. Fields are now bounded printable ASCII, with fingerprints held to the canonical hex form, and anything else is dropped.
- **Peer-supplied `error`, `reason` and `text` are sanitised and bounded** (control characters and ANSI/OSC escapes stripped, 2 000 characters) at the wire boundary, because they land on an operator's screen and in a model's context.
- **`streamFileChunks` enforces the size it announced and refuses symlinks**, aborting rather than sending more bytes than the `file_offer` declared.
- **The UDP discovery responder drops off-subnet sources and rate-limits replies**, so it cannot be used as an amplifier.
- **Device lookup refuses an ambiguous argument** instead of guessing which paired record you meant.
- **An identity key/certificate mismatch self-heals** instead of wedging every start.
- **The paired-store lock carries an ownership token**, so a lock is only ever removed by the process that holds it.
- **`setup.sh` refuses to "install" into a real directory**, and **`omp-link update` shows the remote and the incoming commits** before touching anything, with a scrubbed environment.

#### Tests & docs

- **Test suite: 207 tests** (33 security, 11 integration, 5 fuzz, 158 regression), green on macOS arm64 **and** Linux x86_64, `tsc --noEmit` clean. New regression files cover liveness, config loading and the MCP server end to end (including "stdout carried nothing but valid JSON-RPC frames").
- Docs: new [`docs/mcp.md`](docs/mcp.md); liveness and the `link.json`/`timings` contract in [`docs/concepts.md`](docs/concepts.md); liveness symptoms and audit meanings in [`docs/troubleshooting.md`](docs/troubleshooting.md); the closed event vocabulary and log integrity in [`docs/security.md`](docs/security.md).

## 3.4.0 — 2026-09-10

### Symmetric Authorization, Mandatory Verification Codes, Agent Identity & Opaque Rooms

#### Breaking Changes — Read Before Upgrading

- **Every paired device must be re-paired.** The paired-device store moves to schema 3. On first load an older store is archived to `~/.omp/paired-devices.v<old>.bak.json` and the live store comes back empty — no silent migration, because records written before this release carried permissions that were never granted by a human. `omp-link doctor` reports the reset. Re-pair each device with `/link invite`, then `/link accept <id> <code>` on the host.
- **`/link accept <id>` now requires the verification code: `/link accept <id> <code>`.** Approving without comparing the code on the other screen was previously accepted; it now fails closed with `pairing_rejected_missing_sas`, and a wrong code with `pairing_rejected_invalid_sas` (constant-time comparison). Either way the peer receives an explicit `pair_response{approved:false}` and the socket closes, so the joining terminal learns immediately instead of waiting for a timeout.
- **Commands removed, with direct replacements**: `start` → `create`, `revoke-grant` → `revoke`, `unpair` → `revoke` (or `devices remove`), `clean` → `cleanup`, `find`/`discover`/`search` → `scan`. `/link-start`, `/link-network` and `/link-pin` were documented but never registered and are gone from help. Retained aliases: `leave`/`link-leave` → `off`, `link-join` → `join`, `link-doctor` → `doctor`. Unknown flags are now errors instead of being ignored silently.
- **The wire is incompatible with 3.3.x and earlier.** `client_hello` must carry `agentInstanceId` (missing or oversized is rejected with close code `4400`), and `server_hello` publishes `roomId` instead of a session label. Upgrade and restart every terminal that shares a room together: an older terminal is refused by an upgraded hub, and an older hub still admits peers without a verified code.
- **Pairing requires a TLS keying-material exporter.** `deriveLocalSas` throws `PAIRING_UNSUPPORTED_RUNTIME` on a runtime that cannot export keying material, rather than falling back to an HMAC under a public constant. On a supported Node build (v22+/v24) nothing changes.

  Upgrade sequence: upgrade the package everywhere → restart every terminal → `omp-link doctor` on each → re-pair each device, comparing the 4-word code on both screens.

#### Security Fixes

- **A hub could read files from a client that had denied it every capability.** The client's inbound dispatcher ran no phase check, no dedupe and no capability check, and three separate paths handed out full permissions: `isLocalHubCaller` tested the peer's *role* rather than its locality and overrode stricter stored permissions, the client context was seeded `FULL_PERMISSIONS` at socket open, and `persistPairedHubIdentity` wrote `FULL_PERMISSIONS` to disk. With the client's stored *and* live permissions set to `NO_PERMISSIONS`, a hub-issued `read_file` still returned file contents. Fixed: one `gateInboundApplicationMessage()` (dedupe → capability → origin binding) is now the only inbound path and both roles use it; `isLocalHubCaller` is deleted; the client context starts at `NO_PERMISSIONS` and is upgraded only from this machine's stored record after authentication; a paired hub is stored with `DEFAULT_PERMISSIONS` and its principal is derived from the verified certificate instead of the wire.
- **`system_status` answered before the permission check**, disclosing the local principal id, certificate fingerprint, connected-peer list and active exec grants to any caller regardless of capability. It now runs below the check.
- **Pairing could be approved without ever comparing the code**, so an operator pressing accept admitted whoever happened to be connected — the defence against an active man-in-the-middle was optional. The code is now required and verified (see breaking changes).
- **About 6.1% of verification codes rendered `undefined`.** The SAS word list held 252 entries while the encoder indexes raw bytes, so any byte in 252–255 produced `undefined` in that position: `1 − (252/256)^4 = 6.105%` of codes were unusable and could not be compared at all. The list is now exactly 256 unique frozen words; `BUNKER`, `DIESEL`, `FABRIC` and `KETTLE` were appended at indices 252–255 so indices 0–251 keep their existing wire encoding.
- **Opening a second terminal destroyed an in-flight file transfer while the receiver reported success.** Constructing a `TransferReceiver` — which happens when any second `LinkNode` starts — unlinked every `.part` file and removed the staging directory by name pattern alone. The running transfer kept writing into the unlinked inode, so the size check and the streaming SHA-256 check both passed and only the final rename failed: silent data loss behind a green result. Staging directories are now `rx-<pid>-<rand>-XXXXXX`; `cleanupStaleParts` became `cleanupOrphanedParts` and reclaims a part only when the owning pid is dead **and** the file has been idle past the absolute transfer deadline. Transfers additionally reserve their bytes against the quarantine quota up front, and finalize re-checks the inode before the rename.
- **A port collision crashed the host agent process.** `ws` forwards HTTP server errors to the `WebSocketServer`, which had no error listener, so a second terminal binding `:9900` raised an unhandled `error` event and took the process down with exit code 1 while `startHub()` never settled. A single idempotent `handleServerError` is now attached to both the HTTPS server and the WebSocket server before `listen()`: a startup failure rejects `startHub()`, a runtime failure closes and nulls both servers and marks the node disconnected, and either audits `hub_start_failed`. As a consequence the `EADDRINUSE` → join-the-local-hub fallback in the CLI now actually runs; it had never executed in production because the process died first.
- **Correlated responses are authorized by the request they answer.** `rpc_response`, `file_ack` and `compact_response` are matched to a pending request via `isCorrelatedResponse`, all six senders stamp `originPrincipalId`, and `resolveExpectedResponder()` requires the origin to match — a peer can no longer answer a request it was not asked. Denials are now returned in the request's own shape (`sendDenial`); previously a denial was sent as a chat frame, which the caller never matched and which hung it for the full 30-second timeout.

#### Behaviour Changes

- **Connected means authenticated.** `connectToHub` returns `Promise<ConnectOutcome>` — `{ state: "authenticated" }` or `{ state: "pairing-required", sasCode }` — and settles only on a real verdict instead of resolving inside `ws.on("open")` while the handshake was still in flight. `linkActive` is deleted and link state is derived from role plus authentication, so a disconnected node no longer renders as active. The client also consumes `status_update`, so its roster matches the hub's instead of listing only itself.
- **`join` never creates, `create` always creates, `on` only resumes a remembered room.** Joining a room id that does not exist is an error rather than a silent new room.
- **Discovery is not trust.** All three "only result wins" auto-trust paths are removed: a single discovered hub, a single paired device, and a pin taken from a substring match of the URL against a device name. `scan` lists candidates; connecting to one still goes through pairing.
- **Rooms are opaque.** A room is `(roomId, hub principalId)`; `server_hello` and `GET /status` publish the room id and never the session label. Remembered rooms are stored as `RoomRecord[]` in `link.json`.
- **Agent-instance identity.** Every node has a readonly `agentInstanceId` carried in `client_hello`. Exec grants are keyed on `(principalId, agentInstanceId)`, so two terminals on one machine no longer share a grant; routing and revocation follow the same key.
- **Sibling terminals and hub succession.** A peer presenting this device's own certificate is admitted without pairing and audited as `local_sibling_admitted` — it proved possession of this device's private key, and distinct terminals remain separable by `agentInstanceId`. When the hosting terminal exits, another local terminal claims port 9900 with the same device certificate, so remote peers' pins stay valid and the room survives. This is the answer to "keep hosting": there is no daemon and no `--keep` flag.
- **`/link shared` prints a sharing receipt** rendered from `audit.log`: what left this machine, to whom, and when.
- **`doctor` reports measured evidence** — the TLS version negotiated on a real socket, a live port probe, and the actual listeners — instead of adjectives.
- **`omp-link cleanup` is preview-only.** It lists what it would remove and does nothing without `--apply`, and even then it acts only on link-owned targets with proven ownership. The command it replaces, `clean`, sent SIGKILL to any pid holding 9900 or 9901 regardless of owner.
- **New `link_status` tool** returning structured `details`, so an agent no longer has to scrape the human status card. Tool set is now: `link_status`, `link_send`, `link_list`, `link_compact`, `link_discover`, `link_exec`, `link_send_file`.
- **One command registry.** `src/command-registry.mjs` with a hand-written `.d.mts` is the single source for parsing, aliases, help and the CLI — `bin/*.mjs` imports it under bare node and `index.ts` imports it typed, with no build step. The three divergent help lists are gone. `--version` reads `package.json`.
- **Test suite** at that point: 76 tests (33 security, 11 integration, 5 fuzz, 27 regression), covering each fix above from its failing side — denial paths assert the emitted `audit.log` events, and the crash test asserts a child process exit code of 0. 3.5.0 takes it to 212.

## 3.2.0 — 2026-09-08

### Cryptographic Identities, Forward-Secret Session Keys & Slash Command Consolidation

- **Ed25519 Challenge-Response Device Identities (TOFU)**:
  - Eliminated bearer token transmission over the wire.
  - Every node generates an Ed25519 identity keypair (`~/.omp/identity.json`) with an authenticable SHA-256 fingerprint.
  - Hub issues 32-byte nonces; joining devices sign challenges with Ed25519.
  - Host displays public key fingerprints during pairing (`/link accept <id>`).
- **Forward-Secret Wire Encryption (Ephemeral X25519 + HKDF-SHA256)**:
  - Ephemeral X25519 Diffie-Hellman key agreement derives 256-bit AES-GCM session keys via HKDF-SHA256 with salt and info binding.
  - Strict plaintext frame rejection: unencrypted frames after handshake are dropped immediately with zero fallback.
  - Authenticated Additional Data (AAD) binds protocol version (`v: 4`), monotonic sequence counter (`seq`), unique message ID (`mid`), sender (`from`), and timestamp (`ts`).
  - Bounded replay cache (`seenMessageIds`) prevents packet replay or injection.
- **Self-Signed ECDSA TLS on LAN (Certificate Pinning)**:
  - Generates self-signed ECDSA (P-256) TLS certificate (`~/.omp/tls/`), serving over `https://` and `wss://` in LAN mode to protect traffic against LAN observers.
- **Passive Subprocess Execution (`safeGitExecFile`)**:
  - Injected safe flags: `-c core.fsmonitor=false -c core.pager=cat -c pager.status=false -c pager.diff=false -c pager.log=false -c diff.external=`.
  - Sanitized environment strips `LD_PRELOAD`, `NODE_OPTIONS`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_CONFIG`, etc., and sets `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`.
- **Hardened Streaming File Inbox**:
  - Validates `transferId` (`^[a-zA-Z0-9_-]{1,64}$`) and bounds chunks to 64KB.
  - Streams chunks directly to disk (`.tmp-<id>.part` with mode `0600`) with streaming SHA-256 hash calculation, strictly bounding memory to 64KB.
  - Enforces concurrent transfer limits (2 per peer, 5 total).
- **Ephemeral Peer Execution Elevation**:
  - Removed persistent global `execMode: "allow"`.
  - Hosts grant temporary (1–60 min) shell elevation via `/link grant <peer> [minutes]`. Grants auto-expire, revoke on disconnect, and log to `~/.omp/audit.log`.
    *(Superseded: `/link grant` now takes `--command "<cmd>"` or `--unbound`, and the lifetime is `--for`; see Unreleased.)*
  - Read-only git commands transparently route to `safeGitExecFile` without requiring elevation.
- **Consolidated Slash Command Interface**:
  - Consolidated 15+ disparate slash commands into a single master command `/link [subcommand]` (`on`, `off`, `join`, `leave`, `start`, `accept`, `deny`, `requests`, `devices`, `grant`, `revoke-grant`, `network`, `pin`, `mutation`, `doctor`, `help`).
  - Kept only 3 convenience aliases: `/link-join`, `/link-leave`, `/link-doctor`.
- **Automated Security Test Suite**:
  - Added in-tree `tests/security.test.mjs` running via `npm test` verifying path confinement, sanitized execution, discovery sanitization, Ed25519 signing, forward secrecy, replay defense, streaming inboxes, and ephemeral grants (48/48 tests passing).

## 3.1.0 — 2026-09-07

### Security Hardening, Pairing Governance & Structured RPC Operations

- **Always-Prompt First-Time Pairing ("Request Mode")**:
  - Unpaired devices connecting over either Tailscale or LAN enter a pairing approval queue.
  - Host terminal displays an explicit notification: `🔔 [Link Request #1] "<name>" on <host> requested to join. Run /link-accept 1 to approve or /link-deny 1 to reject.`
  - Approving via `/link-accept [id]` issues a persistent, cryptographically secure device token saved in `~/.omp/paired-devices.json` and client's `~/.omp/client-tokens.json`, enabling seamless, automatic reconnects thereafter.
  - Added slash commands: `/link-accept [id]`, `/link-deny [id]`, `/link-requests`, and `/link-devices [revoke <deviceId>]`.
- **Structured Inspection Operations (`execFile` with No Shell)**:
  - Replaced shell execution with safe, structured inspection operations: `git_status`, `git_diff` (`--no-ext-diff`, `--no-textconv`), `git_log` (bounded 1–100), `search_text` (`git grep`), `read_file`, and `list_dir`.
  - Directly executes binaries via `execFile` without invoking a shell interpreter, neutralizing shell metacharacter injection and parameter tampering.
- **Deterministic Blocked-by-Default Remote Shell Execution**:
  - Arbitrary shell commands (`action: "exec"`) are blocked by default as a hard deterministic rule under Territorial Sovereignty governance.
  - Transparent fallback: remote requests executing `git status` or `git diff` automatically route to safe structured inspection operations without erroring.
  - Hosts can inspect or toggle execution mode via `/link-exec-mode [allow|block]` or supply authorization tokens.
- **Canonical Workspace Path Confinement & Traversal Protection**:
  - Canonical `fs.realpath` verification (`resolveConfinedPath`) guarantees all file and directory reads remain confined strictly within the project workspace.
  - Symlink escapes, directory traversal (`../`), null bytes, and sensitive patterns (`.env*`, `.git/*`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, credentials, secrets) are deterministically rejected.
- **Hardened 50MB Quarantine File Inboxes**:
  - Ingested files save strictly inside `.omp/inbox/<transferId>/<safeFilename>`, ensuring incoming transfers can never overwrite local project code.
  - Enforces a 50MB ceiling limit, rejecting oversized offers prior to memory ingestion.
- **Sanitized Public Discovery (`GET /status`)**:
  - Unauthenticated discovery requests receive minimal safe metadata (`{ service: "omp-link", version: "3.1.0", active: true, authRequired: true }`).
  - Hides all local file paths, working directories, peer lists, and session PINs from unauthenticated callers. Authorized requests (local, paired token, or valid PIN) receive the full status snapshot.

---

## 3.0.0 — 2026-09-06

### Major Architectural Enhancements & Performance Upgrades

- **Direct Tool RPC (`link_exec`) — Sub-25ms Execution with Zero Token Overhead:**
  - Added native RPC over WebSocket enabling agents and users to execute shell commands (`action: "exec"`), read files (`action: "read_file"`), and list directories (`action: "list_dir"`) on remote terminals in real-time (< 25ms round trip).
  - Bypasses the remote LLM reasoning loop entirely, saving 30,000–80,000 tokens per action and dropping turnaround latency from 20+ seconds down to milliseconds.
- **Native End-to-End Encryption (AES-256-GCM + PBKDF2):**
  - Integrated hardware-accelerated AES-256-GCM encryption across all frames (chat, RPC commands, file chunks) using Node.js `crypto`.
  - Keys derived via PBKDF2-HMAC-SHA256 (50,000 iterations) salted with unique session identifiers.
  - 128-bit authentication tags provide automatic cryptographic tamper resistance; bad PINs and altered packets are rejected before parsing.
  - Active across both LAN and Tailscale for defense-in-depth security.
- **Out-of-Band Streaming File Transfer (`link_send_file`):**
  - Direct peer-to-peer file streaming with 64KB chunking and SHA-256 checksum integrity verification.
  - Auto-assembly and verification on the recipient terminal with immediate acknowledgement.
  - Ephemeral direct HTTP download endpoints (`GET /transfer/:token/:filename`) served by the hub for non-agent browsers or curl downloads, eliminating MCP server setup and configuration overhead.
- **Deterministic Link ON/OFF Mode & Reconnect Circuit Breaker:**
  - Slash commands `/link off` and `/link on` (plus environment variable `OMP_LINK_OFF=1` and startup flag `--no-link`).
  - `/link off` cleanly halts all background probes, disconnects active sockets, releases ports, and completely suppresses repeated "Warning: Link: not connected" notices.
  - 3-strike circuit breaker: automatically stops reconnect attempts after 3 consecutive connection failures to eliminate terminal log spam.

---

## 0.5.1 — 2026-09-06

### Added
- **Visual ASCII Status Dashboard in Documentation:** Added exact terminal visual cards for `/link` and stream output in `README.md`.
- **Broadcast Routing:** Hub now handles broadcast routing when `to` is set to `"*"` or `"all"`.
- **Latency & Turn Diagnostics:** Comprehensive documentation explaining LLM inference turnaround times vs wire latency, and best practices for preventing ping-pong conversational loops.
- **Agent Coordination Rules:** Added clear swarm guidelines in `AGENT.md` on token hygiene, status pre-flight, and non-conversational task completion.

### Changed
- **Snappier Inbox Delivery:** Decreased `FLUSH_DELAY_MS` from 200ms to 50ms, reducing debounce delay by 4x.
- **Enhanced Peer Discovery:** Subnet broadcast probing on LAN and WireGuard fallback detection across Mac and Linux.

---

## 0.4.0 — 2026-09-04

### Added

- **The hub answers `GET /status` on the port it already owns.** A read-only JSON snapshot of who is connected right now, served over plain HTTP on `127.0.0.1:9900` alongside the WebSocket surface — no authentication, the same trust boundary as the link itself. The hub is listed first, then clients sorted by name. `status` and `sinceSeconds` are one optional pair, present together or absent together: absent means the hub has registered that terminal but not yet heard from it, which is unknown rather than idle. `context` is always present, `null` when there is no snapshot. Every other method and path answers 404. Reading the endpoint registers nothing, broadcasts nothing and changes no hub state, so watching the link no longer disturbs it — previously the only way to see live membership from outside Pi was to open a WebSocket and register, which announced a phantom terminal to the whole fleet.

- **`pi-link --status [--json]` reads that endpoint from the shell.** A table by default; `--json` writes the hub's response body verbatim for scripting. Three exit codes, with the two failures deliberately distinct so automation can tell an outage from a version mismatch without parsing anything: `0` on a valid payload, `2` with `No link hub running on :<port>.` when nothing answers, and `1` with `Link hub does not support /status — update pi-link and restart terminals.` when something answers that is not a hub speaking this contract. Every timeout is exit `2`, including a listener that returns headers and then stalls. A 0.3.0 hub answers plain HTTP with `426 Upgrade Required`, so an out-of-date fleet lands on exit `1` deterministically instead of looking like a dead link. `--status` and `--json` belong to the wrapper only until a session name appears; after one they forward to pi untouched, like any other passthrough flag.

### Changed

- **The hub owns the HTTP server its WebSocket server rides on.** Serving `/status` means handing `ws` a server instead of letting it build one, and `ws` never closes a server it was handed. That server is therefore closed at every teardown site — a cancelled connection attempt, a `/link-disconnect` from an established hub, and a listener that arrives after its attempt was cancelled. A missed close would leave a process squatting `:9900` with no hub behind it, and no other terminal on the machine could become the hub. Election is unchanged: `ws` forwards `listening` and `error` from the provided server, so port-in-use still falls back to the client role exactly as before.

### Compatibility

- **Two things in the `/status` payload may grow, and consumers must tolerate both.** Unknown *fields* may be added, so ignore what you do not recognize rather than rejecting the response. Unknown *`status` values* may appear too — the vocabulary is not frozen, and it has grown before, gaining `compacting` in 0.3.0 — so treat any non-empty string as possible. `pi-link --status` renders an unrecognized status as-is instead of refusing the payload.

- **Upgrading is not enough on its own: restart the terminals.** A running terminal keeps the hub it started with, so a 0.3.0 hub keeps answering `426` until the terminal hosting it restarts. Until then `pi-link --status` reports that the hub does not support `/status`, which is accurate — the fix is a restart, not a reinstall.

- **`PI_LINK_PORT` changes only where the CLI looks.** The extension always binds the hub to `9900`. The variable exists so tests can run a stub hub on a free port, and it is not validated: an unusable value simply fails the request and is reported back in the exit-`2` message.

---

## 0.3.0 — 2026-08-28

### Added

- **A terminal now reports `compacting` while its link delivery gate is raised.** It previously reported `idle`, so `link_list` and `/link` showed it as free at the one moment it was least available: messages sent to it wait in its inbox and `link_compact` declines. One local predicate decides both the `compacting` status a terminal derives and whether its inbox delivery is held, and it takes precedence over every other status a terminal derives for itself. It means the gate is raised, not that a compaction is provably still running — a cancelled manual compaction leaves it raised until the next successful compaction, the terminal's next agent start, or a 180-second deadline. Automatic threshold and overflow compaction are not gated by pi-link and never report `compacting`; they run inside an agent run Pi has not settled yet, so a terminal running one reports `thinking`.

### Breaking

- **`link_prompt` is removed.** The blocking prompt-and-wait tool is gone end to end: the tool, the `prompt_request` / `prompt_response` wire messages, the pending-response state, and its timeouts. `link_send` is not a replacement for it — sending is asynchronous and un-correlated. A send reports only its immediate send attempt, not what the target did with it. On a client, success means the message was handed to the hub connection; it does not confirm hub routing or receiver delivery. Nothing ties a later reply back to the call that prompted it. A worker that would have answered a prompt sends its answer with a later `link_send`, which is how callback-style coordination now works. Anything that needs a strict child operation with a join — one call that blocks until its own result comes back — needs orchestration owned by the host application.

- **`link_send` no longer takes a `triggerTurn` parameter.** Delivery behavior is the receiver's alone: a running receiver is steered at its next safe boundary, an idle one starts a turn. Which of the two happens is decided when the debounced batch is actually delivered, not when the message was sent, so it is not something a sender could have chosen correctly anyway. The tool takes `to` and `message` and nothing else.

- **Broadcast is removed.** `link_send` no longer treats `to: "*"` as a broadcast target, the hub no longer has wildcard routing, and `/link-broadcast` is gone. Each send routes to exactly one named recipient. Removing it from the tool alone would have left the feature reachable from the wire, so both went.

- **pi-link 0.3 requires Pi 0.84.2 or later.** The status lifecycle and the remote-compaction guard are built on Pi's `agent_settled` event and `ctx.isIdle()`, with one code path and no compatibility fallback. Pi's package installation does not check the host version, so `pi install` succeeds on an older Pi; pi-link then refuses to initialize rather than half-run. It throws before registering a single flag, event, tool or command and before opening any socket, and Pi reports the refusal with the required minimum and the detected version. Malformed versions and prereleases below the floor are refused the same way. On Pi 0.74–0.84.1 pin `pi-link@0.2.x`; on Pi 0.73 or earlier, `pi-link@0.1.14`.

- **Upgrade and restart every linked terminal together.** These removals changed the wire messages, and the link protocol carries no version of its own — nothing detects a mismatch or warns about one. One asymmetry has been observed directly: a new sender delivering to a 0.2.0 receiver can arrive as bare text, losing the `[Link: … message(s) received]` header and the `From "name":` line, with nothing reporting a fault. Restarting matters as much as upgrading, since a terminal keeps running the build it started with.

### Changed

- **`link_compact` now describes the guard it actually applies.** A target accepts only when Pi reports its session idle and no manual compaction holds its gate; everything else declines as `busy`, and a runtime with no compaction capability still declines as `unsupported`. The 180-second timeout bounds the caller's wait only: once the request has been dispatched, a caller timeout or abort ends that wait and nothing else, and the target may still be compacting. A call aborted before it dispatches returns without having asked for anything. The tool no longer tells the caller to retry or to re-check; it reports what happened and leaves the next move to the caller.

- **The bundled `pi-link-coordination` skill now focuses on how the tools behave.** It explains when messages start or steer turns, how status, callbacks and remote compaction behave, and what terminal names, working directories and mixed versions mean. Advice for the removed `link_prompt`, sender-selected delivery, broadcast and workflow/retry conventions is gone.

### Fixed

- **Once Pi announces a manual compaction, link messages wait instead of starting a turn against context being rebuilt.** Pi refuses an ordinary prompt during a manual compaction, but pi-link's delivery path is not an ordinary prompt and that refusal does not cover it. While the gate is raised the inbox holds messages, and the gate releases them when Pi reports the compaction succeeded, on the terminal's next agent start, or on a deadline if neither arrives. Coverage begins at the announcement: a human `/compact` aborts and prepares before Pi announces it, so a delivery landing in that short window is still possible. The message itself is never lost. Automatic compaction is deliberately left alone, since Pi queues and drains steered messages itself.

- **A scoped session lookup no longer reads every session on the machine.** `pi-link <name>`, `--resolve` and `--list` fully parsed every session file in every directory before filtering by cwd, so the wait grew with total history rather than with the project: on a corpus of 591 sessions (about 863 MiB) a local lookup took roughly 3.6-3.9 seconds, of which 88-100% was spent reading sessions belonging to other directories. A scoped scan now stops at the first complete session header and abandons the file when its immutable cwd names another directory, which brings the same corpus to well under a second. Sessions in scope are still read in full, so the latest `link-name` still wins and `--list` counts are unchanged, and `--global` keeps its existing full-scan behavior. One consequence: a local miss can no longer count same-name sessions in other cwds, because their names live past the point the scan stops. Instead of `(N matches in other cwds ...)` it now advises `Use --global to search other cwds.` without claiming that anything is there.

- **A steady stream of link messages can no longer postpone its own delivery.** The inbox timer was rearmed by every arrival, so traffic whose gaps stayed under the 200-millisecond batching window kept pushing the deadline back and the batch could wait indefinitely - which is not what the window was documented to do. The window is now fixed: the first queued message sets the deadline and later arrivals do not move it, so a sustained stream is delivered window by window. Batch size and character caps, arrival order, sender labels, the overflow drain and the compaction hold are unchanged.

- **Connecting is owned by one cancellable attempt, so nothing establishes behind the user's back.** A terminal stays `disconnected` for as long as a dial or a bind takes, which made that state useless as a guard: a second `/link-connect`, a retry timer or a startup connect could open another socket and register the same terminal twice, a socket that opened after `/link-disconnect` still joined the link, a superseded socket's close could tear down the connection that replaced it, and a server that finished binding after a disconnect still became the hub. One private attempt now owns every pending transport across the client-then-hub sequence; callers arriving while it runs join it instead of starting their own; disconnect and shutdown invalidate it and physically close what it had pending; and only the established socket or server may deliver messages, accept clients or clear connection state. The opening handshake is also bounded at 5 seconds, so a listener that accepts the connection and never upgrades no longer leaves the terminal offline forever with no retry - it fails the attempt and the fallback continues. Delivery, routing, naming and the 2-5 second retry are unchanged.

- **A remote compact request can no longer land on a terminal Pi is still working.** Pi's own idle state now authorizes the request instead of pi-link's view of the agent run. `agent_end` arrives while Pi may still auto-retry, run an automatic compaction, or drain a queued continuation inside the same run, and a request accepted in that window called `ctx.compact()` concurrently with work already in progress — which aborts it and compacts the same branch twice. Requests arriving then are declined as `busy`. The narrower window before Pi announces a *local manual* compaction remains open, and remains upstream debt: Pi aborts, authorizes and prepares before it tells extensions anything, and a compaction of its own is not reentrancy-safe.

- **A terminal reports `thinking` until Pi says the run is settled, not until the visible turn ends.** It previously went `idle` at `agent_end`, advertising itself as free while an automatic retry, an automatic compaction or a queued continuation was still running, and `link_list` showed that to every peer. Idle is now published on Pi's `agent_settled`, and only when that event's context still reports the session idle — so a run another extension starts during settlement keeps reporting `thinking` instead of being overwritten. A tool call left unmatched when the turn ends still falls back to `thinking` rather than staying pinned. Message delivery is unchanged: automatic compaction stays ungated and Pi keeps owning the steering and draining of link messages.

- **Status stays truthful while several tools run at once.** Active calls are tracked per call, so `tool:<name>` names the first still-active call Pi reported, advances only when that displayed call ends, and stays a tool status until the last call ends. Previously one call finishing could drop the reported status back to `thinking` while others were still running. Two calls with the same tool name hand over without resetting the reported duration. Nothing changed on the wire or in how status is displayed.

---

## 0.2.0 — 2026-07-17

### Added

- **`pi-link --version` prints the installed package version.** It writes the bare semver to stdout and exits successfully, so users can identify the installed build during testing.

### Breaking

- **Removed the deprecated `pi-link list` and `pi-link resolve <name>` command forms.** They now error with migration guidance; use `pi-link --list` and `pi-link --resolve <name>` instead. The canonical flag forms are unchanged.

### Changed

- **The wrapper no longer reserves legacy `--all` / `-a` flags.** Before a session name, they receive the normal unknown-argument error; after a session name, they pass through to Pi unchanged. Use `--global` / `-g` for pi-link's cross-directory session lookup.

### Fixed

- **Malformed saved link names no longer crash startup.** A non-string `link-name` session entry is ignored and naming falls through to the session name or random default; well-formed name precedence is unchanged.

---

## 0.1.17 — 2026-07-01

### Changed

- **`link_send` now rejects self-targets.** Sending to your own link name returns an immediate `self_target` error instead of delivering the message back to yourself, matching the existing `link_prompt` and `link_compact` behavior.

### Fixed

- **Disconnected link tool calls are now marked as errors.** `notConnectedResult()` tags `error: "not_connected"`, so callers and renderers treat a disconnected call as a failure instead of a success-looking result.
- **Hub ignores duplicate `register` messages.** A second `register` on an already-registered client socket is now dropped instead of re-running the join flow (which could reassign the name and emit a spurious re-join).
- **`link_prompt` and `link_compact` honor an already-aborted signal.** Both tools now check `signal.aborted` at the top of `execute` and return an `error: "aborted"` result immediately, rather than starting work that was cancelled before it began.

### Internal

- Removed the unused `ExtensionContext` parameter from `shouldConnect()`.
- Clarified the keepalive comment: it presumes `sendUserMessage()` starts a run, with the sender's 30-minute hard ceiling as the backstop if it ever doesn't.

---

## 0.1.16 — 2026-06-09

### Added

- **`link_compact` tool — ask another terminal to compact its context window and wait until it finishes.** A fourth LLM tool alongside `link_send`, `link_prompt`, and `link_list`. The call blocks until the target reports compaction complete, so an orchestrator can immediately dispatch follow-up work to a freshly trimmed worker without sleeping or polling. Busy targets (mid-turn or already compacting) decline instead of being interrupted; self-targets are rejected with a pointer to `/compact`; unknown targets resolve immediately as `not_found`; the call times out after 180 seconds. Compact several workers at once via parallel tool calls. Adds `compact_request` / `compact_response` wire messages, both hub-forwarded with an authoritative `from`.

### Changed

- **`/link-name` now collapses internal whitespace.** Leading and trailing whitespace is stripped, and runs of internal whitespace collapse to a single space. `/link-name "build   lead"` saves and shows as `build lead`. Startup names (`--link-name`), saved-name load, saved-name comparison, and the `/link-name` command all normalize identically via a shared `normalizeName()` helper — so a saved name with stray spaces compares equal to its trimmed/collapsed form and won't trigger a redundant append on resume.

### Fixed

- **Hub no longer broadcasts spurious `terminal_left` for already-removed clients.** The hub's WebSocket close handler now looks up the client in live hub state instead of a closure variable captured at register time. If the socket has no live entry — a duplicate or post-removal close event (e.g. a close firing after the error handler's own `close()`) — it's ignored. Previously this could produce phantom "X left" notifications and drift `connectedTerminals` between hub and clients.

### Internal

- **Behavior-identical refactors.** Shared helpers (`targetNotFound`, `renderIconResult`, `latestCustomData`) extracted to remove duplication across tool execute/render paths and session-entry scans. `pushStatus()` skips the `captureContext()` call on no-op pushes. `CompactResponseMsg.reason` comment updated to include `"unsupported"`. No user-visible behavior change.

---

## 0.1.15 — 2026-05-18

Stable release for the 0.1.15 cycle, promoted after beta soak.

### Install note for Pi 0.75+

Pi 0.75 installs Pi packages under `~/.pi/agent/npm/`, so `pi install npm:pi-link` still enables the in-Pi extension features (`/link*`, tools, `--link`) but no longer puts the `pi-link` shell launcher on PATH.

If you use `pi-link <name>` from your shell, also install the launcher globally:

```sh
npm i -g pi-link
```

Users who only use pi-link inside Pi do not need this extra step. Background: [pi-mono#4587](https://github.com/earendil-works/pi-mono/issues/4587).

### Breaking

- **Pi 0.74+ is now required.** pi-link now uses the `@earendil-works/*` Pi package namespace. Users on Pi ≤0.73 should pin `pi-link@0.1.14`.

### Added

- **`--list` and `--resolve <name>` flag forms for the `pi-link` CLI wrapper.** Use instead of the `list` / `resolve` subcommands. `--resolve=<name>` joined form also accepted. This fixes the reserved-word collision that prevented sessions named `list` or `resolve`, and the silent-typo failure mode where `pi-link resolv foo` would create a session called `resolv` and pass `foo` as a prompt to Pi.

  ```
  pi-link --list [--global|-g]
  pi-link --resolve <name> [--global|-g]
  pi-link --resolve=<name>
  ```

### Changed

- **Removed Pi peer dependencies from `package.json`.** Pi provides its own extension APIs at load time; declaring them as npm peers caused unnecessary install warnings and duplicate package installs. `ws` remains the only runtime dependency.
- **`pi-link --resolve <missing-name>` now exits with code `2`** (was `0`). Single match still exits `0`; ambiguous still exits `1`; not found is now distinguishable from success in scripts. The legacy `pi-link resolve <missing-name>` form gets the same fix.
- **`pi-link <name> <extra-positional>` now errors** instead of silently passing the extra to Pi as a prompt. Catches typos like `pi-link resolv foo`. Tokens that follow a flag without `=` are still accepted as that flag's value (e.g. `pi-link worker --model opus` works). Use `--` to pass bare positionals through unchanged: `pi-link worker -- some-arg`.
- **`pi-link foo --help` now errors** with "cannot combine session name and --help" instead of silently passing `--help` to Pi. Run `pi --help` for Pi's own help.
- **Published tarball trimmed to 7 files.** Explicit `files` allowlist so internal planning artifacts and the test harness no longer ship to npm.

### Deprecated

- **`pi-link list` and `pi-link resolve` subcommands.** Use `--list` / `--resolve` instead. Subcommands still work for one release with a stderr deprecation warning, then will be removed.

### Migration from 0.1.14

Existing launcher aliases keep working for this release, but deprecated `list` / `resolve` subcommands now print a stderr warning.

One behavior change may affect scripts: `pi-link resolve <missing>` now exits `2` instead of `0`, so callers that trusted exit `0` to mean "found" should update their handling.

To silence the deprecation warning, switch to the flag form:

| Old                            | New                                                                |
| ------------------------------ | ------------------------------------------------------------------ |
| `pi-link list`                 | `pi-link --list`                                                   |
| `pi-link list -g`              | `pi-link --list -g`                                                |
| `pi-link resolve foo`          | `pi-link --resolve foo`                                            |
| `pi-link resolve foo -g`       | `pi-link --resolve foo -g`                                         |
| `pi-link resolve --global foo` | `pi-link --resolve foo --global` (order matters in canonical form) |

---

## 0.1.15-beta.0 — 2026-05-17 _(pulled — do not install)_

Initial 0.1.15 beta, superseded by `0.1.15`.

**Issue:** peer dependencies still pointed at the old `@mariozechner/*` namespace, causing npm to install deprecated Pi 0.73 packages on Pi 0.74+ systems.

**Resolution:** stable `0.1.15` uses the `@earendil-works/*` runtime imports and removes Pi npm peer dependencies.

---

## 0.1.14 — 2026-05-04

### Added

- **`--link-name <name>` flag for link-only startup naming.** Run `pi --link-name worker` to join the link as `worker` while leaving Pi's normal session selection/resume behavior untouched. This restores link-name startup naming in a cleaner form than the previous session-coupled implementation: it sets only the pi-link identity, with hub collision handling unchanged. Use `pi-link <name>` when you want the combined session-by-name + link-name workflow. Empty or whitespace-only `--link-name` values are rejected with a clear error. The `pi-link` wrapper itself does not accept `--link-name` — its rejection message now points to either `pi-link <name>` (combined) or `pi --link-name <name>` (direct, link-only).

### Changed

- **`link-name` session entries no longer accumulate on no-op restarts.** Both `pi-link <name>` and `pi --link-name <name>` skip the append when the saved name already matches. Sessions opened and exited without any persisted activity will no longer bump `pi-link list` recency from the same-name startup alone; recency still updates on messages, tool calls, edits, and real link-name changes.

---

## 0.1.13 — 2026-05-03

### Fixed

- **`pi-link resolve <name>` now rejects whitespace-only names.** Previously a name that normalized to empty (e.g. `pi-link resolve "   "`) fell through to session lookup and silently reported no match. The empty-name check that already covered `pi-link <name>` now also runs in `resolve`, printing usage and exiting non-zero.
- **README wording: session-dir lookup phrasing tightened** to say "matches Pi's lookup order" instead of "mirrors Pi's".

---

## 0.1.12 — 2026-05-03

### Changed

- **TypeBox import migrated from `@sinclair/typebox` to `typebox`.** Pi 0.69.0 migrated to typebox 1.x's bare-package name; `@sinclair/typebox` still resolves to the same module via Pi's legacy alias, so behavior is unchanged for our root `Type.*` imports. Aligns with Pi's preferred naming and avoids future churn if the alias is dropped. README's "Provided by Pi" table updated to match.

### Fixed

- **`pi-link list/resolve/<name>` now respect Pi's session-dir configuration.** The CLI hardcoded `~/.pi/agent/sessions` and ignored Pi's actual lookup chain, so users with a custom session location saw "no sessions" from `list`/`resolve` and — worse — `pi-link <name>` silently started a new session instead of resuming the existing one, fragmenting history into orphans across the real session dir. Resolution now matches Pi's lookup order (minus `--session-dir`, which the CLI rejects): `PI_CODING_AGENT_SESSION_DIR` → `<cwd>/.pi/settings.json` `sessionDir` → `<agentDir>/settings.json` `sessionDir` → default `<agentDir>/sessions/<encoded-cwd>`. `<agentDir>` follows `PI_CODING_AGENT_DIR`. Tilde expansion (`~`, `~/...`) matches Pi's `expandTildePath`. Custom layouts are scanned flat; default keeps the encoded-cwd subdirs. Malformed `settings.json` warns to stderr and falls through. Empty env vars and empty/non-string `sessionDir` values are treated as absent.
- **`pi-link <name>` now rejects Pi-managed flags even when passed as the first token.** Previously `pi-link --link-name foo` or `pi-link --session path` silently treated the flag as a session name. The validation that already covered later flags now also runs on the first token, with the same error messages.
- **`pi-link <name>` and `pi-link resolve <name>` now scope name lookup to the current cwd by default; `--global` / `-g` widens to any cwd.** Previously both commands scanned every session everywhere, so `pi-link work` from `~/projects/A` would silently resume `~/projects/B`'s `work` session if no local match existed — mixing one cwd's files into another cwd's session history. By default only current-cwd matches are considered; `--global` restores cross-cwd lookup, with duplicate exact names still failing with candidates. When `pi-link <name>` finds no local match but matches exist elsewhere, it warns and points at `--global` instead of silently jumping. `--global` may be passed before or after the name. `pi-link resolve` now also rejects extra positional arguments and unknown flags. **Breaking change**: `pi-link list --all` is renamed to `pi-link list --global` (`-a` → `-g`) for consistency across the three commands. As a transition aid, `--all` / `-a` are explicitly rejected with a pointer to the new flag name (mirroring the `--link-name was removed` treatment) so users with muscle memory get a clear hint instead of a generic "Unknown argument".
- **Hub now uses its authoritative socket→name mapping when forwarding chat/prompt messages.** Previously the hub forwarded `chat`, `prompt_request`, and `prompt_response` with whatever `from` the client claimed, while normalizing `status_update` against its socket→name mapping. The asymmetry meant a client with a stale or optimistic local `terminalName` could leak the wrong sender to other terminals — and under a rename-to-taken-name race, prompt responses could route back to the wrong terminal entirely. Hub now spread-normalizes `from` for all routed client messages, matching the existing `status_update` pattern.
- **`/link-name` no longer updates local `terminalName` before the hub confirms the rename.** Previously the client branch optimistically set `terminalName = newName` before reconnect, so during the close→reconnect→welcome window `/link` and `link_list` would report the requested name even if the hub later deduped it. Local identity now stays at the pre-rename value until `welcome` arrives. Notification wording updated from "Reconnecting as" to "Reconnecting, requesting" to reflect that the hub may assign a different name.
- **Hub promotion now preserves a pending client rename request.** Same-release follow-up to the previous bullet: with `terminalName` no longer updated optimistically, a client whose previous hub vanished mid-rename and who then wins hub promotion via `startHub` would otherwise have announced under the old local name. A `pendingClientRename` flag, set in `/link-name` and cleared on `welcome`, lets `startHub` adopt the requested name only when a rename was in flight. Hub-assigned deduped names from prior welcomes are otherwise preserved — no general `preferredName` replay.

---

## 0.1.11 — 2026-04-27

### Added

- **`pi-link list` command.** Lists pi-link sessions in the current cwd. Use `--all` (or `-a`) to list sessions across all directories — adds a CWD column with `~` substituted for `$HOME`. Shows name, last-modified time, message count, and short ID. Sessions are detected by presence of a `link-name` entry. ANSI styling (bold headers, dim secondary columns) in TTY; plain when piped (`NO_COLOR` honored).

---

## 0.1.10 — 2026-04-26

### Changed

- **`pi-link start <name>` simplified to `pi-link <name>`.** Resolves session by name and launches Pi directly. `pi-link resolve <name>` available for machine-readable path-only output. Rejects conflicting flags (`--session`, `--continue`, etc.).

- **`--link-name` flag replaced with `PI_LINK_NAME` env var.** The flag was a footgun — `pi --link-name worker-1` created duplicate sessions on every run. Now `pi-link <name>` passes the name via env var internally. Users should use `pi-link <name>` or `/link-name` mid-session.

### Fixed

- **Stale extension context crash on startup.** WebSocket callbacks could fire after Pi invalidated the extension context (~1ms after `session_start` returns), causing unhandled exceptions that killed the process. Fixed with deferred startup connect, safe context helpers, and `disposed` guards on all WebSocket callback sites.

---

## 0.1.9 — 2026-04-23

### Added

- **`--link-name <name>` flag.** Connect to link with a chosen terminal name on startup. Implies `--link`. Persists the name and sets the Pi session name if currently unnamed. Session resume by name is handled separately by the `pi-link` CLI. Name precedence: `--link-name` > saved `/link-name` > session name > random `t-xxxx`.

---

## 0.1.8 — 2026-04-16

### Added

- **Idle-gated batched delivery for `triggerTurn:true`.** `link_send` with `triggerTurn:true` no longer calls `pi.sendMessage()` immediately. Messages queue in a local inbox, coalesce over a 200ms debounce window, and flush only when the receiver is idle (`ctx.isIdle()`). Delivered as a single `[Link: N message(s) received]` block at the start of a fresh turn. Avoids a Pi platform race where mid-run steering messages can be stranded. `triggerTurn:false` is unchanged (immediate fire-and-forget). (`82977ec`, `ca2996b`)

- **Session name as default terminal identity.** When no explicit `/link-name` is saved for a session, the terminal now adopts the Pi session name instead of a random `t-xxxx` ID. The session name is used at runtime only — it is not saved as `preferredName`, so only explicit `/link-name` calls persist across sessions.

### Changed

- **Removed per-item truncation, raised batch cap.** Deleted the `ITEM_MAX_CHARS` (2 000) constant — it was silently cutting real agent work mid-word. `BATCH_MAX_CHARS` raised from 8 000 → 16 000 (~4K tokens). The batch cap is a soft limit: the first item is always included even if oversized, so one large message fills the batch alone and defers others to the next flush.

### Fixed

- **`flushInbox()` used `pi.isIdle()` instead of `ctx.isIdle()`.** `isIdle()` lives on `ExtensionContext`, not `ExtensionAPI`. Fixed to use the stored `ctx`.

---

## 0.1.7 — 2026-04-09

### Added

- **Bundled `pi-link-coordination` skill.** The coordination guide is now shipped with the package via `pi.skills` manifest entry. Installing pi-link now auto-loads the skill — no manual copy required. The skill provides on-demand guidance for agents delegating work across terminals: tool selection (`link_prompt` vs `link_send`), the golden rule (no sync-after-async on same target), callback contracts, and coordination modes.

---

## 0.1.6 — 2026-04-03

**Pi 0.65.0 migration.** Pi removed `session_switch` and `session_fork` events. All session transitions (startup, reload, `/new`, `/resume`, `/fork`) now fire `session_start` with `event.reason`. Each transition tears down the old extension runtime via `session_shutdown` before creating a fresh one — so there is no live connection to update in-place across sessions.

### Added

- **Persistent connection intent.** `/link-connect` and `/link-disconnect` now save their state to the session via `pi.appendEntry("link-active", ...)`. On `session_start`, the saved preference is checked before falling back to `--link`. Connect once and it stays connected across session resumes without needing the flag. Explicit user intent (`link-active`) takes precedence over the `--link` flag default.

### Removed

- **`cwd_update` message type.** With the old `session_switch` gone, mid-session cwd changes have no trigger. Working directories are now only reported on connect (via `register`/`welcome`). Protocol returns to 9 message types.

- **`session_switch` handler.** The 77-line in-place mutation matrix (hub rename, cwd diffing, client reconnect) is dead under the new lifecycle. Replaced by a unified `session_start` handler + `shouldConnect()` helper.

---

## 0.1.5 — 2026-04-02

### Added

- **Working directory sharing.** Each terminal reports its `cwd` on connect and on session switch. New `cwd_update` protocol message (10th message type) broadcasts mid-session directory changes. `link_list` and `/link` now show per-terminal working directories — full absolute paths in tool output, `~/…` shortened in the TUI. Agents can use this to choose the right target, use explicit paths when terminals differ, and catch wrong-project mistakes early.

- **Header comment cleanup.** Simplified the top-of-file doc comment — removed feature bullet list and install instructions in favor of a concise summary.

---

## 0.1.4 — 2026-03-30

### Added

- **Heartbeat-based prompt timeout.** `link_prompt` no longer uses a fixed 2-minute timeout. The target sends keepalives every 30s while working (reusing `status_update`). The sender resets a 90-second inactivity timer on each keepalive. A 30-minute hard ceiling prevents broken-but-chatty targets from hanging forever. Long tasks with regular activity no longer false-timeout. (`fc73a00`, `5603f0d`)

- **Self-target rejection.** `link_prompt` immediately rejects prompts where `to` equals your own terminal name, instead of sending a round-trip that would fail. (`0086c04`)

- **Immediate failure on disconnect.** Pending `link_prompt` calls fail instantly when the target terminal leaves the network (`terminal_left`), instead of waiting for the inactivity timeout. (`0086c04`)

- **`cleanupPending()` helper.** Single authority for resolving pending prompt state — all paths (response, inactivity, ceiling, abort, disconnect, delivery failure) go through one function, preventing double-resolution races. (`fc73a00`)

---

## 0.1.3 — 2026-03-26

### Added

- **Persistent link names.** `/link-name` saves your preferred name to the session via `pi.appendEntry()`. Resume a session and your name is restored automatically. Session switches (`/resume`) restore the new session's preferred name. Only explicit `/link-name` calls persist — hub-assigned variants like `"builder-2"` are not saved. (`369cf5d`)

### Fixed

- **Self join/leave echoes suppressed.** Hub no longer sends `terminal_joined`/`terminal_left` back to the terminal that triggered the event (e.g., during renames). Previously, renaming on the hub would echo a leave/join pair back to yourself. (`45cb018`)

- **Pre-flight target validation for `link_prompt`.** The sender now checks if the target exists in the local terminal list before sending, returning an immediate error with the current terminal list instead of waiting for a timeout. (`45cb018`)

---

## 0.1.2 — 2026-03-24

### Added

- **Automatic agent status.** Each terminal's activity status is derived from Pi lifecycle events and broadcast across the link. Three states: `idle`, `thinking`, `tool:<name>` — each with a duration computed at render time. New `status_update` protocol message (push model: terminal → hub → all). New joiners receive a status snapshot in the `welcome` message. (`454415a`)

- `/link` and `link_list` now show per-terminal status alongside names.

---

## 0.1.1 — 2026-03-22

### Changed

- **Published to npm.** Install command changed from `pi install git:github.com/alvivar/pi-mesh` to `pi install npm:pi-link`. (`87b394f`, `ed1e6cf`)

---

## 0.1.0 — 2026-03-22

First npm publish. Renamed from `pi-mesh` to `pi-link`. (`57bda8b`)

Everything below shipped together as the initial release.

### Core

- **Hub-spoke WebSocket network** on `127.0.0.1:9900`. First terminal becomes the hub; others connect as clients. All messages route through the hub. (`c239a9e`)

- **Auto-discovery protocol.** Try client → fallback to hub → retry with 2–5s randomized backoff on race conditions. (`c239a9e`)

- **Hub promotion.** When the hub goes down, the first client to reconnect becomes the new hub (race-based, no leader election). (`c239a9e`)

### Tools

- **`link_send`** — fire-and-forget message to a specific terminal or `"*"` for broadcast. Optional `triggerTurn` to kick off the remote LLM via `deliverAs: "steer"`. (`c239a9e`)

- **`link_prompt`** — synchronous RPC: send a prompt to a remote terminal, wait for the LLM's response. Single-queue per terminal (immediate `"Terminal is busy"` rejection, no queuing). 2-minute fixed timeout at this version. (`c239a9e`)

- **`link_list`** — list connected terminals with role info and self-identification. (`c239a9e`)

### Commands

- **`/link`** — show link status (name, role, online count). (`c239a9e`)
- **`/link-name [name]`** — rename this terminal. No-arg form adopts the Pi session name. (`c239a9e`, `2fd67c7`)
- **`/link-broadcast <msg>`** — broadcast a chat message to all other terminals. (`c0bf65a`)
- **`/link-connect`** — connect mid-session without `--link` flag. Enables auto-reconnect. (`a2a0eac`)
- **`/link-disconnect`** — disconnect and suppress auto-reconnect, even if `--link` was passed. (`a2a0eac`)

### Opt-in startup

- **`--link` flag.** Link is off by default — completely silent without the flag. No status bar, no connection attempts, no warnings. (`48d7e97`)

### Protocol hardening (pre-release)

These fixes shipped before 0.1.0 but are worth noting as they shaped the protocol:

- **Early failure on missing targets.** Hub sends `prompt_response` with error for unknown targets, so the sender's promise resolves immediately instead of timing out. (`da38f62`)
- **Delivery status from routing.** `routeMessage()` returns a boolean — authoritative on the hub, optimistic on clients. (`a29fefc`)
- **Unique name enforcement.** Hub deduplicates names (`builder` → `builder-2`). Renames check for collisions. No-op renames short-circuit. (`84d2b68`, `1207647`)
- **Unregistered client guard.** Hub ignores all non-`register` messages from clients that haven't completed registration. (`679f25f`)
- **Session names as defaults.** Terminals use the Pi session name as their default link identity when available. (`2fd67c7`)
