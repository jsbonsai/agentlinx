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
{ "options": { "filesViaMessage": true, "inboxDir": "/home/me/inbox" } }
```

`agentlinx config show --effective [--json]` prints each option's value, the source that set it
(`env`, `config` or `default`) and its environment variable.

| Option | Type | Default | Environment variable | What it does |
|---|---|---|---|---|
| `filesViaMessage` | bool | `false` | `AGENTLINX_FILES_VIA_MESSAGE` | A peer that holds `message` may send a file, under the same grants and holds as a message. Set on the hub and on each receiving seat. Off: a file needs the receiver's own `fileInbox` grant. |
| `fileMaxBytes` | int, 1 to 52428800 | `5242880` | `AGENTLINX_FILE_MAX_BYTES` | Largest file a receiver accepts when `filesViaMessage` is on. |
| `inboxDir` | absolute path | empty (`<state dir>/inbox`) | `AGENTLINX_INBOX_DIR` | Where received files land. |
| `threadWarnAt` | int, 0 to 49 | `45` | `AGENTLINX_THREAD_WARN_AT` | On a hub that holds threads (`--hold-every`), the sender is told once when a pair reaches this many messages since the owner last spoke, before the stop at 50. `0` turns it off. |
| `offlineQueueMax` | int, 0 to 1000 | `0` | `AGENTLINX_OFFLINE_QUEUE_MAX` | On a hub: keep up to this many direct messages for a paired device that is offline and deliver them, in order, when it reconnects. `0`: the sender is told the device is not here. The sender's receipt says `queued (N waiting)`. |
| `offlineQueueTtlSec` | int, 60 to 604800 | `86400` | `AGENTLINX_OFFLINE_QUEUE_TTL_SEC` | How long a queued message waits. An expired message is audited (`queued_message_expired`) and its receipt turns to rejected. |
| `holdEvery` | int, 0 to 49 | `0` | `AGENTLINX_HOLD_EVERY` | On a hub: hold every N-th message of a pair since the owner last spoke, and stop the pair at 50. `0` never holds. Also `serve --hold-every` and `up --hold-every` (the flag wins). |
| `wakeBudget` | int, 0 to 10000 | `20` | `AGENTLINX_WAKE_BUDGET` | With `--link-wake`: how many times per hour other agents may wake this seat. `0`: never. `OMP_LINK_WAKE_BUDGET` is still read. Also `--link-wake-budget` (the flag wins). |
| `presence` | `full`, `minimal`, `off` | `full` | `AGENTLINX_PRESENCE` | What a seat tells the hub: state, model and context use (`full`); state and time only (`minimal`); nothing (`off`). |
| `presenceLastDone` | bool | `false` | `AGENTLINX_PRESENCE_LAST_DONE` | Include the first line of the last finished task in presence. |

Timeouts and other timings keep their own place: the `timings` object in `link.json`, documented in
[concepts.md](concepts.md). They have no environment variable.

Booleans accept `1`, `true`, `yes`, `on` and `0`, `false`, `no`, `off`.

## Upgrade notes

- 3.5.2 to 3.5.3: no behavior changes by default. A held message now also tells its recipient the
  id, `link_peer_status` carries `threads` (how close each of your pairs is to the stop) on a hub
  that holds threads, and `agentlinx doctor` lists the options and fix hints. The five options above existed as environment variables
  and keep their names; the config key and `config show` are new.
