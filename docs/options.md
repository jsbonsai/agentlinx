---
title: Options
description: Every AgentLinx behavior option: its name, default, environment variable and config key, and the one order they are read in.
---

# Options

Every behavior is an option with one name, one default and one precedence:

1. command-line flag (only `holdEvery` and `wakeBudget` have one; the rest are environment or config)
2. environment variable
3. the `options` object in the state dir's `link.json`
4. the default

A value a source holds but the option rejects is skipped, and `agentlinx config show --effective`
says so. Nothing in the product knows a fleet, host or address: a deployment sets these in its own
launcher or `link.json`.

```json
{ "options": { "fileSenders": ["<sender principal id>"], "inboxDir": "/home/me/inbox" } }
```

`agentlinx config show --effective [--json]` prints each option's value, the source that set it
(`env`, `config` or `default`) and its environment variable.

| Option | Type | Default | Environment variable | What it does |
|---|---|---|---|---|
| `fileSenders` | list of principal ids | empty | `AGENTLINX_FILE_SENDERS` (comma-separated) | The receiving owner's explicit grant: senders whose files this seat accepts through the hub. Empty: only a sender this seat granted `fileInbox` directly. The hub must also have granted the sender `fileInbox`. Never implied by `message`. See the threat model below. |
| `fileMaxBytes` | int, 1 to 52428800 | `5242880` | `AGENTLINX_FILE_MAX_BYTES` | Largest file this seat accepts from a sender in `fileSenders` (a directly granted sender keeps the 50 MB ceiling). |
| `inboxDir` | absolute path | empty (`<state dir>/inbox`) | `AGENTLINX_INBOX_DIR` | Where received files land. |
| `threadWarnAt` | int, 0 to 49 | `45` | `AGENTLINX_THREAD_WARN_AT` | On a hub that holds threads (`--hold-every`), the sender is told once when a pair reaches this many messages since the owner last spoke, before the stop at 50. `0` turns it off. |
| `offlineQueueMax` | int, 0 to 1000 | `0` | `AGENTLINX_OFFLINE_QUEUE_MAX` | On a hub: keep up to this many direct messages for a paired device that is offline and deliver them, in order, when it reconnects. `0`: the sender is told the device is not here. The sender's receipt says `queued (N waiting)`. |
| `offlineQueueTtlSec` | int, 60 to 604800 | `86400` | `AGENTLINX_OFFLINE_QUEUE_TTL_SEC` | How long a queued message waits. An expired message is audited (`queued_message_expired`) and its receipt turns to rejected. |
| `holdEvery` | int, 0 to 49 | `0` | `AGENTLINX_HOLD_EVERY` | On a hub: hold every N-th message of a pair since the owner last spoke, and stop the pair at 50. `0` never holds. Also `serve --hold-every` and `up --hold-every` (the flag wins). |
| `wakeBudget` | int, 0 to 10000 | `20` | `AGENTLINX_WAKE_BUDGET` | With `--link-wake`: how many times per hour other agents may wake this seat. `0`: never. `OMP_LINK_WAKE_BUDGET` is still read. Also `--link-wake-budget` (the flag wins). |
| `push` | bool | `false` | `AGENTLINX_PUSH` | Per-seat, persisted opt-in: a peer message that reaches an idle agent may start a turn (a push) without the per-launch `--link-wake`. The flag and `AGENTLINX_WAKE` still win; this key survives restarts. Wakes stay bounded by `wakeBudget`. |
| `pushFrom` | list of principal ids | empty | `AGENTLINX_PUSH_FROM` (comma-separated) | This seat's push allowlist: the device principals whose messages may start a turn here. Empty: any sender within the budget. The seat's own device and the hub device are always exempt, and names are never consulted — only the principal the hub verified. A sender left off the list is still delivered to the inbox; it just never wakes this seat. |
| `inviteDefaultGrants` | list | `message` | `AGENTLINX_INVITE_DEFAULT_GRANTS` (comma-separated) | On a hub: what a device that joins by invite may do before anyone raises it, besides what the invite grants. From `message`, `observe`, `inspectMetadata`, `readContent`, `readDiff`, `fileInbox` (never exec). Add `observe` and a new seat can use `link_peer_status` and the roster at once. A denial names the fix: `agentlinx devices allow <device> observe`. |
| `pairedRoomsFallback` | bool | `true` | `AGENTLINX_PAIRED_ROOMS_FALLBACK` | With no rooms file, `agentlinx-mcp` and `connect --apply` use the rooms this device is paired in (state dirs under `~/.agentlinx/rooms`, `~/.agentlinx`, `~/.omp`) instead of an empty room named `lab`. `connect --apply` writes the rooms file only when none exists. |
| `autoReconnect` | bool | `true` | `AGENTLINX_AUTO_RECONNECT` | An MCP seat whose hub went away rejoins in the background (backoff with jitter) instead of waiting for the next tool call. A changed hub identity is a security stop and is never retried. |
| `reconnectMaxSec` | int, 1 to 600 | `30` | `AGENTLINX_RECONNECT_MAX_SEC` | Longest wait between background rejoin attempts. |
| `askLateAnswerSec` | int, 0 to 86400 | `3600` | `AGENTLINX_ASK_LATE_ANSWER_SEC` | How long after a `link_ask` timed out a `link_reply` for it still binds to its ask id (tagged `late answer to your ask <id>`). `0`: a late answer is an ordinary message. |
| `presence` | `full`, `minimal`, `off` | `full` | `AGENTLINX_PRESENCE` | What a seat tells the hub: state, model and context use (`full`); state and time only (`minimal`); nothing (`off`). |
| `presenceLastDone` | bool | `false` | `AGENTLINX_PRESENCE_LAST_DONE` | Include the first line of the last finished task in presence. |

## File relay: threat model

A file is the one message that writes to a disk, so it has three separate gates and none of them is
`message`:

1. **The sender's hub grant.** The hub checks the sender's own `fileInbox` grant, the same check as
   the direct file path. A seat that holds only `message` cannot start a transfer.
2. **The receiver's owner names the sender** in `fileSenders`, by device principal id. The hub
   attests the origin of every relayed frame; the receiver compares it with its own list, so a
   hub or another seat cannot add itself. Empty list: no relayed sender is accepted.
3. **Read-back evidence.** The receiver quarantines the stream, checks size and sha256 as it
   arrives, moves the file into place, then reads it back from its own disk and hashes that. The
   hash in the acknowledgement is the read-back hash. The sender compares it with the file it sent
   and reports `readBack: true` only on a match. A mismatch deletes the file and fails the
   transfer. A pre-3.5.3 receiver returns no read-back hash; the sender's result then says so and
   must not be treated as a verified delivery.

Still true: files land only in `inboxDir`, under a name the receiver chooses; the cap is
`fileMaxBytes`; the payload is always read from the sender's file, never typed in.

What this does not defend against: a receiver whose own disk is compromised (it can lie about the
read-back), and an owner who names a sender that should not be trusted. Naming a sender is a
decision about that device, not about a name.

Timeouts and other timings keep their own place: the `timings` object in `link.json`, documented in
[concepts.md](concepts.md). They have no environment variable.

Booleans accept `1`, `true`, `yes`, `on` and `0`, `false`, `no`, `off`.

## Upgrade notes

- 3.5.4 to 3.5.5: defaults keep today's behavior except three fixes that need no option to opt out
  of: duplicate rooms are one room, an ask's call timeout outlasts its wait, and the denial text
  names the fix. New: `status --all` shows each client's version and why a seat has no presence;
  name collisions appear in `status --all` and `agentlinx doctor`.
- 3.5.2 to 3.5.3: no behavior changes by default. A held message now also tells its recipient the
  id, `link_peer_status` carries `threads` (how close each of your pairs is to the stop) on a hub
  that holds threads, and `agentlinx doctor` lists the options and fix hints. The five options above existed as environment variables
  and keep their names; the config key and `config show` are new.
