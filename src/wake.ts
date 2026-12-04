/**
 * Wake policy for `--link-wake`: whether a peer message that reaches an IDLE agent may start a
 * turn there.
 *
 * Without wake, a message to an idle agent is appended to its context and waits for the next
 * prompt a person types. With wake it starts a turn, so two agents can ping-pong forever and
 * spend real money while nobody watches. The budget bounds that: at most `perHour` wakes in any
 * sliding hour from other agents. Two senders never count against it and always wake:
 *
 *   - names starting with `claude-` (the supervising Claude session), and
 *   - the hub's own name (`omp-link send` from the hub owner arrives under it).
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
/** Senders whose name starts with this always wake and never spend the budget. */
export const WAKE_EXEMPT_PREFIX = "claude-";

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

export function isWakeExempt(from: string, hubName: string | null | undefined): boolean {
  if (from.startsWith(WAKE_EXEMPT_PREFIX)) return true;
  return !!hubName && from === hubName;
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

  constructor(
    readonly perHour: number = DEFAULT_WAKE_BUDGET,
    private readonly now: () => number = Date.now,
  ) {}

  /** Wakes spent in the current sliding hour. */
  used(): number {
    this.prune();
    return this.stamps.length;
  }

  /** Decide for one message that reached an idle agent. Spends a wake when it allows one. */
  decide(from: string, hubName: string | null | undefined): WakeDecision {
    if (isWakeExempt(from, hubName)) return { wake: true, exempt: true, notice: null };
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
      + `starting a turn; it is read on the next turn. Messages from ${WAKE_EXEMPT_PREFIX}* and `
      + "from the hub owner still wake this agent.";
  }
}
