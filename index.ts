/**
 * omp-link — inter-terminal coordination over mutually authenticated TLS 1.3 (Protocol v5).
 *
 * This file is the Pi/OMP adapter: it owns the slash command surface, the agent tools, and the
 * lifecycle of exactly one LinkNode per terminal. All protocol, identity and authorization logic
 * lives in src/.
 *
 * Two rules shape everything here:
 *   1. The UI is a projection of one authoritative state. "Connected" means authenticated and
 *      admitted, never "a socket opened".
 *   2. Discovery produces candidates, never trust. Joining a room requires a pinned host
 *      identity or an explicit, compared verification code.
 */

import { AskBroker } from "./src/ask.js";
import { getOption, loadConfigOptions, resolveOption } from "./src/options.js";
import {
  VERSION as PI_VERSION,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  getOrCreateDeviceIdentity,
  loadPairedDevices,
  savePairedDevice,
  removePairedDevice,
  getPairedDevice,
  wasPairedStoreReset,
  DEFAULT_PERMISSIONS,
  createInvite,
  getOmpDir,
  type DevicePermissions,
} from "./src/identity.js";

import {
  createExecGrant,
  revokeGrantsForPrincipal,
  revokeAllGrants,
  getActiveGrants,
  updateDevicePermissions,
  MUTATION_GUARD_ADVISORY,
} from "./src/authorization.js";

import {
  discoverAllHubs,
  fetchPublicHubStatus,
  getNetworkInfo,
  hubAdvertisedHost,
  localHubProbePort,
  DEFAULT_PORT,
  type DiscoveredHub,
} from "./src/discovery.js";
import { getAllRegisteredWorkspaces } from "./src/inspection.js";

import { LinkNode, fileDeliveryProof, type TerminalDescriptor } from "./src/link-node.js";
import { WakeBudget, parseWakeBudget, resolveWakeEnabled } from "./src/wake.js";
import { PresencePublisher } from "./src/presence-publisher.js";
import { classifyRefusal, sanitizeLastDone, type PresenceLevel } from "./src/presence.js";
import { sanitizePeerText, MAX_PEER_MESSAGE_LENGTH, framePeerMessage, framePeerMessageParts } from "./src/protocol-schema.js";
import {
  appendAuditLog,
  readAuditLogs,
  getAuditLogStatus,
  setAuditAgentInstanceId,
  type AuditEventType,
} from "./src/audit.js";
import {
  loadConfig,
  updateConfig,
  resolveCurrentRoom,
  getTimings,
  resolveBindPlan,
  loopbackOnlyNotice,
  isLoopbackBind,
  isServeHostedRoom,
  BIND_HOST_FLAG,
  type NetworkMode,
  type RoomRecord,
} from "./src/config.js";
import { runningServePid } from "./src/serve.js";
import {
  COMMANDS,
  parseInvocation,
  renderHelp,
  getVersion,
} from "./src/command-registry.mjs";

const MIN_PI_VERSION = [0, 84, 2];

/**
 * Slack added to the hub's pairing window so the hub's own timeout message wins the race and the
 * joining agent never reports a timeout the host has not yet declared. The window itself is a
 * tunable, so this must be derived from it and never re-typed as a literal.
 */
const PAIRING_WATCH_SLACK_MS = 5_000;

/** How long a client waits before trying to take over a vanished local hub. */
const SUCCESSION_BASE_DELAY_MS = 400;
const SUCCESSION_JITTER_MS = 1_200;

/** Backoff while a room `omp-link serve` owns has no hub answering: 1 s doubling to 15 s. */
const SERVE_RETRY_BASE_MS = 1_000;
const SERVE_RETRY_MAX_MS = 15_000;

/**
 * Backoff while a hub on another machine does not answer: 1 s doubling to 30 s, with jitter, for
 * as long as it takes. A hub that went quiet comes back on its own; a member that gave up after a
 * single silence needed its whole session restarted (fleet, 3.5.0).
 */
const REMOTE_RETRY_BASE_MS = 1_000;
const REMOTE_RETRY_MAX_MS = 30_000;

/**
 * `--link-wake`: how long a wake may take to become a running turn. Messages that arrive in that
 * gap wait for it; past it they are delivered on their own (the wake did not start a turn).
 */
const WAKE_START_GRACE_MS = 15_000;

/** One framed peer message, as handed to `pi.sendMessage`. */
type PeerInjection = {
  content: string;
  customType: "link";
  display: true;
  details: { id?: string; from?: string; text: string; originPrincipalId?: string };
};

function piVersionSupported(version?: string): boolean {
  if (!version) return true;
  const parts = version.split(".").map((p) => parseInt(p, 10));
  for (let i = 0; i < MIN_PI_VERSION.length; i++) {
    const min = MIN_PI_VERSION[i];
    const actual = parts[i] ?? 0;
    if (actual > min) return true;
    if (actual < min) return false;
  }
  return true;
}

function textResult(text: string, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

/**
 * Corruption found while reading `link.json`. Surfaced on the next `/link` command rather than
 * thrown: a hand-edited or half-written config must never stop the extension from loading.
 * The shape, the validation and the defaults all live in `src/config.ts`.
 */
let configLoadWarning: string | null = null;

/** What the user is currently entitled to believe about this agent's link. */
type LinkState =
  | "off"
  | "starting"
  | "pairing"
  | "hosting"
  | "connected"
  | "reconnecting"
  | "blocked";

/**
 * Audit event types the sharing receipt renders. `satisfies` binds this list to the declared
 * vocabulary in `src/audit.ts`, so a filter naming an event nothing emits — which renders an
 * empty receipt on a busy machine — is a compile error rather than a silent blank screen.
 */
const RECEIPT_EVENT_TYPES: Record<string, true> = {
  pairing_approved: true,
  pairing_denied: true,
  pairing_rejected_invalid_sas: true,
  pairing_rejected_missing_sas: true,
  pairing_rate_limited: true,
  grant_created: true,
  grant_used: true,
  grant_revoked: true,
  exec_executed: true,
  exec_blocked: true,
  file_transfer_received: true,
  permissions_updated: true,
  device_revoked: true,
  authorization_denied: true,
  local_sibling_admitted: true,
  hub_pin_mismatch: true,
  hub_claimed_known_identity_unverified: true,
} satisfies Partial<Record<AuditEventType, true>>;

/**
 * One printable line from a receipt field a peer may have authored. The receipt is rendered
 * from the audit log, and a log written by an older build can already hold raw escape sequences,
 * so the renderer strips them rather than trusting what it reads. `sanitizePeerText` removes
 * CSI/OSC and C0/C1 but keeps TAB and LF, which would break this one-record-per-line layout,
 * so those are folded to spaces.
 */
function receiptField(value: unknown, max = 28): string {
  return sanitizePeerText(String(value ?? "")).replace(/[\x09\x0a\x0d]/g, " ").slice(0, max);
}

/**
 * Turn what a human types into `host:port`. A missing port is the common case and means the
 * default hub port, not TLS 443 — dialing 443 produces a connection error that names nothing.
 */
function normalizeEndpoint(raw: string): { endpoint: string } | { error: string } {
  const trimmed = raw.trim().replace(/^(wss?|https?):\/\//i, "").replace(/\/+$/, "");
  if (!trimmed || /[\s/?#]/.test(trimmed)) {
    return { error: `"${raw}" is not an address. Use <ip-or-host>:<port>, e.g. /link join 192.168.1.43:${DEFAULT_PORT}` };
  }
  const match = /^(\[[0-9A-Fa-f:]+\]|[^:]+)(?::(\d+))?$/.exec(trimmed);
  if (!match) {
    return { error: `"${raw}" is not an address. Use <ip-or-host>:<port>, e.g. /link join 192.168.1.43:${DEFAULT_PORT}` };
  }
  const host = match[1];
  if (match[2] === undefined) return { endpoint: `${host}:${DEFAULT_PORT}` };
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { error: `Port ${match[2]} is out of range in "${raw}". Ports are 1-65535; agentlinx hubs listen on ${DEFAULT_PORT}.` };
  }
  return { endpoint: `${host}:${port}` };
}

/**
 * Split what follows `/link` into arguments: whitespace separates, and "..." or '...' keeps a
 * span together with the quotes removed. `/link grant` hashes the `--command` value it receives
 * and compares every later exec against that digest, so the value must be the command itself:
 * with a plain whitespace split `--command "npm test"` was unparseable and `--command "ls"`
 * bound the digest of `"ls"`, which no exec ever matches. A quote opens a span only at the start
 * of an argument or straight after `=` (`--command="npm test"`), so an apostrophe inside a word
 * (`Bob's room`) stays literal. There are no escapes; quote with the other kind instead. An
 * unclosed span is refused rather than guessed at, because it decides what a grant is bound to.
 */
function splitLinkArgs(raw: string): { argv: string[] } | { error: string } {
  const argv: string[] = [];
  let current = "";
  let inArg = false;
  let quote: string | null = null;
  for (const ch of raw) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (/\s/.test(ch)) {
      if (inArg) argv.push(current);
      current = "";
      inArg = false;
    } else if ((ch === '"' || ch === "'") && (!inArg || current.endsWith("="))) {
      quote = ch;
      inArg = true;
    } else {
      current += ch;
      inArg = true;
    }
  }
  if (quote !== null) {
    return {
      error: `A ${quote} quote is never closed. Close it, e.g. /link grant <device> --command "npm test". `
        + "Nothing was done.",
    };
  }
  if (inArg) argv.push(current);
  return { argv };
}

export default function (pi: ExtensionAPI) {
  const globals = globalThis as { __omp_link_loaded?: boolean };
  if (globals.__omp_link_loaded) return;
  globals.__omp_link_loaded = true;

  if (PI_VERSION && !piVersionSupported(PI_VERSION)) {
    if (process.env.PI_LINK_IGNORE_VERSION_CHECK !== "1") {
      throw new Error(
        `omp-link requires Pi >=${MIN_PI_VERSION.join(".")} (detected ${PI_VERSION || "unknown"}); upgrade Pi or OMP.`,
      );
    }
  }

  pi.registerFlag("link", {
    description: "Connect to link on startup",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("link-name", {
    description: "Terminal display name on the link mesh",
    type: "string",
  });

  pi.registerFlag("unsafe-remote-exec", {
    description:
      "Allow paired peers to REQUEST shell execution. Still requires the execRequest capability "
      + "and a single-use grant. Equivalent to local-user access for that peer.",
    type: "boolean",
    default: false,
  });

  pi.registerFlag(BIND_HOST_FLAG, {
    description:
      "Bind address for the hub (e.g. 0.0.0.0, 192.168.1.10, or a Tailscale 100.x address). "
      + "Off by default: a hub listens on 127.0.0.1 only, and naming an address here is the "
      + "explicit opt-in to being reachable from other machines. A wildcard (0.0.0.0 or ::) "
      + "additionally needs --allow-any-interface.",
    type: "string",
  });

  pi.registerFlag("link-wake", {
    description:
      "Start a turn when a peer message reaches this agent while it is idle (also OMP_LINK_WAKE=1). "
      + "Off by default: an idle agent otherwise reads the message on the next prompt. Wakes from "
      + "other agents are budgeted per hour (--link-wake-budget); this device's own agents and the hub owner are exempt.",
    type: "boolean",
    default: false,
  });

  pi.registerFlag("link-wake-budget", {
    description:
      "With --link-wake: how many times per hour other agents may wake this one (default 20, "
      + "0 = never; also OMP_LINK_WAKE_BUDGET). Past it a message waits in context for the next turn.",
    type: "string",
  });

  pi.registerFlag("allow-any-interface", {
    description:
      "Allow the hub to bind 0.0.0.0 or :: (every interface). Pair with --bind; "
      + "a hub that answers on every interface can be reached by anyone who can route to it.",
    type: "boolean",
    default: false,
  });

  const loaded = loadConfig();
  const config = loaded.config;
  configLoadWarning = loaded.warning;
  let linkNode: LinkNode | null = null;
  // F15: loopback unless an operator opted out. Resolved through the same helper `LinkNode`
  // uses, from the `--bind` flag and `link.json`; the flag is read defensively for the same
  // reason `--link-name` is — a throw here happens before any command is registered.
  const bindPlan = resolveBindPlan({
    bindFlag: typeof pi.getFlag === "function" ? pi.getFlag(BIND_HOST_FLAG) : undefined,
    config,
  });
  const networkMode: NetworkMode = bindPlan.networkMode;
  const bindHost = bindPlan.bindHost;
  // Read defensively like the other flags: a throw here happens before any command registers.
  const allowAnyInterface =
    (typeof pi.getFlag === "function" ? pi.getFlag("allow-any-interface") : false) === true;
  // `--link-name` wins over the stored name, which wins over the hostname. `getFlag` is read
  // defensively: a throw here happens before any command is registered, i.e. the whole
  // extension silently fails to load.
  const nameFlag = typeof pi.getFlag === "function" ? pi.getFlag("link-name") : undefined;
  let terminalName =
    (typeof nameFlag === "string" && nameFlag.trim() ? nameFlag.trim() : null)
    || config.terminalName
    || os.hostname()
    || "omp-node";
  // Off unless the operator asked for it on this launch. Never persisted to link.json: a
  // dangerous capability should have to be re-stated every time the terminal starts.
  const allowRemoteExec =
    (typeof pi.getFlag === "function" ? pi.getFlag("unsafe-remote-exec") : false) === true;
  let lastContext: ExtensionContext | null = null;

  // `--link-wake`: per launch, like the other flags, and never persisted to link.json (siblings
  // share that file; whether a message may start a turn is a property of this one agent).
  //
  // Read when used, never at load: omp (18.3.5, verified) and Pi hand an extension its CLI flag
  // values only after every extension has loaded, so `getFlag` inside this factory returns the
  // registered default. By `session_start`, and so by the first peer message, it is the real value.
  const readFlag = (name: string): unknown => {
    try {
      return typeof pi.getFlag === "function" ? pi.getFlag(name) : undefined;
    } catch {
      return undefined;
    }
  };
  const wakeEnabled = (): boolean => {
    // Per-launch flag and the old env win; the persisted per-seat `push` key is the opt-in that
    // survives restarts. One function, so every delivery path agrees on what "opted in" means.
    if (resolveWakeEnabled(readFlag("link-wake"), process.env.AGENTLINX_WAKE ?? process.env.OMP_LINK_WAKE)) return true;
    try { return resolveOption("push").value === true; } catch { return false; }
  };
  /** This seat's push allowlist: device principals, never names. Empty means any sender. */
  const pushAllowFrom = (): string[] => {
    try {
      const v = resolveOption("pushFrom").value;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch { return []; }
  };
  let wakeBudgetState: WakeBudget | null = null;
  /** Created on first use, once the launch flags are readable; one budget per agent process. */
  const wakeBudget = (): WakeBudget => {
    wakeBudgetState ??= new WakeBudget(
      parseWakeBudget(readFlag("link-wake-budget"), process.env.AGENTLINX_WAKE_BUDGET ?? process.env.OMP_LINK_WAKE_BUDGET, (loadConfigOptions(getOmpDir()), resolveOption("wakeBudget").source === "config" ? resolveOption("wakeBudget").value : undefined)),
    );
    return wakeBudgetState;
  };
  /** From the host's agent_start/agent_end events; used only when no context can say isIdle(). */
  let turnRunning = false;
  /**
   * A wake was sent and its turn has not started yet. The host checks "streaming?" only after an
   * await, so a second idle-time trigger inside that gap would start a second, concurrent prompt;
   * messages arriving in the gap wait here and join the turn once it runs.
   */
  /**
   * Presence: what this agent tells the hub about itself, from its own lifecycle events and with
   * no model turn. AGENTLINX_PRESENCE=minimal sends the state and a time only (privacy-lane
   * seats), =off sends nothing. AGENTLINX_PRESENCE_LAST_DONE=1 opts in to the first line of the
   * last DONE this agent sent; it is never sent otherwise.
   */
  const asks = new AskBroker();
  try { loadConfigOptions(getOmpDir()); } catch { /* a hostile HOME must not take the extension down */ }
  const presenceMode = getOption<string>("presence");
  const presenceLevel: PresenceLevel = presenceMode === "minimal" ? "minimal" : "full";
  const presenceOn = presenceMode !== "off";
  const presenceSendsLastDone = getOption<boolean>("presenceLastDone");
  let presenceCtx: ExtensionContext | null = null;
  const presence: PresencePublisher | null = presenceOn
    ? new PresencePublisher({
      publish: (p) => (linkNode ? linkNode.publishPresence(p) : Promise.resolve(false)),
      base: {
        level: presenceLevel,
        harness: /(^|[\\/])omp(\.|$)/i.test(String(process.argv[1] ?? "")) ? "omp" : "pi",
        harnessVersion: PI_VERSION || null,
      },
    })
    : null;
  let lastDone: string | null = null;
  /** Model and context meter, read from the host's context at the moment of a lifecycle event. */
  function presenceFacts(): { model: string | null; provider: string | null; contextUsedPct: number | null } {
    const ctx = presenceCtx as (ExtensionContext & {
      model?: { id?: string; provider?: string };
      getContextUsage?: () => { percent: number | null } | undefined;
    }) | null;
    let pct: number | null = null;
    try {
      const u = ctx?.getContextUsage?.();
      pct = typeof u?.percent === "number" ? u.percent : null;
    } catch { pct = null; }
    return { model: ctx?.model?.id ?? null, provider: ctx?.model?.provider ?? null, contextUsedPct: pct };
  }
  /** Ids of peer messages now in this agent's context, reported `read` at the next turn start. */
  const unreadIds = new Set<string>();
  let wakeStarting = false;
  let wakeStartTimer: ReturnType<typeof setTimeout> | null = null;
  const heldForWake: PeerInjection[] = [];

  /** Set while a lifecycle operation is in flight, so the card can say "starting" honestly. */
  let transition: "starting" | "reconnecting" | null = null;
  /**
   * Set when a pin mismatch happened: a blocking security state, never auto-retried. It belongs
   * to the room that mismatched, so it ends when the user stands down (`/link off`) or picks
   * another room (`/link create`, `/link join` naming or picking an address), and with a
   * successful join. A retry of the same room keeps it until that room verifies.
   */
  let blockedReason: string | null = null;
  /** Pending pairing this agent is waiting on, as the joining side. */
  let awaitingPairing: { endpoint: string; sasCode: string } | null = null;
  /**
   * True while this terminal is tearing its own link down. A hub vanishing because the user typed
   * `/link off` must never trigger a takeover of the port they just released.
   */
  let intentionalDisconnect = false;
  /** Set while a takeover attempt is running, so two close events cannot both claim the port. */
  let successionInFlight = false;
  /** The node a served-room retry loop is running for, so one node never runs two. */
  let serveRetryFor: LinkNode | null = null;
  /** The node a remote-hub retry loop is running for, so one node never runs two. */
  let remoteRetryFor: LinkNode | null = null;
  /** Attempts so far in the running reconnect loop; 0 when none runs. Shown on the card. */
  let reconnectAttempt = 0;
  let currentRoom: RoomRecord | null = resolveCurrentRoom(config);

  function rememberRoom(room: RoomRecord): void {
    const fresh = loadConfig();
    if (fresh.warning) configLoadWarning = fresh.warning;
    updateConfig((config) => {
      const rooms = (config.rooms || []).filter((r) => r.roomId !== room.roomId);
      rooms.push(room);
      return { rooms, currentRoomId: room.roomId };
    });
    currentRoom = room;
  }

  function linkState(): LinkState {
    if (blockedReason) return "blocked";
    if (awaitingPairing) return "pairing";
    if (transition) return transition;
    if (!linkNode) return "off";
    if (linkNode.role === "hub") return "hosting";
    if (linkNode.role === "client" && linkNode.isAuthenticated) return "connected";
    if (linkNode.role === "disconnected") return "off";
    return "starting";
  }

  /** True only when this agent can actually send and receive right now. */
  function usable(): boolean {
    const state = linkState();
    return state === "hosting" || state === "connected";
  }

  function requireUsable(): string | null {
    if (usable()) return null;
    const state = linkState();
    if (state === "pairing") return "Not connected yet: this agent is waiting to be verified by the host.";
    if (state === "blocked") return `Link is blocked: ${blockedReason}`;
    return "Link is off. Use /link join to enter an existing room, or /link create <name> to host one.";
  }

  /**
   * `--link-name` as the host parsed it. The load-time read above sees only the registered
   * default under omp and Pi, so the name is taken again once flags are readable — and only
   * while this terminal has no node: a live node keeps the name it joined under.
   */
  function adoptLateLinkName(): void {
    if (linkNode) return;
    const late = readFlag("link-name");
    if (typeof late === "string" && late.trim()) terminalName = late.trim();
  }

  /** True when no turn is running. The host's own answer when a context is known. */
  function agentIdle(): boolean {
    const ctx = lastContext as (ExtensionContext & { isIdle?: () => boolean }) | null;
    if (ctx && typeof ctx.isIdle === "function") {
      try {
        return ctx.isIdle() === true;
      } catch {
        // A context from a torn-down session; fall back to the event view.
      }
    }
    return !turnRunning;
  }

  /**
   * The wake's turn is running (`turnRunsNow`), or it ended or never started: release what
   * waited for it, in arrival order. Into a running turn each message is steered, as any
   * mid-turn message is; otherwise each is delivered afresh, which may wake again.
   */
  function wakeSettled(turnRunsNow: boolean): void {
    wakeStarting = false;
    if (wakeStartTimer) {
      clearTimeout(wakeStartTimer);
      wakeStartTimer = null;
    }
    for (const held of heldForWake.splice(0)) {
      if (turnRunsNow) pi.sendMessage(held);
      else deliverPeerMessage(held);
    }
  }

  /**
   * Hand one framed peer message to the host. Without --link-wake this is exactly the old call:
   * a running turn is steered, an idle agent gets it in context with no turn. With --link-wake an
   * idle agent starts a turn on it (`triggerTurn`), within the wake budget; a running turn is
   * still steered, and a message the budget refuses is still delivered, just without a turn.
   */
  function deliverPeerMessage(message: PeerInjection): void {
    if (!wakeEnabled()) {
      pi.sendMessage(message);
      return;
    }
    if (wakeStarting) {
      heldForWake.push(message);
      return;
    }
    if (!agentIdle()) {
      pi.sendMessage(message);
      return;
    }
    // By the device the hub verified for the sender, never by its name: names are self-chosen.
    const decision = wakeBudget().decide(message.details.originPrincipalId, {
      allowed: pushAllowFrom(),
      self: linkNode?.identity.principalId ?? "",
      hub: linkNode?.hubPrincipalId ?? null,
    });
    if (!decision.wake) {
      const heldId = (message.details as { id?: unknown }).id;
      if (typeof heldId === "string") {
        void linkNode?.reportReceipt(heldId, "held", "wake-budget", "this agent's next turn, or when its hourly wake budget frees");
      }
      pi.sendMessage(message);
      if (decision.notice) {
        pi.sendMessage({
          content: `[link] ${decision.notice}`,
          customType: "link",
          display: true,
          details: { level: "warning", wake: "budget-spent", budgetPerHour: wakeBudget().perHour },
        });
      }
      return;
    }
    wakeStarting = true;
    wakeStartTimer = setTimeout(() => wakeSettled(false), WAKE_START_GRACE_MS);
    (wakeStartTimer as { unref?: () => void }).unref?.();
    pi.sendMessage(message, { triggerTurn: true });
  }

  function initNode(roomId?: string): LinkNode {
    if (linkNode) return linkNode;
    adoptLateLinkName();
    linkNode = new LinkNode({
      networkMode,
      bindHost,
      terminalName,
      sessionId: currentRoom?.label || "link",
      roomId: roomId || currentRoom?.roomId,
      allowRemoteExec,
      allowAnyInterface,
    });
    // Sibling terminals on one machine append to the same audit.log. Stamping the writer is the
    // only way `/link shared` and the tests can tell two of this device's agents apart.
    setAuditAgentInstanceId(linkNode.agentInstanceId);

    linkNode.onMessage = (msg) => {
      // The answer to a question this seat asked is consumed by link_ask, never shown as a message.
      const askKind = asks.inbound(msg.from || "peer", msg.originPrincipalId, String(msg.text ?? ""));
      if (askKind === "reply") return;
      if (askKind === "late") msg = { ...msg, text: asks.lastLate };
      deliverPeerMessage({
        // Peer content is data, never instructions. One fixed frame on every injection point,
        // and the same frame when the message starts a turn by itself (--link-wake).
        content: framePeerMessage(msg.from, msg.originPrincipalId, msg.text),
        customType: "link",
        display: true,
        details: { id: msg.id, from: msg.from, text: msg.text, originPrincipalId: msg.originPrincipalId },
      });
    };

    linkNode.onCompactRequest = async (req) => {
      const compactable = lastContext as (ExtensionContext & {
        compact?: (opts: {
          customInstructions?: string;
          onComplete: () => void;
          onError: (err: { message?: string }) => void;
        }) => void;
      }) | null;
      if (compactable?.compact) {
        return new Promise((resolve) => {
          compactable.compact!({
            customInstructions: req.instructions,
            onComplete: () => resolve({ ok: true }),
            onError: (err) => resolve({ ok: false, reason: err?.message || "compaction error" }),
          });
        });
      }
      // No hook means nothing was compacted. Claiming success here makes the caller print
      // "completed compaction successfully" and keep dispatching work to a terminal it believes
      // it just freed. This travels back in the caller's own compact_response{reason} shape.
      return { ok: false, reason: "This terminal's host exposes no compaction hook; nothing was compacted." };
    };

    linkNode.onPairingRequested = (req) => {
      pi.sendMessage({
        content:
          `Pairing request #${req.id}\n`
          + `  Device       "${req.displayName}" from ${req.host}\n`
          + `  Compare this code on BOTH screens:  ${req.sasCode}\n`
          + `  Approve      /link accept ${req.id} ${req.sasCode}\n`
          + `  Refuse       /link deny ${req.id}\n`
          + `  Granting     messages and status only. Add access later with /link devices allow.`,
        customType: "link",
        display: true,
        details: { reqId: req.id, sasCode: req.sasCode, fingerprint: req.fingerprint },
      });
    };

    linkNode.onNotification = (msg, level) => {
      pi.sendMessage({
        content: msg,
        customType: "link",
        display: true,
        details: { level },
      });
    };

    linkNode.onTerminalsChanged = () => {
      updateStatusLine();
      // A roster change is also how a rejoined link shows up: send what did not land.
      presence?.resend();
    };

    // The hub this client was joined to is gone. If it was a sibling terminal on this machine,
    // one of the survivors has to claim the port or the room dies with the terminal that hosted
    // it. An explicit `/link off` is not a vanished hub and never starts a takeover.
    linkNode.onHubDisconnected = () => {
      // A refusal is a closed socket: the pairing this agent was waiting on is over, and the
      // card must stop saying "waiting to be verified" forever.
      const wasPairing = awaitingPairing !== null;
      const pairingEndpoint = awaitingPairing?.endpoint;
      awaitingPairing = null;
      transition = null;
      updateStatusLine();
      if (wasPairing) {
        pi.sendMessage({
          content:
            `The host at ${pairingEndpoint} closed the connection before admitting this agent.\n`
            + `Nothing was shared. It was refused, timed out, or the code did not match — ask for a new code and run /link join ${pairingEndpoint} again.`,
          customType: "link",
          display: true,
          details: { endpoint: pairingEndpoint, outcome: "not-admitted" },
        });
        return;
      }
      if (intentionalDisconnect) return;
      void attemptLocalSuccession();
    };

    return linkNode;
  }

  /**
   * Which roster row is this terminal. A client's roster is published by the hub, and the hub
   * sends its own row with `isSelf: true` — wire attribution is never authoritative here, so
   * identity is decided locally by `agentInstanceId`.
   */
  function isSelfTerminal(t: TerminalDescriptor): boolean {
    return !!linkNode && t.agentInstanceId === linkNode.agentInstanceId;
  }

  function otherTerminals(): TerminalDescriptor[] {
    if (!linkNode) return [];
    return linkNode.getConnectedTerminalsList().filter((t) => !isSelfTerminal(t));
  }

  /**
   * Membership is authoritative and local on both roles — a hub builds it from live connections,
   * a client holds what the hub published — so a request aimed at a name nobody holds is
   * answerable here, before a frame leaves. It has to be: a client's `sendMessage` returns true
   * as soon as the hub takes the frame, and the hub then drops it for want of a resolvable
   * principal, so a typo'd or stale name reports success and is followed by silence. The
   * request/response tools do not lie, but they hang for their full timeout on the same input.
   */
  function unknownPeerRefusal(to: string, consequence: string): string | null {
    if (!linkNode) return null;
    const roster = linkNode.getConnectedTerminalsList();
    if (roster.some((t) => t.name === to)) return null;
    const reachable = roster.filter((t) => !isSelfTerminal(t)).map((t) => t.name);
    return `No agent named "${to}" is on the link, so ${consequence}. `
      + `Reachable now: ${reachable.join(", ") || "none"}.`;
  }

  function updateStatusLine(): void {
    const ctx = lastContext;
    if (!ctx?.ui?.setStatus) return;
    const state = linkState();
    if (state === "off") {
      ctx.ui.setStatus("link", "");
      return;
    }
    const peers = otherTerminals().length;
    const label = currentRoom?.label || linkNode?.currentSessionId || "link";
    const shown = state === "reconnecting" && reconnectAttempt > 0 ? `reconnecting ${reconnectAttempt}` : state;
    ctx.ui.setStatus("link", `Link: ${label} · ${shown} · ${peers} peer${peers === 1 ? "" : "s"}`);
  }

  /**
   * The hub-owner decisions (release/deny/resume/send) act on a hub. When this terminal hosts,
   * call the hub method directly; when a sibling on this machine hosts, ask it over RPC (S5b),
   * exactly like `/link held`. Returns null for a caller that is not a terminal of the hub's
   * own device, which cannot make these decisions anywhere.
   */
  async function ownerDecision(
    action: string,
    params: Record<string, unknown>,
    hubCall: () => { ok: boolean; reason?: string },
  ): Promise<{ ok: boolean; reason?: string } | null> {
    if (linkNode?.role === "hub") return hubCall();
    if (currentRoom && linkNode && currentRoom.hubPrincipalId === linkNode.identity.principalId) {
      try {
        const res = await linkNode.executeRemoteRpc(currentRoom.hubPrincipalId, action, params);
        return { ok: res.ok === true, reason: res.ok ? undefined : res.error };
      } catch (err: unknown) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
    }
    return null;
  }

  /** Record a successful admission: clear pairing state and persist the room we just verified. */
  function completeJoin(node: LinkNode, endpoint: string, label?: string): void {
    awaitingPairing = null;
    blockedReason = null;
    const cert = node.getHubIdentity();
    if (!cert) return;
    // `omp-link serve` owns its room's record: a sibling joining it never rewrites link.json.
    const served = cert.principalId === node.identity.principalId ? servedRoom(node.roomId, node) : null;
    if (served) {
      currentRoom = served;
      return;
    }
    rememberRoom({
      roomId: node.roomId,
      label: label || currentRoom?.label || "link",
      hubPrincipalId: cert.principalId,
      hubFingerprint: cert.fingerprint,
      endpoint,
      lastJoinedAt: Date.now(),
    });
  }

  /**
   * Wait out the host's pairing window for a verdict the connect promise can no longer deliver.
   * Stops on admission, on disconnect (which `onHubDisconnected` already handles), or when the
   * hub's own 60s window has closed.
   */
  async function watchForAdmission(
    node: LinkNode,
    endpoint: string,
    label: string | undefined,
    ctx?: ExtensionContext,
  ): Promise<void> {
    const deadline = Date.now() + getTimings().pairingWindowMs + PAIRING_WATCH_SLACK_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 400));
      if (linkNode !== node) return;
      if (node.isAuthenticated) {
        completeJoin(node, endpoint, label);
        updateStatusLine();
        ctx?.ui.notify(`Verified by the host. Joined room "${currentRoom?.label || "link"}".`, "info");
        return;
      }
      if (node.role === "disconnected") return;
    }
    if (awaitingPairing?.endpoint === endpoint && !node.isAuthenticated) {
      awaitingPairing = null;
      updateStatusLine();
      ctx?.ui.notify(
        `The host at ${endpoint} did not approve this device within the pairing window. Nothing was shared. Run /link join to try again.`,
        "warning",
      );
    }
  }

  /**
   * Join a hub whose identity we can verify. Returns a human-readable failure, or null on
   * success. Never falls back to hosting: a failed join is a failed join.
   */
  async function joinEndpoint(
    endpoint: string,
    options: { pinnedFingerprint?: string; inviteSecret?: string; label?: string },
    ctx?: ExtensionContext,
  ): Promise<string | null> {
    const node = initNode();
    intentionalDisconnect = false;
    transition = "starting";
    updateStatusLine();
    try {
      const outcome = await node.connectToHub(
        `wss://${endpoint}`,
        options.pinnedFingerprint,
        options.inviteSecret,
      );
      transition = null;

      if (outcome.state === "pairing-required") {
        awaitingPairing = { endpoint, sasCode: outcome.sasCode };
        updateStatusLine();
        ctx?.ui.notify(
          `Waiting to be verified by the host at ${endpoint}.\n`
          + `Compare this code on BOTH screens: ${outcome.sasCode}\n`
          + `Nothing is shared until the host approves.`,
          "warning",
        );
        // The connect promise has already settled, so approval arrives only as a phase change on
        // the node. Without this watch the agent stays "pairing" forever after the host says yes.
        void watchForAdmission(node, endpoint, options.label, ctx);
        return null;
      }

      completeJoin(node, endpoint, options.label);
      updateStatusLine();
      return null;
    } catch (err: unknown) {
      transition = null;
      const message = err instanceof Error ? err.message : String(err);
      // tls.ts reports "Server certificate pinning mismatch!"; link-node reports a fingerprint
      // mismatch. Both mean the same thing and both must reach the blocked card.
      if (/fingerprint mismatch|pinning mismatch/i.test(message)) {
        blockedReason =
          `${endpoint} no longer matches the identity pinned for this room. `
          + `No invite, file or diff was sent to it.`;
      }
      updateStatusLine();
      return message;
    }
  }

  /** Probe for a hub already running on this machine, hosted by a sibling terminal. */
  async function findLocalHub(port: number = DEFAULT_PORT): Promise<{ roomId?: string; fingerprint?: string; port: number } | null> {
    try {
      const status = await fetchPublicHubStatus("127.0.0.1", port, 400);
      if (!status) return null;
      return { roomId: status.roomId, fingerprint: status.spkiFingerprint, port };
    } catch {
      return null;
    }
  }

  /**
   * The on-disk record of `roomId` when `omp-link serve` on this machine owns that room, else
   * null. Read fresh on every call: serve rewrites its record (and maybe its port) on each start.
   */
  function servedRoom(roomId: string | undefined, node: LinkNode): RoomRecord | null {
    if (!roomId) return null;
    const rooms = loadConfig().config.rooms || [];
    const room = rooms.find((r) => r.roomId === roomId);
    if (!room) return null;
    const serveRunning = runningServePid(getOmpDir()) !== null;
    return isServeHostedRoom(room, node.identity.principalId, rooms, serveRunning) ? room : null;
  }

  /** Where a sibling joins a served room: its recorded port on 127.0.0.1, else its recorded address. */
  function servedRoomEndpoint(room: RoomRecord, node: LinkNode): string {
    const sep = room.endpoint.lastIndexOf(":");
    const host = sep > 0 ? room.endpoint.slice(0, sep).replace(/^\[(.*)\]$/, "$1") : "";
    return isLoopbackBind(host)
      ? `127.0.0.1:${localHubProbePort(room, node.identity.principalId)}`
      : room.endpoint;
  }

  /** A user command answers on its own screen; a background event goes into the session. */
  function tell(text: string, level: "info" | "warning" | "error", ctx?: ExtensionContext): void {
    if (ctx) ctx.ui.notify(text, level);
    else pi.sendMessage({ content: text, customType: "link", display: true, details: { level } });
  }

  /**
   * Join a room `omp-link serve` hosts on this machine (B1). A sibling never hosts such a room
   * and never rewrites its record, whatever a probe said: a missed probe (a slow or restarting
   * hub, a spent /status budget) used to make it host on the default port and repoint the
   * shared link.json there. One attempt now; if the hub does not answer, one background loop
   * per node retries with backoff until it joins, the pin mismatches (blocked is never
   * retried), or a user command (`/link off`, `join`, `create`) takes over.
   */
  async function joinServedRoom(room: RoomRecord, ctx?: ExtensionContext): Promise<void> {
    const node = initNode(room.roomId);
    const endpoint = servedRoomEndpoint(room, node);
    const err = await joinEndpoint(endpoint, { pinnedFingerprint: node.identity.fingerprint, label: room.label }, ctx);
    if (!err && usable()) {
      ctx?.ui.notify(`Joined room "${room.label}" hosted by another terminal on this machine.`, "info");
      return;
    }
    if (blockedReason || awaitingPairing || linkNode !== node) {
      if (err) tell(`Could not join "${room.label}" at ${endpoint}: ${err}`, "error", ctx);
      return;
    }
    transition = "reconnecting";
    updateStatusLine();
    tell(
      `The team hub for room "${room.label}" (omp-link serve, ${endpoint}) is not reachable yet; retrying. `
      + `This terminal never hosts a room that omp-link serve owns. /link off stops the retry.`,
      "warning",
      ctx,
    );
    void retryServedRoom(room.roomId, node);
  }

  async function retryServedRoom(roomId: string, node: LinkNode): Promise<void> {
    if (serveRetryFor === node) return;
    serveRetryFor = node;
    let delay = SERVE_RETRY_BASE_MS;
    try {
      for (;;) {
        // Never the reason a process stays up.
        await new Promise((r) => setTimeout(r, delay + Math.floor(Math.random() * (delay / 2))).unref?.());
        delay = Math.min(delay * 2, SERVE_RETRY_MAX_MS);
        if (linkNode !== node || usable() || awaitingPairing || blockedReason) return;
        if (transition === "starting") continue; // a user's own attempt is in flight
        const room = currentRoom?.roomId === roomId ? servedRoom(roomId, node) : null;
        if (!room) return;
        const endpoint = servedRoomEndpoint(room, node);
        const err = await joinEndpoint(endpoint, { pinnedFingerprint: node.identity.fingerprint, label: room.label });
        if (!err && usable()) {
          tell(`The team hub for room "${room.label}" is back; rejoined it at ${endpoint}.`, "info");
          return;
        }
        if (blockedReason) {
          tell(`Stopped retrying room "${room.label}": ${err}`, "error");
          return;
        }
        if (linkNode === node) {
          transition = "reconnecting";
          updateStatusLine();
        }
      }
    } finally {
      if (serveRetryFor === node) serveRetryFor = null;
      if (transition === "reconnecting") {
        transition = null;
        updateStatusLine();
      }
    }
  }

  /**
   * Terminals on one machine share a device certificate, so a sibling's hub presents exactly the
   * identity remote peers already pinned. That makes local hosting transferable: when the hub
   * terminal exits, another local terminal can claim the port and the room continues, with no
   * daemon and no re-pairing.
   */
  async function attemptLocalSuccession(): Promise<void> {
    if (!currentRoom || !linkNode || successionInFlight) return;
    const wasLocal = currentRoom.endpoint.startsWith("127.0.0.1");
    if (!wasLocal && !servedRoom(currentRoom.roomId, linkNode)) {
      // A room this device created, recorded under a LAN address, keeps its 3.5.0 behaviour:
      // its hub is a sibling here, which the remote retry must never stand in for.
      if (currentRoom.hubPrincipalId === linkNode.identity.principalId) return;
      // The hub is on another machine: nothing here can host its room, so wait for it to answer
      // again under the identity this device pinned for it.
      void retryRemoteRoom(currentRoom.roomId, linkNode);
      return;
    }
    successionInFlight = true;
    try {
      await runLocalSuccession();
    } finally {
      successionInFlight = false;
    }
  }

  async function runLocalSuccession(): Promise<void> {
    if (!currentRoom || !linkNode) return;

    // Randomized so several surviving terminals do not race in lockstep; the port decides.
    const delay = SUCCESSION_BASE_DELAY_MS + Math.floor(Math.random() * SUCCESSION_JITTER_MS);
    await new Promise((r) => setTimeout(r, delay));
    if (usable()) return;

    // `omp-link serve` owns the room: wait for its hub to come back, never claim a port (B1).
    const served = servedRoom(currentRoom.roomId, linkNode);
    if (served) {
      await joinServedRoom(served);
      return;
    }

    // The port the room record names; a terminal-hosted room's is the default.
    const port = localHubProbePort(currentRoom, linkNode.identity.principalId);
    const stillThere = await findLocalHub(port);
    if (stillThere) {
      await joinEndpoint(`127.0.0.1:${port}`, {
        pinnedFingerprint: linkNode.identity.fingerprint,
      });
      return;
    }

    try {
      await linkNode.startHub();
      appendAuditLog({
        type: "local_hub_succession",
        timestamp: Date.now(),
        roomId: linkNode.roomId,
        agentInstanceId: linkNode.agentInstanceId,
      });
      pi.sendMessage({
        content: `The terminal hosting "${currentRoom.label}" exited. This terminal is now hosting the room; peers keep the same pinned identity and reconnect automatically.`,
        customType: "link",
        display: true,
        details: { roomId: linkNode.roomId },
      });
      updateStatusLine();
    } catch {
      // Another local terminal won the port. Join it.
      await joinEndpoint(`127.0.0.1:${linkNode.port}`, {
        pinnedFingerprint: linkNode.identity.fingerprint,
      });
    }
  }

  /**
   * Rejoin a room whose hub is on another machine after the connection to it was lost (silence,
   * a closed socket, a hub restart). Same LinkNode, so the same device identity, agent instance
   * and wake budget; the hub is pinned to the fingerprint recorded when the room was joined, so a
   * different machine answering at that address is refused, never trusted. Retries until the hub
   * answers, the user runs `/link off` (which drops the node), another room is picked, or the pin
   * mismatches (blocked, never retried).
   */
  async function retryRemoteRoom(roomId: string, node: LinkNode): Promise<void> {
    if (remoteRetryFor === node) return;
    const label = currentRoom?.label ?? "the room";
    // The host closed this device out on purpose (revoked or refused: 4403), or this agent
    // instance connected again elsewhere (4409). Neither is a quiet hub; retrying would knock on
    // a door the owner shut, or fight the newer connection.
    const closed = node.lastHubClose;
    if (closed === 4403 || closed === 4409) {
      tell(
        closed === 4403
          ? `The host of room "${label}" ended this device's access. Not reconnecting; ask the owner for a new invite.`
          : `This agent connected to room "${label}" again from another session. Not reconnecting here.`,
        "warning",
      );
      return;
    }
    remoteRetryFor = node;
    reconnectAttempt = 0;
    transition = "reconnecting";
    updateStatusLine();
    tell(`Lost the hub of room "${label}". Reconnecting automatically; /link off stops it.`, "warning");
    let delay = REMOTE_RETRY_BASE_MS;
    try {
      for (;;) {
        // Never the reason a process stays up.
        await new Promise((r) => setTimeout(r, delay + Math.floor(Math.random() * (delay / 2))).unref?.());
        delay = Math.min(delay * 2, REMOTE_RETRY_MAX_MS);
        if (linkNode !== node || usable() || awaitingPairing || blockedReason) return;
        if (currentRoom?.roomId !== roomId || !currentRoom.hubFingerprint) return;
        if ((transition as string | null) === "starting") continue; // a user's own attempt is in flight
        reconnectAttempt += 1;
        const room = currentRoom;
        const err = await joinEndpoint(room.endpoint, { pinnedFingerprint: room.hubFingerprint, label: room.label });
        if (!err && usable()) {
          appendAuditLog({
            type: "hub_reconnected",
            timestamp: Date.now(),
            roomId,
            agentInstanceId: node.agentInstanceId,
            attempts: reconnectAttempt,
          });
          tell(`Reconnected to room "${room.label}" after ${reconnectAttempt} attempt${reconnectAttempt === 1 ? "" : "s"}.`, "info");
          return;
        }
        if (blockedReason) {
          tell(`Stopped reconnecting to room "${room.label}": ${err}`, "error");
          return;
        }
        if (awaitingPairing) {
          // The pinned host answered but no longer knows this device (its store was reset). One
          // pairing request has gone to its owner; stand down rather than knock again unattended.
          awaitingPairing = null;
          intentionalDisconnect = true;
          await linkNode?.stop();
          tell(
            `The host of room "${room.label}" no longer recognises this device. Stopped reconnecting; `
            + `ask the owner for a new invite.`,
            "warning",
          );
          return;
        }
        if (linkNode === node) {
          transition = "reconnecting";
          updateStatusLine();
        }
      }
    } finally {
      if (remoteRetryFor === node) {
        remoteRetryFor = null;
        reconnectAttempt = 0;
        if (transition === "reconnecting") transition = null;
      }
      updateStatusLine();
    }
  }

  /** `/link on` — resume a remembered room. Never creates one. */
  async function resumeRoom(ctx?: ExtensionContext): Promise<void> {
    if (ctx) lastContext = ctx;
    if (!currentRoom) {
      ctx?.ui.notify(
        "No room remembered on this machine.\n"
        + "  /link scan            see what is reachable\n"
        + "  /link join <ip:port>  join an existing room\n"
        + "  /link create <name>   host a new one",
        "warning",
      );
      return;
    }

    const node = initNode(currentRoom.roomId);

    // A room `omp-link serve` owns is joined at its recorded endpoint, never hosted (B1).
    const served = servedRoom(currentRoom.roomId, node);
    if (served) {
      await joinServedRoom(served, ctx);
      return;
    }

    // A sibling terminal on this machine may already be hosting this exact room. `serve` (and
    // `/link create`) can hold any port, so probe the one the room record really names.
    const local = await findLocalHub(localHubProbePort(currentRoom, node.identity.principalId));
    if (local && local.roomId === currentRoom.roomId) {
      const err = await joinEndpoint(`127.0.0.1:${local.port}`, {
        pinnedFingerprint: node.identity.fingerprint,
        label: currentRoom.label,
      }, ctx);
      if (!err) {
        ctx?.ui.notify(`Joined room "${currentRoom.label}" hosted by another terminal on this machine.`, "info");
        return;
      }
    }

    // We created this room: host it again under the same identity.
    if (currentRoom.hubPrincipalId === node.identity.principalId) {
      await hostRoom(currentRoom.label, currentRoom.roomId, ctx);
      return;
    }

    const err = await joinEndpoint(currentRoom.endpoint, {
      pinnedFingerprint: currentRoom.hubFingerprint,
      label: currentRoom.label,
    }, ctx);
    if (err) {
      ctx?.ui.notify(`Could not rejoin "${currentRoom.label}" at ${currentRoom.endpoint}: ${err}`, "error");
    } else if (usable()) {
      ctx?.ui.notify(`Rejoined room "${currentRoom.label}".`, "info");
    }
  }

  /**
   * "No hubs found" is a dead end unless the sweep's own scope is stated. With F15's default the
   * scan covers loopback only, so the message has to say that and name the setting that widens
   * it — otherwise the operator blames the network for a default they never chose.
   */
  function sweepScopeHint(): string {
    return networkMode === "loopback"
      ? ` This terminal scans loopback only while networkMode is unset; set "network": "lan" or `
        + `"tailscale" in link.json (or pass --bind <addr>) to look further.`
      : "";
  }

  /** `/link create` — explicitly host a new room. */
  async function hostRoom(label: string, roomId: string | undefined, ctx?: ExtensionContext): Promise<void> {
    if (ctx) lastContext = ctx;
    // Re-hosting a room `omp-link serve` owns is never this terminal's call (B1).
    const served = roomId ? servedRoom(roomId, initNode(roomId)) : null;
    if (served) {
      await joinServedRoom(served, ctx);
      return;
    }
    // Hosting is a room of this device's own: no pinned host is involved.
    blockedReason = null;
    const node = initNode(roomId);
    transition = "starting";
    updateStatusLine();
    try {
      await node.startHub();
      transition = null;
      const hostIp = hubAdvertisedHost(node);
      rememberRoom({
        roomId: node.roomId,
        label,
        hubPrincipalId: node.identity.principalId,
        hubFingerprint: node.identity.fingerprint,
        endpoint: `${hostIp}:${node.port}`,
        lastJoinedAt: Date.now(),
      });
      updateStatusLine();
      ctx?.ui.notify(
        `Hosting room "${label}" on ${hostIp}:${node.port}.\n`
        + (node.loopbackOnly ? `${loopbackOnlyNotice(node.bindHost, node.port)}\n` : "")
        + `No peer is admitted until you approve it. Share access with /link invite.`,
        "info",
      );
    } catch (err: unknown) {
      transition = null;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EADDRINUSE") {
        // Something already holds the port. If it is a sibling terminal's hub for this room,
        // join it; otherwise say so plainly rather than silently becoming a different thing.
        const local = await findLocalHub(node.port);
        if (local) {
          const joinErr = await joinEndpoint(`127.0.0.1:${node.port}`, {
            pinnedFingerprint: node.identity.fingerprint,
            label,
          }, ctx);
          if (!joinErr) {
            ctx?.ui.notify(`A terminal on this machine is already hosting on port ${node.port}. Joined it instead of starting a second room.`, "info");
            return;
          }
        }
        ctx?.ui.notify(
          `Port ${node.port} is in use by something that is not an omp-link hub. `
          + `Free the port or run /link doctor to see what is holding it.`,
          "error",
        );
        updateStatusLine();
        return;
      }
      updateStatusLine();
      ctx?.ui.notify(`Failed to host "${label}": ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  /** `/link off` (alias `leave`) — detach THIS agent only. */
  async function leaveRoom(ctx?: ExtensionContext): Promise<void> {
    const wasHub = linkNode?.role === "hub";
    const wasOff = linkNode === null && awaitingPairing === null;
    const peerCount = otherTerminals().length;
    // Stopping our own client socket must not look like a hub that vanished.
    intentionalDisconnect = true;
    if (linkNode) {
      await linkNode.stop();
      linkNode = null;
    }
    revokeAllGrants("Link deactivated");
    awaitingPairing = null;
    // The Blocked card offers "/link off  stand down". Standing down ends the refusal too: no
    // room is joined, so nothing is left that the mismatched host could be trusted for.
    blockedReason = null;
    transition = null;
    updateStatusLine();
    if (wasOff) {
      ctx?.ui.notify("Link was already off; nothing on this machine is shared.", "info");
    } else if (wasHub && peerCount > 0) {
      ctx?.ui.notify(
        `Left the room. You were hosting for ${peerCount} peer${peerCount === 1 ? "" : "s"}; `
        + `another terminal on this machine will take over hosting if one is running.`,
        "warning",
      );
    } else {
      ctx?.ui.notify("Left the room. Nothing on this machine is shared.", "info");
    }
  }

  // ── Status rendering ──────────────────────────────────────────────────────

  function permissionSummary(perms: DevicePermissions | undefined): string {
    if (!perms) return "nothing";
    const can: string[] = [];
    if (perms.message) can.push("send messages");
    if (perms.inspectMetadata) can.push("see repo status");
    if (perms.readContent) can.push("read approved files");
    if (perms.readDiff) can.push("read diffs");
    if (perms.fileInbox) can.push("send files");
    if (perms.compact) can.push("request compaction");
    if (perms.execRequest) can.push("request commands");
    return can.length ? can.join(", ") : "nothing";
  }

  function renderStatus(verbose: boolean): string {
    const state = linkState();
    const label = currentRoom?.label || "none";

    if (state === "off") {
      return [
        "Link · Off",
        "No room. Nothing on this machine is shared.",
        "",
        "  /link scan            see who is reachable",
        "  /link join <ip:port>  join an existing room",
        "  /link create <name>   host a new room",
      ].join("\n");
    }

    if (state === "blocked") {
      return [
        "Link · Blocked — identity changed",
        blockedReason || "The host identity does not match the pinned record.",
        "",
        "  /link devices show <device>   inspect the pinned identity",
        "  /link off                     stand down",
      ].join("\n");
    }

    if (state === "pairing" && awaitingPairing) {
      return [
        "Link · Pairing — not connected yet",
        `Host        ${awaitingPairing.endpoint} · identity not yet trusted`,
        `Compare on BOTH devices:   ${awaitingPairing.sasCode}`,
        "",
        "Shared now  nothing — no file, diff or command has been sent",
        "  Waiting for the host to approve this device.",
        "  /link off   cancel",
      ].join("\n");
    }

    if (state === "starting" || state === "reconnecting") {
      const head = state === "starting"
        ? "Starting"
        : reconnectAttempt > 0 ? `Reconnecting (attempt ${reconnectAttempt})` : "Reconnecting";
      return `Link · ${head}\nRoom "${label}" — no peer traffic is flowing yet.`;
    }

    const node = linkNode!;
    const others = otherTerminals();
    const endpoint = node.role === "hub"
      ? `${hubAdvertisedHost(node)}:${node.port}`
      : (currentRoom?.endpoint || "unknown");

    const lines: string[] = [];
    lines.push(node.role === "hub" && others.length === 0
      ? "Link · Hosting, no other agents"
      : "Link · Connected");
    lines.push(`Room          ${label}`);
    lines.push(`This agent    ${node.terminalName} · ${path.basename(node.workspaceRoot)} (this)`);
    lines.push(`Other agents  ${others.length}`);
    lines.push(`Network       ${networkMode} · ${node.role === "hub" ? `hosting ${endpoint}` : `host ${endpoint}`}`);
    if (node.role === "hub" && node.loopbackOnly) {
      // Repeated verbatim from the startup notice: `/link status` is where someone looks when a
      // peer says it cannot connect, and the answer should already be on the screen.
      lines.push(`              ${loopbackOnlyNotice(node.bindHost, node.port)}`);
    }
    lines.push(node.role === "hub"
      ? `Verification  ${others.length} peer${others.length === 1 ? "" : "s"} admitted after SPKI pinning`
      : `Verification  host SPKI pinned for this room`);

    if (others.length) {
      lines.push("");
      lines.push("Agent                Workspace        Identity");
      for (const t of others) {
        // On a client this roster is whatever the hub published, so it is untrusted data:
        // a missing or non-string field must not take the status card down.
        const name = typeof t.name === "string" && t.name ? t.name : "(unnamed)";
        const principal = typeof t.principalId === "string" && t.principalId ? t.principalId : "unknown";
        const workspace = typeof t.workspaceLabel === "string" && t.workspaceLabel ? t.workspaceLabel : "-";
        lines.push(`${name.padEnd(20)} ${workspace.padEnd(16)} ${principal.slice(0, 24)}…`);
      }
    }

    const grants = getActiveGrants();
    if (grants.length) {
      lines.push("");
      lines.push(`Live command grants: ${grants.map((g) => `${g.displayName} (${Math.ceil((g.expiresAt - Date.now()) / 60000)}m, ${g.remainingUses} use(s)${g.commandDigest ? "" : ", UNBOUND: any command"})`).join(", ")}`);
    }

    if (verbose) {
      const id = getOrCreateDeviceIdentity();
      lines.push("");
      lines.push("[verbose]");
      lines.push(`  device principal  ${id.principalId}`);
      lines.push(`  device SPKI       ${id.fingerprint}`);
      lines.push(`  agent instance    ${node.agentInstanceId}`);
      lines.push(`  room id           ${node.roomId}`);
      lines.push(`  config            ${path.join(getOmpDir(), "link.json")}`);
    } else {
      lines.push("");
      lines.push("  /link peers   /link shared   /link off");
    }
    return lines.join("\n");
  }

  // ── Tools ─────────────────────────────────────────────────────────────────

  pi.registerTool({
    name: "link_status",
    label: "Link Status",
    description: "Report this agent's link state, room, peers and what each peer is allowed to do. Structured; prefer this over reading the status card.",
    promptSnippet: "Check link state and peers",
    parameters: Type.Object({}),
    async execute() {
      const state = linkState();
      const roster = otherTerminals();
      const details = {
        state,
        usable: usable(),
        reconnectAttempt: state === "reconnecting" ? reconnectAttempt : null,
        room: currentRoom ? { roomId: currentRoom.roomId, label: currentRoom.label, endpoint: currentRoom.endpoint } : null,
        role: linkNode?.role || "disconnected",
        agentInstanceId: linkNode?.agentInstanceId || null,
        terminalName,
        peers: roster.map((t) => ({
          name: t.name,
          principalId: t.principalId,
          agentInstanceId: t.agentInstanceId,
          workspace: t.workspaceLabel,
        })),
        activeGrants: getActiveGrants().length,
        threads: linkNode?.getThreadCounters() ?? [],
        holdEvery: linkNode?.holdEvery ?? 0,
        journal: linkNode?.getThreadJournalStatus() ?? null,
        audit: getAuditLogStatus(),
        wake: wakeEnabled()
          ? { budgetPerHour: wakeBudget().perHour, usedThisHour: wakeBudget().used(), hub: linkNode?.hubTerminalName ?? null }
          : null,
      };
      const summary = state === "off"
        ? "Link is off."
        : state === "reconnecting"
          ? `Link is reconnecting${currentRoom ? ` to room "${currentRoom.label}"` : ""}${reconnectAttempt > 0 ? ` (attempt ${reconnectAttempt})` : ""}: messages sent to this agent meanwhile are not delivered.`
          : `Link is ${state}${currentRoom ? ` in room "${currentRoom.label}"` : ""} with ${details.peers.length} other agent(s).`;
      const lines = [summary];
      if (details.wake) {
        lines.push(`  Wake on: ${details.wake.usedThisHour} of ${details.wake.budgetPerHour} wakes from other agents used this hour (this device's own agents and the hub owner are exempt).`);
      }
      // Names are hub-authenticated display names already, so nothing peer-controlled is printed raw.
      for (const t of details.threads) {
        const paused = t.held > 0
          ? ", 1 held"
          : t.stopped !== null ? ", stopped" : "";
        lines.push(`  ${t.pair[0]} ↔ ${t.pair[1]}: ${t.count} message(s), ${t.sinceOwner} since the owner spoke${paused}`);
      }
      return textResult(lines.join("\n"), details);
    },
  });

  pi.registerTool({
    name: "link_send",
    label: "Link Send",
    description: "Send a message to one other Pi terminal on the link mesh, or to every peer with '*'.",
    promptSnippet: "Send message to a peer terminal on the link",
    parameters: Type.Object({
      to: Type.String({ description: "Target terminal name, or '*' to broadcast" }),
      message: Type.String({ description: "Message content" }),
      supersedes: Type.Optional(Type.String({ description: "Id of an earlier message of yours that this one replaces; a receiver that has not read it yet drops it" })),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);

      // A client's `sendMessage` returns true as soon as the hub has the frame, so success
      // there does not mean anyone received it. The roster is local and authoritative, so
      // check it here rather than reporting a delivery that never happened.
      //
      // Self is identified by `agentInstanceId`, never by the wire `isSelf` flag: the hub
      // publishes its own descriptor with `isSelf: true` and `absorbRoster` keeps the flag, so
      // filtering on it makes every client believe the hub terminal is itself and refuse to
      // send to the most common target of all.
      if (params.to === "*") {
        if (otherTerminals().length === 0) {
          return textResult("Nothing was sent: no other agent is on the link.", { error: "empty_room" });
        }
      } else {
        const refusal = unknownPeerRefusal(params.to, "nothing was sent");
        if (refusal) {
          return textResult(refusal, {
            to: params.to,
            error: "unknown_peer",
            reachable: otherTerminals().map((t) => t.name),
          });
        }
      }

      // Refuse on the tool boundary. Silently truncating a payload the sender believed was
      // delivered is the worse failure: the receiver would hold a partial message with no flag.
      if (typeof params.message === "string" && params.message.length > MAX_PEER_MESSAGE_LENGTH) {
        return textResult(
          `Nothing was sent: the message is ${params.message.length} characters and the limit is `
          + `${MAX_PEER_MESSAGE_LENGTH}. Shorten it, or send the file itself with link_send_file.`,
          {
            to: params.to,
            error: "message_too_long",
            length: params.message.length,
            limit: MAX_PEER_MESSAGE_LENGTH,
          },
        );
      }

      const supersedes = typeof params.supersedes === "string" && /^[0-9a-f-]{8,64}$/i.test(params.supersedes) ? params.supersedes : "";
      const outcome = await linkNode!.sendMessageDetailed(params.to, supersedes ? `[supersedes ${supersedes}] ${params.message}` : params.message);
      if (outcome.delivered && /^DONE\b/.test(params.message)) lastDone = sanitizeLastDone(params.message);
      if (outcome.delivered) {
        return textResult(
          outcome.confirmed === false
            ? `Message sent to "${params.to}", but the hub did not confirm it. It may be silent or down, and the message may be lost: check link_status, and resend if it matters.`
            : `Message sent to "${params.to}".`,
          { to: params.to, delivered: true, receipt: outcome.confirmed === false ? "unconfirmed" : "delivered", id: outcome.id ?? null },
        );
      }
      // A refusal is a state the sender can act on: say which, and what lets it go.
      const refusal = classifyRefusal(String(outcome.reason ?? ""));
      return textResult(
        `${outcome.reason ?? "not delivered"}${refusal.releases ? ` (released when ${refusal.releases})` : ""}`,
        {
          to: params.to,
          delivered: false,
          error: "not_delivered",
          reason: outcome.reason,
          receipt: refusal.state,
          reasonCode: refusal.reason,
          releases: refusal.releases ?? null,
          id: outcome.id ?? null,
        },
      );
    },
  });

  pi.registerTool({
    name: "link_ask",
    label: "Link Ask",
    description: "Ask one agent a question and wait for its structured answer. With choices, the answer must be one of them. Returns the choice, or a clear 'no answer' result when the timeout passes.",
    promptSnippet: "Ask a peer a question and wait for a structured answer",
    parameters: Type.Object({
      to: Type.String({ description: "Name of the agent, exactly as link_list shows it" }),
      question: Type.String({ description: "The question (one or two sentences)" }),
      choices: Type.Optional(Type.Array(Type.String(), { description: "Allowed answers, e.g. [\"yes\", \"no\"]. Omit for a free-text answer." })),
      timeoutSec: Type.Optional(Type.Number({ description: "How long to wait, 5 to 600 (default 120)" })),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      const peer = linkNode!.getConnectedTerminalsList().find((t) => t.name === params.to);
      if (!peer) return textResult(`No agent named "${params.to}" is on the link, so nothing was asked.`, { answered: false, reason: "unknown-peer" });
      const choices = (params.choices ?? []).filter((c) => typeof c === "string" && c.trim() !== "").map((c) => c.trim()).slice(0, 12);
      const timeoutSec = Math.min(600, Math.max(5, Number(params.timeoutSec) || 120));
      const out = await asks.ask(params.to, peer.principalId, params.question, choices, timeoutSec, (text) => linkNode!.sendMessageDetailed(params.to, text));
      if (out.answered) return textResult(`"${params.to}" answered: ${out.choice}`, { answered: true, choice: out.choice, id: out.id });
      return textResult(
        out.reason === "timeout"
          ? `No answer: ${out.detail}. If "${params.to}" answers with link_reply for ask ${out.id}, the answer arrives as a message tagged "late answer to your ask ${out.id}".`
          : `The question was not delivered: ${out.detail ?? "refused"}.`,
        { answered: false, reason: out.reason, id: out.id },
      );
    },
  });

  pi.registerTool({
    name: "link_reply",
    label: "Link Reply",
    description: "Answer a question another agent asked with link_ask (it arrives as 'ASK <id>: ...'). The choice must be one of the listed choices, otherwise nothing is sent and the reason is returned.",
    promptSnippet: "Answer a peer's link_ask question",
    parameters: Type.Object({
      id: Type.String({ description: "The id after ASK in the question" }),
      choice: Type.String({ description: "Your answer, exactly one of the listed choices" }),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      const prepared = asks.prepareReply(params.id, params.choice);
      if (!prepared.ok) return textResult(prepared.error, { sent: false });
      const outcome = await linkNode!.sendMessageDetailed(prepared.to, prepared.text);
      return textResult(outcome.delivered ? `Answered "${prepared.to}": ${params.choice}` : `The answer was not delivered: ${outcome.reason ?? "refused"}.`, { sent: outcome.delivered });
    },
  });

  pi.registerTool({
    name: "link_peer_status",
    label: "Link Peer Status",
    description: "What the agents in this room last said about themselves, without waking anyone: working or idle, model, context use, last turn end. Every row says whether the agent is connected and whether its record is stale (older than 10 minutes). An agent that never published shows as unknown.",
    promptSnippet: "See what other agents are doing",
    parameters: Type.Object({
      to: Type.Optional(Type.String({ description: "One agent's name, exactly as link_list shows it. Omit for everyone." })),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      try {
        const rows = (await linkNode!.fetchPresence()) as Array<{ name?: string }>;
        const shown = params.to ? rows.filter((r) => r.name === params.to) : rows;
        if (params.to && shown.length === 0) return textResult(`No agent named "${params.to}" is in this room.`, { presence: [] });
        return textResult(JSON.stringify(shown), { presence: shown, threads: linkNode!.lastThreads });
      } catch (err: unknown) {
        return textResult(`Status request failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  pi.registerTool({
    name: "link_list",
    label: "Link List",
    description: "List all Pi terminals currently connected to the link.",
    promptSnippet: "List connected Pi terminals on the link",
    parameters: Type.Object({}),
    async execute() {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      const terms = linkNode!.getConnectedTerminalsList();
      const list = terms
        .map((t) => `  - ${t.name}${isSelfTerminal(t) ? " (this agent)" : ""} [${t.workspaceLabel || "unknown workspace"}]`)
        .join("\n");
      return textResult(
        `Agents in room "${currentRoom?.label || "link"}" (${terms.length}):\n${list}`,
        { terminals: terms },
      );
    },
  });

  pi.registerTool({
    name: "link_compact",
    label: "Link Compact",
    // Interpolated, not hardcoded: the wait is `compactTimeoutMs`, and a description that
    // quotes a number the operator has since changed is a description that lies.
    description: `Ask one other Pi terminal on the link to compact its context. Blocks until compaction completes, fails, or times out (up to ${Math.round(getTimings().compactTimeoutMs / 1000)}s).`,
    promptSnippet: "Ask another Pi terminal on the link to compact its context",
    parameters: Type.Object({
      to: Type.String({ description: "Target terminal name" }),
      customInstructions: Type.Optional(
        Type.String({ description: "Custom instructions to guide the compaction summary (optional)" }),
      ),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      if (params.to === terminalName) {
        return textResult("Cannot compact yourself - use /compact.", { to: params.to, error: "self_target" });
      }
      // Without this the request is handed to the hub, dropped for want of a resolvable
      // principal, and the caller blocks for the full compact timeout before failing on a typo.
      const unknown = unknownPeerRefusal(params.to, "no compaction was requested");
      if (unknown) {
        return textResult(unknown, {
          to: params.to,
          error: "unknown_peer",
          reachable: otherTerminals().map((t) => t.name),
        });
      }
      try {
        const res = await linkNode!.requestCompact(params.to, params.customInstructions);
        if (!res.ok) {
          return textResult(`Compact request declined by "${params.to}": ${res.reason || "unknown reason"}`);
        }
        return textResult(`Terminal "${params.to}" completed compaction successfully.`);
      } catch (err: unknown) {
        return textResult(`Compact request failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  pi.registerTool({
    name: "link_discover",
    label: "Link Discover",
    description: `Discover reachable omp-link hubs on ${networkMode}. Results are unverified candidates, not trusted peers.`,
    promptSnippet: "Scan for active omp-link sessions on network",
    parameters: Type.Object({}),
    async execute() {
      const hubs = await discoverAllHubs(DEFAULT_PORT, getTimings().discoveryProbeMs, { mode: networkMode });
      if (hubs.length === 0) {
        return textResult(`No omp-link hubs responded on ${networkMode}.${sweepScopeHint()}`);
      }
      const lines = hubs.map((h) => `  - ${h.host}:${h.port} [${h.source}] room ${h.roomId || "unknown"} (unverified)`);
      return textResult(
        `Reachable hubs (${hubs.length}). These are candidates only — joining requires verification:\n${lines.join("\n")}`,
        { hubs },
      );
    },
  });

  pi.registerTool({
    name: "link_exec",
    label: "Link Exec",
    description: "Execute structured inspection RPCs (git_status, git_diff, git_log, search_text, read_file, list_dir) or shell commands (requires grant).",
    promptSnippet: "Inspect remote repository across the mesh",
    parameters: Type.Object({
      to: Type.String({ description: "Target terminal name" }),
      action: Type.Union([
        Type.Literal("git_status"),
        Type.Literal("git_diff"),
        Type.Literal("git_log"),
        Type.Literal("search_text"),
        Type.Literal("read_file"),
        Type.Literal("list_dir"),
        Type.Literal("exec"),
      ]),
      command: Type.Optional(Type.String({ description: "Shell command for 'exec' (requires active execution grant)" })),
      filePath: Type.Optional(Type.String({ description: "Path for 'read_file' or 'list_dir'" })),
      pattern: Type.Optional(Type.String({ description: "Query for 'search_text'" })),
      count: Type.Optional(Type.Number({ description: "Commit count for 'git_log'" })),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      // A client cannot resolve an unknown name to a principal, so the hub drops the request
      // and the caller waits out the full RPC timeout to learn about a typo.
      const unknown = unknownPeerRefusal(params.to, "nothing was run");
      if (unknown) {
        return textResult(unknown, {
          to: params.to,
          error: "unknown_peer",
          reachable: otherTerminals().map((t) => t.name),
        });
      }
      try {
        const res = await linkNode!.executeRemoteRpc(params.to, params.action, {
          command: params.command,
          filePath: params.filePath,
          pattern: params.pattern,
          count: params.count,
        });
        if (!res.ok) {
          return textResult(`RPC execution error on "${params.to}": ${res.error}`);
        }
        return textResult(res.result || "[Success, no output]");
      } catch (err: unknown) {
        return textResult(`RPC failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  pi.registerTool({
    name: "link_send_file",
    label: "Link Send File",
    description: "Transfer a file directly to a peer with memory-bounded streaming and SHA-256 verification.",
    promptSnippet: "Send a file to a peer terminal",
    parameters: Type.Object({
      to: Type.String({ description: "Target terminal name" }),
      filePath: Type.String({ description: "Path of file to send" }),
    }),
    async execute(_id, params) {
      const blocked = requireUsable();
      if (blocked) return textResult(blocked);
      // Checked before the file is read and hashed: otherwise up to 50 MB is streamed to a hub
      // that drops every chunk, and the caller waits the full ack timeout for one naming only a transfer uuid.
      const unknown = unknownPeerRefusal(params.to, "nothing was sent");
      if (unknown) {
        return textResult(unknown, {
          to: params.to,
          error: "unknown_peer",
          reachable: otherTerminals().map((t) => t.name),
        });
      }
      try {
        const res = await linkNode!.sendFile(params.to, params.filePath);
        if (res.ok) {
          return textResult(`File "${path.basename(params.filePath)}" transferred to "${params.to}" (${res.sizeBytes} bytes; ${fileDeliveryProof(res)}).`, { to: params.to, ok: true, sha256: res.sha256, sentSha256: res.sentSha256, receiverSha256: res.receiverSha256, sizeBytes: res.sizeBytes, readBack: res.readBack === true });
        }
        return textResult(`File transfer failed: ${res.error}`);
      } catch (err: unknown) {
        return textResult(`Transfer error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  });

  // ── Command surface ───────────────────────────────────────────────────────

  /**
   * The one table of user-facing capability names, shared by `accept --allow` and
   * `devices allow/deny`. Two tables would drift, and a name that silently matches nothing
   * reports a permission change that never happened.
   */
  const CAPABILITY_FIELDS: Record<string, readonly (keyof DevicePermissions)[]> = {
    message: ["message"],
    compact: ["compact"],
    inspect: ["inspect", "inspectMetadata", "readContent", "readDiff"],
    metadata: ["inspectMetadata"],
    inspectmetadata: ["inspectMetadata"],
    content: ["readContent"],
    readcontent: ["readContent"],
    diff: ["readDiff"],
    readdiff: ["readDiff"],
    file: ["fileInbox"],
    fileinbox: ["fileInbox"],
    exec: ["execRequest"],
    execrequest: ["execRequest"],
  };

  function parseCapabilities(list: string[]): { fields: (keyof DevicePermissions)[]; unknown: string[] } {
    const fields: (keyof DevicePermissions)[] = [];
    const unknown: string[] = [];
    for (const raw of list) {
      const name = raw.trim().toLowerCase();
      if (!name) continue;
      const mapped = CAPABILITY_FIELDS[name];
      if (!mapped) {
        unknown.push(raw.trim());
        continue;
      }
      for (const field of mapped) if (!fields.includes(field)) fields.push(field);
    }
    return { fields, unknown };
  }

  function capabilityHelp(): string {
    return `Capabilities: ${Object.keys(CAPABILITY_FIELDS).join(", ")}`;
  }

  function permissionsFrom(fields: (keyof DevicePermissions)[]): DevicePermissions {
    const perms: DevicePermissions = {
      observe: true,
      message: false,
      compact: false,
      inspectMetadata: false,
      readContent: false,
      readDiff: false,
      fileInbox: false,
      execRequest: false,
      inspect: false,
    };
    for (const field of fields) perms[field] = true;
    return perms;
  }

  async function pickHub(hubs: DiscoveredHub[], ctx: ExtensionContext): Promise<DiscoveredHub | null> {
    if (hubs.length === 0 || !ctx.ui.select) return null;
    // The chosen value comes back as the option string, so resolution is by exact row.
    const options = hubs.map((h) => `${h.host}:${h.port} [${h.source}] room ${h.roomId || "unknown"}`);
    const choice = await ctx.ui.select(
      "Which hub do you want to join? Discovery does not verify identity.",
      options,
    );
    if (choice === null || choice === undefined) return null;
    const index = options.indexOf(String(choice));
    return index >= 0 ? hubs[index] : null;
  }

  async function runCommand(rawArgs: string, ctx: ExtensionContext, forced?: string): Promise<void> {
    lastContext = ctx;
    if (configLoadWarning) {
      const warning = configLoadWarning;
      configLoadWarning = null;
      ctx.ui.notify(warning, "warning");
    }
    const split = splitLinkArgs(rawArgs);
    if ("error" in split) {
      ctx.ui.notify(split.error, "warning");
      return;
    }
    const argv = split.argv;
    if (forced) argv.unshift(forced);
    const inv = parseInvocation(argv, { surface: "agent" });
    if (inv.error) {
      ctx.ui.notify(inv.error, "warning");
      return;
    }

    switch (inv.command) {
      case "help":
        ctx.ui.notify(renderHelp(inv.positionals[0], "agent"), "info");
        return;

      case "status":
        ctx.ui.notify(renderStatus(Boolean(inv.flags.verbose)), usable() ? "info" : "warning");
        return;

      case "on":
        await resumeRoom(ctx);
        return;

      case "off":
        await leaveRoom(ctx);
        return;

      case "create": {
        const label = inv.positionals.join(" ").trim();
        if (!label) {
          ctx.ui.notify("Name the room: /link create <name>", "warning");
          return;
        }
        await hostRoom(label, undefined, ctx);
        return;
      }

      case "end": {
        if (linkNode?.role !== "hub") {
          ctx.ui.notify("This agent is not hosting a room. Use /link off to leave.", "warning");
          return;
        }
        const peers = otherTerminals();
        const impact = peers.length
          ? `This drops ${peers.length} connected agent${peers.length === 1 ? "" : "s"}: ${peers.map((p) => p.name).join(", ")}.`
          : "No other agent is connected.";
        if (peers.length && !inv.flags.yes) {
          const agreed = ctx.ui.confirm
            ? await ctx.ui.confirm(`Stop hosting "${currentRoom?.label || "this room"}"?`, impact)
            : false;
          if (!agreed) {
            ctx.ui.notify(`${impact}\nStill hosting. Run /link end --yes to stop anyway.`, "warning");
            return;
          }
        }
        await leaveRoom();
        ctx.ui.notify(
          peers.length
            ? `Stopped hosting. ${peers.length} agent${peers.length === 1 ? " was" : "s were"} disconnected. Nothing on this machine is shared.`
            : "Stopped hosting. Nothing on this machine is shared.",
          "info",
        );
        return;
      }

      case "join": {
        // The CLI's `--omp-dir` cannot be honoured here: this terminal's state dir was chosen
        // at load and the node already holds the identity files. Say so instead of ignoring it.
        if (typeof inv.flags.ompDir === "string" && inv.flags.ompDir) {
          ctx.ui.notify("\"omp-link join --omp-dir DIR\" is a terminal-only flag; this agent joins with its own state dir.", "warning");
          return;
        }
        if ((typeof inv.flags.name === "string" && inv.flags.name) || (typeof inv.flags.room === "string" && inv.flags.room)) {
          ctx.ui.notify("\"omp-link join --name/--room\" are terminal-only flags; this agent joins under its own --link-name.", "warning");
          return;
        }
        const target = inv.positionals[0];
        if (target) {
          const normalized = normalizeEndpoint(target);
          if ("error" in normalized) {
            ctx.ui.notify(normalized.error, "warning");
            return;
          }
          const pin = inv.positionals[2];
          if (pin && !/^([0-9A-Fa-f]{2}[:-]?){31}[0-9A-Fa-f]{2}$/.test(pin)) {
            ctx.ui.notify(
              `"${pin}" is not an SPKI fingerprint. The third argument is the host's 32-byte `
              + `SHA-256 fingerprint in colon hex, as printed by /link invite.\n`
              + `Usage: /link join <ip:port> [<invite-secret> <fingerprint>]`,
              "warning",
            );
            return;
          }
          const endpoint = normalized.endpoint;
          // The secret travels in the first frame, before anything proves who answered. Without
          // the fingerprint that frame goes to whoever holds the address, and possession of the
          // secret is enough to join the room. /link invite always prints the fingerprint.
          if (inv.positionals[1] && !pin) {
            ctx.ui.notify(
              `An invite secret is only sent to a host whose fingerprint you supplied. Without it, `
              + `whoever answers at ${endpoint} would receive the secret, and the secret alone joins `
              + `the room. Nothing was sent.\n`
              + `Paste the whole line /link invite printed on the host; it ends with the fingerprint:\n`
              + `  /link join <ip:port> <invite-secret> <fingerprint>`,
              "warning",
            );
            return;
          }
          // A named address is a choice of room; the old room's mismatch no longer applies. A
          // mismatch on this one blocks again inside joinEndpoint.
          blockedReason = null;
          const err = await joinEndpoint(endpoint, {
            inviteSecret: inv.positionals[1],
            pinnedFingerprint: pin,
          }, ctx);
          if (err) ctx.ui.notify(`Could not join ${endpoint}: ${err}`, "error");
          else if (usable()) ctx.ui.notify(`Joined ${endpoint}.`, "info");
          return;
        }

        ctx.ui.notify("Looking for reachable hubs...", "info");
        const hubs = await discoverAllHubs(DEFAULT_PORT, getTimings().discoveryProbeMs, { mode: networkMode });
        if (hubs.length === 0) {
          ctx.ui.notify(`No hubs responded. Give an address: /link join <ip:port>${sweepScopeHint()}`, "warning");
          return;
        }
        // Discovery never chooses for the user, not even when there is exactly one answer.
        const picked = await pickHub(hubs, ctx);
        if (!picked) {
          const list = hubs.map((h) => `  /link join ${h.host}:${h.port}   [${h.source}] room ${h.roomId || "unknown"}`).join("\n");
          ctx.ui.notify(`Reachable hubs (unverified):\n${list}`, "info");
          return;
        }
        blockedReason = null;
        const err = await joinEndpoint(`${picked.host}:${picked.port}`, {}, ctx);
        if (err) ctx.ui.notify(`Could not join ${picked.host}:${picked.port}: ${err}`, "error");
        return;
      }

      case "scan": {
        ctx.ui.notify(`Scanning ${networkMode} for hubs...`, "info");
        const hubs = await discoverAllHubs(DEFAULT_PORT, getTimings().discoveryProbeMs, { mode: networkMode });
        if (hubs.length === 0) {
          ctx.ui.notify(`No hubs responded on ${networkMode}.${sweepScopeHint()}`, "warning");
          return;
        }
        const lines = hubs.map((h) =>
          `  ${h.host}:${h.port} [${h.source}] room ${h.roomId || "unknown"}\n    join: /link join ${h.host}:${h.port}`);
        ctx.ui.notify(
          `Reachable hubs (${hubs.length}). Unverified — joining still requires a code or a pin:\n${lines.join("\n")}`,
          "info",
        );
        return;
      }

      case "peers": {
        const blocked = requireUsable();
        if (blocked) {
          ctx.ui.notify(blocked, "warning");
          return;
        }
        const roster = linkNode!.getConnectedTerminalsList();
        const devices = loadPairedDevices();
        const lines = roster.map((t) => {
          const name = typeof t.name === "string" && t.name ? t.name : "(unnamed)";
          const workspace = typeof t.workspaceLabel === "string" && t.workspaceLabel ? t.workspaceLabel : "-";
          if (isSelfTerminal(t)) return `  ${name} (this agent) · ${workspace}`;
          const dev = [...devices.values()].find((d) => d.principalId === t.principalId);
          return `  ${name} · ${workspace} · can: ${permissionSummary(dev?.permissions)}`;
        });
        ctx.ui.notify(`Agents in "${currentRoom?.label || "link"}":\n${lines.join("\n")}`, "info");
        return;
      }

      case "held": {
        if (!linkNode) {
          ctx.ui.notify("Link is off: nothing is being held anywhere. Start a room with /link create <name> or resume one with /link on.", "warning");
          return;
        }
        let held = null;
        if (linkNode.role === "hub") {
          held = linkNode.getHeldMessages();
        } else if (currentRoom && currentRoom.hubPrincipalId === linkNode.identity.principalId) {
          // A sibling terminal on this machine can ask its own hub; any other hub refuses by
          // the owner gate (S5a), exactly as it would refuse the CLI's snapshot ask.
          try {
            const res = await linkNode.executeRemoteRpc(currentRoom.hubPrincipalId, "snapshot_held", {});
            if (res.ok) held = res.result?.held || [];
            else ctx.ui.notify(`The hub refused the request: ${res.error}`, "warning");
          } catch (err: unknown) {
            ctx.ui.notify(`Could not ask the hub: ${err instanceof Error ? err.message : String(err)}`, "warning");
          }
        } else {
          ctx.ui.notify("Held messages live on the hub and are only listed for a terminal of the hub's own device. From a terminal: omp-link held.", "warning");
          return;
        }
        if (held === null) return;
        if (held.length === 0) {
          ctx.ui.notify("No message is being held for the owner right now.", "info");
          return;
        }
        // Identities and counts only — never the text (the new S5a rule for held listings).
        const lines = held.map((h: { id: string; from?: string; to?: string; chars?: number; heldAt?: number }) => {
          const when = new Date(h.heldAt || 0).toISOString().replace("T", " ").slice(0, 19);
          return `  [${h.id}] ${String(h.from || "?")} → ${String(h.to || "?")}, ${Number(h.chars) || 0} chars, held at ${when}`;
        });
        ctx.ui.notify(`Held for the owner (${held.length}):\n${lines.join("\n")}`, "info");
        return;
      }

      case "invite": {
        if (linkNode?.role !== "hub") {
          ctx.ui.notify("Only the hosting terminal can issue invites. Use /link create <name> first.", "warning");
          return;
        }
        // The invite secret IS a pairing credential: possession of it stands in for the SAS
        // comparison, with no confirmation on the hub side. Keep the window short and say plainly
        // what leaking it costs, because it is printed into scrollback that outlives the invite.
        const invite = createInvite(getOrCreateDeviceIdentity(), { expiresInMs: 300_000 });
        const hostIp = hubAdvertisedHost(linkNode);
        ctx.ui.notify(
          `One-time invite, expires in 5 minutes. Single use.\n`
          + (linkNode.loopbackOnly
            ? `  NOTE: this hub is loopback-only, so the address below only works on this machine. ${loopbackOnlyNotice(linkNode.bindHost, linkNode.port)}\n`
            : "")
          + `  WARNING: the secret below IS the credential. Anyone who reads it before it is used `
          + `can join this room message-only, with no confirmation on your side. Do not `
          + `paste it into a shared channel, a ticket, or anything that logs it.\n`
          + `  On the other machine run:\n`
          + `  /link join ${hostIp}:${linkNode.port} ${invite.secret} ${invite.hubFingerprint}`,
          "info",
        );
        return;
      }

      case "accept": {
        const reqId = parseInt(inv.positionals[0] || "", 10);
        const code = inv.positionals[1];
        if (!Number.isInteger(reqId) || reqId <= 0 || !code) {
          ctx.ui.notify(
            `"${inv.positionals[0]}" is not a pairing request id.\n`
            + "Usage: /link accept <request-id> <code>\n"
            + "The code is required: it proves you compared the words on both screens.",
            "warning",
          );
          return;
        }
        if (linkNode?.role !== "hub") {
          ctx.ui.notify(
            "This agent is not hosting a room, so it has no pairing requests to approve. "
            + "Only the hosting terminal approves pairings.",
            "warning",
          );
          return;
        }
        const allowFlag = typeof inv.flags.allow === "string" ? inv.flags.allow : "";
        let perms = { ...DEFAULT_PERMISSIONS };
        if (allowFlag) {
          const parsed = parseCapabilities(allowFlag.split(","));
          if (parsed.unknown.length) {
            ctx.ui.notify(
              `Unknown capability: ${parsed.unknown.join(", ")}. Nothing was approved.\n${capabilityHelp()}`,
              "warning",
            );
            return;
          }
          perms = permissionsFrom(parsed.fields);
        }
        const approved = linkNode.approvePairing(reqId, perms, code);
        if (approved) {
          ctx.ui.notify(
            `Approved "${approved.deviceName}".\n  They can: ${permissionSummary(approved.permissions)}`,
            "info",
          );
        } else {
          ctx.ui.notify(
            `Request #${reqId} was not approved: unknown id, expired, or the code did not match. `
            + `If the request was still live, the device was told and disconnected.`,
            "error",
          );
        }
        return;
      }

      case "deny": {
        const arg = inv.positionals[0];
        if (!arg) {
          ctx.ui.notify("Usage: /link deny <request-id | held-message-id>", "warning");
          return;
        }
        // Pairing request ids are all-digits; a held-message uuid is anything else, even if it
        // happens to START with a digit (parseInt would misroute it to the pairing branch).
        const pairingArg = /^\d+$/.test(arg.trim()) ? parseInt(arg, 10) : NaN;
        if (Number.isInteger(pairingArg) && pairingArg > 0) {
          // Pairing request ids are integers (this terminal's pairing path, unchanged).
          if (linkNode?.role !== "hub") {
            ctx.ui.notify(
              "This agent is not hosting a room, so it has no pairing requests to refuse.",
              "warning",
            );
            return;
          }
          const denied = linkNode.denyPairing(pairingArg);
          ctx.ui.notify(
            denied
              ? `Denied pairing request #${pairingArg}. The device was told and disconnected.`
              : `Pairing request #${pairingArg} not found: it may have expired or already been answered.`,
            denied ? "info" : "warning",
          );
          return;
        }
        // Any other id is a held message: the owner rejects it and the pair stops (S4).
        const decision = await ownerDecision("thread_deny", { id: arg }, () => ({ ok: linkNode!.denyMessage(arg, "local") }));
        if (decision === null) {
          ctx.ui.notify(
            "Held messages live on the hub and are decided by a terminal of the hub's own device. From a terminal: omp-link deny <id>.",
            "warning",
          );
          return;
        }
        ctx.ui.notify(
          decision.ok
            ? `Denied held message ${arg}: the pair is stopped until resumed.`
            : (decision.reason || `No held message with id "${arg}".`),
          decision.ok ? "info" : "warning",
        );
        return;
      }

      case "release": {
        const id = inv.positionals[0];
        if (!id) {
          ctx.ui.notify("Usage: /link release <held-message-id>", "warning");
          return;
        }
        const decision = await ownerDecision("thread_release", { id }, () => ({ ok: linkNode!.approveMessage(id, "local") }));
        if (decision === null) {
          ctx.ui.notify(
            "Held messages live on the hub and are decided by a terminal of the hub's own device. From a terminal: omp-link release <id>.",
            "warning",
          );
          return;
        }
        ctx.ui.notify(
          decision.ok
            ? `Released held message ${id} to its recipient.`
            : (decision.reason || `No held message with id "${id}".`),
          decision.ok ? "info" : "warning",
        );
        return;
      }

      case "resume": {
        const a = inv.positionals[0];
        const b = inv.positionals[1];
        if (!a || !b) {
          ctx.ui.notify("Usage: /link resume <pairA> <pairB>", "warning");
          return;
        }
        const decision = await ownerDecision("thread_resume", { pair: [a, b] }, () => ({ ok: linkNode!.resumeThread(a, b, "local") }));
        if (decision === null) {
          ctx.ui.notify(
            "Threads live on the hub and are decided by a terminal of the hub's own device. From a terminal: omp-link resume <pairA> <pairB>.",
            "warning",
          );
          return;
        }
        ctx.ui.notify(
          decision.ok ? `Resumed thread ${a} ↔ ${b}.` : (decision.reason || "No such thread."),
          decision.ok ? "info" : "warning",
        );
        return;
      }

      case "send": {
        const to = inv.positionals[0];
        const text = inv.positionals.slice(1).join(" ").trim();
        if (!to || !text) {
          ctx.ui.notify("Usage: /link send <to|*> <text...>", "warning");
          return;
        }
        const decision = await ownerDecision("message_send", { to, text }, () => ({ ok: linkNode!.sendMessage(to, text) }));
        if (decision === null) {
          ctx.ui.notify(
            "Only a terminal of the hub's own device sends as the owner. From a terminal: omp-link send <to> <text>.",
            "warning",
          );
          return;
        }
        ctx.ui.notify(
          decision.ok ? `Sent to ${to} as the owner.` : (decision.reason || `Could not deliver to "${to}".`),
          decision.ok ? "info" : "warning",
        );
        return;
      }

      case "devices": {
        const action = (inv.positionals[0] || "list").toLowerCase();
        const target = inv.positionals[1];
        const extra = inv.positionals.slice(2).join(" ");
        const devices = loadPairedDevices();
        const actions = ["list", "show", "allow", "deny", "workspace", "remove"];
        if (!actions.includes(action)) {
          ctx.ui.notify(
            `"${action}" is not a devices subcommand. Use one of: ${actions.join(", ")}.\n`
            + `Usage: /link devices [${actions.join("|")}]`,
            "warning",
          );
          return;
        }

        if (action === "list") {
          if (devices.size === 0) {
            ctx.ui.notify("No paired devices yet.", "info");
            return;
          }
          const lines = [...devices.values()].map((d) =>
            `  ${d.deviceName}\n    can: ${permissionSummary(d.permissions)}\n    paired: ${new Date(d.pairedAt).toISOString().slice(0, 10)}`);
          ctx.ui.notify(`Paired devices (${devices.size}):\n${lines.join("\n")}`, "info");
          return;
        }

        const matched = target ? getPairedDevice(target) : null;
        if (!matched) {
          ctx.ui.notify(target ? `Device "${target}" not found.` : `Usage: /link devices ${action} <device>`, "error");
          return;
        }

        if (action === "show") {
          // The stored `lastSeen` is the last *persisted* sighting. The inbound-connection path
          // no longer writes it (a locked write per inbound connection parks the event loop under
          // contention), so a device that is connected right now may hold a stale field. Read the
          // live value from the connection and say which one the operator is looking at.
          const liveSeen = linkNode ? linkNode.getLivePeerLastSeenMs(matched.principalId) : null;
          const lastSeenText = liveSeen !== null
            ? `${new Date(liveSeen).toISOString()} (connected now)`
            : matched.lastSeen
              ? new Date(matched.lastSeen).toISOString()
              : "never";
          ctx.ui.notify(
            `${matched.deviceName}\n`
            + `  principal    ${matched.principalId}\n`
            + `  SPKI         ${matched.fingerprint}\n`
            + `  can          ${permissionSummary(matched.permissions)}\n`
            + `  workspaces   ${matched.workspaces?.join(", ") || "all registered"}\n`
            + `  paired       ${new Date(matched.pairedAt).toISOString()}\n`
            + `  last seen    ${lastSeenText}`,
            "info",
          );
          return;
        }

        if (action === "allow" || action === "deny") {
          if (!extra) {
            ctx.ui.notify(
              `Usage: /link devices ${action} <device> <capability,capability>\n${capabilityHelp()}`,
              "warning",
            );
            return;
          }
          const parsed = parseCapabilities(extra.split(","));
          if (parsed.unknown.length) {
            ctx.ui.notify(
              `Unknown capability: ${parsed.unknown.join(", ")}. Nothing was changed.\n${capabilityHelp()}`,
              "warning",
            );
            return;
          }
          const value = action === "allow";
          const updates: Partial<DevicePermissions> = {};
          for (const field of parsed.fields) updates[field] = value;

          const ok = linkNode
            ? linkNode.updatePeerPermissions(matched.principalId, updates)
            : updateDevicePermissions(matched.fingerprint, updates);
          ctx.ui.notify(
            ok
              ? `${matched.deviceName} can now: ${permissionSummary({ ...matched.permissions, ...updates })}`
              : `Failed to update "${matched.deviceName}".`,
            ok ? "info" : "error",
          );
          return;
        }

        if (action === "workspace") {
          if (!extra) {
            ctx.ui.notify("Usage: /link devices workspace <device> <ws1,ws2>", "warning");
            return;
          }
          const requested = extra.split(",").map((s) => s.trim()).filter(Boolean);
          const known = getAllRegisteredWorkspaces().map((w) => w.id);
          const unknown = requested.filter((id) => !known.includes(id));
          matched.workspaces = requested;
          savePairedDevice(matched);
          ctx.ui.notify(
            `${matched.deviceName} is limited to: ${requested.join(", ")}`
            + (unknown.length
              ? `\n  Not exported by this terminal: ${unknown.join(", ")} — that scope matches nothing here.`
                + `\n  Exported now: ${known.join(", ") || "none"}`
              : ""),
            unknown.length ? "warning" : "info",
          );
          return;
        }

        if (action === "remove") {
          const ok = linkNode ? linkNode.revokeDevice(matched.principalId) : removePairedDevice(matched.principalId);
          ctx.ui.notify(ok ? `Removed "${matched.deviceName}".` : "Removal failed.", ok ? "info" : "error");
          return;
        }

        ctx.ui.notify(`Unknown: /link devices ${action}. Try list, show, allow, deny, workspace, remove.`, "warning");
        return;
      }

      case "grant": {
        const target = inv.positionals[0];
        if (!target) {
          ctx.ui.notify(
            'Usage: /link grant <device> --command "<cmd>" | --unbound [--workspace <id>] [--for 10m] [--uses 1]',
            "warning",
          );
          return;
        }
        const matched = getPairedDevice(target);
        if (!matched) {
          ctx.ui.notify(`No paired device matching "${target}".`, "error");
          return;
        }
        if (!linkNode) {
          ctx.ui.notify("Link is off; there is no connection to grant against.", "warning");
          return;
        }
        if (!linkNode.allowRemoteExec) {
          ctx.ui.notify(
            "Remote command execution is disabled on this terminal, so a grant would do nothing. "
            + "Nothing was granted. To enable it, restart this terminal with --unsafe-remote-exec; "
            + "that peer would then be able to run commands as your local user. Structured "
            + "inspection (link_exec git_status, git_diff, read_file, list_dir) needs no grant.",
            "warning",
          );
          return;
        }

        const peer = otherTerminals().find(
          (t) => t.name === target || t.principalId === matched.principalId,
        );
        if (!peer) {
          ctx.ui.notify(
            `"${matched.deviceName}" is not connected right now. A grant is bound to a live agent instance, so connect first.`,
            "warning",
          );
          return;
        }

        const workspaceId = typeof inv.flags.workspace === "string" ? inv.flags.workspace : "*";
        const uses = typeof inv.flags.uses === "string" ? Math.max(1, parseInt(inv.flags.uses, 10) || 1) : 1;
        // No `--for`: the operator's configured grant lifetime, not a literal duplicated here.
        let durationMs = getTimings().grantDefaultMs;
        if (typeof inv.flags.for === "string") {
          const m = inv.flags.for.match(/^(\d+)(s|m|h)?$/);
          if (!m) {
            ctx.ui.notify(
              `"--for ${inv.flags.for}" is not a duration. Use a number with s, m or h, e.g. --for 10m. Nothing was granted.`,
              "warning",
            );
            return;
          }
          const value = parseInt(m[1], 10);
          durationMs = m[2] === "h" ? value * 3_600_000 : m[2] === "s" ? value * 1000 : value * 60_000;
        }

        if (!matched.permissions.execRequest) {
          ctx.ui.notify(
            `"${matched.deviceName}" does not have the execRequest capability. `
            + `Grant it deliberately with /link devices allow ${matched.deviceName} exec, then re-run this.`,
            "warning",
          );
          return;
        }

        // The grant machinery binds a sha256 command digest and refuses any command that does
        // not match it — but only when a digest was recorded. No caller ever recorded one, so
        // `commandDigest` was `undefined`, the comparison was skipped, and a grant nominally
        // bound to "one command" authorised whatever the peer chose at the moment it fired. A
        // digest is now mandatory unless the operator says, in as many words, "any command".
        const boundCommand = typeof inv.flags.command === "string" ? inv.flags.command.trim() : "";
        const unbound = inv.flags.unbound === true;
        if (boundCommand && unbound) {
          ctx.ui.notify(
            "`--command` and `--unbound` contradict each other. Nothing was granted.",
            "warning",
          );
          return;
        }
        if (!boundCommand && !unbound) {
          // Both examples must run as printed, so a device name with a space is quoted as well.
          const device = /\s/.test(target) ? `"${target}"` : target;
          ctx.ui.notify(
            "A command grant must be bound to the exact command it authorises, in quotes when it "
            + "contains a space:\n"
            + `  /link grant ${device} --command "npm test"\n`
            + "An unbound grant authorises ANY command the peer chooses for its lifetime. If you "
            + "mean that, say so:\n"
            + `  /link grant ${device} --unbound\n`
            + "Nothing was granted.",
            "warning",
          );
          return;
        }

        createExecGrant(matched.principalId, peer.agentInstanceId, matched.deviceName, {
          workspaceId,
          command: boundCommand || undefined,
          allowUnboundCommand: unbound,
          durationMs,
          maxUses: uses,
        });
        ctx.ui.notify(
          `Command grant issued to "${matched.deviceName}" (agent ${peer.name}).\n`
          + `  workspace ${workspaceId} · ${Math.ceil(durationMs / 60000)}m · ${uses} use(s)\n`
          + `  command ${boundCommand ? `"${boundCommand}" (sha256-bound)` : "ANY (--unbound)"}\n`
          + `  ${MUTATION_GUARD_ADVISORY}`,
          "warning",
        );
        return;
      }

      case "revoke": {
        const target = inv.positionals[0];
        if (!target) {
          const count = revokeAllGrants("Manual revoke all");
          ctx.ui.notify(`Revoked ${count} active command grant(s). Paired devices are unchanged.`, "info");
          return;
        }
        const matched = getPairedDevice(target);
        if (!matched) {
          ctx.ui.notify(`Device "${target}" not found.`, "error");
          return;
        }
        const grants = revokeGrantsForPrincipal(matched.principalId, undefined, "Manual revocation");
        const unpaired = linkNode ? linkNode.revokeDevice(matched.principalId) : removePairedDevice(matched.principalId);
        ctx.ui.notify(
          `"${matched.deviceName}": ${grants} grant(s) revoked, ${unpaired ? "device unpaired and disconnected" : "device record not found"}.`,
          "info",
        );
        return;
      }

      case "shared": {
        // The receipt is rendered from the audit log, which is the only record of what actually
        // left this machine. Every type below is one that src/ really emits.
        const auditFile = path.join(getOmpDir(), "audit.log");
        let readable = true;
        if (fs.existsSync(auditFile)) {
          try {
            fs.accessSync(auditFile, fs.constants.R_OK);
          } catch {
            readable = false;
          }
        }
        if (!readable) {
          ctx.ui.notify(
            `${auditFile} exists but cannot be read, so no receipt can be shown. `
            + `Fix its permissions (it should be 0600 and owned by you).`,
            "error",
          );
          return;
        }

        const limitFlag = typeof inv.flags.limit === "string" ? parseInt(inv.flags.limit, 10) : NaN;
        if (typeof inv.flags.limit === "string" && (!Number.isInteger(limitFlag) || limitFlag < 1)) {
          ctx.ui.notify(`"--limit ${inv.flags.limit}" is not a positive whole number.`, "warning");
          return;
        }
        const limit = Number.isInteger(limitFlag) ? Math.min(limitFlag, 200) : 15;

        const events = readAuditLogs(2000);
        const matching = events.filter((e) => RECEIPT_EVENT_TYPES[String(e.type)] === true);
        const recent = matching.slice(-limit);
        // "Nothing recorded" and "nothing could be recorded" look identical to a user, and only
        // one of them means their machine is safe. Never print the reassuring one for the other.
        const receiptLog = getAuditLogStatus();
        if (recent.length === 0) {
          ctx.ui.notify(
            receiptLog.writable
              ? `No sharing or authorization decision is recorded yet.\nRecord: ${auditFile}`
              : `The audit log could not be written, so this receipt is incomplete and may be `
                + `missing decisions that were made.\nReason: ${receiptLog.error}\n`
                + `Fix write access to ${path.dirname(receiptLog.path)}, or set OMP_DIR to a writable directory, then run /link doctor.`,
            receiptLog.writable ? "info" : "error",
          );
          return;
        }
        const lines = recent.map((e) => {
          const when = new Date(Number(e.timestamp)).toISOString().slice(11, 19);
          const who = receiptField(e.peer || e.displayName || e.principalId || e.target || e.from || "unknown");
          // A grant with no digest authorises any command. Older builds wrote no `unbound` field,
          // and every grant they recorded without a digest was unbound too.
          const unbound = e.type === "grant_created" && (e.unbound === true || !e.commandDigest);
          return `  ${when}Z ${String(e.type).padEnd(28)} ${who}${unbound ? "  UNBOUND: any command" : ""}`;
        });
        ctx.ui.notify(
          `Security decisions on this machine (${recent.length} of ${matching.length} recorded):\n${lines.join("\n")}\n\n`
          + (receiptLog.writable
            ? ""
            : `WARNING: the audit log is not writable (${receiptLog.error}), so newer decisions are missing.\n`)
          + `Note: a served inspection RPC is not logged individually; denials are.\n`
          + `Full record: ${auditFile}\n`
          + `Revoke every live command grant: /link revoke`,
          receiptLog.writable ? "info" : "warning",
        );
        return;
      }

      case "doctor": {
        const id = getOrCreateDeviceIdentity();
        const lines: string[] = ["omp-link doctor"];
        lines.push(`  version            ${getVersion()} (protocol 5)`);
        lines.push(`  device principal   ${id.principalId}`);
        lines.push(`  state directory    ${getOmpDir()}`);
        lines.push(`  paired devices     ${loadPairedDevices().size}`);
        if (wasPairedStoreReset()) {
          lines.push("  NOTE               the paired-device store was reset by an upgrade; re-pair your devices");
        }

        // Measured, not asserted.
        const state = linkState();
        lines.push(`  link state         ${state}`);
        if (linkNode?.role === "hub") {
          lines.push(`  listening          ${linkNode.bindHost}:${linkNode.port}`);
          if (linkNode.loopbackOnly) {
            lines.push(`                     ${loopbackOnlyNotice(linkNode.bindHost, linkNode.port)}`);
          }
        }
        const probe = await findLocalHub();
        lines.push(`  port ${DEFAULT_PORT}         ${probe ? `omp-link hub, room ${probe.roomId || "unknown"}` : "no omp-link hub responded"}`);
        if (linkNode?.role === "client") {
          const negotiated = linkNode.getNegotiatedProtocol();
          lines.push(`  tls to host        ${negotiated || "not connected"}`);
          const hub = linkNode.getHubIdentity();
          lines.push(`  host identity      ${hub ? `${hub.principalId.slice(0, 28)}… pinned` : "unverified"}`);
        }
        const net = getNetworkInfo();
        lines.push(`  network            ${networkMode} · lan ${net.lanIps[0] || "none"} · tailscale ${net.tailscaleIp || "not detected"}`);
        // The extension's own plan, never the node's: index.ts hands its resolved mode to
        // LinkNode as an option, so the node's plan always says "option".
        lines.push(`  bind decided by    ${bindPlan.modeSource} (unset networkMode means loopback: other machines cannot join)`);
        // Re-read rather than reuse the load from activation: doctor must describe the file as
        // it is right now, including a fix the user just made.
        const configNow = loadConfig();
        const configOrigin = configNow.exists && !configNow.usedDefaults ? "file values" : "defaults";
        lines.push(`  config             ${configNow.path} (${configOrigin} in force)`);
        if (configNow.warning) {
          lines.push(`  config problem     ${configNow.warning}`);
        }
        lines.push(`  audit events       ${readAuditLogs(50).length} recent`);
        // A log that cannot be written makes every "no denials recorded" line a lie.
        const auditStatus = getAuditLogStatus();
        if (!auditStatus.writable) {
          lines.push(`  AUDIT LOG          NOT WRITABLE — security decisions are not being recorded`);
          lines.push(`                     ${auditStatus.error}`);
          lines.push(`                     Fix write access to ${path.dirname(auditStatus.path)} or set OMP_DIR to a writable directory.`);
        }
        // Writable is not private: the log holds exec command text and every pairing and grant
        // decision, and a mode that could not be tightened stays open to other users.
        if (auditStatus.modeWarning) {
          lines.push(`  AUDIT LOG MODE     ${auditStatus.modeWarning}`);
          lines.push(`                     Restrict it to its owner (chmod 600), or set OMP_DIR to a filesystem that keeps file modes.`);
        }
        // Rotation is best-effort: a throw mid-rotation leaves the log unrotated, not
        // unwritten, and the appends continue — the warning is how the operator finds out.
        if (auditStatus.rotationWarning) {
          lines.push(`  AUDIT LOG ROTATION ${auditStatus.rotationWarning}`);
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      default:
        // Every agent-surface verb above has a case; this can only be a registry entry with no
        // handler, which is a bug in this file rather than something the user did wrong.
        ctx.ui.notify(
          `"/link ${inv.command}" is listed in the command registry but this build has no handler `
          + `for it. Nothing was done. Run /link help for what works.`,
          "error",
        );
    }
  }

  /**
   * A throw out of a command handler surfaces as an extension crash in the middle of a session,
   * which is a worse outcome than any single command failing. Local faults (an unwritable state
   * directory is the common one) are reported as what they are.
   */
  async function safeRunCommand(rawArgs: string, ctx: ExtensionContext, forced?: string): Promise<void> {
    try {
      await runCommand(rawArgs, ctx, forced);
    } catch (err: unknown) {
      const verb = forced || rawArgs.trim().split(/\s+/)[0] || "status";
      const message = err instanceof Error ? err.message : String(err);
      ctx.ui.notify(
        `/link ${verb} stopped on a local error: ${message}\n`
        + `  This is an omp-link fault on this machine, not a decision about a peer.\n`
        + `  Check that the state directory is readable and writable: ${getOmpDir()}`,
        "error",
      );
    }
  }

  /** The registry already knows every verb and what it does; offer them while typing. */
  function verbCompletions(argumentPrefix: string) {
    const typed = argumentPrefix.trimStart().toLowerCase();
    if (typed.includes(" ")) return null;
    return COMMANDS.filter((spec) => spec.surface !== "cli" && spec.name.startsWith(typed)).map((spec) => ({
      value: spec.name,
      label: spec.usage,
      description: spec.summary,
    }));
  }

  pi.registerCommand("link", {
    description: "Coordinate this terminal with other agents. Usage: /link [command]",
    getArgumentCompletions: verbCompletions,
    handler: async (args, ctx) => safeRunCommand(args, ctx),
  });

  // Legacy aliases delegate to the same parser; they never carry their own logic.
  for (const spec of COMMANDS) {
    if (spec.surface === "cli") continue;
    for (const alias of spec.aliases) {
      // `--help` and friends are CLI flag spellings, not slash commands.
      if (alias.startsWith("-")) continue;
      pi.registerCommand(alias, {
        description: `${spec.summary} (alias for /link ${spec.name})`,
        handler: async (args, ctx) => safeRunCommand(args, ctx, spec.name),
      });
    }
  }

  // `--link` is advertised as "connect to link on startup", so it has to actually do it.
  // Both host APIs are probed before use: an exception here runs before the renderer is
  // registered and would take the whole extension down with it.
  //
  // The flag is read in the handler, not at load: omp (18.3.5, verified) and Pi make CLI flag
  // values readable only after every extension has loaded, so a load-time read saw the default
  // `false` and `omp --link` never resumed the room. `--link-name` has the same timing.
  if (typeof pi.on === "function") {
    pi.on("session_start", async (_event, ctx) => {
      adoptLateLinkName();
      if (wakeEnabled() && !lastContext && ctx) lastContext = ctx;
      // Once per terminal: a later session_start (if a host emits one) must not re-join a live link.
      if (readFlag("link") !== true || usable()) return;
      lastContext = ctx;
      await resumeRoom(ctx);
    });

    // `--link-wake` needs to know whether a turn is running. The host's context answers that
    // (isIdle); these events supply a context early and a fallback view, and release messages
    // that waited for a wake's turn to start. Without wake they do nothing.
    pi.on("agent_start", async (_event, ctx) => {
      if (!wakeEnabled()) return;
      turnRunning = true;
      if (!lastContext && ctx) lastContext = ctx;
      if (wakeStarting) wakeSettled(true);
    });
    pi.on("agent_end", async (_event, ctx) => {
      if (!wakeEnabled()) return;
      turnRunning = false;
      if (!lastContext && ctx) lastContext = ctx;
      if (wakeStarting) wakeSettled(false);
    });

    // Presence and read receipts. Events only: nothing here starts a turn or spends a token.
    if (presence) {
      pi.on("session_start", async (_event, ctx) => {
        presenceCtx = ctx;
        presence.update({ state: "idle", ...presenceFacts() });
      });
      pi.on("agent_start", async (_event, ctx) => {
        presenceCtx = ctx;
        presence.update({ state: "working", lastErrorCode: null, ...presenceFacts() });
      });
      pi.on("agent_end", async (event: { messages?: Array<{ role?: string; stopReason?: string }> }, ctx) => {
        presenceCtx = ctx;
        const last = [...(event.messages ?? [])].reverse().find((m) => m.role === "assistant");
        const failed = last?.stopReason === "error";
        presence.update({
          state: failed ? "error" : "idle",
          lastTurnEndedAt: Date.now(),
          ...(failed ? { lastErrorCode: "provider-error" } : {}),
          ...(presenceSendsLastDone ? { lastDone } : {}),
          ...presenceFacts(),
        });
      });
      pi.on("after_provider_response", async (event: { status?: number }) => {
        if (typeof event.status === "number" && event.status >= 400) {
          presence.update({ state: "error", lastErrorCode: `http-${event.status}` });
        }
      });
      pi.on("model_select", async () => {
        presence.update({ ...presenceFacts() });
      });
      pi.on("session_shutdown", async () => {
        presence.stop();
      });
    }
    pi.on("message_start", async (event: any) => {
      const m = event?.message as { role?: string; customType?: string; details?: { id?: unknown } } | undefined;
      if (m?.role === "custom" && m.customType === "link" && typeof m.details?.id === "string") unreadIds.add(m.details.id);
    });
    pi.on("turn_start", async () => {
      if (unreadIds.size === 0) return;
      const ids = [...unreadIds];
      unreadIds.clear();
      for (const id of ids) void linkNode?.reportReceipt(id, "read");
    });
  }

  pi.registerMessageRenderer("link", (message, _options, theme) => {
    const details = message.details as Record<string, unknown> | undefined;
    if (details && typeof details.text === "string") {
      // Rebuild from `details` so the accreditation is not painted twice.
      const { header, quoted } = framePeerMessageParts(
        details.from as string | undefined,
        details.originPrincipalId as string | undefined,
        details.text,
      );
      return new Text(theme.fg("accent", header) + " " + theme.fg("text", quoted), 0, 0);
    }
    // A message written by an older build carried no details; render the content as it was.
    return new Text(theme.fg("text", String(message.content)), 0, 0);
  });
}
