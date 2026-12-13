// Presence and receipts: what the hub remembers about each agent and each message, so a sender
// can ask "what is that seat doing?" and "did it arrive?" without waking anyone or reading a pane.
//
// Everything here is metadata. A presence record never carries message content, and a receipt
// never carries message text: only ids, names, states and short reason codes. The hub binds the
// name, principal and agent instance from the authenticated connection; the wire only supplies
// the fields below, each checked against an allowlist.

export const PRESENCE_STATES = ["working", "idle", "waiting-input", "error"] as const;
export type PresenceState = (typeof PRESENCE_STATES)[number];
export const HARNESSES = ["pi", "omp", "claude-code", "other"] as const;
export type Harness = (typeof HARNESSES)[number];

/** A seat that will not say more than its state: privacy-lane seats set this. */
export type PresenceLevel = "full" | "minimal";

/** What a seat publishes. Every field is optional on the wire; the hub keeps only what validates. */
export interface PresencePublish {
  level?: PresenceLevel;
  state?: PresenceState;
  harness?: Harness;
  harnessVersion?: string | null;
  model?: string | null;
  provider?: string | null;
  contextUsedPct?: number | null;
  lastTurnEndedAt?: number | null;
  lastErrorCode?: string | null;
  /** Only ever set when the seat's own config opts in. First 120 characters of one line. */
  lastDone?: string | null;
}

/** What the hub stores, and what a status query returns (snake_case: it is the JSON a person reads). */
export interface PresenceRecord {
  name: string;
  principal: string;
  agent_instance_id: string;
  level: PresenceLevel;
  state: PresenceState;
  updated_at: number;
  harness?: Harness | null;
  harness_version?: string | null;
  model?: string | null;
  provider?: string | null;
  context_used_pct?: number | null;
  last_turn_ended_at?: number | null;
  last_error_code?: string | null;
  last_done?: string | null;
}

export interface PresenceRow extends PresenceRecord {
  connected: boolean;
  stale: boolean;
}

/** A row for a member that never published: a 3.5.0 peer, or a seat with no hooks. */
export interface UnknownPresenceRow {
  name: string;
  principal: string;
  agent_instance_id: string;
  state: "unknown";
  connected: true;
  stale: true;
  updated_at: null;
  /** What the client said its version is in its hello; null from a client that predates that. */
  client_version: string | null;
  /** Why there is no state: a client too old to publish, or one that has not yet. */
  note: string;
}

export const LAST_DONE_MAX = 120;
const SHORT_TEXT = /^[\x20-\x7e]{1,80}$/;
const ERROR_CODE = /^[A-Za-z0-9_.:-]{1,40}$/;

function shortText(v: unknown): string | null {
  return typeof v === "string" && SHORT_TEXT.test(v) ? v : null;
}

function epochMs(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v < 4e12 ? Math.round(v) : null;
}

/** Strip anything that is not printable, keep one line, cap the length. */
export function sanitizeLastDone(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const line = v.split(/\r?\n/, 1)[0].replace(/[^\x20-\x7e]/g, "").trim();
  return line ? line.slice(0, LAST_DONE_MAX) : null;
}

/**
 * Turn an untrusted publish into the stored record, or null when it carries no valid state.
 * `bound` is what the hub knows from the connection; the wire cannot override it.
 */
export function buildPresenceRecord(
  raw: unknown,
  bound: { name: string; principal: string; agentInstanceId: string },
  now: number,
): PresenceRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (!(PRESENCE_STATES as readonly string[]).includes(p.state as string)) return null;
  const level: PresenceLevel = p.level === "minimal" ? "minimal" : "full";
  const rec: PresenceRecord = {
    name: bound.name,
    principal: bound.principal,
    agent_instance_id: bound.agentInstanceId,
    level,
    state: p.state as PresenceState,
    updated_at: now,
  };
  // A minimal seat sends state and a time, and nothing else, even if it was asked to.
  if (level === "minimal") return rec;
  rec.harness = (HARNESSES as readonly string[]).includes(p.harness as string) ? (p.harness as Harness) : null;
  rec.harness_version = shortText(p.harnessVersion);
  rec.model = shortText(p.model);
  rec.provider = shortText(p.provider);
  rec.context_used_pct =
    typeof p.contextUsedPct === "number" && Number.isFinite(p.contextUsedPct)
      ? Math.max(0, Math.min(100, Math.round(p.contextUsedPct)))
      : null;
  rec.last_turn_ended_at = epochMs(p.lastTurnEndedAt);
  rec.last_error_code = typeof p.lastErrorCode === "string" && ERROR_CODE.test(p.lastErrorCode) ? p.lastErrorCode : null;
  rec.last_done = sanitizeLastDone(p.lastDone);
  return rec;
}

const MAX_RECORDS = 256;
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;
/** A seat may publish about once a second at most; the seat itself coalesces to one per 5 s. */
const MIN_REPUBLISH_MS = 1_000;

export class PresenceStore {
  private readonly records = new Map<string, PresenceRecord>();
  private readonly lastAccepted = new Map<string, number>();

  private readonly staleMs: number;

  // No parameter property: the CLI runs these sources under Node's type stripping, which refuses it.
  constructor(staleMs: number) {
    this.staleMs = staleMs;
  }

  /** Keep a record; false when the publish was invalid or came too fast. */
  publish(record: PresenceRecord | null, now: number): boolean {
    if (!record) return false;
    const key = record.agent_instance_id;
    const last = this.lastAccepted.get(key);
    // A state change always goes through; only a repeat of the same state is rate limited.
    if (last !== undefined && now - last < MIN_REPUBLISH_MS && this.records.get(key)?.state === record.state) {
      return false;
    }
    this.lastAccepted.set(key, now);
    this.records.set(key, record);
    this.prune(now);
    return true;
  }

  forgetInstance(agentInstanceId: string): void {
    this.records.delete(agentInstanceId);
    this.lastAccepted.delete(agentInstanceId);
  }

  private prune(now: number): void {
    for (const [key, rec] of this.records) {
      if (now - rec.updated_at > FORGET_AFTER_MS) this.forgetInstance(key);
    }
    while (this.records.size > MAX_RECORDS) {
      const oldest = this.records.keys().next().value;
      if (oldest === undefined) break;
      this.forgetInstance(oldest);
    }
  }

  /**
   * One row per live member plus any seat that published and has since left. A member with no
   * record is `unknown`, never an error: that is every 3.5.0 peer.
   */
  list(
    members: Array<{ name: string; principal: string; agentInstanceId: string; clientVersion?: string }>,
    now: number,
  ): Array<PresenceRow | UnknownPresenceRow> {
    const rows: Array<PresenceRow | UnknownPresenceRow> = [];
    const seen = new Set<string>();
    for (const m of members) {
      seen.add(m.agentInstanceId);
      const rec = this.records.get(m.agentInstanceId);
      if (!rec) {
        rows.push({
          name: m.name,
          principal: m.principal,
          agent_instance_id: m.agentInstanceId,
          state: "unknown",
          connected: true,
          stale: true,
          updated_at: null,
          client_version: m.clientVersion ?? null,
          note: m.clientVersion
            ? `no presence yet (client ${m.clientVersion})`
            : "no presence (pre-3.5.5 client, or presence is off)",
        });
        continue;
      }
      // The name can change under a seat (a restart that re-registered); the roster is the truth.
      rows.push({ ...rec, name: m.name, connected: true, stale: now - rec.updated_at > this.staleMs, ...(m.clientVersion ? { client_version: m.clientVersion } : {}) });
    }
    for (const [key, rec] of this.records) {
      if (seen.has(key)) continue;
      rows.push({ ...rec, connected: false, stale: now - rec.updated_at > this.staleMs });
    }
    return rows;
  }
}

// ── Receipts ────────────────────────────────────────────────────────────────

export type ReceiptState = "delivered" | "read" | "held" | "expired" | "rejected";

export interface ReceiptEvent {
  state: ReceiptState;
  at: number;
  /** A short code or sentence naming why (held, rejected). Never message text. */
  reason?: string;
  /** What lets a held message go. */
  releases?: string;
}

export interface ReceiptEntry {
  id: string;
  from: string;
  fromPrincipal: string;
  fromInstance: string;
  to: string;
  toPrincipal: string | null;
  toInstance: string | null;
  sentAt: number;
  events: ReceiptEvent[];
}

const MAX_RECEIPTS = 2_000;

export class ReceiptStore {
  private readonly entries = new Map<string, ReceiptEntry>();

  open(entry: Omit<ReceiptEntry, "events">, first: ReceiptEvent): void {
    this.entries.set(entry.id, { ...entry, events: [first] });
    while (this.entries.size > MAX_RECEIPTS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  add(id: string, event: ReceiptEvent): boolean {
    const e = this.entries.get(id);
    if (!e) return false;
    e.events.push(event);
    return true;
  }

  get(id: string): ReceiptEntry | undefined {
    return this.entries.get(id);
  }

  /** The receiver's own report is accepted only from the instance the message was routed to. */
  isAddressee(id: string, principal: string | undefined, instance: string | undefined): boolean {
    const e = this.entries.get(id);
    return !!e && !!principal && !!instance && e.toPrincipal === principal && e.toInstance === instance;
  }
}

/** The last state a message reached, in the order delivered < read; held and rejected stand alone. */
export function receiptSummary(e: ReceiptEntry): ReceiptState {
  const states = new Set(e.events.map((x) => x.state));
  if (states.has("rejected")) return "rejected";
  if (states.has("expired")) return "expired";
  if (states.has("read")) return "read";
  if (states.has("held") && !states.has("delivered")) return "held";
  const last = e.events[e.events.length - 1];
  return last.state;
}

/**
 * What a hub's refusal text means, as a state, a short code and what releases it. The text is the
 * hub's own fixed sentence (never peer content), so matching on it is exact.
 */
export function classifyRefusal(
  text: string,
  ctx?: { pair?: [string, string]; id?: string },
): { state: "held" | "expired" | "rejected"; reason: string; releases?: string } {
  const t = text.toLowerCase();
  // The owner's exact command, with the names bound from the authenticated connection rather
  // than copied out of the refusal sentence. The held id is the sender's own message id: it
  // is the id `agentlinx release` takes.
  const resume: string | undefined = ctx?.pair
    ? `the room owner runs: agentlinx resume "${ctx.pair[0]}" "${ctx.pair[1]}"`
    : undefined;
  const release: string | undefined = ctx?.id
    ? `the room owner releases it: agentlinx release ${ctx.id}; it expires after an hour`
    : undefined;
  if (t === "held for the owner") {
    return { state: "held", reason: "thread-hold", releases: release ?? "the room owner releases it: agentlinx release <id>; it expires after an hour" };
  }
  if (t.includes("thread held for the owner")) {
    return { state: "held", reason: "thread-hold", releases: "the room owner releases the earlier held message of this pair: agentlinx held, then agentlinx release <id>" };
  }
  if (t.includes("thread stopped at 50 messages")) {
    return { state: "held", reason: "thread-stop", releases: resume ?? "the room owner runs: agentlinx resume <name> <name>" };
  }
  if (t.includes("the owner stopped this thread")) {
    return { state: "held", reason: "owner-stop", releases: resume ?? "the room owner runs: agentlinx resume <name> <name>" };
  }
  if (t.includes("held message expired")) return { state: "expired", reason: "hold-expired" };
  if (t.includes("is offline; queued")) return { state: "held", reason: "offline-queued", releases: "the recipient reconnects (the hub keeps it until offlineQueueTtlSec passes, then reports it expired)" };
  if (t.includes("is not here")) return { state: "rejected", reason: "unknown-name" };
  if (t.includes("too long")) return { state: "rejected", reason: "too-long" };
  if (t.includes("thread map is full")) return { state: "rejected", reason: "thread-map-full" };
  return { state: "rejected", reason: text.replace(/^not delivered:\s*/i, "").slice(0, 80) };
}
