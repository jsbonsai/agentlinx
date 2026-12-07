# Command reference

Derived from [`src/command-registry.mjs`](../src/command-registry.mjs), which is the single
source of truth for verbs, aliases, arity, flags, surfaces, help text and exit codes. Both
`index.ts` (`/link`) and `bin/omp-link.mjs` (`omp-link`) parse through the same
`parseInvocation`, so the refusal messages below are literal.

- [Surfaces](#surfaces)
- [Global flags](#global-flags)
- [The commands](#the-commands)
- [Removed verbs](#removed-verbs)
- [Refusal messages](#refusal-messages)
- [Exit codes](#exit-codes)
- [Two things to know](#two-things-to-know)

Related: [tools.md](tools.md), [security.md](security.md), [mcp.md](mcp.md),
[troubleshooting.md](troubleshooting.md).

---

## Surfaces

| `surface` | Where it runs | Invocation prefix |
|---|---|---|
| `agent` | Needs the live `LinkNode` inside OMP/Pi | `/link` |
| `cli` | Only makes sense from a shell | `omp-link` |
| `both` | Either | both |

The default command is `status`: bare `/link` and bare `omp-link status` are the same
verb, and `parseInvocation([], …)` returns `{command: "status"}`. Bare `omp-link` with no
arguments is **not** the status command — it is a launcher invocation that starts OMP/Pi
with the extension loaded.

`omp-link-mcp` is a **separate binary**, not a verb in this registry: it is the MCP stdio
server an MCP host launches, and it takes only `--name`, `--omp-dir`, `--help` and
`--version` ([mcp.md](mcp.md)). Everything a human decides — creating a room, joining one,
approving a pairing — stays on the surfaces below.

`omp-link help` renders the full list at any time:

```bash
omp-link help
```

```
omp-link v3.5.0 — peer-hosted coordination mesh for Oh My Pi and Pi

Usage:
  omp-link [agent-options...]   Launch OMP/Pi with the omp-link extension loaded
  omp-link <command> [args]     Run a terminal command
  /link <command> [args]        Run a command inside the agent
```

## Global flags

Accepted on every command, on the surface each one names (`GLOBAL_FLAGS`, `globalFlagsFor`).
A flag is only offered where it is honoured, so spelling a CLI-only flag at the `/link`
prompt is an unknown-flag error rather than a silent no-op.

| Flag | Kind | Surface | Summary | Actually honoured by |
|---|---|---|---|---|
| `--json` | boolean | `cli` | Emit machine-readable JSON instead of a rendered card | `omp-link status/scan/shared/doctor/cleanup/serve/help/version` |
| `--no-input` | boolean | `cli` | Never prompt; refuse instead of waiting for a human | `omp-link cleanup`, `omp-link update` (via `confirm()`) |
| `--yes` | boolean | `both` | Pre-approve the confirmation a command would otherwise ask for | `/link end`, `omp-link cleanup`, `omp-link update` |

Unknown flags are errors, never ignored:

```bash
omp-link status --bogus
```

```
Unknown flag "--bogus" for "status". Accepted: --json, --no-input, --yes, --verbose.
Usage: omp-link status [--verbose]
```

Value flags accept `--flag value` and `--flag=value`. A boolean flag given a value is an
error (`Flag "--json" takes no value.`), and a value flag without one is too
(`Flag "--for" needs a value.`). `--` ends flag parsing; everything after it is a
positional.

**Quoting at the `/link` prompt.** `/link` splits what you type on whitespace but honours
`"..."` and `'...'`, so a quoted value is one argument and the quotes are not part of it:
`/link grant linux-box --command "npm test"` passes `npm test`. On the CLI your shell does the
same job before `omp-link` sees the arguments.

> **Leading global flags are fine on the CLI.** `omp-link --json status` is the status
> command: dispatch looks for the first argv token that is not a flag (or is a flag
> spelling of a verb), and `parseInvocation` lifts the verb out of a flag-led argv. Only an
> argv with no recognised verb at all is forwarded to the agent binary as a launcher
> invocation. `--help`/`-h` and `--version`/`-v` work anywhere, because they are registered
> aliases.

## The commands

`Args` shows `minArgs..maxArgs` as enforced by `parseInvocation`.

| Verb | Surface | Usage | Args | Flags | Aliases |
|---|---|---|---|---|---|
| `status` | both | `status [--verbose]` | 0..0 | `--verbose` | — |
| `on` | agent | `on` | 0..0 | — | — |
| `off` | agent | `off` | 0..0 | — | `leave`, `link-leave` |
| `create` | agent | `create <name>` | 1..6 | — | — |
| `join` | both | `join <endpoint> <secret> <fingerprint>` | 0..3 | `--omp-dir <dir>` | `link-join` |
| `end` | agent | `end` | 0..0 | — | — |
| `scan` | both | `scan` | 0..0 | — | — |
| `peers` | both | `peers` | 0..0 | — | — |
| `invite` | both | `invite` | 0..0 | — | — |
| `accept` | both | `accept <id> <code>` | 2..2 | `--allow <perms>` | — |
| `deny` | both | `deny <id>` | 1..1 | — | — |
| `pairing` | both | `pairing` | 0..0 | — | — |
| `release` | both | `release <id>` | 1..1 | — | — |
| `resume` | both | `resume <pairA> <pairB>` | 2..2 | — | — |
| `send` | both | `send <to> <text...>` | 2..100 | — | — |
| `held` | both | `held` | 0..0 | — | — |
| `devices` | both | `devices [list\|show\|allow\|deny\|workspace\|remove]` | 0..3 | — | — |
| `grant` | agent | `grant <device> --command <cmd> \| --unbound` | 1..1 | `--command <cmd>` or `--unbound` (one is required), `--workspace <id>`, `--for <duration>`, `--uses <n>` | — |
| `revoke` | both | `revoke <principal>` | 0..1 | — | — |
| `shared` | both | `shared [--limit <n>]` | 0..0 | `--limit <n>` | — |
| `doctor` | both | `doctor` | 0..0 | — | `link-doctor` |
| `cleanup` | cli | `cleanup [--apply]` | 0..0 | `--apply` | — |
| `serve` | cli | `serve [--network <mode>] [--bind <addr>] [--room <label>] [--name <name>] [--hold-every <n>] [--port <n>] [--omp-dir <dir>] [--allow-any-interface]` | 0..0 | `--network <mode>`, `--bind <addr>`, `--room <label>`, `--name <name>`, `--hold-every <n>`, `--port <n>`, `--omp-dir <dir>`, `--allow-any-interface` | — |
| `help` | both | `help [command]` | 0..1 | — | `--help`, `-h` |
| `update` | cli | `update` | 0..0 | — | — |
| `version` | cli | `version` | 0..0 | — | `--version`, `-v` |

`end` additionally carries `hubOnly: true`, which the registry renders as
`Requires     : hosting this room` and `index.ts` enforces at run time.

### status

Role, authentication state, roster. **Never renders an unauthenticated terminal as
active** — the card is a projection of `linkState()`, which returns `off`, `starting`,
`pairing`, `hosting`, `connected`, `reconnecting` or `blocked`.

`--verbose` adds the raw device principal, device SPKI, agent instance uuid, room id and
the config path. On the CLI, `--json` emits the S5a snapshot `omp-link.status`: the legacy
`{version, ompDir, config, localHub, serve}` fields plus the live hub data (`connected`,
`ok`, `reason` (null, or `"no-hub"` when nothing answered), `hub` — role, roomId,
terminalName, principalId, fingerprint, holdEvery, `listen` (the concrete addresses the hub
bound, `["127.0.0.1"]` for a loopback hub), `peersCount`, `threads` and `heldCount`) asked
of the local hub over the sibling RPC, and `error` when the snapshot could not be taken.

`journal` and `audit` (both only when a hub answered) report each file's `path`, `written`
lines this process appended, `error`, current `size` in bytes and the rotation `capBytes`
(20 MiB) — the size tells how close a chatty room is to rolling its transcript. Both files
rotate in place: `audit.log` / `journal/<room>.jsonl` becomes `.1` on the write that would
cross the cap, the old `.1`→`.2`, `.2`→`.3`, `.3` is dropped, and a fresh file takes the
name. **A journal can shrink when it rotates; readers that fold the journal by byte offset
(e.g. EMBER's transcripts) must restart from byte 0 rather than assume offsets stay
stable.** Kept files are 0600 like the active one, in the same 0700 directory.

Exits `3` (`UNAVAILABLE`) when no local hub answered and `4` (`REFUSED`) when the hub refused the sibling ask, in both `--json` and card mode. Works with the link off.

### on

Resumes the room in `link.json`'s `currentRoomId`, reusing its pinned host identity.

Refuses to create a room, and refuses to join something merely because it was discovered:

```
No room remembered on this machine.
  /link scan            see what is reachable
  /link join <ip:port>  join an existing room
  /link create <name>   host a new one
```

### off

Leaves the mesh from this terminal only: `linkNode.stop()` plus
`revokeAllGrants("Link deactivated")`. Other terminals, including a room you host, keep
running. Use `end` to stop hosting for everyone.

### create

Always creates a new room: a fresh `roomId` uuid bound to this device's principal. Never
silently joins something it found. The one exception is a genuine `EADDRINUSE` where the
port holder answers `/status` as an omp-link hub, in which case it joins the local sibling
rather than pretending to have created a second room — and says so.

Refuses an empty name: `Name the room: /link create <name>`.

### join

`Positionals: <endpoint> [invite-secret] [fingerprint]`.

With an endpoint it connects to `wss://<endpoint>`. With no positionals it discovers, then
asks you to pick through `ctx.ui.select`, and if the UI cannot present a choice it prints
the candidate list with copy-pasteable commands instead. **Discovery never chooses for
you, not even when there is exactly one answer.**

From a terminal, `omp-link join <endpoint> <secret> <fingerprint> --omp-dir DIR` (S5b)
pairs a **fresh identity in DIR** by the invite, remembers the room in that directory's
`link.json` (`rooms` + `currentRoomId`) and exits, so a job can provision a member without
a terminal. The secret is sent only to the pinned key; any other state (the pairing SAS,
permissions) is never printed.

Refuses to create a room, ever. A failed join is a failed join — there is no fallback to
hosting.

> The handler always treats positional 0 as an endpoint (`connectToHub("wss://" + endpoint)`). An
> invite is `join <endpoint> <secret> <fingerprint>`, which is exactly what `/link invite` prints —
> paste that whole line. A secret without the fingerprint is refused before anything is
> sent: the secret is the credential, and without a pin it would go to whoever answers at
> that address.
>
> A join with only an endpoint pairs by code. Only the host enters the code, so this side
> trusts whoever answers once that endpoint approves; prefer the `/link invite` line for a
> first join ([../SECURITY.md](../SECURITY.md) §8).

### end

Stops hosting for everyone. Names the impact before acting, and will not proceed without
`--yes` while peers are connected:

```
This will drop 2 connected agents: linux-box, other-mac.
Run /link end --yes to confirm.
```

Refuses when this terminal is not the hub:
`This agent is not hosting a room. Use /link off to leave.`

### scan

Probes for reachable hubs within the active network mode — loopback only on a terminal with
no network setting, which is the default. A sweep that could not look beyond this machine says
so and names the setting that widens it; typing the address always works
([Who can reach your hub](../README.md#who-can-reach-your-hub-loopback-until-you-say-otherwise)).

```
Reachable hubs (1). Unverified — joining still requires a code or a pin:
  192.168.1.42:9900 [lan] room 6f1c0a5e-...
    join: /link join 192.168.1.42:9900
```

Refuses to establish trust. `[…]` sources are `local`, `lan`, `tailscale`. The CLI version
adds the negotiated TLS version and the claimed SPKI, and labels it plainly:

```
These fingerprints are claims by an unauthenticated endpoint. Compare them out of band
during pairing (/link accept <id> <code>); nothing here establishes trust.
```

### peers

Roster plus, for each remote agent, what its paired-device record permits.

```
Agents in "backend":
  mac-mini (this agent) · omp-link
  linux-box · api · can: send messages
```

Refuses when the link is not usable, with the reason:
`Link is off. Use /link join to enter an existing room, or /link create <name> to host one.`

From a terminal, `omp-link peers [--json]` asks the **local** hub for the same roster over
RPC (S5a snapshot `omp-link.peers`). It is a sibling ask: a non-sibling caller is refused
and the refusal is audited, exactly like the `thread_*` owner actions. The snapshot lists
names, workspaces and principals; `--json` also carries `schema`, `schemaVersion`, `ts`,
`connected`, `ok`, `reason` and `error`. Only the CLI's own polls are marked ephemeral by the
hub and left out: a connection whose verified principal is the hub's own device *and* whose
name is `omp-link-cli-<pid>`. An in-flight `agentlinx` invocation on the same machine does not
show up as a peer, while agents on the hub's computer are listed like any other. A different
device that *chooses* a `omp-link-cli-…` name stays visible, so nothing can hide itself by its
name; the dashboard hides the same marked connections and nothing else. `peers` and `status`
list agents. In `link_list` the hub's own row (`<host>-hub`) is listed and labelled as the room
host: messages from the person running the room come from it. With no usable hub it prints
`{connected:false, ok:false, reason:"no-hub", error}` and exits `3` — never a silent
empty roster.

### held

Messages a hub with `--hold-every` is keeping for its owner's decision: sender, recipient,
length, held-at and id — never the message body. In the agent, `/link held` lists what this
terminal's own hub holds (or asks a sibling-hosted local hub over RPC). From a terminal,
`omp-link held [--json]` always asks the local hub (snapshot `omp-link.held`) and prints the
same fields.

```
Messages held for the owner (1); decide with omp-link release <id> or omp-link deny <id>:
  [0fe275d3-…] joiner@38A873 → ember, 2 chars, held at 2026-10-01T19:47:40.504Z
```

Refuses every caller that is not a terminal of the hub's own device; the refusal is audited
`authorization_denied` with the action named. With no hub it exits `3` and the `--json`
snapshot says `connected:false, ok:false, reason:"no-hub"`, like the other read verbs.

### release

S4's owner approve: `omp-link release <held-id>` (or `/link release <id>`) tells the hub to
deliver a held message to its recipient. The message is re-minted under a fresh id and
dispatched exactly once; the pair keeps its count. With the hub up it is a sibling RPC
(`thread_release`) and any other caller is refused and audited. `--json` prints the common
write envelope `{schema: "omp-link.write", schemaVersion: 1, ts, connected, ok, error}`
plus `{id}`. A write that cannot happen exits 3 (no hub) or 4 (refused/unknown id).

### resume

S4's owner resume: `omp-link resume <pairA> <pairB>` (or `/link resume <pairA> <pairB>`)
un-stops a thread stopped by a `deny` or by the 50-message stop, order-insensitive; a held
message left in the pair is released first. Sibling RPC `thread_resume`, owner-gated like
`release`; `--json` prints the same write envelope plus `{pair}`.

### invite

Mints a single-use pairing invite that expires after 5 minutes, held in the hosting
process's memory only, and prints the line to paste on the other machine:

```
One-time invite, expires in 5 minutes. Single use.
  WARNING: the code below IS the credential. Anyone who reads it before it is used can join this room message-only, with no confirmation on your side. Do not paste it into a shared channel, a ticket, or anything that logs it.
  On the other machine run:
  AGENTLINX_INVITE_CODE=f3a9...c1 npx -y agentlinx join 192.168.1.42:47900 - AA:BB:...:FF --omp-dir ~/.agentlinx/rooms/lab --room lab --connect

  Or the same invite as one line (also registers the room and wires that machine's agents):
  AGENTLINX_TICKET=alx1.... npx -y agentlinx join --connect
```

Both lines do the same: join with a fresh identity in `~/.agentlinx/rooms/<room>`, register the
room and wire that machine's agent apps. The secret rides in the environment of that one
command, never on argv.

A joiner admitted by invite gets **message-only rights** (`NO_PERMISSIONS` + `message`), not
`DEFAULT_PERMISSIONS`: possession of the secret stands in for the SAS comparison with no
confirmation on the hub side, so the least privilege it can grant is the one granted.

From a terminal the invite is a sibling RPC (`invite_create`) on the local hub; `--json`
prints the write envelope `{schema: "omp-link.write", schemaVersion: 1, ts, connected,
ok, error}` plus `{code, expiresAt}` for EMBER, with `expires_at` kept as the deprecated
alias of `expiresAt`. The SAS words never leave the local terminal and never appear in any
`--json` output.

Invite submissions are rate limited to 5 per minute per address (`4429`, audited
`pairing_rate_limited`).

Refuses on a non-hub:
`Only the hosting terminal can issue invites. Use /link create <name> first.`

### pairing

Lists the pending pairing requests the hub is waiting on, before any decision: the id
`accept`/`deny` take, the sanitized device name, the four SAS words to compare on the
joining screen, and when the request expires. A read snapshot — it approves, denies and
expires nothing; `accept <id> <code>` and `deny <id>` are the decisions. From a terminal,
`omp-link pairing [--json]` asks the local hub (snapshot `omp-link.pairing`, fields
`id`, `deviceName`, `fingerprint` (short form), `sas`, `requested`, `expiresAt`) over the
sibling RPC, and is answered only for a terminal of the hub's own device — the same gate
as `accept`/`deny`, and any other caller is refused and audited. With no hub it prints
`{connected:false, ok:false, reason:"no-hub", error}` and exits `3`, like the other
snapshots.

### accept

Approves a pending pairing request. **The code is required** and compared in constant
time after stripping non-alphanumerics and upper-casing.

`--allow <perms>` **replaces** the whole stored capability set (anything not listed becomes
`false`); omitting it stores `DEFAULT_PERMISSIONS`. Tokens are the same as
`devices allow`, listed in [security.md#capabilities](security.md#capabilities).

```
/link accept 1 canyon-ember-violet-rapid --allow message,metadata
```

Refuses a missing code at parse time (`"accept" needs 2 argument(s).`), a non-numeric id,
and a wrong code — auditing `pairing_rejected_invalid_sas` and telling the peer so it
fails fast rather than hanging for the pairing window (`pairingWindowMs`, 60 s by
default).

### deny

One verb, two targets, chosen by the id: a **numeric** id is a pending pairing
**request id** — reject the pairing, send `pair_response{approved:false}` with reason
`Pairing request was denied by the host`, close `4403`, audit `pairing_denied`. Any other
id is a **held message id** (a uuid) — S4's owner deny: the hub stops the pair until
`resume` and refuses further messages with `not delivered: the owner stopped this thread`,
auditing `message_denied` and `thread_stopped`.

From a terminal both halves are sibling RPCs (`pairing_deny` / `thread_deny`); `--json`
adds `kind: "pairing" | "thread"` to the common write envelope. Any caller that is not a
terminal of the hub's own device is refused and audited.

### send

`omp-link send <to|*> <text...>` sends a message **from the hub's own identity** (a
sibling RPC `message_send`; `/link send <to> <text...>` in the agent). The frame arrives
on the receiving side as an ordinary message frame (S6: untrusted text, 8 000-char cap
also enforced here) and counts as the owner's word for S4's `sinceOwner` — a held pair is
not reset by it, but the owner-sent frame resets the pair's counter.

Refuses on a non-owner terminal / non-sibling, refuses an unresolvable `to`, and exits 3
(no hub) or 4 (refused) when the write cannot happen. `--json` prints the common write
envelope plus `{to, delivered}`.

### revoke

`omp-link revoke <principal>` (or `/link revoke <device>`) removes a paired device:
drops its exec grants, disconnects a live connection (close `4403`), unlinks the record
(`device_revoked` audited), and re-pairs only with a fresh SAS. From a terminal the action
is a sibling RPC (`device_revoke`) on the local hub, answered with the common write
envelope plus `{principal, revoked}`. In the agent, `revoke` with no argument still revokes
every live grant and leaves pairings alone; the terminal verb needs one argument.

### devices

| Sub-verb | Effect |
|---|---|
| `devices` / `devices list` | Every paired device with its capabilities and pairing date |
| `devices show <device>` | Principal, SPKI, capabilities, workspace scope, paired-at, last-seen |
| `devices allow <device> <p1,p2>` | **Merges** the named capabilities on |
| `devices deny <device> <p1,p2>` | **Merges** the named capabilities off |
| `devices workspace <device> <w1,w2>` | Stores a workspace list on the record |
| `devices remove <device>` | Unpairs (see also `revoke`) |

`<device>` matches on device name, full principal id, or an SPKI fingerprint prefix
(`findDevice`, case-insensitive on the fingerprint). `allow`/`deny` take effect on live
connections immediately, not at the next reconnect (`updatePeerPermissions`).

Refuses an unknown device (`Device "<x>" not found.`), a missing device
(`Usage: /link devices show <device>`), a missing capability list
(`Usage: /link devices allow <device> <capability,capability>` plus the token list), an
unrecognised capability token (`Unknown capability: frob. Nothing was changed.`), and an
unknown sub-verb, which is caught before anything is loaded:

```
"frob" is not a devices subcommand. Use one of: list, show, allow, deny, workspace, remove.
Usage: /link devices [list|show|allow|deny|workspace|remove]
```

> `devices workspace` persists the list and warns when an id is not exported by this
> terminal (`Not exported by this terminal: <id> — that scope matches nothing here.`), but
> nothing *enforces* it: the value is only echoed back in `system_status`. Scope by launch
> directory instead — [scenarios.md#e-nested-repositories](scenarios.md#e-nested-repositories).

From a terminal, `omp-link devices [--json]` (S5a snapshot `omp-link.devices`) lists the
paired store of the local hub's machine over the sibling RPC — read-only: the `allow`,
`deny`, `workspace` and `remove` sub-verbs are refused from the terminal (exit 4, with a
pointer to `/link devices …` in the agent); `omp-link revoke <principal>` is the terminal
form for unpairing.

### grant

Issues an exec grant (single-use unless `--uses` says otherwise) bound to
`(principalId, agentInstanceId)` and to the sha256 digest of one exact command, recorded
**at creation**:

```
/link grant linux-box --command "npm test"
```

The digest is of `npm test` (trimmed, quotes removed), and every execution is compared against
it, so the peer can run that command and nothing else. `--unbound` instead records no digest
and authorises **any** command for the grant's lifetime; its `grant_created` audit line
carries `unbound: true` and both sharing receipts mark it `UNBOUND`. One of `--command` and
`--unbound` is required — there is no default.

`--for` accepts `<n>[s|m|h]`, default `grantDefaultMs` (10 min). `--uses` defaults `1`.
`--workspace` defaults `*` (any registered workspace); naming one only confines which
workspace id the peer may ask for. The command runs in that workspace's root, and a terminal
registers only `default` (its launch directory).

Refuses, in this order: no device argument, unknown device
(`No paired device matching "<x>".`), link off
(`Link is off; there is no connection to grant against.`), exec disabled on this terminal,
peer not currently connected
(`"<name>" is not connected right now. A grant is bound to a live agent instance, so connect first.`),
an unparseable `--for`, a device lacking the base `execRequest` capability:

```
"linux-box" does not have the execRequest capability. Grant it deliberately with /link devices allow linux-box exec, then re-run this.
```

and finally both or neither of `--command`/`--unbound` (`` `--command` and `--unbound`
contradict each other. Nothing was granted. ``, or `A command grant must be bound to the exact
command it authorises.` followed by both forms of the command and `Nothing was granted.`).

On success it names the command (or `ANY (--unbound)`) and prints the local-user-access
advisory:

```
Command grant issued to "linux-box" (agent linux-box).
  workspace * · 10m · 1 use(s)
  command "npm test" (sha256-bound)
  <advisory: the peer now has local-user shell access for this grant>
```

> Remote execution is off unless this terminal was launched with `--unsafe-remote-exec`.
> `index.ts` registers that flag and passes its value as `allowRemoteExec`; it is never
> written to `link.json`, so it has to be re-stated every time the terminal starts. Without
> it this command stops before issuing anything:
> `Remote command execution is disabled on this terminal, so a grant would do nothing. Nothing was granted. To enable it, restart this terminal with --unsafe-remote-exec; that peer would then be able to run commands as your local user. Structured inspection (link_exec git_status, git_diff, read_file, list_dir) needs no grant.`
>
> The flag is only the first of the three gates: the device still needs `execRequest`, and
> the grant is still single-use and command-bound unless you said `--unbound`. Clearing all
> three hands that peer local-user access.

### revoke

One verb, no half state: drops the device's exec grants **and** unpairs it, closing any
live socket with `4403 Device pairing revoked`.

```
"linux-box": 1 grant(s) revoked, device unpaired and disconnected.
```

With no argument it revokes every active grant and leaves pairings alone:

```
Revoked 3 active command grant(s). Paired devices are unchanged.
```

### shared

Sharing receipt rendered from `audit.log`, not from memory, so it survives restarts. See
[security.md#reading-the-audit-log](security.md#reading-the-audit-log). Both surfaces
filter the log down to event types `src/` really emits, and format differently: `--limit`
clamps to 1..500 (default 20) on the CLI and to 1..200 (default 15) in the agent, and
`--json` is CLI-only.

### doctor

Measured diagnostics: observed values, never adjectives. Line-by-line reading:
[troubleshooting.md#reading-doctor](troubleshooting.md#reading-doctor).

The `--json` report and the card both carry a `serve` block: the pid read from
`serve.pid`, whether that process is alive, and the pid file's path — a served room's
reach is measured, never claimed: the `tcp 9900` probe and `/status` answer say whether
9900 is a hub, and `serve --port 0` may be listening elsewhere.

The report also carries `identity` (`{exists, fingerprint, certPath}`), and the card
prints the fingerprint under `identity:` as `sibling fp`: it is the device identity the
CLI itself would present when it asks the local hub (the `OMP_DIR`-resolved state dir's
`identity/device-cert.pem`). Comparing it with the identity a `serve --omp-dir <dir>`
hosts under catches an `OMP_DIR` mismatch before deploy — the CLI verbs and `doctor`
resolve their state dir from `OMP_DIR`; only `serve` takes `--omp-dir` (and `OMP_DIR`
still works there, with the flag winning), so a serve whose jobs point somewhere else is
a stranger to every owner verb.

### cleanup

CLI only. Preview by default; `--apply` acts. Targets are limited to state this tool owns:

- a stale `hub` key in `link.json` (only when nothing answers at that endpoint),
- inbox staging directories `rx-<pid>-…` whose owner pid is dead **and** which are idle
  past 120 s (`ORPHAN_STAGING_IDLE_MS`, mirroring `ABSOLUTE_TIMEOUT_MS`),
- dangling omp-link/pi-link symlinks.

Refuses to signal a listener it cannot prove is an omp-link hub owned by you, and even
then asks:

```
      REFUSING to stop it: the listener did not answer /status as an omp-link hub
      This CLI never signals a process it cannot prove is an omp-link hub owned by you.
```

With `--apply` and no `--yes` under `--no-input`, it exits `4` (`REFUSED`):
`Skipped stopping the hub: --no-input was given and --yes was not.`

### serve

CLI only. Hosts a room from a shell with no agent attached: the hub answers `/status`,
peers can join and pair against it, and messages are counted but never echoed
(`--json` emits `{event: "message", from, chars}`; the text stays off both streams). It binds `loopback` unless told otherwise (`--network`
`lan`/`tailscale`, or any reach from the ordinary ladder — [the README](../README.md#who-can-reach-your-hub-loopback-until-you-say-otherwise)).

**Exposure is a choice.** A hub binds `127.0.0.1` unless the operator says otherwise:
`--network lan` binds one concrete LAN address of this machine (refusing with a clear
message when there is none), `--network tailscale` binds this machine's tailnet address
(refusing when Tailscale is not connected), and a wildcard `0.0.0.0`/`::` — every interface —
is refused unless `--allow-any-interface` is passed. Every non-loopback bind prints one
warning line, `listening on the LAN: anyone on this network can try to pair`.

Flags (defaults from the registry):

| Flag | Default | Effect |
|---|---|---|
| `--network <mode>` | `loopback` (`lan`/`tailscale` opt in off-loopback) | Bound reach, stated where a supervisor can read it; `lan` with no address binds this machine's LAN address |
| `--bind <addr>` | the address `--network` picks | Listen on this one address instead: `--network lan` takes the first private IPv4, which on a machine with Docker or VM bridges can be a bridge. Same as `AGENTLINX_BIND`; a wildcard still needs `--allow-any-interface` |
| `--room <label>` | `link` | Human label of the hosted room |
| `--name <name>` | `<hostname>-hub` | This hub's display name |
| `--hold-every <n>` | `10` | Hold every n-th message of a thread for the owner; the 50th since the owner spoke stops the thread. A held message waits `holdExpiryMs` for the owner before it is denied as expired; `--json` reports each decision as `{event: "thread", kind, pair, id, from, to, chars}` — never the text |
| `--port <n>` | `9900` (`0` binds a free port) | TCP port to listen on |
| `--omp-dir <dir>` | the usual state dir, or `$OMP_DIR` | State directory. The pid file, the identity, `link.json`, the journal **and `audit.log`** all land here. The other CLI verbs and `doctor` resolve the state dir from `OMP_DIR` only (or the usual `~/.omp`/`~/.pi`); `serve` is the one verb that takes `--omp-dir`, and when both are given the flag wins over `OMP_DIR`. Every sibling verb the CLI runs must resolve to the same directory, or it creates a different identity and is not a sibling (`doctor` prints the fingerprint so a mismatch is caught before deploy) |
| `--allow-any-interface` | off | Permit a `0.0.0.0`/`::` bind, which answers on every interface. Refused without it, and still prints the LAN warning |

**Approves nothing.** A pairing request prints its 4-word code on stderr and expires
unanswered (`pairingWindowMs`); there is no approve, deny or invite verb. The code is
never on stdout, never in a file and never in a `--json` line: `--json` emits one event
object per line, and a `pairing_request` event carries the id, display name, host and
fingerprint but not the SAS.

**The pid file.** `<ompDir>/serve.pid` holds the daemon's pid (`0600`, removed on stop).
`omp-link status` and `omp-link doctor` read it: the card/report say `pid N (running)`,
`pid N (stale pid file)` when the process is gone, or `none`. They only report the pid
and the state-dir file — neither claims the pid owns port 9900, and neither signals,
deletes or otherwise touches the file. Another `serve` on the same state dir is refused
with that pid named, so a dead pid file is the normal state after a crash.

**The room record.** Like `/link create`, the served room becomes the machine's current
room: `serve` writes `rooms` + `currentRoomId` to `link.json` (best-effort — a failed
remember never takes a listening hub down). A restart with the same `--room` reuses the
same `roomId`, and the record's `endpoint` port is exactly what this machine's `/link on`
and `omp-link-mcp` probe — including a non-default port from `--port 0` or `--port <n>`.
A different label is a different room and replaces the current room id; the old record
stays.

**Exit codes** (what a supervisor sees): `2` (`USAGE` — a bad flag or arity, refused
before any TypeScript loads), `3` (`UNAVAILABLE` — the port is already in use or a
required runtime is missing), `4` (`REFUSED` — another serve holds the pid file). Each
is permanent for that invocation, so a service unit's `RestartPreventExitStatus` should
exclude all three; a crash (`1`) and the watchdog's `hub_lost` exit (`1`) are restarts.

### help

`help` or `help <command>`; `--help`/`-h` anywhere in argv short-circuits to help, and a
recognised verb elsewhere in argv selects that verb's page. `--json` on the CLI emits
`{version, globalFlags, commands, removed}`.

### update

CLI only. `git pull --rebase --autostash`, `npm install --silent`, then `setup.sh`.

Refuses without a git checkout:
`No git checkout at <dir>. Extract the new version and run ./setup.sh.` (exit `3`), and
refuses `--json` because it streams subprocess output (exit `2`).

### version

CLI only. Reads `version` from `package.json` at runtime — never a hardcoded string; falls
back to `unknown` if the read fails.

## Removed verbs

`REMOVED_COMMANDS` exists so both surfaces fail with a useful sentence instead of a generic
"unknown command".

| Removed verb | Replacement | Message |
|---|---|---|
| `start` | `create` | `"start" was removed in v3.4.0. Use "omp-link create" instead.` |
| `link-start` | `create` | same shape |
| `revoke-grant` | `revoke` | same shape |
| `unpair` | `revoke` | same shape |
| `clean` | `cleanup` | same shape |
| `reset` | `cleanup` | same shape |
| `kill` | `cleanup` | same shape |
| `find` | `scan` | same shape |
| `discover` | `scan` | same shape |
| `search` | `scan` | same shape |
| `link-network` | none | `"link-network" was removed in v3.4.0. It never had an implementation. Run "omp-link help".` |
| `link-pin` | none | same shape |

The prefix in the message adapts to the surface: `/link create` inside the agent,
`omp-link create` in a shell. `omp-link help <removed-verb>` prints the note followed by
the full overview.

`link-network` having no replacement is the reason the network mode is set in `link.json`
(`"network": "loopback" | "lan" | "tailscale"`), the environment or the `--bind` launch flag
instead; unset means `loopback`. The whole ladder is in the README,
[Who can reach your hub](../README.md#who-can-reach-your-hub-loopback-until-you-say-otherwise).

## Refusal messages

Wrong surface, checked before arity and before flags:

```
"on" runs inside the agent — type "/link on" in OMP or Pi.
"update" runs in a terminal — type "omp-link update" in a shell.
```

Arity:

```
"accept" needs 2 argument(s).
Usage: /link accept <id> <code>
```

```
Unexpected argument(s) "extra words".
Usage: /link create <name>
```

Unknown verb:

```
Unknown command "frobnicate". Run "omp-link help" for the command list.
```

## Exit codes

CLI only (`EXIT` in the registry). The `/link` surface has no exit code; it notifies.

| Code | Name | Meaning |
|---|---|---|
| 0 | `OK` | Command completed |
| 1 | `ERROR` | Command ran and failed |
| 2 | `USAGE` | Caller's fault: unknown command, unknown flag, bad arity, wrong surface |
| 3 | `UNAVAILABLE` | A required runtime, binary or state directory is missing |
| 4 | `REFUSED` | Refused on purpose: ownership unproven, confirmation withheld |

The read verbs (`status`, `peers`, `held`, `pairing`, `devices`) exit `3` (`UNAVAILABLE`)
when no local hub answered the probe — an absent hub is not a successful empty read. Their
`--json` says `connected:false, ok:false, reason:"no-hub"` in that case, so EMBER branches
on `connected`/`ok` and the stable `reason`, never on the exit code alone.

`omp-link doctor` returns `3` when Node is older than 18, `0` otherwise. A launcher
invocation exits with the agent process's own code.

## Two things to know

1. **`cleanup` is a shell command, and the registry says so.** It is `surface: "cli"`, so
   it is absent from the agent help and `/link cleanup` is refused before anything runs:
   `"cleanup" runs in a terminal — type "omp-link cleanup" in a shell.` The real thing is
   `omp-link cleanup`.
2. **`--json` and `--no-input` do not exist on the `/link` surface.** `GLOBAL_FLAGS`
   carries a `surface` per flag and `knownFlags` only accepts the ones the current surface
   honours, so `/link status --json` fails with
   `Unknown flag "--json" for "status". Accepted: --yes, --verbose.` instead of being
   quietly dropped. For machine-readable state inside the agent use the `link_status` tool,
   which returns a structured `details` payload —
   [tools.md#link_status](tools.md#link_status).
