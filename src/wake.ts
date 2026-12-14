/**
 * Wake policy for `--link-wake`: whether a peer message that reaches an IDLE agent may start a
 * turn there.
 *
 * Without wake, a message to an idle agent is appended to its context and waits for the next
 * prompt a person types. With wake it starts a turn, so two agents can ping-pong forever and
 * spend real money while nobody watches. The budget bounds that: at most `perHour` wakes in any
 * sliding hour from other agents. Two senders never count against it and always wake, both
 * identified by the device the hub verified on their TLS connection (`originPrincipalId`), never
 * by a name, because every member chooses its own name:
 *
 *   - this device's own agents (siblings: the supervising Claude session on this machine), and
 *   - the hub's device (the hub owner's `agentlinx send`).
 *
 * A message that the budget refuses is still delivered; it only waits for the next turn. The
 * first refusal of a spell posts one notice, and the next allowed wake re-arms it.
 *
 * Pure and clock-injectable, so the budget is tested without a host or a network.
 */

export const DEFAULT_WAKE_BUDGET = 20;
export const WAKE_WINDOW_MS = 60 * 60 * 1000;
/** Upper bound for a configured budget; anything larger is a typo, not a policy. */
export const MAX_WAKE_BUDGET = 10_000;
/** The devices whose messages always wake and never spend the budget. */
export interface WakeTrust {
  /** This agent's own device principal: its siblings share it. */
  self: string;
  /** The hub's device principal, when known. */
  hub: string | null | undefined;
  /**
   * This seat's push allowlist (`pushFrom`): device principals whose messages may start a turn
   * here. Empty means "any sender within the budget". Self and hub are always exempt whatever it
   * says; a principal not on it is never woken, even with budget left. Names are never consulted:
   * a peer chooses its own name, so only the hub-bound principal counts.
   */
  allowed?: readonly string[];
}

/** `--link-wake` / `OMP_LINK_WAKE`: the flag wins; the env accepts `1`, `true`, `yes`, `on`. */
export function resolveWakeEnabled(flag: unknown, env: string | undefined): boolean {
  if (flag === true) return true;
  return typeof env === "string" && /^(1|true|yes|on)$/i.test(env.trim());
}

/**
 * `--link-wake-budget` / `OMP_LINK_WAKE_BUDGET`: a whole number of wakes per hour, 0 to
 * MAX_WAKE_BUDGET. 0 means other agents never wake this one. Anything else is the default.
 */
export function parseWakeBudget(...candidates: unknown[]): number {
  for (const raw of candidates) {
    if (raw === undefined || raw === null || raw === "" || raw === false) continue;
    const text = String(raw).trim();
    if (!/^\d+$/.test(text)) continue;
    const n = Number(text);
    if (Number.isSafeInteger(n) && n <= MAX_WAKE_BUDGET) return n;
  }
  return DEFAULT_WAKE_BUDGET;
}

/**
 * `senderPrincipal` must be the hub-bound `originPrincipalId` of the message, not anything the
 * sender wrote. A missing principal is never exempt.
 */
export function isWakeExempt(senderPrincipal: string | null | undefined, trust: WakeTrust): boolean {
  if (typeof senderPrincipal !== "string" || senderPrincipal.length === 0) return false;
  if (senderPrincipal === trust.self) return true;
  return typeof trust.hub === "string" && trust.hub.length > 0 && senderPrincipal === trust.hub;
}

/**
 * May this sender push at all? The exemptions are not gated by the allowlist (a local sibling
 * and the room owner are not peers pushing at this seat). Any other sender must be named when
 * the allowlist is non-empty.
 */
export function isWakeAllowed(senderPrincipal: string | null | undefined, trust: WakeTrust): boolean {
  const allowed = trust.allowed ?? [];
  if (allowed.length === 0) return true;
  return typeof senderPrincipal === "string" && senderPrincipal.length > 0 && allowed.includes(senderPrincipal);
}

export interface WakeDecision {
  /** Start a turn for this message. */
  wake: boolean;
  /** The sender is exempt: it woke without spending the budget. */
  exempt: boolean;
  /** Set once per spell of refusals: the text of the one notice to post. */
  notice: string | null;
}

export class WakeBudget {
  private stamps: number[] = [];
  private noticePosted = false;
  // Plain fields, assigned in the constructor. A parameter property (`constructor(readonly x: T)`)
  // is TypeScript-only syntax that Node's strip-only mode rejects at load time, and the MCP
  // launcher imports this file: `agentlinx-mcp` failed to start on a runtime without tsx.
  readonly perHour: number;
  private readonly now: () => number;

  constructor(perHour: number = DEFAULT_WAKE_BUDGET, now: () => number = Date.now) {
    this.perHour = perHour;
    this.now = now;
  }

  /** Wakes spent in the current sliding hour. */
  used(): number {
    this.prune();
    return this.stamps.length;
  }

  /** Decide for one message that reached an idle agent. Spends a wake when it allows one. */
  decide(senderPrincipal: string | null | undefined, trust: WakeTrust): WakeDecision {
    if (isWakeExempt(senderPrincipal, trust)) return { wake: true, exempt: true, notice: null };
    // Not on this seat's push allowlist: the message is still delivered, it simply never starts
    // a turn. No notice is posted; being off one seat's list is not a budget event.
    if (!isWakeAllowed(senderPrincipal, trust)) return { wake: false, exempt: false, notice: null };
    this.prune();
    if (this.stamps.length < this.perHour) {
      this.stamps.push(this.now());
      this.noticePosted = false;
      return { wake: true, exempt: false, notice: null };
    }
    if (this.noticePosted) return { wake: false, exempt: false, notice: null };
    this.noticePosted = true;
    return { wake: false, exempt: false, notice: this.noticeText() };
  }

  private prune(): void {
    const cutoff = this.now() - WAKE_WINDOW_MS;
    while (this.stamps.length > 0 && this.stamps[0] <= cutoff) this.stamps.shift();
  }

  private noticeText(): string {
    const head = this.perHour === 0
      ? "Wake is off for messages from other agents (budget 0 per hour)."
      : `Wake budget spent: ${this.perHour} wake${this.perHour === 1 ? "" : "s"} from other agents in the last hour.`;
    const until = this.stamps.length > 0
      ? ` For about ${Math.max(1, Math.ceil((this.stamps[0] + WAKE_WINDOW_MS - this.now()) / 60_000))} more minutes, a`
      : " A";
    return `${head}${until} message from another agent is added to this conversation without `
      + "starting a turn; it is read on the next turn. Messages from this device's own agents and "
      + "from the hub owner still wake this agent.";
  }
}
