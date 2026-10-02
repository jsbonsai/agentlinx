import * as fs from "node:fs";
import * as path from "node:path";
import { ensurePrivateLogDirectory } from "./identity.js";

/**
 * The hub's per-pair thread journal. One JSONL line per chat/direct message the hub routes,
 * written by a hub only (a client sees one direction and binds no origin). Append-only, 0600
 * with a 0700 directory, and never a dependency of routing: a write failure is caught, remembered
 * and surfaced by `getThreadJournalStatus()` — the journal reports its own failure, exactly as
 * the audit log does (SECURITY.md §12).
 *
 * Writing past `capBytes` rotates the file in place: `x.jsonl` → `x.jsonl.1` → `.2` → `.3`,
 * the oldest dropped. Rotation is a rename of the directory entry, never a follow of a symlink,
 * and the size check runs on the held descriptor, so a path swap cannot defeat the cap. The
 * journal as a whole (`.1`+`.2`+`.3`+active) can therefore SHRINK when it rotates, and a reader
 * that folds it by byte offset must restart from byte 0 (`docs/commands.md`).
 *
 * Unlike `src/audit.ts` this is instance state, not module-global: tests run several hubs in one
 * process with different `customOmpDir`s, and each must have its own file.
 */
export type JournalOutcome = "delivered" | "not-delivered" | "held" | "denied" | "released";

export interface JournalEntry {
  ts: number;
  pair: [string, string];
  id: string;
  from: string;
  fromPrincipal: string | null;
  to: string;
  text: string;
  outcome: JournalOutcome;
  count: number;
  sinceOwner: number;
  /** not-delivered / denied: why. */
  reason?: string;
  /** released (S4): the id the message was held under. */
  heldId?: string;
}

export interface JournalStatus {
  path: string;
  written: number;
  error: string | null;
  /** Bytes in the active file; the rotation cap is a byte count, so the size tells how near it is. */
  size: number;
  /** `status --json` reports the cap next to each journal's size. */
  capBytes: number;
}

/** A multi-megabyte transcript on one file is the tailnet DoS-on-self the review flagged. */
export const JOURNAL_MAX_BYTES = 20 * 1024 * 1024;
/** Rotated files kept: `x.jsonl.1` (newest) through `x.jsonl.3` (oldest, dropped on the next rotation). */
export const JOURNAL_ROTATE_KEEP = 3;

/**
 * Turn a user-supplied room label into a safe journal file name. The label is input (`serve
 * --room`, `/link create <name>`), so `/`, `\` and a leading `..` must not escape `journal/`.
 * Characters outside `[A-Za-z0-9._-]` become `_`, leading dots are stripped, the result is
 * capped at 64, and an empty result falls back to `link`.
 */
export function journalFileName(roomLabel: string): string {
  const safe = (roomLabel || "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 64);
  return `${safe || "link"}.jsonl`;
}

/**
 * Order two names canonically (code-unit order) so a pair is unordered on the wire and in the
 * journal. `*` is an ordinary name and sorts first. Returned as a two-element array, never a
 * joined string: display names may contain spaces and punctuation, so no separator is safe.
 */
export function pairKey(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a];
}

export class ThreadJournal {
  private file: string;
  private fd: number | null = null;
  private writtenCount = 0;
  private lastError: string | null = null;
  /** Bytes of the active file, tracked through the held descriptor so a path swap cannot fool it. */
  private size = 0;
  private capBytes: number;

  constructor(file: string, capBytes: number = JOURNAL_MAX_BYTES) {
    this.file = file;
    this.capBytes = capBytes;
  }

  /**
   * Open lazily on first use: create the 0700 directory, then `open(..., "a", 0o600)`. The mode
   * applies only when the file is CREATED; an existing file keeps whatever it had, so the
   * descriptor is fchmod'd to 0600 if it is wider (same reasoning as the audit log). This is an
   * append log, not a whole-file secret, so `atomicWriteSecureFile` does not apply.
   */
  private open(): boolean {
    if (this.fd !== null) return true;
    try {
      const dir = path.dirname(this.file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Same rule as the audit log: a foreign-owned journal directory is refused, and a
      // journal path that is a symlink is never appended through (L5).
      ensurePrivateLogDirectory(dir, "the journal");
      try {
        if (fs.lstatSync(this.file).isSymbolicLink()) {
          throw new Error(
            `Refusing to append to ${this.file}: it is a symbolic link. Move it aside or delete `
            + "it so the journal is a regular file owned by this user.",
          );
        }
      } catch (err) {
        if ((err as { code?: string })?.code !== "ENOENT") throw err;
      }
      // O_NOFOLLOW closes the lstat-then-open window: a symlink swapped in after the check is
      // refused by the open itself (ELOOP). Absent on Windows, where the uid checks also skip.
      const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
      const fd = fs.openSync(
        this.file,
        fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | noFollow,
        0o600,
      );
      try {
        const st = fs.fstatSync(fd);
        this.size = st.size;
        if ((st.mode & 0o077) !== 0) fs.fchmodSync(fd, 0o600);
      } catch {
        // No fstat/fchmod on this platform or descriptor; the append still works.
      }
      this.fd = fd;
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  /** Never throws. A failure closes the descriptor, is remembered, and returns false. */
  append(entry: JournalEntry): boolean {
    if (!this.open()) return false;
    const line = JSON.stringify(entry) + "\n";
    const payload = Buffer.from(line, "utf8");
    let rotationFailed = false;
    if (this.size + payload.length > this.capBytes) {
      // Rotate on write, before the line lands: `x.jsonl` → `.1` → `.2` → `.3`, `.3` dropped.
      // A rotation throw must not lose the line or leave a closed descriptor behind the write
      // below: reopen the unrotated main and keep appending, with the failure remembered in
      // `status()` until a later rotation succeeds.
      this.close();
      if (this.rotateFiles()) {
        if (!this.open()) return false; // rotated, but the fresh file cannot be opened
      } else if (!this.open()) {
        return false; // rotation failed AND the unrotated file cannot be reopened
      } else {
        rotationFailed = true;
      }
    }
    try {
      fs.writeSync(this.fd!, payload, 0, payload.length);
      this.size += payload.length;
    } catch {
      // The descriptor went stale (file rotated, directory recreated). Re-open once and retry
      // before giving up, so a recoverable blip does not lose the line.
      this.close();
      if (!this.open()) return false;
      try {
        fs.writeSync(this.fd!, payload, 0, payload.length);
        this.size += payload.length;
      } catch (err) {
        this.fail(err);
        return false;
      }
    }
    this.writtenCount += 1;
    if (!rotationFailed) this.lastError = null;
    return true;
  }

  /**
   * Shift the directory entries one slot and drop the oldest. Rename/unlink never follow a
   * symlink, and the size that triggered the rotation came from our own fstat, so a symlink or
   * a swapped path cannot redirect the rotation. Caller closed the descriptor already.
   */
  private rotateFiles(): boolean {
    try {
      try { fs.unlinkSync(`${this.file}.${JOURNAL_ROTATE_KEEP}`); } catch {}
      for (let i = JOURNAL_ROTATE_KEEP - 1; i >= 1; i--) {
        try { fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`); } catch {}
      }
      fs.renameSync(this.file, `${this.file}.1`);
      return true;
    } catch (err) {
      this.fail(err);
      return false;
    }
  }

  status(): JournalStatus {
    return { path: this.file, written: this.writtenCount, error: this.lastError, size: this.size, capBytes: this.capBytes };
  }

  /** Idempotent; safe to call twice. */
  close(): void {
    if (this.fd !== null) {
      try { fs.closeSync(this.fd); } catch {}
      this.fd = null;
    }
  }

  private fail(err: unknown): void {
    this.close();
    this.lastError = `${this.file}: ${err instanceof Error ? err.message : String(err)}`;
  }
}