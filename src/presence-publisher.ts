// Publishes one agent's presence to the hub on its own lifecycle events. No model turn is ever
// involved: the harness calls `update` from an event hook, and this sends a small record.
//
// Rate: the first change goes out at once; after that at most one publish per `minIntervalMs`
// (5 s), and a burst of changes inside the window collapses into the last one. A publish that
// failed (no link yet, hub restarting) stays pending and goes out at the next `resend`.

import type { PresencePublish } from "./presence.js";

export const PRESENCE_MIN_INTERVAL_MS = 5_000;

export interface PresencePublisherOptions {
  publish: (p: PresencePublish) => Promise<boolean>;
  /** Fixed facts about this harness: level, harness, harnessVersion, provider. */
  base: PresencePublish;
  minIntervalMs?: number;
  now?: () => number;
}

export class PresencePublisher {
  private current: PresencePublish;
  private dirty = false;
  private lastSentAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly opts: PresencePublisherOptions;

  // No parameter property: the CLI runs these sources under Node's type stripping, which refuses it.
  constructor(opts: PresencePublisherOptions) {
    this.opts = opts;
    this.current = { ...opts.base };
    this.minIntervalMs = opts.minIntervalMs ?? PRESENCE_MIN_INTERVAL_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Merge a change and publish it (now, or at the end of the rate window). */
  update(patch: Partial<PresencePublish>): void {
    this.current = { ...this.current, ...patch };
    this.dirty = true;
    this.schedule();
  }

  /** After the link comes back or the roster changes: send again if the last send did not land. */
  resend(): void {
    if (this.dirty && this.current.state) this.schedule();
  }

  /** Mark the record as unsent (a reconnect: a hub that restarted forgot it) and send. */
  republish(): void {
    if (!this.current.state) return;
    this.dirty = true;
    this.schedule();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.timer || this.inFlight || !this.current.state) return;
    const wait = Math.max(0, this.lastSentAt + this.minIntervalMs - this.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.send();
    }, wait);
    // Never the reason a process stays up.
    (this.timer as { unref?: () => void }).unref?.();
  }

  private async send(): Promise<void> {
    if (!this.dirty || this.inFlight) return;
    this.inFlight = true;
    const snapshot = this.current;
    this.dirty = false;
    this.lastSentAt = this.now();
    let ok = false;
    try {
      ok = await this.opts.publish(snapshot);
    } catch {
      ok = false;
    } finally {
      this.inFlight = false;
    }
    // Not landed (no link yet): stay dirty so `resend` retries. Changed meanwhile: go again.
    if (!ok) this.dirty = true;
    else if (this.current !== snapshot && this.dirty) this.schedule();
  }
}
