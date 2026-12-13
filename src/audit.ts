/**
 * The audit log: JSONL at `<OMP_DIR>/audit.log` (0600, directory 0700), one object per line,
 * append-only, rotated in place at `AUDIT_MAX_BYTES`: `audit.log` → `.1` → `.2` → `.3`, the
 * oldest dropped. Renames, so rotation never follows a symlink, and the size check runs on the
 * held descriptor's fstat.
 *
 * It has two jobs, and both of them mean a lost line is a real defect:
 *   1. It is the **security oracle** — every denial, pairing verdict, grant and origin mismatch
 *      is recorded here, and the test suite asserts against it.
 *   2. It is the **user's receipt** — `/link shared` renders it to answer "what did that other
 *      terminal actually do on my machine?".
 *
 * Writes are still best-effort (an audit failure must never break a security decision that has
 * already been taken), but a failure is now *recorded*: `getAuditLogStatus()` reports it so
 * `/link doctor` can say "audit log not writable" instead of showing an empty, reassuring
 * receipt on a read-only or full state directory.
 *
 * ## Record shape
 *
 * ```jsonc
 * { "type": "pairing_approved",     // AuditEventType — the declared vocabulary below
 *   "timestamp": 1757462400000,     // ms since epoch, filled in if the caller omits it
 *   "logSeq": 42,                   // monotonic within this process; gaps mean a lost write
 *   "agentInstanceId": "…uuid…",    // which terminal wrote it (siblings share one log file)
 *   … event-specific fields …       // open bag, deliberately untyped per event
 * }
 * ```
 *
 * `logSeq` and `agentInstanceId` exist for one reason: several terminals on one machine append to
 * the same file, interleaved. Without them two sibling agents' lines are indistinguishable, and
 * "which terminal approved this?" has no answer. `logSeq` restarts at 1 per process, so it orders
 * one terminal's lines and never claims to order the file.
 *
 * ## Event vocabulary
 *
 * `AuditEventType` is the closed list of what `src/` and `index.ts` actually emit — grep before
 * adding one, and add it here in the same commit. It is a union rather than an enum so the
 * strings on the wire and in tests stay literal. `type` accepts a free string too, because
 * `link-node.ts` composes `${kind}_origin_mismatch` and `${kind}_unresolvable_responder`; the
 * union is the documentation and the autocomplete, not a lock.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateLogDirectory, getOmpDir } from "./identity.js";

/**
 * Every event type emitted by this codebase, grouped by what it tells the reader.
 * `/link shared` renders the subset a human cares about (see `RECEIPT_EVENT_TYPES` in index.ts);
 * everything else is for `doctor` and for tests.
 */
export type AuditEventType =
  // Pairing and device trust
  | "pairing_approved"
  | "pairing_denied"
  | "pairing_rejected_invalid_sas"
  | "pairing_rejected_missing_sas"
  | "pairing_aborted_no_channel_binding"
  | "pairing_rate_limited"
  | "local_sibling_admitted"
  | "display_name_collision"
  | "display_name_stored_kept"
  | "device_revoked"
  | "device_renamed"
  | "thread_limit_warning"
  | "message_queued_offline"
  | "queued_message_delivered"
  | "queued_message_expired"
  | "outbound_state_dir_refused"
  | "permissions_updated"
  | "paired_store_reset"
  | "hub_pin_mismatch"
  | "hub_pin_not_tls_enforced"
  | "hub_claimed_known_identity_unverified"
  // Execution grants
  | "grant_created"
  | "grant_used"
  | "grant_expired"
  | "grant_revoked"
  | "exec_executed"
  | "exec_blocked"
  // Inbound gate refusals
  | "authorization_denied"
  | "client_frame_rejected"
  | "client_phase_violation"
  | "client_unexpected_handshake_frame"
  | "unexpected_handshake_frame"
  | "roster_update_rejected"
  // Correlated-response origin checks (composed as `${kind}_origin_mismatch` and
  // `${kind}_unresolvable_responder`)
  | "rpc_response_origin_mismatch"
  | "compact_response_origin_mismatch"
  | "file_ack_origin_mismatch"
  | "rpc_response_unresolvable_responder"
  | "compact_response_unresolvable_responder"
  | "file_ack_unresolvable_responder"
  // Transfers
  | "file_transfer_received"
  // Outbound payload limits
  | "message_too_long"
  // Device identity and the paired-store lock (`src/identity.ts`). These were emitted but never
  // declared, which made the documented "closed union of every event this codebase emits" false
  // — and these are exactly the events an operator audits when a device vanishes from the store
  // or an identity directory is refused.
  | "identity_claim_reclaimed"
  | "identity_pair_archived"
  | "identity_dir_foreign_owner"
  | "identity_dir_permissions_tightened"
  | "private_dir_foreign_owner"
  | "private_dir_permissions_tightened"
  | "paired_store_lock_broken"
  | "paired_store_lock_timeout"
  | "device_removal_refused"
  // Node lifecycle
  | "hub_started"
  | "hub_start_failed"
  | "hub_server_error"
  | "local_hub_succession"
  | "hub_reconnected"
  | "peer_disconnected"
  | "peer_liveness_timeout"
  | "peer_connection_superseded"
  | "hub_liveness_timeout"
  | "message_dispatch_failed"
  | "client_message_dispatch_failed"
  | "audit_rotate_suggested"
  // Threads: the hub holds/refuses owner-gated messages, and the owner decides. Every event
  // carries roomId/pair; message ones name the sender's bound origin. Never the text — the
  // journal has it, and the audit log is rendered by `/link shared` and `doctor`.
  | "message_sent"
  | "message_delivered"
  | "message_held"
  | "message_released"
  | "message_denied"
  | "message_hold_expired"
  | "ask_sent"
  | "ask_answered"
  | "ask_expired"
  | "thread_stopped"
  | "thread_resumed"
  | "thread_map_full";

export interface AuditRecord {
  type: AuditEventType | (string & {});
  timestamp: number;
  /** Monotonic within the emitting process; set by `appendAuditLog`. */
  /** Monotonic within the writing process; set by the log, gaps mean a lost write. */
  logSeq?: number;
  /** The terminal that emitted the line. Set globally via `setAuditAgentInstanceId`. */
  agentInstanceId?: string;
  /** Event-specific fields. Deliberately open: each event carries its own evidence. */
  [key: string]: any;
}

export interface AuditLogStatus {
  /** False once a write has failed and no later write has succeeded. */
  writable: boolean;
  /** Why the last failure happened, for `doctor`. Null while healthy. */
  error: string | null;
  /**
   * Set when the log is readable by other users and could not be tightened to 0600. Kept apart
   * from `error` on purpose: the writes still succeed, and a successful write is what clears
   * `error`, so a mode problem stored there was erased by the very append that found it.
   * Cleared only when a (re)opened log is found private, or the destination changes.
   */
  modeWarning: string | null;
  /**
   * A rotation attempt failed (e.g. a rename threw) and the append continued into the
   * unrotated file instead of being lost. Persists like `modeWarning` — writes do not clear it
   * — until a later rotation succeeds, or the destination changes.
   */
  rotationWarning: string | null;
  /** The file that was (or would be) written. */
  path: string;
  /** Lines this process has successfully appended. */
  written: number;
  /** Bytes in the active file; the rotation cap is a byte count, so the size tells how near it is. */
  size: number;
  /** `status --json` reports the cap next to the audit log's size. */
  capBytes: number;
}

let customAuditFile: string | null = null;
let sequence = 0;
let writtenCount = 0;
let lastWriteError: string | null = null;
let modeWarning: string | null = null;
let rotationWarning: string | null = null;
let processAgentInstanceId: string | null = null;

/** A chatty room must not fill the hub's disk: rotate at 20 MiB, keep 3 rotated files. */
export const AUDIT_MAX_BYTES = 20 * 1024 * 1024;
export const AUDIT_ROTATE_KEEP = 3;
/**
 * The soft threshold: a fraction of the hard cap at which the log says once, in itself, that the
 * maintainer should rotate it. It never rotates anything — rotation stays the hard-cap behaviour
 * in `appendAuditLog` — so a human decides when the log is archived and by whom.
 */
const AUDIT_SUGGEST_ROTATE_RATIO = 0.75;
let auditCapBytes = AUDIT_MAX_BYTES;
/** One suggestion per path per process: a line per write would be the noise it warns about. */
let rotateSuggested = false;
/** Bytes of the active log, tracked through the held descriptor (a path swap cannot fool it). */
let auditSize = 0;

/**
 * Test hook: shrink the rotation cap without writing 20 MiB. `null` restores the default.
 * Deliberately not a `LinkTimings` key (AGENTS.md invariant 27): the cap guards the disk, it
 * does not shape the protocol.
 */
export function setAuditLogCapBytes(bytes: number | null): void {
  auditCapBytes = bytes ?? AUDIT_MAX_BYTES;
  rotateSuggested = false;
  // Re-anchor the size to the file: the tracked counter measured the previous cap/path, and a
  // rotation decision built on stale bytes would fire early or late.
  try {
    const file = customAuditFile || path.join(getOmpDir(), "audit.log");
    auditSize = fs.existsSync(file) ? fs.statSync(file).size : 0;
  } catch {
    auditSize = 0;
  }
}

function auditFilePath(): string {
  return customAuditFile || path.join(getOmpDir(), "audit.log");
}

export function setCustomAuditLogPath(logPath: string | null): void {
  customAuditFile = logPath;
  rotateSuggested = false;
  // A new destination has a new fate: do not carry a previous path's failure into it.
  lastWriteError = null;
  modeWarning = null;
  rotationWarning = null;
  auditSize = 0;
}

/**
 * Stamp every subsequent line with the terminal that wrote it. Called once by the extension after
 * its LinkNode exists; unset in the CLI, where there is only one writer anyway.
 */
export function setAuditAgentInstanceId(agentInstanceId: string | null): void {
  processAgentInstanceId = agentInstanceId;
}

/**
 * One `write(2)` on an `O_APPEND` descriptor, so concurrent writers from sibling terminals
 * interleave whole lines rather than fragments. The descriptor is kept open for the life of the
 * process: re-opening per record cost a syscall pair on a hot path and turned any transient
 * open failure into a silently dropped record, which is unacceptable for the one file that is
 * both the security oracle and the user's receipt.
 */
let auditFd: number | null = null;
let auditFdPath: string | null = null;

/** Shift `file` → `.1` → `.2` → `.3`, drop `.3`, like the journal's rotation. */
function rotateAuditFiles(file: string): void {
  try { fs.unlinkSync(`${file}.${AUDIT_ROTATE_KEEP}`); } catch {}
  for (let i = AUDIT_ROTATE_KEEP - 1; i >= 1; i--) {
    try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch {}
  }
  fs.renameSync(file, `${file}.1`);
}

function openAuditFd(file: string): number {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Same ownership/mode rule as the identity directory: a log directory a foreign user can
  // write is a redirect, not a record (L5). A throw here is caught by `appendAuditLog`, which
  // records it and keeps the log reportable as unwritable. Audits are off on this path: an
  // event appended from inside the open would recurse into the very open it is part of.
  ensurePrivateLogDirectory(dir, "the audit log", false);
  // `open(path, "a")` follows a pre-existing symlink and appends into its target; refuse
  // instead, so a planted log path cannot silently receive every decision this machine records.
  try {
    if (fs.lstatSync(file).isSymbolicLink()) {
      throw new Error(
        `Refusing to append to ${file}: it is a symbolic link. Move it aside or delete it so the `
        + "audit log is a regular file owned by this user.",
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
  // `open` with O_NOFOLLOW: the lstat above gives the friendly refusal, but a symlink swapped
  // in *after* it would still be followed by a plain `"a"` open — O_NOFOLLOW makes the open
  // itself refuse (ELOOP) and closes the window. Absent on platforms without it (Windows): the
  // lstat check is then the only guard, and the uid checks there already skip.
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const fd = fs.openSync(
    file,
    fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | noFollow,
    0o600,
  );
  // `open(..., 0o600)` sets the mode only when the file is CREATED. A log that already exists —
  // restored from a backup, made under a loose umask, left behind by an older build — keeps
  // whatever mode it had, and this file holds exec command text and every pairing and grant
  // decision. The state and log directories get the ownership/mode check
  // (`ensurePrivateLogDirectory` above); the file itself gets one here.
  //
  // Tightened through the descriptor already held, so a symlink swap cannot redirect the chmod
  // to some other file. Failure is not fatal — the log may live on a filesystem without chmod —
  // but it is remembered in `modeWarning` and surfaced by `getAuditLogStatus()`. Not in
  // `lastWriteError`: this runs inside `appendAuditLog`, whose successful write clears that field
  // a moment later, so the warning was gone before any caller could read it.
  try {
    const st = fs.fstatSync(fd);
    let mode = st.mode;
    auditSize = st.size;
    if ((mode & 0o077) !== 0) {
      fs.fchmodSync(fd, 0o600);
      mode = fs.fstatSync(fd).mode;
    }
    modeWarning = (mode & 0o077) !== 0
      ? `${file}: mode 0${(mode & 0o777).toString(8)} leaves the audit log `
        + "readable by other users and it could not be tightened to 0600"
      : null;
  } catch {
    // No fstat/fchmod on this platform or descriptor; the append still works, so continue.
  }
  auditFd = fd;
  auditFdPath = file;
  return fd;
}

export function closeAuditLog(): void {
  if (auditFd !== null) {
    try { fs.closeSync(auditFd); } catch {}
  }
  auditFd = null;
  auditFdPath = null;
}

export function appendAuditLog(record: AuditRecord): void {
  sequence += 1;
  let file = "";
  try {
    file = auditFilePath();
    const line = JSON.stringify({
      ...record,
      timestamp: record.timestamp || Date.now(),
      // Deliberately NOT `seq`: an event is free to carry its own sequence number, and the log
      // silently overwriting a caller's field would corrupt the record it exists to preserve.
      logSeq: sequence,
      ...(processAgentInstanceId && !record.agentInstanceId
        ? { agentInstanceId: processAgentInstanceId }
        : {}),
    }) + "\n";
    const payload = Buffer.from(line, "utf8");

    if (auditFd === null || auditFdPath !== file) {
      closeAuditLog();
      openAuditFd(file);
    }

    // Rotate on write, before the line lands: `audit.log` → `.1` → `.2` → `.3`, `.3` dropped.
    // Renames, so rotation never follows a symlink; the size check runs on our own fstat, so a
    // swapped path cannot defeat the cap either. The sequence is failure-proof: a throw in the
    // middle (after `closeAuditLog`, say) must never leave the write below targeting a closed
    // or stale descriptor, and the line is written into the unrotated file rather than lost.
    if (auditSize + payload.length > auditCapBytes) {
      try {
        closeAuditLog();
        rotateAuditFiles(file);
        openAuditFd(file);
        rotationWarning = null;
      } catch (err: unknown) {
        rotationWarning = `${file}: audit log rotation failed (${err instanceof Error ? err.message : String(err)}); kept appending to the unrotated file`;
        try {
          if (auditFd === null) openAuditFd(file);
        } catch {
          // Truly unwritable: the write below throws and the outer catch records it.
        }
      }
    }

    try {
      // Explicit: a null descriptor (a rotation whose reopen also failed) goes to the retry
      // below, and from there to the outer catch - never to a write on some other fd.
      if (auditFd === null) throw new Error("audit log not open");
      fs.writeSync(auditFd, payload, 0, payload.length);
      auditSize += payload.length;
    } catch {
      // The descriptor went stale (log rotated, directory recreated, fd exhausted earlier).
      // Re-open once and retry before giving up, so a recoverable blip does not lose the line.
      closeAuditLog();
      openAuditFd(file);
      if (auditFd === null) throw new Error("audit log not open");
      fs.writeSync(auditFd, payload, 0, payload.length);
      auditSize += payload.length;
    }

    writtenCount += 1;
    lastWriteError = null;

    // Once the log is past the soft threshold, say so in the log itself. This never rotates:
    // the hard cap below still owns that decision, and an operator may archive the file first.
    if (!rotateSuggested && auditSize >= Math.floor(auditCapBytes * AUDIT_SUGGEST_ROTATE_RATIO)) {
      rotateSuggested = true;
      try {
        const suggestion = Buffer.from(JSON.stringify({
          type: "audit_rotate_suggested",
          timestamp: Date.now(),
          logSeq: sequence + 1,
          ...(processAgentInstanceId ? { agentInstanceId: processAgentInstanceId } : {}),
          sizeBytes: auditSize,
          capBytes: auditCapBytes,
          keep: AUDIT_ROTATE_KEEP,
          note: "audit.log is past its soft threshold; archive or rotate it. Nothing was rotated.",
        }) + "\n", "utf8");
        if (auditFd !== null) {
          fs.writeSync(auditFd, suggestion, 0, suggestion.length);
          sequence += 1;
          auditSize += suggestion.length;
          writtenCount += 1;
        }
      } catch {
        // A suggestion that cannot be written must not sour the write that carried it.
      }
    }
  } catch (err: unknown) {
    // Never throw: the security decision this line describes has already been taken, and an
    // unwritable log must not turn a clean denial into a crash. The failure is remembered
    // instead, so `/link doctor` can tell the user their receipt is not being kept.
    closeAuditLog();
    const reason = err instanceof Error ? err.message : String(err);
    lastWriteError = `${file || "audit.log"}: ${reason}`;
  }
}

export function getAuditLogStatus(): AuditLogStatus {
  let file: string;
  try {
    file = auditFilePath();
  } catch {
    file = "audit.log";
  }
  let size = auditSize;
  if (auditFd === null) {
    try { size = fs.statSync(file).size; } catch { size = 0; }
  }
  return {
    writable: lastWriteError === null,
    error: lastWriteError,
    modeWarning,
    rotationWarning,
    path: file,
    written: writtenCount,
    size,
    capBytes: auditCapBytes,
  };
}

/**
 * Read the last `limit` records from the ACTIVE file without buffering the whole file.
 *
 * The previous implementation did `readFileSync(file)` — the entire log into one string, then
 * `split("\n")`, then `slice(-limit)` — on the UI paths behind `/link shared` and
 * `/link doctor`: a multi-megabyte synchronous read and split to display fifteen lines.
 *
 * This reads backwards in fixed 64 KiB windows and stops as soon as enough whole records are in
 * hand, so the cost is bounded by the tail it returns, not by the log's total size. The scan is
 * done on bytes: decoding each window to a string separately would corrupt any multi-byte
 * character that straddles a window boundary.
 */
export function readAuditLogs(limit = 100): AuditRecord[] {
  try {
    const file = auditFilePath();
    if (!fs.existsSync(file)) return [];
    const size = fs.statSync(file).size;
    if (size === 0 || limit <= 0) return [];

    const WINDOW = 64 * 1024;
    const MAX_SCAN_BYTES = 8 * 1024 * 1024;
    const fd = fs.openSync(file, "r");
    try {
      const records: AuditRecord[] = [];
      // Bytes after the newest newline found so far: an incomplete line that belongs to the
      // window to the left, which is read next.
      let leftover: Buffer = Buffer.alloc(0);
      let offset = size;
      let scanned = 0;

      while (records.length < limit && offset > 0 && scanned < MAX_SCAN_BYTES) {
        const readLen = Math.min(WINDOW, offset, MAX_SCAN_BYTES - scanned);
        offset -= readLen;
        scanned += readLen;
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, offset);
        const chunk = leftover.length > 0 ? Buffer.concat([buf, leftover]) : buf;

        // Walk the chunk backwards, cutting whole lines at 0x0A.
        const lines: Buffer[] = [];
        let lineEnd = chunk.length;
        for (let i = chunk.length - 1; i >= 0; i--) {
          if (chunk[i] === 0x0a) {
            lines.push(chunk.subarray(i + 1, lineEnd));
            lineEnd = i;
          }
        }
        leftover = chunk.subarray(0, lineEnd);

        for (const raw of lines) {
          if (records.length >= limit) break;
          const text = raw.toString("utf8").trim();
          if (!text) continue;
          try {
            records.unshift(JSON.parse(text) as AuditRecord);
          } catch {}
        }

        if (offset === 0 && leftover.length > 0) {
          // The head of the file has no newline before it: it is a whole line.
          const text = leftover.toString("utf8").trim();
          if (text && records.length < limit) {
            try {
              records.unshift(JSON.parse(text) as AuditRecord);
            } catch {}
          }
          break;
        }
      }
      return records.slice(-limit);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  } catch {
    return [];
  }
}
