// Background rejoin after a hub went away: exponential backoff with jitter, capped, never for a
// security stop. The policy is a plain class so it can be driven with an injected attempt.

export interface ReconnectOptions {
  /** Try once. Resolve true when the link is usable again. */
  attempt: () => Promise<boolean>;
  /** Stop retrying (the process is closing, or a human decision is pending). */
  halted: () => boolean;
  /** The longest wait between attempts, read each time so a config change applies. */
  maxSec: () => number;
  /** For tests: replace the timer and the jitter source. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  random?: () => number;
}

export function backoffMs(attempt: number, maxSec: number, random: () => number = Math.random): number {
  const base = Math.min(maxSec * 1000, 1000 * 2 ** Math.min(attempt, 12));
  return Math.round(base * (0.75 + random() * 0.5));
}

export class Reconnector {
  private running = false;
  private attempts = 0;
  private readonly o: ReconnectOptions;
  constructor(o: ReconnectOptions) { this.o = o; }

  get active(): boolean { return this.running; }
  get tries(): number { return this.attempts; }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempts = 0;
    this.schedule();
  }

  stop(): void { this.running = false; }

  private schedule(): void {
    const set = this.o.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    const t = set(() => { void this.tick(); }, backoffMs(this.attempts, this.o.maxSec(), this.o.random));
    t.unref?.();
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    if (this.o.halted()) { this.running = false; return; }
    this.attempts += 1;
    let ok = false;
    try { ok = await this.o.attempt(); } catch { ok = false; }
    if (ok || this.o.halted()) { this.running = false; return; }
    if (this.running) this.schedule();
  }
}
