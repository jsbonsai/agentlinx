// link_ask / link_reply: one structured question and one structured answer, carried as two small
// ordinary messages. No wire change: a 3.5.0 peer sees two readable lines.
//
//   asker  -> peer   ASK <id>: <question> [choices: a | b | c]
//   peer   -> asker  REPLY <id>: <choice>
//
// The asker waits for the matching reply with a timeout. The answerer's `link_reply(id, choice)`
// refuses a choice that is not in the list, with the reason, so a model cannot invent an answer.
// A reply is accepted only from the peer that was asked (name and principal), never by id alone.

import crypto from "node:crypto";
import { appendAuditLog } from "./audit.js";
import { getOption } from "./options.js";

export interface AskOutcome {
  answered: boolean;
  choice?: string;
  reason?: "timeout" | "not-delivered";
  detail?: string;
}

interface Waiter {
  from: string;
  principal: string | undefined;
  choices: string[];
  resolve: (o: AskOutcome) => void;
  timer: NodeJS.Timeout;
}

interface Received {
  from: string;
  principal: string | undefined;
  choices: string[];
  question: string;
  at: number;
}

const ASK_RE = /^ASK ([0-9a-f-]{6,36}): ([\s\S]*?)(?: \[choices: ([\s\S]+)\])?$/i;
const REPLY_RE = /^REPLY ([0-9a-f-]{6,36}): ([\s\S]+)$/i;
const MAX_REMEMBERED = 64;

interface Expired {
  to: string;
  principal: string | undefined;
  choices: string[];
  question: string;
  until: number;
}

export function formatAsk(id: string, question: string, choices: string[]): string {
  return `ASK ${id}: ${question}${choices.length ? ` [choices: ${choices.join(" | ")}]` : ""}`;
}

export class AskBroker {
  private waiters = new Map<string, Waiter>();
  private received = new Map<string, Received>();
  /** Asks that timed out, kept for `askLateAnswerSec` so a late answer still binds to its id. */
  private expired = new Map<string, Expired>();

  /**
   * Look at one inbound message. "reply": it answered a question this seat asked (consumed, not
   * shown). "ask": a question arrived (remembered so link_reply can validate; still shown to the
   * model). "other": nothing to do.
   */
  inbound(from: string, principal: string | undefined, text: string): "reply" | "ask" | "other" | "late" {
    const reply = REPLY_RE.exec(text);
    if (reply) {
      const w = this.waiters.get(reply[1]);
      if (!w) return this.lateReply(reply[1], reply[2].trim(), from, principal) ? "late" : "other";
      if (w.from !== from || (w.principal && principal && w.principal !== principal)) return "other";
      const choice = reply[2].trim();
      if (w.choices.length && !w.choices.some((c) => c.toLowerCase() === choice.toLowerCase())) return "other";
      clearTimeout(w.timer);
      this.waiters.delete(reply[1]);
      w.resolve({ answered: true, choice: w.choices.find((c) => c.toLowerCase() === choice.toLowerCase()) ?? choice });
      return "reply";
    }
    const ask = ASK_RE.exec(text);
    if (ask) {
      const choices = ask[3] ? ask[3].split("|").map((c) => c.trim()).filter(Boolean) : [];
      this.received.set(ask[1], { from, principal, choices, question: ask[2], at: Date.now() });
      while (this.received.size > MAX_REMEMBERED) this.received.delete(this.received.keys().next().value as string);
      return "ask";
    }
    return "other";
  }

  /** The text to show for the last late answer (set when `inbound` returned "late"). */
  public lastLate = "";

  private lateReply(id: string, choice: string, from: string, principal: string | undefined): boolean {
    const e = this.expired.get(id);
    if (!e) return false;
    if (Date.now() > e.until) { this.expired.delete(id); return false; }
    if (e.to !== from || (e.principal && principal && e.principal !== principal)) return false;
    const picked = e.choices.length ? e.choices.find((c) => c.toLowerCase() === choice.toLowerCase()) : choice;
    if (!picked) return false;
    this.expired.delete(id);
    this.lastLate = `[late answer to your ask ${id} "${e.question.slice(0, 120)}", it had timed out] ${from} answered: ${picked}`;
    return true;
  }

  /** Ask: `send` delivers the text (its refusal is reported, not waited out). */
  async ask(
    to: string,
    toPrincipal: string | undefined,
    question: string,
    choices: string[],
    timeoutSec: number,
    send: (text: string) => Promise<{ delivered: boolean; reason?: string }>,
  ): Promise<AskOutcome & { id: string }> {
    const id = crypto.randomUUID().slice(0, 8);
    const sent = await send(formatAsk(id, question, choices));
    if (!sent.delivered) return { id, answered: false, reason: "not-delivered", detail: sent.reason };
    // The ask is a decision a human may have to reconstruct later: an id, who, how long and how
    // many answers were allowed. Never the question text.
    appendAuditLog({ type: "ask_sent", timestamp: Date.now(), askId: id, peer: to, timeoutSec, choices: choices.length });
    return await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        let lateSec = 0;
        try { lateSec = getOption<number>("askLateAnswerSec"); } catch {}
        if (lateSec > 0) {
          this.expired.set(id, { to, principal: toPrincipal, choices, question, until: Date.now() + lateSec * 1000 });
          while (this.expired.size > MAX_REMEMBERED) this.expired.delete(this.expired.keys().next().value as string);
        }
        appendAuditLog({ type: "ask_expired", timestamp: Date.now(), askId: id, peer: to, timeoutSec, choices: choices.length });
        resolve({ id, answered: false, reason: "timeout", detail: `no answer from "${to}" within ${timeoutSec}s` });
      }, timeoutSec * 1000);
      this.waiters.set(id, { from: to, principal: toPrincipal, choices, timer, resolve: (o) => {
        if (o.answered) appendAuditLog({ type: "ask_answered", timestamp: Date.now(), askId: id, peer: to, choice: o.choice });
        resolve({ id, ...o });
      } });
    });
  }

  /** Validate an answer before it is sent. Returns the text to send, or the refusal. */
  prepareReply(id: string, choice: string): { ok: true; to: string; text: string } | { ok: false; error: string } {
    const q = this.received.get(id);
    if (!q) return { ok: false, error: `no question with id "${id.slice(0, 40)}" is waiting for an answer here` };
    const picked = q.choices.length ? q.choices.find((c) => c.toLowerCase() === choice.trim().toLowerCase()) : choice.trim();
    if (!picked) return { ok: false, error: `"${choice.slice(0, 80)}" is not one of the choices: ${q.choices.join(", ")}. Nothing was sent.` };
    return { ok: true, to: q.from, text: `REPLY ${id}: ${picked}` };
  }

  /** The question text for a received id (for the replier's own display). */
  question(id: string): Received | undefined {
    return this.received.get(id);
  }

  stop(): void {
    for (const w of this.waiters.values()) { clearTimeout(w.timer); w.resolve({ answered: false, reason: "timeout", detail: "the link closed" }); }
    this.waiters.clear();
  }
}
