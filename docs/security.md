# Operator security guide

How to *operate* omp-link safely: what each capability actually permits, how to pair, how
to read the audit log, and how to take access away.

The threat model — assumptions, boundaries, non-goals — lives in
[../SECURITY.md](../SECURITY.md) and is authoritative. This page does not repeat it. If
something here disagrees with it, that document wins.

- [Capabilities](#capabilities)
- [Granting and editing capabilities](#granting-and-editing-capabilities)
- [The pairing flow](#the-pairing-flow)
- [Exec grants](#exec-grants)
- [Reading the audit log](#reading-the-audit-log)
- [/link shared](#link-shared)
- [Revoking](#revoking)
- [Operator checklist](#operator-checklist)

Related: [concepts.md](concepts.md), [commands.md](commands.md), [tools.md](tools.md).

---

## Capabilities

`DevicePermissions` (`src/identity.ts`) is stored **per paired device, on the machine that
grants it**. It is never sent by the peer and never inferred from a role: a hub's
capabilities against a client come from that client's own
`paired-devices.json`.

The same holds for a request **relayed** through the hub, with one more condition first: the
frame has to clear the ordinary inbound gate, which runs against **your own record of the hub**
(a refusal there is audited against the hub's principal, not the origin's) before anything else
runs. Only past that gate does a client separately authorize an `rpc_request`, `compact_request`
or `file_offer`/`file_chunk` from another peer against its own record of *that peer's* device
(the origin the hub attested). Both records must allow it. A sibling terminal of this device has
full permissions only when the hub relaying the frame is also this device — through a foreign hub
there is no paired record for "self", so the sibling is refused like any other origin with no
record. An origin this machine has no record of is refused and audited `authorization_denied`.
So granting the hub `readContent` does not let the other peers in the room read you: each of them
needs its own record here, which exists only if its device and yours have paired directly, *and*
your own record of the hub must allow the same capability. Chat and direct messages are the
exception, by design: they are room-wide, gated by the hub's admission and your record of the hub
([../SECURITY.md](../SECURITY.md) §2). This whole model trusts the hub to attest origin
honestly — `originPrincipalId` is the hub's own claim, not something you can check independently,
so a malicious hub can stamp any of its roster as a frame's origin and act with whatever
permissions you granted that principal.

| Capability | Permits the peer to | Gated frames / RPC actions | In `DEFAULT_PERMISSIONS` |
|---|---|---|---|
| `observe` | See you in the roster and read `system_status`: your principal, fingerprint, room id, role, terminal name, agent instance, connected peers, and your active exec grants | `status_update`; `rpc_request{action:"system_status"}`; any unknown frame type | **yes** |
| `message` | Send you chat and direct messages, which reach your model as content | `chat`, `direct_message` | **yes** |
| `compact` | Force your context to compact, with instructions it chooses | `compact_request` | no |
| `inspectMetadata` | Run `git status`, `git log`, and list directories inside your workspace | `rpc_request{git_status, git_log, list_dir}` and the default arm for unrecognised actions | no |
| `readContent` | Read the contents of non-sensitive files, and `git grep` your tree | `rpc_request{read_file, search_text}` | no |
| `readDiff` | Read your uncommitted diff | `rpc_request{git_diff}` | no |
| `fileInbox` | Push files into your quarantine inbox (≤ 50 MB each, ≤ 250 MB total) | `file_offer`, `file_chunk` | no |
| `execRequest` | *Request* shell execution. Insufficient alone — also needs a live `ExecGrant` | `rpc_request{action:"exec"}` | no |
| `inspect` | Legacy alias. Honoured **positive-only** and only where the granular capability is unset | `inspectMetadata`, `readContent`, `readDiff` | no |

Whatever is granted, the three inspection capabilities share nothing when the agent's workspace is
a home folder, a parent of one, or the filesystem root: every inspection action refuses it and the
denial is audited (`isOverbroadWorkspaceRoot`). A read grant shares a project, not a home.

Evaluation is deny-biased (`isActionPermitted`):

1. `permissions === undefined` → denied,
   `No device permissions attached to connection`.
2. Granular `true` → permitted.
3. Granular **explicitly `false`** → denied,
   `Permission denied: "<cap>" is explicitly denied for this device`.
   An explicit `false` always wins; `inspect: true` cannot override it.
4. `inspect === true` and the granular capability is *unset* → permitted (legacy records).
5. Otherwise denied,
   `Permission denied: action requires "<cap>" capability, which is not granted to this device`.

Correlated responses (`rpc_response`, `compact_response`, `file_ack`) carry **no**
capability requirement. They are authorized by the pending request they answer, and the
responder's origin principal must match the peer the request went to
(`resolveExpectedResponder` + `originMatchesPending`). This is why a denied peer's error
reply still reaches you instead of hanging you for the full timeout.

Read the three preset sets as a policy ladder:

| Set | Contents | Used for |
|---|---|---|
| `NO_PERMISSIONS` | everything `false` | A client's starting point for its hub, before the stored record is applied |
| `DEFAULT_PERMISSIONS` | `observe`, `message` | Every fresh pairing; an invite-based pairing gets only `message` (S5b) |
| `FULL_PERMISSIONS` | everything `true` | **Local siblings only** — a peer presenting this device's own certificate |

## Granting and editing capabilities

Two entry points, with different semantics. This trips people up.

**At pairing time** — `--allow` **replaces** the whole set:

```
/link accept 1 canyon-ember-violet-rapid --allow message,metadata
```

`parseCapabilities` (with `permissionsFrom`) builds a complete `DevicePermissions`, so anything you do not name
becomes `false`. It always sets `observe: true`.

**Afterwards** — `devices allow` / `devices deny` **merge** only the named keys:

```
/link devices allow linux-box metadata,diff
```

```
linux-box can now: send messages, see repo status, read diffs
```

Accepted tokens, in both places:

| Token(s) | Sets |
|---|---|
| `message` | `message` |
| `compact` | `compact` |
| `inspect` | `inspect` + `inspectMetadata` + `readContent` + `readDiff` (all three at once) |
| `metadata`, `inspectmetadata` | `inspectMetadata` |
| `content`, `readcontent` | `readContent` |
| `diff`, `readdiff` | `readDiff` |
| `file`, `fileinbox` | `fileInbox` |
| `exec`, `execrequest` | `execRequest` |

Tokens are lower-cased and comma-separated. An unrecognised token is refused, not skipped:
`Unknown capability: frob. Nothing was approved.` from `accept --allow`,
`Unknown capability: frob. Nothing was changed.` from `devices allow`/`deny`, each followed
by the accepted list — the whole command is a no-op. There is no token for `observe`: it is
set at pairing and `devices deny` cannot remove it.

Changes to a live connection take effect immediately — `updatePeerPermissions` rewrites
the stored record, patches every matching `ConnectionContext`, and (for a client) reapplies
its own hub context. It also audits `permissions_updated`.

The human-readable rendering (`permissionSummary`) is what you see everywhere:

| Capability | Rendered as |
|---|---|
| `message` | send messages |
| `inspectMetadata` | see repo status |
| `readContent` | read approved files |
| `readDiff` | read diffs |
| `fileInbox` | send files |
| `compact` | request compaction |
| `execRequest` | request commands |
| none of the above | nothing |

`observe` is never rendered, so a peer holding only `observe` shows as `can: nothing`
while still being able to read `system_status`. Use `/link devices show <device>` for the
record.

## The pairing flow

```mermaid
sequenceDiagram
  participant B as Joiner
  participant A as Host
  B->>A: TLS 1.3 mutual auth (both present device certs)
  A->>A: extractPeerCertificate; no cert => close 4403
  B->>A: client_hello{clientNonce, displayName, agentInstanceId, host, cwd}
  A->>A: unknown device => initiatePairingForSocket
  A->>A: deriveLocalSas(tlsSocket, ...) => 4 words
  A->>B: server_hello{roomId, hubPrincipalId, hubFingerprint, hubNonce, requiresPairing:true}
  B->>B: deriveLocalSas(tlsSocket, ...) => same 4 words
  Note over A,B: Human compares the words out of band
  A->>A: /link accept <id> <code> => timingSafeEqual
  A->>B: pair_response{approved:true, permissions}
  A->>A: savePairedDevice: SPKI pinned permanently
```

What makes the code trustworthy:

- **It is never transmitted.** `server_hello` carries `hubNonce`, not the code. Both sides
  compute it independently.
- **It is bound to the live TLS session.** `deriveLocalSas` builds
  `SHA256("omp-link/pairing/v5\0" || hubSpki || clientSpki || hubNonce || clientNonce)`,
  exports 32 bytes of RFC 5705 keying material under the label
  `EXPORTER-omp-link-pairing-v5`, and HMACs the context with it. A man-in-the-middle
  terminating two separate TLS sessions gets two different exporter keys, so the two
  displayed codes will not agree.
- **There is no fallback.** A runtime without `exportKeyingMaterial` throws
  `PAIRING_UNSUPPORTED_RUNTIME` and pairing fails closed. A fallback keyed on public
  handshake values would be forgeable by exactly the attacker the SAS exists to stop.
- **The word list is exactly 256 unique frozen words**, so every byte of the digest maps to
  a word and every code is comparable. `encodeSasWords` indexes bytes 0–3 directly.
- **Comparison is mandatory and constant time.** `approvePairing(id, perms, code)` requires
  the code, normalises both sides (`replace(/[^a-zA-Z0-9]/g, "").toUpperCase()`), and uses
  `crypto.timingSafeEqual`.

Compare the words over a channel that is not this link: look at the other screen, or read
them on a phone call. Comparing them *through* omp-link defeats the purpose.

Only the **host** enters the code. The joiner shows its words but has no step of its own that
must succeed, so a joiner that typed an address (or picked a discovery result) trusts whoever
answered once that endpoint approves — and an impostor approves itself. Make a first join with
the full line `/link invite` prints, which carries the host's fingerprint; the joiner then
refuses any other key before it sends `client_hello`. `client_hello` itself carries the
joiner's display name, hostname and working directory, so on an unpinned join those reach
whoever answered ([../SECURITY.md](../SECURITY.md) §8).

Refusal paths and what the peer learns:

| Situation | Host audit event | Peer is told |
|---|---|---|
| No code given to `approvePairing` | `pairing_rejected_missing_sas` | `pair_response{approved:false, reason:"Verification code required"}`, close `4403` |
| Wrong code | `pairing_rejected_invalid_sas` | `pair_response{approved:false, reason:"Verification code did not match"}`, close `4403` |
| Wrong code sent as `pair_verify` | `pairing_rejected_invalid_sas` (source `handleHubPairVerify`; never the code) | close `4403 SAS verification mismatch` |
| `/link deny <id>` | `pairing_denied` | `reason: "Pairing request was denied by the host"`, close `4403` |
| No exporter support | `pairing_aborted_no_channel_binding` | close `4409 Pairing unsupported on this runtime` |
| `pairingWindowMs` elapsed (60 s by default) | — | close `4408 Pairing request timed out after <n>s` |

Rate limits protect the queue: 60 connections/min per address for keys the hub does not know (a
paired device or the hub's own key, proved over mutual TLS, has a budget of its own, so a flood of
unknown keys from a shared address such as the hub's own machine or a NAT cannot lock it out),
10 pairing attempts/min per source, where a
source is either the local machine (all loopback addresses are one class) or one remote address
(`4429 Pairing rate limit exceeded`) — invite submissions 5/min per address on a bucket of their
own (`4429 Invite rate limit exceeded`) — and the pairing queue is capped at 16
(`4429 Pairing queue full (maximum 16 requests)`). As a backstop, one source may hold at most 5
pending requests at once (`4429 Too many pending pairing requests from this source (maximum 5)`),
so a single noisy process cannot fill the queue the owner decides on. All three pairing limits
audit `pairing_rate_limited`, with `path` `"sas"`, `"invite"` or `"queue"`.

**Two paths skip the SAS, both deliberately:**

1. A valid single-use **invite** secret. Possession of the secret substitutes for the
   comparison; the record is written with message-only rights (`NO_PERMISSIONS` +
   `message`, not `DEFAULT_PERMISSIONS` — S5b tightened the least privilege an
   auto-approved join may hold). The invite lives five minutes, in the hosting process
   only.
2. A peer presenting **this device's own certificate** — a sibling terminal. Audited
   `local_sibling_admitted`, given `FULL_PERMISSIONS`. See
   [../SECURITY.md](../SECURITY.md) §7 and
   [scenarios.md#a-two-codebases-on-one-machine](scenarios.md#a-two-codebases-on-one-machine).

## Exec grants

Shell execution needs **three** independent gates:

1. `allowRemoteExec` on the receiving node — **off by default**. `index.ts` sets it from
   the `--unsafe-remote-exec` launch flag and never persists it to `link.json`, so a
   terminal that wants exec must be started with the flag every time.
2. The `execRequest` capability on the caller's paired-device record.
3. A live single-use `ExecGrant` keyed `(principalId, agentInstanceId)`.

"The caller" is the device and agent instance that originated the request. For a request
relayed through the hub that is the real peer, not the hub, so both the record in gate 2 and
the grant in gate 3 must be for that peer.

A grant carries a `workspaceId`, an expiry (`grantDefaultMs`, 10 min by default, overridden
per grant by the approver) and a use count (default 1). The command digest is recorded at
**creation**, not on first use: `/link grant <device> --command "npm test"` hashes the exact
command string (`npm test`, trimmed, without the quotes) into `commandDigest`, and
`checkAndConsumeExecGrant` verifies every execution against it, so a multi-use grant replays one
command and nothing else. `/link` arguments are quote-aware, so a command with spaces goes in
`"..."` or `'...'`.

A grant created **without** `--command` has no digest, and the digest check cannot compare what
does not exist — so such a grant authorises any command for its lifetime. That is why it must be
requested explicitly with `--unbound`; `/link grant` refuses when neither flag is given, and
`createExecGrant` throws rather than silently widening a grant. An unbound grant's
`grant_created` record carries `unbound: true`, and both `/link shared` and `omp-link shared`
mark it `UNBOUND`. The status card marks a live unbound grant `UNBOUND: any command`;
`link_status.details.activeGrants` is a bare count and does not tell the two kinds apart.

The workspace is **optional** confinement. It defaults to `*`, which lets the peer name any
registered workspace; `--workspace <id>` refuses a request that does not name that id. The command runs
in the root of the workspace the request names, and a terminal registers only `default` (its
launch directory), so in practice every command runs there.

Grants are in-memory only and are destroyed by: expiry (`grant_expired`), exhaustion,
`revokeGrantsForPrincipal` (`grant_revoked`), peer disconnect
(`revokeGrantsForPrincipal(principalId, agentInstanceId, "Peer disconnected")`),
`LinkNode.stop()` (`revokeAllGrants("Link stopping")`) and `/link off`
(`revokeAllGrants("Link deactivated")`). They never touch disk and never survive a restart.

`/link grant` prints one advisory sentence (`src/authorization.ts`) and you should read it as
written: the peer now has local-user shell access for the grant's scope, and nothing inspects
or contains the commands it runs.

Live grants are shown on the status card and counted in `link_status.details.activeGrants`; the
card marks an unbound grant on sight, the count does not:

```
Live command grants: linux-box (9m, 1 use(s)), mac-mini (4m, 1 use(s), UNBOUND: any command)
```

## Reading the audit log

`<OMP_DIR>/audit.log`, JSONL, mode `0600`, append-only via `appendAuditLog`. One object per
line, always with `type`, `timestamp` (ms epoch) and `logSeq`.

Three properties matter when you read it:

- **One line, one `write(2)`.** The file is held open on a single `O_APPEND` descriptor for
  the life of the process, so sibling terminals writing at once interleave whole lines and
  never fragments. A stale descriptor (rotation, a recreated directory) is re-opened once
  and the write retried before the line is given up on.
- **`logSeq` and `agentInstanceId` say who wrote what, in what order.** `logSeq` is
  monotonic within the writing process — a gap means a lost write — and it is called
  `logSeq`, not `seq`, because an event is free to carry its own sequence number and the
  log silently overwriting a caller's field would corrupt the record it exists to preserve.
  `agentInstanceId` is stamped globally by the extension
  (`setAuditAgentInstanceId`), so with several OMP windows on one machine appending to one
  file you can still tell which terminal made each decision. The two together are how you
  read a file that has more than one writer.
- **A write failure is remembered, not swallowed.** `appendAuditLog` still never throws —
  the security decision the line describes has already been taken, and an unwritable log
  must not turn a clean denial into a crash — but the failure is recorded and exposed by
  `getAuditLogStatus()`. `/link doctor` prints it:

  ```
    AUDIT LOG          NOT WRITABLE — security decisions are not being recorded
                       /Users/you/.omp/audit.log: EACCES: permission denied, open '…'
                       Fix write access to /Users/you/.omp or set OMP_DIR to a writable directory.
  ```

  and `/link shared` refuses to print the reassuring "no decision is recorded yet" when the
  truth is "nothing could be recorded". It is still not a hard control: it records
  decisions, it does not enforce them.
- **A loose mode is reported too, independent of writability.** The log is tightened to
  `0600` on open; when the filesystem will not allow that, the reason is kept in
  `getAuditLogStatus().modeWarning` and `/link doctor` prints an `AUDIT LOG MODE` line for it
  even when writes are succeeding — a log other users can read holds exec command text and
  every pairing and grant decision, and that should surface on the diagnostic surface built
  to report it, not only when the write itself fails.

```bash
tail -5 ~/.omp/audit.log
```

```json
{"type":"hub_started","timestamp":1757500000000,"roomId":"6f1c...","port":9900,"principalId":"ed25519-sha256:AA:...","agentInstanceId":"1f0b...","bindHost":"127.0.0.1","networkMode":"loopback","logSeq":1}
{"type":"pairing_approved","timestamp":1757500120000,"principalId":"ed25519-sha256:CC:...","deviceName":"linux-box","permissions":{"observe":true,"message":true,"compact":false,"inspectMetadata":false,"readContent":false,"readDiff":false,"fileInbox":false,"execRequest":false,"inspect":false},"logSeq":2}
{"type":"authorization_denied","timestamp":1757500140000,"roomId":"6f1c...","principalId":"ed25519-sha256:CC:...","agentInstanceId":"1f0b...","action":"rpc_request","required":"inspectMetadata","reason":"Permission denied: action requires \"inspectMetadata\" capability, which is not granted to this device","logSeq":3}
{"type":"permissions_updated","timestamp":1757500200000,"target":"linux-box","updates":{"inspectMetadata":true},"logSeq":4}
{"type":"peer_liveness_timeout","timestamp":1757500900000,"roomId":"6f1c...","principalId":"ed25519-sha256:CC:...","agentInstanceId":"1f0b...","peer":"linux-box","silentMs":31004,"logSeq":5}
```

`AuditEventType` (`src/audit.ts`) is a **closed union of every event this codebase emits**.
If a type is not in the table below it is not written by omp-link; if you add an emitter,
add it to the union first.

Every event type, and what it tells you:

| Type | Emitted by | Read it as |
|---|---|---|
| `hub_started` | `startHub` | You began hosting; `bindHost` and `networkMode` say who could reach it. `127.0.0.1`/`loopback` is the default and means nobody but this machine |
| `hub_start_failed` | `handleServerError` (startup) | Port conflict or bind failure; `code` is e.g. `EADDRINUSE` |
| `hub_server_error` | `handleServerError` (runtime) | The transport died after a good start; the node tore itself down |
| `local_sibling_admitted` | `handleHubClientHello` | Another terminal on **this machine** joined with full capabilities, no pairing |
| `local_hub_succession` | `attemptLocalSuccession` (`index.ts`) | A sibling terminal on this machine claimed the vanished hub's port; the room continues under the same device certificate, so pins stay valid ([scenarios.md#d-the-hosting-terminal-exits](scenarios.md#d-the-hosting-terminal-exits)) |
| `hub_reconnected` | `retryRemoteRoom` (`index.ts`) | An omp/Pi member rejoined a hub on another machine after losing it, under the same device identity and the hub pin recorded at join; `attempts` counts the tries |
| `display_name_collision` | `uniqueDisplayName` | Two live connections wanted the same name; the newcomer was suffixed `@<6 hex>`. `requested` and `assigned` say which |
| `display_name_stored_kept` | hub handshake | A paired device asked for a different display name; the name stored when it was approved is kept. `requested` and `stored` say which |
| `pairing_approved` | `approvePairing` | A device was pinned. `permissions` is exactly what it got |
| `pairing_denied` | `denyPairing` | You refused explicitly |
| `pairing_rejected_missing_sas` | `approvePairing` | An approval was attempted with no code |
| `pairing_rejected_invalid_sas` | `approvePairing` / `handleHubPairVerify` | **Investigate.** Wrong code — fat finger, or someone else answered. `handleHubPairVerify` records the peer's address and never the code |
| `pairing_aborted_no_channel_binding` | `initiatePairingForSocket` | Runtime cannot export keying material |
| `paired_store_reset` | `loadPairedDevices` | Schema upgrade wiped the store; everyone re-pairs |
| `device_revoked` | `revokeDevice` | Unpaired. `target` names it |
| `device_renamed` | `renameDevice` | The owner moved a paired device (or one of its live agents) to another name. `from`, `to` and `by` |
| `message_queued_offline` | `enqueueOffline` | A direct message for an offline paired device was kept (`offlineQueueMax`). `waiting` counts the queue |
| `queued_message_delivered` | `flushOfflineQueue` | The device reconnected and a queued message was delivered |
| `queued_message_expired` | `pruneOfflineQueue` | A queued message outlived `offlineQueueTtlSec`; its receipt is rejected |
| `thread_limit_warning` | `warnNearStop` | The sender was told its pair reached `threadWarnAt` messages since the owner last spoke |
| `permissions_updated` | `updatePeerPermissions` | Capability change. `target` + `updates` |
| `authorization_denied` | `gateInboundApplicationMessage`, and the client's relayed-origin check | A peer asked for something it does not have. On a client it also records a relayed request whose origin this machine has no record of, or cannot place in the roster. The denial oracle |
| `hub_pin_mismatch` | `connectToHub` | **Investigate.** A host's SPKI did not match the pin. `actualFingerprint` is the certificate presented, or `null` when it could not be read; a remembered host's changed key writes this from inside the TLS chain-verification failure instead of the post-handshake check, and carries a `tlsErrorCode` naming which chain error node raised |
| `client_frame_rejected` | client dispatcher | Schema drift or a malformed frame from the hub |
| `client_phase_violation` | client dispatcher | The hub sent something out of phase |
| `rpc_response_origin_mismatch` | dispatcher | **Investigate.** Someone answered a request that was not theirs |
| `file_ack_origin_mismatch` | dispatcher | same |
| `compact_response_origin_mismatch` | dispatcher | same |
| `grant_created` / `grant_used` / `grant_revoked` / `grant_expired` | `src/authorization.ts` | Exec grant lifecycle |
| `exec_blocked` | `handleLocalRpcRequest` | An exec attempt without a valid grant. `reason` says why |
| `exec_executed` | `handleLocalRpcRequest` | A shell command **ran on this machine**. `command` is recorded |
| `file_transfer_received` | `handleLocalApplicationMessage` (hub) / `handleClientSocketMessage` (client) | A file landed in quarantine. `finalPath` is where |
| `peer_disconnected` | `handleHubSocketClose` | Socket closed; that peer's grants were revoked |
| `peer_liveness_timeout` | `sweepHubLiveness` | A peer went silent past `heartbeatIntervalMs * heartbeatMissesBeforeDrop` and was dropped (close `4408`). `silentMs` says how long ([concepts.md#liveness-and-ttl](concepts.md#liveness-and-ttl)) |
| `hub_liveness_timeout` | `sweepClientLiveness` | This client gave up on its hub after `clientHubSilenceTimeoutMs` and went `disconnected` |
| `peer_connection_superseded` | `evictSupersededInstance` | The same `agentInstanceId` reconnected; the older connection was evicted (close `4409`). Routine after a crash or a sleep — a burst of them is not |
| `unexpected_handshake_frame` / `client_unexpected_handshake_frame` | Hub / client dispatcher | A handshake frame arrived on an authenticated connection |
| `roster_update_rejected` | Client dispatcher | **Investigate.** A `status_update` carrying membership came from something other than this client's hub; membership is the hub's attestation alone |
| `message_dispatch_failed` / `client_message_dispatch_failed` | Hub / client dispatcher | A frame threw while being handled; the connection survived, the message did not |
| `audit_rotate_suggested` | `appendAuditLog` | `audit.log` passed 75% of its hard cap (`sizeBytes`, `capBytes`). One line per path per process, written into the log itself. **Nothing is rotated by it**: the hard cap still owns rotation, so a maintainer can archive the file first |
| `pairing_rate_limited` | `initiatePairingForSocket` (`path: "sas"`, 10/min per source; loopback is one source) / `enforceInviteRateLimit` (`path: "invite"`, 5/min per address) / the queue backstop (`path: "queue"`, max 5 pending per source) | Too many pairing attempts, or invite submissions, from one address in a minute; the socket was closed `4429`. A burst means someone is working through a list of addresses, or guessing invite secrets |
| `hub_claimed_known_identity_unverified` | `connectToHub` | **Investigate.** A host answered `server_hello{requiresPairing:false}` — "I already know this device" — but the SPKI it presented in this session is not one this machine has paired, not the pin you passed, and not this device's own. Nothing was joined, no record was written and no local hub succession was armed. `client_hello` had already gone out (display name, hostname, working directory; see `SECURITY.md` §8), and `inviteSecretSent` says whether it carried the invite secret too — if it did, treat that secret as exposed |
| `hub_pin_not_tls_enforced` | `connectToHub` | Expected on a first join with a typed fingerprint. There is no stored certificate for that fingerprint yet, so `rejectUnauthorized` stays off and node never calls `checkServerIdentity`; the pin is enforced by the post-handshake check alone, which still refuses a substituted key (`hub_pin_mismatch`). Not written for a pin on this device's own certificate (sibling joins and succession). Seen on a *remembered* host, it means the stored certificate for that pin is missing |
| `outbound_state_dir_refused` | `sendFile` | A send was refused because the source lives under the state directory (`paired-devices.json`, `audit.log`, `link.json`, the identity key). Nothing left this machine |
| `message_too_long` | `sendMessage` | An outbound payload exceeded `MAX_PEER_MESSAGE_LENGTH`. Nothing was written to the socket, so the sender was not lied to |
| `message_sent` | `routeApplicationMessage` (hub) | A chat or direct message reached the hub's owner gate. `messageId`, `pair`, `peer`, `to` and `chars` name it; never the body, which stays in the 0600 journal. First record of a message's path (`log --id`) |
| `message_delivered` | `dispatchApplicationMessage` (hub) | The frame actually went to a live target. `messageId` is the id it went out with (a released hold is re-minted, so it can differ from `message_sent`) |
| `ask_sent` | `AskBroker.ask` | A seat asked one agent a question (`ASK <id>`): `askId`, `peer`, `timeoutSec`, and how many answers were allowed. Never the question text |
| `ask_answered` | `AskBroker.ask` | The asked peer answered an ask before the timeout: `askId`, `peer`, `choice` |
| `ask_expired` | `AskBroker.ask` | No answer arrived before `timeoutSec`; the asker was told clearly. A late `link_reply` still binds to `askId` for `askLateAnswerSec`, but is not a change of this record |
| `message_held` | `threadGate` (hub) | The hub kept a message for you (`serve --hold-every N`): the N-th of the pair since you spoke. `messageId` + `pair` name it; act with `approveMessage`/`denyMessage` or the `thread_*` RPCs from a terminal of the hub's own device |
| `message_released` | `approveMessage` | You delivered a held message; it was re-sent under a new `messageId`, `heldId` is the id it was held under. `by` names who decided (`"local"` for a direct call, the caller's `agentInstanceId` for an RPC) |
| `message_denied` | `denyMessage` | You refused a held message and stopped its thread. `by` says who |
| `message_hold_expired` | `expireHeldMessage` | A held message's `holdExpiryMs` ran out and it was refused; the thread itself is untouched and the sender was told |
| `thread_stopped` | `threadGate` / `denyMessage` | The pair refuses further messages until `resumeThread`. `reason: "limit"` means two agents ran 50 messages with no word from you — **read the thread**; `reason: "owner"` means you stopped it |
| `thread_resumed` | `resumeThread` | You un-stopped a pair and reset `sinceOwner`; `by` says who |
| `thread_map_full` | `threadGate` / `deliverFromHub` | The hub refused a message because the thread map is at `MAX_THREADS` and every pair is held or freshly stopped (nothing evictable). **Read the threads**: a noisy neighbor drives many pairs to the 50-message stop in parallel, and the cap is the last line of defence — a refusal here means the owner really has not spoken for a long time. `pair`, `peer`, `to` name the refused message |
| `rpc_response_unresolvable_responder` / `compact_response_unresolvable_responder` / `file_ack_unresolvable_responder` | `originMatchesPending` | **Investigate.** A correlated response arrived and this machine could not resolve who was allowed to send it. Fails closed: the response is dropped rather than trusted |
| `identity_claim_reclaimed` | `generateDeviceCertificate` (`src/identity.ts`) | A first-run identity claim was abandoned — its claimant is not running and never published a certificate — so this process removed the orphaned key and claimed the identity itself. `keyPath` and `reason` say which. Not the ordinary concurrent-start race, which leaves no line |
| `identity_pair_archived` | `archiveBrokenIdentity` | A key/cert pair was unusable and was archived rather than left to fail every start. `reason` says why |
| `identity_dir_foreign_owner` | `ensurePrivateDirectory` (identity) | **Investigate.** The identity directory is owned by another uid; omp-link refused to write to it |
| `identity_dir_permissions_tightened` | `ensurePrivateDirectory` (identity) | The identity directory was group/world accessible and has been set back to `0700` |
| `private_dir_foreign_owner` | `ensurePrivateDirectory` (state root / log directories) | **Investigate.** The state root, `/journal` or a log directory is owned by another uid; omp-link refused to write into it |
| `private_dir_permissions_tightened` | `ensurePrivateDirectory` (state root / journal) | The state root or a journal directory was group/world accessible and has been set back to `0700` |
| `paired_store_lock_broken` | `withPairedStoreLock` | A stale `paired-devices.lock` was removed (its holder is gone). Routine after a crash; a burst means lock contention |
| `paired_store_lock_timeout` | `withPairedStoreLock` | **Investigate.** The lock could not be acquired in time. The write **still went ahead, unserialised** — losing the lock must never lose a device — so a concurrent writer's change may have been overwritten. If a paired device vanished, look here first; `holderPid` names the other writer |
| `device_removal_refused` | `removePairedDeviceResult` | An unpair removed nothing because the argument did not identify exactly one device: `reason` is `ambiguous` (it matched several — `matched` lists their principals) or `prefix-too-short`. `query` is what was asked. A device that simply is not paired is not audited |

Useful queries:

```bash
# every denial, newest last
grep '"authorization_denied"' ~/.omp/audit.log | tail -20

# anything that should never be routine
grep -E '"(pairing_rejected_invalid_sas|hub_pin_mismatch|.*_origin_mismatch)"' ~/.omp/audit.log

# what has actually executed on this machine
grep '"exec_executed"' ~/.omp/audit.log

# where received files went
grep '"file_transfer_received"' ~/.omp/audit.log | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.split("\n").filter(Boolean))console.log(JSON.parse(l).finalPath)})'
```

Rotation: there is none. The file grows without bound. `readAuditLogs(limit)` reads it
backwards in 64 KiB windows and stops once it has `limit` records (or has scanned 8 MiB), so the
in-agent views stay cheap; `omp-link shared` still reads the whole file. Archive it yourself if
it matters.

## /link shared

The sharing receipt. Rendered from `audit.log`, not from memory, so it survives restarts.

From a shell:

```bash
omp-link shared --limit 5
```

```
Sharing receipt — 5 of 5 security event(s) from /Users/you/.omp/audit.log

  2026-09-10 12:00:00  pairing_approved
    peer ed25519-sha256:CC:...
  2026-09-10 12:01:00  authorization_denied
    peer ed25519-sha256:CC:...
    action=rpc_request reason=Permission denied: action requires "inspectMetadata" capability, which is not granted to this device
  2026-09-10 12:02:00  permissions_updated
    peer linux-box
  2026-09-10 12:03:00  grant_created
    peer ed25519-sha256:CC:...
    workspace=default
  2026-09-10 12:03:20  exec_executed
    peer ed25519-sha256:CC:...

Revoke a device and all of its grants from inside the agent: /link revoke <device>
```

It selects 16 event types: the pairing decisions (approved, denied, both rejections),
`pairing_rate_limited`, the four grant lifecycle events, `exec_executed`, `exec_blocked`,
`file_transfer_received`, `permissions_updated`, `device_revoked`, `authorization_denied` and
`hub_claimed_known_identity_unverified`. A `grant_created` for an `--unbound` grant is marked
`UNBOUND`. `--limit` clamps to
1..500, default 20; `--json` emits `{auditLog, exists, total, shown, entries}`, except when `audit.log` does not exist, where the object is `{auditLog, exists: false, entries: []}` and `total`/`shown` are absent — branch on `exists`, not on the key count.

Inside the agent:

```
/link shared
```

```
Security decisions on this machine (4 of 12 recorded):
  12:00:00Z pairing_approved             ed25519-sha256:CC:...
  12:01:00Z authorization_denied         ed25519-sha256:CC:...
  12:02:00Z permissions_updated          linux-box
  12:03:20Z exec_executed                ed25519-sha256:CC:...

Note: a served inspection RPC is not logged individually; denials are.
Full record: /Users/you/.omp/audit.log
Revoke every live command grant: /link revoke
```

The agent-side filter is `RECEIPT_EVENT_TYPES` in `index.ts`: the CLI's list minus
`grant_expired`, plus `local_sibling_admitted` and `hub_pin_mismatch`. Neither surface is a
superset of the other, so a pin mismatch shows only inside the agent and an expiry only in the
shell. Every name in either list is an event `src/` really emits, `file_transfer_received`
included, so a file transfer shows up on both surfaces, and an unbound grant is marked
`UNBOUND` on both. `--limit` clamps at 200 with a default of 15, and a value below 1 is rejected with a warning rather than silently clamped; oldest of the
selected window first.

One thing to know before you trust a receipt: the peer column is the first identifying
field the record happens to carry. The agent tries `peer`, `displayName`, `principalId`,
`target`, `from` (truncated to 28 characters); the CLI tries `principalId`,
`peerPrincipalId`, `from`, `device`, `target`, then `hubPrincipalId` (so
`hub_claimed_known_identity_unverified` names the host) and `remoteAddress` (so
`pairing_rate_limited` names the address). Both lists include `target`, so
`permissions_updated` and `device_revoked` name the device instead of printing
`(unknown peer)`. A record carrying none of them falls back to `(unknown peer)` on the CLI
and `unknown` in the agent — read the raw line.

## Revoking

| Goal | Command | Effect |
|---|---|---|
| Kill all exec elevation now, keep pairings | `/link revoke` | `revokeAllGrants("Manual revoke all")` → `Revoked N active command grant(s). Paired devices are unchanged.` |
| Remove one device entirely | `/link revoke <device>` | Its grants revoked, record deleted, live socket closed `4403 Device pairing revoked`, audits `device_revoked` |
| Narrow a device without unpairing | `/link devices deny <device> content,diff,file` | Merges those capabilities off, live |
| Move a device (and its agents) to another name | `agentlinx devices rename <device> <new-name>` on the hub's machine | Owner gate, audited `device_renamed`; refuses a name another device or live agent holds, so a swap is two renames in order. Hold/stop counters follow the device, so the new holder of an old name inherits nothing |
| Unpair a device | `/link devices remove <device>` | `revokeDevice` — which **does** touch grants: it calls `revokeGrantsForPrincipal` before closing the socket, so the caller never has to remember the second half |
| Cut this terminal off the mesh | `/link off` | `stop()` + `revokeAllGrants("Link deactivated")` |
| Stop hosting for everyone | `/link end --yes` | Every peer dropped |

Revocation is device-wide by design. `revokeGrantsForPrincipal(principalId)` without an
`agentInstanceId` removes grants for every terminal of that device — which is what
unpairing means. Pass an instance only when you intend to leave sibling terminals
elevated.

Re-pairing after a revoke requires a fresh SAS. The record is gone, so the next connection
takes the unpaired path.

If you suspect a key compromise on **your** machine, the device certificate is the thing
to replace:

```bash
# every peer that pinned the old SPKI will refuse the new one until re-paired
rm -rf ~/.omp/identity
```

## Operator checklist

Before you host a room:

- [ ] Would you accept the host reading every message and file in this room? It does.
- [ ] Is the export directory the one you meant? The workspace is `process.cwd()` —
      [concepts.md#workspace](concepts.md#workspace).
- [ ] Do you actually mean for other machines to reach `9900`? By default they cannot: the
      hub binds `127.0.0.1` until you opt in
      ([README](../README.md#who-can-reach-your-hub-loopback-until-you-say-otherwise)). Check
      what is in force with `/link doctor` (`listening`) in the hosting terminal.
- [ ] For experiments, is `OMP_DIR` pointed at a scratch directory?

Before you join a room for the first time:

- [ ] Do you have the full line the host's `/link invite` printed, fingerprint included? A join
      by address alone trusts whoever answers there.

Before you approve a pairing:

- [ ] Did you read the four words off the **other** screen, not off this link?
- [ ] Is `DEFAULT_PERMISSIONS` (messages + status) enough for now? Add capabilities later,
      per request.

Recurring:

- [ ] `omp-link shared` after any session where you granted something.
- [ ] `grep -E '"(pairing_rejected_invalid_sas|hub_pin_mismatch|.*_origin_mismatch)"' ~/.omp/audit.log`
      should stay empty.
- [ ] `/link devices` — anything in there you no longer recognise, `/link revoke`.
- [ ] `ls ~/.omp/inbox/*/*/` — quarantined files are untrusted until you read them.
