// The sender's own record of what it sent and how the message fared.
//
// A hub keeps a `ReceiptStore` in memory for the room it hosts, but a sender often runs on
// another machine, and `agentlinx receipts <id>` must answer there without asking the hub,
// without waking an agent and without a live connection. So the sending node opens one entry per
// message it sends (`accepted`) and appends every hub receipt it sees for that id (`delivered`,
// `read`, `held`, `expired`, `rejected`). The file is metadata only: ids, peer names, states and
// short reason codes. It never carries message text.
//
// The store is a single JSON document written atomically (0600), capped and pruned by age, so a
// long-lived seat cannot grow it without bound.

import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteSecureFile } from "./identity.js";

export const OUTBOX_FILE = "receipts.json";
export const OUTBOX_SCHEMA_VERSION = 1;
const MAX_OUTBOX_ENTRIES = 500;
const FORGET_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The states a sender can be shown. `accepted` is the local send; the rest are hub receipts. */
export const OUTBOX_STATES = ["accepted", "delivered", "read", "held", "expired", "rejected"] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];

export interface OutboxEvent {
  state: OutboxState;
  at: number;
  /** A short code or the hub's own sentence fragment. Never message text. */
  reason?: string;
  /** What lets a held message go, when the hub said. */
  releases?: string;
}

export interface OutboxEntry {
  id: string;
  to: string;
  sentAt: number;
  events: OutboxEvent[];
}

interface OutboxDoc {
  version: number;
  entries: OutboxEntry[];
}

function outboxPath(stateDir: string): string {
  return path.join(stateDir, OUTBOX_FILE);
}

function load(stateDir: string): OutboxDoc {
  try {
    const raw = JSON.parse(fs.readFileSync(outboxPath(stateDir), "utf8")) as Partial<OutboxDoc>;
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.filter((e): e is OutboxEntry => !!e && typeof e.id === "string" && Array.isArray(e.events))
      : [];
    return { version: OUTBOX_SCHEMA_VERSION, entries };
  } catch {
    return { version: OUTBOX_SCHEMA_VERSION, entries: [] };
  }
}

function save(stateDir: string, doc: OutboxDoc, now: number): void {
  doc.entries = doc.entries
    .filter((e) => now - e.sentAt <= FORGET_AFTER_MS)
    .slice(-MAX_OUTBOX_ENTRIES);
  try {
    atomicWriteSecureFile(outboxPath(stateDir), `${JSON.stringify(doc)}\n`);
  } catch {
    // A receipt the sender cannot read back is not a reason to fail a send.
  }
}

/** Remember that this seat put a message on the wire. Idempotent for the same id. */
export function recordOutboxSend(stateDir: string | null | undefined, id: string, to: string, at = Date.now()): void {
  if (!stateDir || !id) return;
  const doc = load(stateDir);
  if (doc.entries.some((e) => e.id === id)) return;
  doc.entries.push({ id, to, sentAt: at, events: [{ state: "accepted", at }] });
  save(stateDir, doc, at);
}

/** Append what the hub said about one of this seat's messages. Unknown ids are ignored. */
export function recordOutboxEvent(stateDir: string | null | undefined, id: string, event: OutboxEvent): boolean {
  if (!stateDir || !id) return false;
  const doc = load(stateDir);
  const entry = doc.entries.find((e) => e.id === id);
  if (!entry) return false;
  const last = entry.events[entry.events.length - 1];
  if (last && last.state === event.state && last.reason === event.reason) return true;
  entry.events.push(event);
  save(stateDir, doc, event.at);
  return true;
}

/** One message's local record, or null. `id` omitted: every entry, newest first. */
export function readOutbox(stateDir: string | null | undefined, id?: string): OutboxEntry[] {
  if (!stateDir) return [];
  const doc = load(stateDir);
  const entries = id ? doc.entries.filter((e) => e.id === id) : [...doc.entries];
  return entries.sort((a, b) => b.sentAt - a.sentAt);
}

/** Does this seat know the id? Used to recognise a late receipt for its own send. */
export function outboxKnows(stateDir: string | null | undefined, id: string): boolean {
  return !!stateDir && !!id && load(stateDir).entries.some((e) => e.id === id);
}

/** The last state a message reached, for display; like `receiptSummary`, never invents one. */
export function outboxSummary(entry: OutboxEntry): OutboxState {
  const states = new Set(entry.events.map((e) => e.state));
  if (states.has("rejected")) return "rejected";
  if (states.has("expired")) return "expired";
  if (states.has("read")) return "read";
  if (states.has("held") && !states.has("delivered")) return "held";
  const last = entry.events[entry.events.length - 1];
  return last ? last.state : "accepted";
}
