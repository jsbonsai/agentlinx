/**
 * `omp-link serve` — a headless hub, run from a shell with no agent attached.
 *
 * The Pi extension hosts rooms inside a terminal pane, and the MCP server is a client and
 * nothing else (AGENTS.md invariant 29). This module gives an operator one hub per machine,
 * loopback first (F15), that a supervising app or `systemd --user` unit can drive: a pid file, signal
 * handling, JSON events with `--json`, and a pairing request whose four SAS words are printed
 * on stderr and nothing else.
 *
 * The served room is remembered in `link.json` exactly like `/link create` (rooms +
 * `currentRoomId`), so its id is stable across restarts and a sibling terminal's `/link on` or
 * the MCP attach resume it — a hub a room nobody can find again is no hub at all. The record
 * carries `hostedBy: "serve"`, so a sibling joins it and never hosts or rewrites it (B1). It does NOT
 * surface its pid in `status`/`doctor`, and ships no service unit. It approves, denies and
 * invites nothing (invariant 31): a pairing request prints its code and expires unanswered, so
 * nothing in this file calls `approvePairing`, `denyPairing` or `createInvite`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { EXIT, getVersion } from "./command-registry.mjs";
import { getTimings, loadConfig, updateConfig, type NetworkMode } from "./config.js";
import { DEFAULT_PORT, hubAdvertisedHost } from "./discovery.js";
import { atomicWriteSecureFile, getOmpDir, getOrCreateDeviceIdentity } from "./identity.js";
import { closeAuditLog, setAuditAgentInstanceId } from "./audit.js";
import { LinkNode } from "./link-node.js";

export interface ServeOptions {
  /** `loopback` when unset: the ordinary ladder decides inside LinkNode (F15). */
  networkMode?: NetworkMode;
  /** The room's human label, local only, never on the wire. */
  room?: string;
  /** This hub's display name; a sibling terminal on the same machine must not share it. */
  terminalName?: string;
  /** Hub policy: hold every n-th message of a thread for the owner; 50 is the hard stop. */
  holdEvery?: number;
  /** 0 binds a free port (tests, a second hub on one box). */
  port?: number;
  /**
   * Permit a wildcard `--bind 0.0.0.0`/`::` (every interface). Refused without it; a plain
   * `--network lan` never binds a wildcard and needs no flag.
   */
  allowAnyInterface?: boolean;
  /**
   * `--bind <addr>`: listen on this one address instead of the one `networkMode` picks. Unset,
   * LinkNode's own ladder decides (AGENTLINX_BIND, link.json, then the mode's default).
   */
  bindHost?: string;
  /** One JSON object per line on stdout instead of the human banner. */
  json?: boolean;
  /** Suppress stdout banner/events (used when embedded inside `agentlinx up`). */
  silent?: boolean;
  /** State root override, threaded exactly like `identity.ts`. */
  customOmpDir?: string;
  /**
   * Every hub event as it happens, in the same shape `--json` prints: names, kinds and counts,
   * never message text and never the SAS (invariant 31). `agentlinx up` feeds its event stream
   * from this, so a dashboard is told about a change instead of asking for it on a timer.
   */
  onEvent?: (event: ServeEvent) => void;
}

export interface ServeEvent {
  event: "peers" | "message" | "routed" | "thread" | "pairing_request" | "pairing_closed" | "notice" | "devices";
  [key: string]: unknown;
}

export interface ServeHandle {
  node: LinkNode;
  pidFile: string;
  /** Stop like a signal did. Resolves once cleanup finished. */
  stop(reason: string): Promise<void>;
  /** Resolves with the exit code, 0 after a clean stop; never rejects. */
  done: Promise<number>;
}

/** A start failure with a CLI exit code: 3 (unavailable) or 4 (refused). Any other throw is 1. */
export class ServeStartError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Same rule as `pidAlive` in bin/omp-link.mjs: EPERM means the pid exists but is not ours. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as { code?: string })?.code === "EPERM";
  }
}

/**
 * The pid in `<ompDir>/serve.pid` when that process is alive, else null (no file, garbage, or a
 * stale pid). Sibling terminals read it too: a live serve owns its room (`isServeHostedRoom`).
 */
export function runningServePid(ompDir: string): number | null {
  try {
    const contents = fs.readFileSync(path.join(ompDir, "serve.pid"), "utf8").trim();
    if (contents === "") return null;
    const pid = Number(contents);
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** Mirror of `plainLine` (bin/omp-link.mjs): peer text is data, bounded to printable ASCII. */
function bound(value: string, maxLength: number): string {
  const stripped = String(value).replace(/[^\x20-\x7E]/g, "");
  return stripped.length > maxLength ? `${stripped.slice(0, maxLength - 3)}...` : stripped;
}

const WATCHDOG_INTERVAL_MS = 1_000;
const HARD_EXIT_MS = 10_000;
/** `sanitizeDisplayName` truncates at 64; leave room for the suffix instead of losing it. */
const MAX_NAME_BASE_LENGTH = 59;

export async function startServe(options: ServeOptions = {}): Promise<ServeHandle> {
  // Module-scoped paths (the audit log in `src/audit.ts`) resolve through `getOmpDir()`, which
  // reads `process.env.OMP_DIR` — not through `options.customOmpDir`. Point the whole process
  // at the requested state root before anything resolves a path, so `serve --omp-dir` moves the
  // audit log with everything else instead of leaving it under the default dir (L7). The flag
  // wins over an ambient OMP_DIR, exactly as it wins over every other channel.
  if (options.customOmpDir) {
    if (process.env.AGENTLINX_DIR !== options.customOmpDir) process.env.AGENTLINX_DIR = options.customOmpDir;
    if (process.env.OMP_DIR !== options.customOmpDir) process.env.OMP_DIR = options.customOmpDir;
  }
  const ompDir = options.customOmpDir || getOmpDir();
  const timings = getTimings(options.customOmpDir);
  const pidFile = path.join(ompDir, "serve.pid");
  const json = options.json === true;
  const port = options.port ?? DEFAULT_PORT;
  const holdEvery = options.holdEvery ?? 10;
  const room = options.room && options.room.trim() !== "" ? options.room : "link";

  // The pid file is for operators (and a later `status`/`doctor`), not the real mutex: the port
  // is that. A live pid means a sibling serve of this machine is running; a dead one is stale
  // and overwritten. Never signal it — `cleanup` owns killing.
  const existingPid = runningServePid(ompDir);
  if (existingPid !== null) {
    throw new ServeStartError(EXIT.REFUSED, `already serving from ${ompDir} (pid ${existingPid}); stop it first`);
  }

  // A hub with no project must have nothing for a peer to inspect, whatever that peer is later
  // granted (SECURITY.md §4): an empty, private, dedicated workspace is registered as `default`.
  const workspaceRoot = path.join(ompDir, "serve-workspace");
  try {
    fs.mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 });
  } catch {}

  const loaded = loadConfig(options.customOmpDir);
  const baseName = options.terminalName || loaded.config.terminalName || os.hostname() || "omp-node";
  // A distinct agent, so a distinct name: the operator's own terminal and this hub on one
  // machine share a device certificate, and `uniqueDisplayName` would suffix one of them.
  const terminalName = options.terminalName
    ? options.terminalName
    : `${baseName.slice(0, MAX_NAME_BASE_LENGTH)}-hub`;

  // A room is (roomId, hub principalId): this device's own "lab" on record is the same room
  // and keeps its id (stable across restarts — the whole point of running it headless), while
  // another machine's "lab" is a different room and is never reused. The constructor reads the
  // same identity files again (invariant 25 keeps both reads in agreement).
  const identity = getOrCreateDeviceIdentity(options.customOmpDir);
  const remembered = (loaded.config.rooms || []).find(
    (r) => r.label === room && r.hubPrincipalId === identity.principalId,
  );

  const node = new LinkNode({
    networkMode: options.networkMode,
    port,
    terminalName,
    sessionId: room,
    roomId: remembered?.roomId,
    // Never true here and there is no flag for it (invariant 15): exec is a local-user grant,
    // not something a headless, un-watchable process may hand out.
    allowRemoteExec: false,
    allowAnyInterface: options.allowAnyInterface,
    ...(options.bindHost ? { bindHost: options.bindHost } : {}),
    workspaceRoot,
    customOmpDir: options.customOmpDir,
    holdEvery,
  });

  // Sibling terminals on one machine share audit.log; stamp this daemon's lines (invariant 28).
  setAuditAgentInstanceId(node.agentInstanceId);

  // ── Output ──────────────────────────────────────────────────────────────────

  function emitJson(payload: object): void {
    try {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } catch {}
  }

  function stderrLine(line: string): void {
    try {
      process.stderr.write(`${line}\n`);
    } catch {}
  }

  const note = (line: string): void => stderrLine(`[omp-link serve] ${line}`);
  // Routine events (roster, message counts, thread decisions, notices). An embedder that takes
  // them through `onEvent` renders them itself; pairing requests always use `note`, because the
  // SAS on stderr is the operator's interface and must never depend on an embedder.
  const embedded = options.silent === true && options.onEvent !== undefined;
  const chatter = (line: string): void => {
    if (!embedded) note(line);
  };

  // Notifications that fire inside startHub (the loopback-only notice) arrive before the banner
  // has printed; hold them so output stays ordered, never drops them.
  let started = false;
  let stopping = false;
  const pendingNotices: string[] = [];

  /** Events stop at `stopping`, or the shutdown roster rebroadcast prints a peers line after it. */
  const emitting = (): boolean => started && !stopping;

  /** Hand an event to the embedding process. A throwing listener must never take the hub down. */
  const tap = (event: ServeEvent): void => {
    if (!options.onEvent) return;
    try {
      options.onEvent(event);
    } catch {}
  };

  // ── Node wiring ─────────────────────────────────────────────────────────────

  node.onNotification = (message, level) => {
    if (!started) {
      pendingNotices.push(`${level}: ${message}`);
      return;
    }
    if (!emitting()) return;
    tap({ event: "notice", level, message });
    if (json) emitJson({ event: "notice", level, message });
    else chatter(`${level}: ${message}`);
  };

  node.onTerminalsChanged = (names) => {
    if (!emitting()) return;
    tap({ event: "peers", names });
    if (json) emitJson({ event: "peers", names });
    else chatter(`peers: ${names.join(", ")}`);
  };

  node.onMessage = (msg) => {
    if (!emitting()) return;
    const from = bound(String(msg.from || "peer"), 64);
    const chars = typeof msg.text === "string" ? msg.text.length : 0;
    // The count, never the text: the body belongs to a 0600 journal, not to a journald line.
    tap({ event: "message", from, chars });
    if (json) emitJson({ event: "message", from, chars });
    else chatter(`message from ${from} (${chars} chars)`);
  };

  // Every routed chat or direct message, for an embedder's live view: names, a count and the
  // outcome. It is not printed (a busy room would drown the operator's terminal) and it never
  // carries text (invariant 31).
  node.onRouted = (ev) => {
    if (!emitting()) return;
    tap({ event: "routed", from: bound(String(ev.from), 64), to: bound(String(ev.to), 64), chars: ev.chars, outcome: ev.outcome });
  };

  // Kind, names and character counts only — never the text (invariant 31), same as onMessage.
  node.onThreadEvent = (ev) => {
    if (!emitting()) return;
    const a = bound(String(ev.pair[0]), 64);
    const b = bound(String(ev.pair[1]), 64);
    const chars = ev.chars ?? 0;
    tap({
      event: "thread",
      kind: ev.kind,
      pair: [a, b],
      id: ev.id ? bound(String(ev.id), 64) : undefined,
      from: ev.from ? bound(String(ev.from), 64) : undefined,
      to: ev.to ? bound(String(ev.to), 64) : undefined,
      chars,
    });
    if (json) {
      emitJson({
        event: "thread",
        kind: ev.kind,
        pair: [a, b],
        id: ev.id ? bound(String(ev.id), 64) : undefined,
        from: ev.from ? bound(String(ev.from), 64) : undefined,
        to: ev.to ? bound(String(ev.to), 64) : undefined,
        chars,
      });
    } else {
      chatter(`thread ${ev.kind}: ${a} ↔ ${b} (${chars} chars)`);
    }
  };

  // Req ids so `pairing_closed` can name the request the approval/denial answers. Neither
  // callback can fire while serve approves nothing, but they are wired on purpose.
  const pairingIds = new Map<string, number>();

  node.onPairingRequested = (req) => {
    pairingIds.set(req.fingerprint, req.id);
    const displayName = bound(String(req.displayName || "peer"), 64);
    const host = bound(String(req.host || "unknown"), 128);
    const shortFp = `${String(req.fingerprint).slice(0, 5)}:…`;
    const seconds = Math.round(timings.pairingWindowMs / 1000);
    note(
      `pairing request #${req.id} from "${displayName}" at ${host} (${shortFp})\n`
      + `  Compare this code on BOTH screens: ${req.sasCode}\n`
      + `  No approve verb exists yet; this request expires in ${seconds} s. To add a device, run`
      + ` \`agentlinx invite\` here and paste the join line it prints on that device.`,
    );
    // The code appears on stderr only, in both modes, like link_status publishes sasAvailable
    // and not the code itself — nothing here puts the SAS on the wire, in a file or on stdout.
    tap({ event: "pairing_request", id: req.id, displayName, host, expiresInMs: timings.pairingWindowMs });
    if (json) {
      emitJson({
        event: "pairing_request",
        id: req.id,
        displayName,
        host,
        fingerprint: req.fingerprint,
        expiresInMs: timings.pairingWindowMs,
      });
    }
  };

  node.onPairingApproved = (device) => {
    tap({ event: "pairing_closed", id: pairingIds.get(device.fingerprint) ?? null, outcome: "approved" });
    if (json) emitJson({ event: "pairing_closed", id: pairingIds.get(device.fingerprint) ?? null, outcome: "approved" });
    else note(`pairing closed: #${pairingIds.get(device.fingerprint) ?? "?"} approved`);
  };

  node.onPairingDenied = (id) => {
    tap({ event: "pairing_closed", id, outcome: "denied" });
    if (json) emitJson({ event: "pairing_closed", id, outcome: "denied" });
    else note(`pairing closed: #${id} denied`);
  };

  // The refusal travels in the caller's own compact_response{reason} shape (invariant 4).
  node.onCompactRequest = async () => ({ ok: false, reason: "a headless hub has no context to compact" });

  // ── Start ───────────────────────────────────────────────────────────────────

  try {
    await node.startHub();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const errno = (err as { code?: string })?.code;
    if (errno === "EADDRINUSE" || /Address already in use/.test(message)) {
      // A LAN or tailnet hub also listens on 127.0.0.1 at the same port; name that socket when
      // it is the one that clashed, or the operator looks for a LAN listener that is not there.
      const where = (err as { loopbackTwin?: boolean })?.loopbackTwin === true
        ? ` on 127.0.0.1 (a ${node.networkMode} hub also listens on loopback so this machine's own tools reach it)`
        : "";
      throw new ServeStartError(
        EXIT.UNAVAILABLE,
        `port ${port} is already in use${where}; run "omp-link doctor" for diagnostics.`,
      );
    }
    if (message.includes("Tailscale")) {
      throw new ServeStartError(EXIT.UNAVAILABLE, message);
    }
    if (message.includes("no LAN address")) {
      throw new ServeStartError(EXIT.UNAVAILABLE, message);
    }
    if (message.includes("allow-any-interface")) {
      throw new ServeStartError(EXIT.REFUSED, message);
    }
    throw err;
  }

  // Only after the bind resolved: a failed bind must leave no pid file behind.
  atomicWriteSecureFile(pidFile, `${process.pid}\n`);

  // Like `/link create`, the served room becomes the machine's remembered current room: both
  // local attach paths (`/link on`, the MCP attach) resume it, and the next `serve --room`
  // with the same label reuses its id. Best-effort: failing to remember must not take a
  // listening hub down, and the merge runs under the paired-store lock so a sibling's room
  // list (a concurrent `/link create`) is not overwritten with a stale copy (L6).
  const hostIp = hubAdvertisedHost(node);
  try {
    updateConfig((fresh) => {
      const rooms = (fresh.rooms || []).filter((r) => r.roomId !== node.roomId);
      rooms.push({
        roomId: node.roomId,
        label: room,
        hubPrincipalId: node.identity.principalId,
        hubFingerprint: node.identity.fingerprint,
        endpoint: `${hostIp}:${node.port}`,
        lastJoinedAt: Date.now(),
        // Siblings read this mark and never host or rewrite the room themselves (B1).
        hostedBy: "serve",
      });
      return { rooms, currentRoomId: node.roomId };
    }, options.customOmpDir);
  } catch (err) {
    note(`could not remember the room in link.json: ${err instanceof Error ? err.message : String(err)}`);
  }

  let settledDone = false;
  let fulfillDone: (code: number) => void = () => {};
  const done = new Promise<number>((resolve) => { fulfillDone = resolve; });
  function settleDone(code: number): void {
    if (settledDone) return;
    settledDone = true;
    fulfillDone(code);
  }

  function removePidFileIfOurs(): void {
    try {
      if (fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
        fs.rmSync(pidFile, { force: true });
      }
    } catch {}
  }

  let hardExit: NodeJS.Timeout | null = null;
  let watchdog: NodeJS.Timeout | null = null;

  async function stop(reason: string): Promise<void> {
    if (stopping) return;
    stopping = true;
    if (watchdog) clearInterval(watchdog);
    if (hardExit === null) {
      hardExit = setTimeout(() => process.exit(1), HARD_EXIT_MS);
      (hardExit as { unref?: () => void }).unref?.();
    }
    if (json) emitJson({ event: "stopping", signal: reason });
    else note(`stopping (${reason})`);
    try {
      await node.stop();
    } catch {}
    removePidFileIfOurs();
    closeAuditLog();
    // The hard exit bounds a stop that hangs. This one finished, so disarm it: left armed it
    // fires ten seconds later in whatever process embedded this hub (`agentlinx up` stopping one
    // room, a test that starts several) and takes that process down with exit code 1.
    if (hardExit) clearTimeout(hardExit);
    hardExit = null;
    settleDone(0);
  }

  const onSignal = (signal: string): void => {
    if (stopping) {
      // A second signal during the stop wins: exit at once.
      process.exit(1);
      return;
    }
    void stop(signal);
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as NodeJS.Signals[]) {
    process.on(signal, () => onSignal(signal));
  }

  // The banner — the only stdout in human mode.
  const modePhrase = ({
    option: "decided by --network",
    flag: "decided by --bind",
    env: "decided by AGENTLINX_NETWORK / OMP_LINK_NETWORK",
    config: "decided by link.json",
    mode: "restated by mode",
  } as Record<string, string>)[node.bindPlan.modeSource] ?? "decided by default";

  const pad = (label: string, width: number): string =>
    label.length >= width ? label : label + " ".repeat(width - label.length);
  const bannerLine = (label: string, value: string): string => `  ${pad(label, 12)}${value}`;

  const listen = node.listenAddresses();
  const listenPhrase =
    listen.length === 1
      ? `${listen[0]}:${node.port}`
      : `${listen.join(", ")} (port ${node.port})`;

  if (options.silent === true) {
    // Embedded caller (e.g. `agentlinx up`) owns stdout formatting.
  } else if (json) {
    emitJson({
      event: "listening",
      version: getVersion(),
      pid: process.pid,
      pidFile,
      port: node.port,
      bindHost: node.bindHost,
      networkMode: node.networkMode,
      modeSource: node.bindPlan.modeSource,
      loopbackOnly: node.bindPlan.loopbackOnly,
      listen,
      roomId: node.roomId,
      room,
      name: node.terminalName,
      principalId: node.identity.principalId,
      fingerprint: node.identity.fingerprint,
      endpoint: `${hostIp}:${node.port}`,
      holdEvery,
      discovery: node.udpDiscoveryStatus(),
    });
  } else {
    try {
      process.stdout.write(
        [
          `agentlinx serve v${getVersion()}`,
          bannerLine("room", `"${room}"  ${node.roomId}`),
          bannerLine("listening", `${listenPhrase}  (${node.networkMode}, ${modePhrase})`),
          bannerLine("bound", node.bindHost),
          bannerLine("name", node.terminalName),
          bannerLine("identity", node.identity.principalId),
          bannerLine("hold every", holdEvery === 0
            ? "off  (nothing is held and no thread stops)"
            : `${holdEvery}  (the 50th message since the owner spoke stops the thread)`),
          bannerLine("pid file", pidFile),
          "",
        ].join("\n"),
      );
    } catch {}
  }
  started = true;
  for (const pending of pendingNotices.splice(0, pendingNotices.length)) {
    if (json) {
      const sep = pending.indexOf(": ");
      emitJson({ event: "notice", level: pending.slice(0, sep), message: pending.slice(sep + 2) });
    } else {
      chatter(pending);
    }
  }

  // `handleServerError` after a successful start tears the node down (role -> disconnected)
  // and this process would sit idle holding the pid file. A 1 s check resolves `done` with 1
  // so a supervisor restarts it; `done` resolves 0 on every deliberate stop.
  watchdog = setInterval(() => {
    if (stopping) return;
    if (node.role !== "hub") {
      if (watchdog) clearInterval(watchdog);
      if (json) emitJson({ event: "error", code: "hub_lost" });
      else note("hub_lost");
      removePidFileIfOurs();
      closeAuditLog();
      settleDone(1);
    }
  }, WATCHDOG_INTERVAL_MS);

  return { node, pidFile, stop, done };
}