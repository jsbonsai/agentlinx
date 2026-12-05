/**
 * In-process event bus with a bounded replay ring.
 *
 * The hub already knows the instant something changes (a peer joins, a message is held, a pairing
 * request arrives). Consumers used to ask for a full snapshot on a timer and diff it themselves.
 * The bus turns that around: producers publish once, every subscriber is called once, and a
 * subscriber that connects late (or reconnects after a dropped stream) replays what it missed
 * from the ring by naming the last id it saw.
 *
 * Ids are a per-bus monotonic counter, so "everything after id N" is exact. When a subscriber
 * names an id that has already fallen out of the ring it is told so (`gap: true`) and should
 * refetch a snapshot: silently resuming after a gap is how a dashboard ends up showing a peer that
 * left an hour ago.
 */

export interface BusEvent<T> {
  id: number;
  at: number;
  data: T;
}

export interface Subscription {
  /** True when events between `sinceId` and the oldest retained one were lost. */
  gap: boolean;
  unsubscribe(): void;
}

export const DEFAULT_RING_SIZE = 256;
export const MAX_SUBSCRIBERS = 32;

export class EventBus<T> {
  private readonly ring: BusEvent<T>[] = [];
  private readonly listeners = new Set<(event: BusEvent<T>) => void>();
  private nextId = 1;
  private readonly ringSize: number;

  constructor(ringSize: number = DEFAULT_RING_SIZE) {
    this.ringSize = Number.isInteger(ringSize) && ringSize > 0 ? ringSize : DEFAULT_RING_SIZE;
  }

  /** The id the next event will get minus one: what a fresh snapshot is current as of. */
  get lastId(): number {
    return this.nextId - 1;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  publish(data: T): BusEvent<T> {
    const event: BusEvent<T> = { id: this.nextId++, at: Date.now(), data };
    this.ring.push(event);
    if (this.ring.length > this.ringSize) this.ring.shift();
    // A listener that throws (a closed socket, a bug in a renderer) must not starve the others
    // or reach the producer, which is the hub's own event path.
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {}
    }
    return event;
  }

  /**
   * Call `listener` for every retained event after `sinceId`, then for every new one.
   * Returns null when the bus already has `MAX_SUBSCRIBERS`: a bounded fan-out is part of the
   * contract, so a consumer that leaks streams degrades itself instead of the hub.
   */
  subscribe(listener: (event: BusEvent<T>) => void, sinceId?: number): Subscription | null {
    if (this.listeners.size >= MAX_SUBSCRIBERS) return null;
    let gap = false;
    if (sinceId !== undefined && Number.isInteger(sinceId) && sinceId >= 0) {
      const oldest = this.ring[0]?.id ?? this.nextId;
      gap = sinceId + 1 < oldest;
      for (const event of this.ring) {
        if (event.id > sinceId) {
          try {
            listener(event);
          } catch {}
        }
      }
    }
    this.listeners.add(listener);
    return {
      gap,
      unsubscribe: () => {
        this.listeners.delete(listener);
      },
    };
  }

  /** The newest `count` retained events, oldest first. For a consumer that just arrived. */
  recent(count: number): BusEvent<T>[] {
    return count > 0 ? this.ring.slice(-count) : [];
  }

  close(): void {
    this.listeners.clear();
    this.ring.length = 0;
  }
}
