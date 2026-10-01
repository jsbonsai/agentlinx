import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The hub's per-pair thread journal. One JSONL line per chat/direct message the hub routes,
 * written by a hub only (a client sees one direction and binds no origin). Append-only, 0600
 * with a 0700 directory, and never a dependency of routing: a write failure is caught, remembered
 * and surfaced by `getThreadJournalStatus()` — the journal reports its own failure, exactly as
 * the audit log does (SECURITY.md §12).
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
}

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

  constructor(file: string) {
    this.file = file;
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
      const fd = fs.openSync(this.file, "a", 0o600);
      try {
        const st = fs.fstatSync(fd);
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
    try {
      fs.writeSync(this.fd!, payload, 0, payload.length);
    } catch {
      // The descriptor went stale (file rotated, directory recreated). Re-open once and retry
      // before giving up, so a recoverable blip does not lose the line.
      this.close();
      if (!this.open()) return false;
      try {
        fs.writeSync(this.fd!, payload, 0, payload.length);
      } catch (err) {
        this.fail(err);
        return false;
      }
    }
    this.writtenCount += 1;
    this.lastError = null;
    return true;
  }

  status(): JournalStatus {
    return { path: this.file, written: this.writtenCount, error: this.lastError };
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