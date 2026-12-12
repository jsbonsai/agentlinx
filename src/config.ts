/**
 * omp-link configuration and operational tunables — the single source of truth for both.
 *
 * ## The file
 *
 * `<OMP_DIR>/link.json`, written by `atomicWriteSecureFile` (0600). It is *state*, not a secret:
 * losing it costs the room list and the terminal name, nothing cryptographic. Paired devices and
 * the device key live elsewhere and are never mirrored here.
 *
 * ```jsonc
 * {
 *   "configVersion": 1,               // CONFIG_SCHEMA_VERSION; absent in files written by <= 3.4.0
 *   "terminalName": "mac-studio",     // display name; --link-name still wins for one launch
 *   "network": "lan",                 // "loopback" | "lan" | "tailscale"; absent = "loopback" (F15)
 *   "currentRoomId": "…uuid…",        // must match a rooms[] entry to be usable
 *   "rooms": [                        // RoomRecord[]; entries that cannot route are dropped
 *     { "roomId": "…", "label": "backend", "hubPrincipalId": "…", "hubFingerprint": "…",
 *       "endpoint": "192.168.1.5:9900", "lastJoinedAt": 1757462400000 }
 *     // + "hostedBy": "serve" on a room `omp-link serve` hosts; siblings never take it over
 *   ],
 *   "timings": { "heartbeatIntervalMs": 20000 }   // optional; per-key override of DEFAULT_TIMINGS
 * }
 * ```
 *
 * Rules this module guarantees, because a config file is the one thing a stranger cloning the
 * repo will hand-edit:
 *
 * 1. **Loading never throws.** Missing, empty, truncated, `null`, an array, a string, a `rooms`
 *    object instead of a list — every one of those yields `DEFAULT_TIMINGS` plus an untouched
 *    default config and a human-readable `warning` that names the next action. An extension that
 *    cannot load because of a stray comma is worse than one with no rooms remembered.
 * 2. **Unknown keys are preserved.** Other tools write here; a round trip through `saveConfig`
 *    must not silently amputate keys this build does not know about.
 * 3. **A v3.4.0 file (no `configVersion`) is migrated silently and forward.** Its shape is a
 *    strict subset of v1, so there is nothing to warn about and nothing a user could do with the
 *    warning. This is deliberate and is *not* the paired-device store's policy: that store is a
 *    security oracle whose pre-v3 records were forgeable, so it is archived and reset rather than
 *    migrated (`PAIRED_DEVICES_SCHEMA_VERSION`). A room list is not an authorization decision —
 *    joining a room still requires a pinned fingerprint — so a silent forward migration is
 *    correct here and a scary prompt would only teach the user to ignore prompts.
 * 4. **A file from a newer build is preserved, not rewritten.** Values still validate individually
 *    and the user is told once, so downgrading a terminal for a demo does not eat its rooms.
 *
 * ## The tunables
 *
 * `LinkTimings` collects the timings that an operator can reasonably want to change on a slow
 * link or a busy machine. Constants that are protocol or safety limits (chunk size, max file
 * size, dedupe cache size, rate-limit windows, roster cap) are deliberately *not* here: they are
 * part of the wire contract or the security model, and a config file must not be able to widen
 * them.
 *
 * `getTimings()` caches per resolved state directory, and callers (`LinkNode`) read it once at
 * construction, so an edit to `link.json` takes effect the next time the terminal starts.
 *
 * Heartbeat semantics are owned by `link-node.ts` and stated here so the two cannot drift: every
 * `heartbeatIntervalMs` a side sends `socket.ping()`; any inbound traffic (a pong or any frame)
 * marks the peer alive; a peer is dropped once `heartbeatMissesBeforeDrop` consecutive intervals
 * elapse with no inbound traffic at all, i.e. the dead-detection budget is
 * `heartbeatIntervalMs * (heartbeatMissesBeforeDrop + 1)` worst case.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { atomicWriteSecureFile, getOmpDir, withPairedStoreLock } from "./identity.js";

/** Bumped only for a change no forward-compatible read can absorb. */
export const CONFIG_SCHEMA_VERSION = 1;

export const CONFIG_FILE_NAME = "link.json";

// ── Network mode and the bind decision (F15) ─────────────────────────────────

/**
 * How a hub is reachable.
 *
 * - `loopback` — binds `127.0.0.1`. **The default.** Only terminals on this machine join.
 * - `lan` — binds this host's LAN address (or the operator's address), reachable from the
 *   local subnet. The plan resolves `0.0.0.0` as a placeholder; `startHub()` replaces it with
 *   a concrete LAN address, because a wildcard bind is reserved for the express
 *   `--allow-any-interface` choice.
 * - `tailscale` — binds this host's `100.x` address.
 *
 * F15 (maintainer decision, option b): a hub listens on loopback unless the operator opts in.
 * "My coordination hub is reachable from the whole subnet" must be a decision someone made,
 * not a side effect of a default nobody read. `lan` and `tailscale` behave exactly as before,
 * except that `lan` now binds a real address instead of every interface.
 */
export type NetworkMode = "lan" | "tailscale" | "loopback";

export const NETWORK_MODES: readonly NetworkMode[] = Object.freeze(["loopback", "lan", "tailscale"]);

/** The safe default: nothing off this machine can reach the hub. */
export const DEFAULT_NETWORK_MODE: NetworkMode = "loopback";

/**
 * What `lan` mode binds when the operator names no address of its own. This is the plan's
 * placeholder, never a real listen: `startHub()` replaces it with this machine's LAN address
 * so that a wildcard (0.0.0.0/::) happens only when an operator names one and passes
 * `--allow-any-interface`.
 */
export const LAN_BIND_HOST = "0.0.0.0";
export const LOOPBACK_BIND_HOST = "127.0.0.1";

/** Launch flag (`--bind <addr>`) and environment channels for the same two decisions. */
export const BIND_HOST_FLAG = "bind";
export const BIND_HOST_ENV = "AGENTLINX_BIND";
export const LEGACY_BIND_HOST_ENV = "OMP_LINK_BIND";
export const NETWORK_MODE_ENV = "AGENTLINX_NETWORK";
export const LEGACY_NETWORK_MODE_ENV = "OMP_LINK_NETWORK";

export function normalizeNetworkMode(value: unknown): NetworkMode | null {
  if (typeof value !== "string") return null;
  const lowered = value.trim().toLowerCase();
  return NETWORK_MODES.find((mode) => mode === lowered) ?? null;
}

/** Loopback in any spelling a host can bind: `127.0.0.1`, `::1`, `[::1]`, `localhost`, or a valid IPv4 in 127.0.0.0/8. */
export function isLoopbackBind(host: string): boolean {
  const value = (host || "").trim().toLowerCase();
  if (value === "localhost" || value === "::1" || value === "[::1]") return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

/** A bind that covers every interface: `0.0.0.0` (IPv4) or any IPv6 all-zeros spelling (`::`, `::0`, `[::]`, `0:0:0:0:0:0:0:0`). */
export function isWildcardBind(host: string): boolean {
  const raw = (host || "").trim().toLowerCase();
  const value = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (value === "0.0.0.0" || value === "::") return true;
  if (value.includes(":") && /^[0:]+$/.test(value)) {
    const parts = value.split(":");
    return parts.every((p) => p === "" || /^0{1,4}$/.test(p));
  }
  return false;
}

/** Where a bind decision came from. Reported by `status`/`doctor` so the operator can see it. */
export type BindSource = "option" | "flag" | "env" | "config" | "mode" | "default";

export interface BindPlanInput {
  /** `LinkNodeOptions.networkMode` — the programmatic channel. */
  networkMode?: unknown;
  /** `LinkNodeOptions.bindHost`. */
  bindHost?: unknown;
  /** The `--bind` launch flag. */
  bindFlag?: unknown;
  /** Parsed `link.json` (only `network` is read). */
  config?: { network?: unknown } | null;
  /** Defaults to `process.env`; injectable so the ladder is testable without a subprocess. */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface BindPlan {
  networkMode: NetworkMode;
  modeSource: BindSource;
  /**
   * The address to bind. `startHub()` replaces it with the Tailscale address in `tailscale`
   * mode, which is the pre-existing behaviour: the mode wins over an address there.
   */
  bindHost: string;
  bindSource: BindSource;
  /** The address an operator actually named, before any mode derived one. */
  explicitBindHost: string | null;
  /** No channel stated a mode or an address, so the F15 default is in force. */
  defaulted: boolean;
  /** The hub will accept connections from this machine only. */
  loopbackOnly: boolean;
  /** Values that were present but unusable, in the order found. Never fatal. */
  rejected: string[];
}

/**
 * Channel strength for the two ladders, strongest first, so a host and a mode that came from
 * different channels can be compared. `mode`/`default` never name anything explicitly.
 */
const BIND_RANK: Readonly<Record<BindSource, number>> = Object.freeze({
  option: 0,
  flag: 1,
  env: 2,
  config: 4,
  mode: 5,
  default: 5,
});
/** `OMP_LINK_NETWORK` sits below `OMP_LINK_BIND` in the documented order. */
const MODE_ENV_RANK = 3;

function usableHost(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * The one place the bind default is decided.
 *
 * Precedence, highest first: programmatic option, launch flag, environment, `link.json`,
 * default. Every entry point (`LinkNode`, `index.ts`, `mcp-server.ts`, and the same ladder
 * reimplemented in `bin/omp-link.mjs`, which cannot import TypeScript) agrees by consulting
 * this function rather than each keeping its own `|| "lan"`.
 *
 * An address named without a mode is itself the opt-in: the mode exists to decide the bind, and
 * an operator who typed `--bind 192.168.1.10` plainly means "reachable off this machine".
 * A mode named without an address decides the address outright.
 *
 * Never throws, and one bad value never poisons its neighbours: an unusable channel is skipped
 * and reported in `rejected`, so a typo falls through to the *safer* default rather than to
 * the more exposed one.
 */
export function resolveBindPlan(input: BindPlanInput = {}): BindPlan {
  const env = input.env ?? process.env;
  const rejected: string[] = [];

  let explicitBindHost: string | null = null;
  let bindSource: BindSource = "default";
  for (const [source, raw] of [
    ["option", input.bindHost],
    ["flag", input.bindFlag],
    ["env", env[BIND_HOST_ENV] ?? env[LEGACY_BIND_HOST_ENV]],
  ] as Array<[BindSource, unknown]>) {
    if (raw === undefined || raw === null || raw === "") continue;
    const host = usableHost(raw);
    if (!host) {
      rejected.push(`${source} bind host is not a usable address`);
      continue;
    }
    if (explicitBindHost === null) {
      explicitBindHost = host;
      bindSource = source;
    }
  }

  let networkMode: NetworkMode | null = null;
  let modeSource: BindSource = "default";
  for (const [source, raw] of [
    ["option", input.networkMode],
    ["env", env[NETWORK_MODE_ENV] ?? env[LEGACY_NETWORK_MODE_ENV]],
    ["config", input.config?.network],
  ] as Array<[BindSource, unknown]>) {
    if (raw === undefined || raw === null || raw === "") continue;
    const mode = normalizeNetworkMode(raw);
    if (!mode) {
      rejected.push(
        `${source} network mode ${JSON.stringify(String(raw))} is not one of ${NETWORK_MODES.join(", ")}`,
      );
      continue;
    }
    if (networkMode === null) {
      networkMode = mode;
      modeSource = source;
    }
  }
  if (networkMode === null) {
    // An address named with no mode decided the mode, so it is also where the mode came from:
    // reporting "default" for `--bind 0.0.0.0` told the operator nothing had been set.
    // `defaulted` below still means "neither a mode nor an address was named".
    networkMode = explicitBindHost ? "lan" : DEFAULT_NETWORK_MODE;
    modeSource = explicitBindHost ? bindSource : "default";
  }

  // The documented precedence puts `--bind` / `OMP_LINK_BIND` above `OMP_LINK_NETWORK` and
  // `link.json`. The two ladders above are resolved independently, so without this a stored
  // `"network": "loopback"` silently beat an address the operator typed at launch. A named
  // non-loopback address from a stronger channel than the loopback mode is the opt-in, exactly
  // as it is when no mode is set at all. `tailscale` keeps its documented rule (the mode picks
  // the address in `startHub()`), and an option-level mode still wins over an option-level host.
  if (
    networkMode === "loopback"
    && explicitBindHost !== null
    && !isLoopbackBind(explicitBindHost)
    && BIND_RANK[bindSource] < (modeSource === "env" ? MODE_ENV_RANK : BIND_RANK[modeSource])
  ) {
    networkMode = "lan";
    modeSource = bindSource;
  }

  let bindHost: string;
  if (networkMode === "loopback") {
    bindHost = LOOPBACK_BIND_HOST;
    bindSource = "mode";
  } else if (explicitBindHost !== null) {
    bindHost = explicitBindHost;
  } else {
    // `lan` binds every interface; `tailscale` gets a placeholder here and the real `100.x`
    // address from startHub(), which overwrites bindHost once it has looked one up.
    bindHost = LAN_BIND_HOST;
    bindSource = "mode";
  }

  return {
    networkMode,
    modeSource,
    bindHost,
    bindSource,
    explicitBindHost,
    defaulted: modeSource === "default" && explicitBindHost === null,
    loopbackOnly: isLoopbackBind(bindHost),
    rejected,
  };
}

/**
 * The one wording for "you are hosting to yourself". Startup, `/link status` and `/link doctor`
 * all print this same sentence so an operator who saw it once can recognise it everywhere.
 */
export function loopbackOnlyNotice(bindHost: string, port: number): string {
  return `Listening on ${bindHost}:${port} only: other machines cannot join. `
    + `To allow LAN peers set networkMode lan ("network": "lan" in ${CONFIG_FILE_NAME}) `
    + `or pass --bind <addr>.`;
}

/** The one-line warning for every non-loopback bind, wildcard included. */
export function lanExposureNotice(): string {
  return "listening on the LAN: anyone on this network can try to pair";
}

/**
 * A room is an opaque id bound to the identity of the host that created it. The label is for
 * humans; two machines that both create "backend" have created two different rooms.
 */
export interface RoomRecord {
  roomId: string;
  label: string;
  hubPrincipalId: string;
  hubFingerprint: string;
  endpoint: string;
  lastJoinedAt: number;
  /**
   * `"serve"` when `omp-link serve` wrote this record: a headless hub owns the room and a sibling
   * terminal must never host it or rewrite it (see `isServeHostedRoom`). Absent on terminal
   * rooms and on every record written before the mark existed.
   */
  hostedBy?: "serve";
}

/**
 * True when `omp-link serve` owns this device's room, so a sibling terminal joins it at its
 * recorded endpoint and never hosts it or rewrites its record (B1: a sibling whose probe missed
 * took the room over on the default port). The record's mark is the answer; a serve running from
 * this state dir (`serveRunning`) counts only while no record carries the mark, i.e. a serve
 * from before the mark existed. A room of another device is never this device's to host.
 */
export function isServeHostedRoom(
  room: RoomRecord,
  ownPrincipalId: string,
  rooms: RoomRecord[],
  serveRunning: boolean,
): boolean {
  if (room.hubPrincipalId !== ownPrincipalId) return false;
  if (room.hostedBy === "serve") return true;
  return serveRunning && !rooms.some((r) => r.hostedBy === "serve");
}

/** Operator-tunable timings. Every value is a positive integer of milliseconds unless named otherwise. */
export interface LinkTimings {
  /** TLS connected -> authenticated or paired. Exceeding it closes 4408. */
  handshakeTimeoutMs: number;
  /** How long a pairing request waits for a human to compare four words. */
  pairingWindowMs: number;
  /** Interval between liveness pings on an authenticated connection. Floors at 1000. */
  heartbeatIntervalMs: number;
  /** Consecutive silent intervals tolerated before the peer is dropped. Floors at 1 (a count, not ms). */
  heartbeatMissesBeforeDrop: number;
  /** Client-side: no pong and no frame from the hub for this long means the hub is gone. */
  clientHubSilenceTimeoutMs: number;
  /** How long a `link_exec` / `link_send` style request waits for its correlated response. */
  rpcTimeoutMs: number;
  /** No chunk for this long fails an in-flight transfer. */
  transferInactivityMs: number;
  /** Hard ceiling on one transfer regardless of progress. */
  transferAbsoluteMs: number;
  /** Budget for one discovery sweep (loopback probe, UDP broadcast, tailscale). */
  discoveryProbeMs: number;
  /** Lifetime of an execution grant when the approver does not specify one. */
  grantDefaultMs: number;
  /** How long a `link_compact` request waits for the peer's `compact_response`. */
  compactTimeoutMs: number;
  /** How long a file offer waits for its final `file_ack`. */
  fileAckTimeoutMs: number;
  /** Ceiling on one remote `exec` child before it is killed. */
  execTimeoutMs: number;
  /** Client-side: how long a sent chat/direct message waits for a receipt before reporting success. */
  messageReceiptMs: number;
  /** How long a held message waits for the owner before it is denied as expired. */
  holdExpiryMs: number;
  /** A presence record older than this is shown as stale. */
  presenceStaleMs: number;
}

export const DEFAULT_TIMINGS: Readonly<LinkTimings> = Object.freeze({
  handshakeTimeoutMs: 10_000,
  pairingWindowMs: 60_000,
  heartbeatIntervalMs: 15_000,
  heartbeatMissesBeforeDrop: 2,
  clientHubSilenceTimeoutMs: 45_000,
  rpcTimeoutMs: 30_000,
  transferInactivityMs: 30_000,
  transferAbsoluteMs: 120_000,
  discoveryProbeMs: 1_200,
  grantDefaultMs: 600_000,
  compactTimeoutMs: 180_000,
  fileAckTimeoutMs: 60_000,
  execTimeoutMs: 15_000,
  messageReceiptMs: 500,
  // An hour: the owner may be asleep; a pairing's 60 s is for a human already looking.
  holdExpiryMs: 3_600_000,
  // Ten minutes: a seat that has not said anything for that long is not known to be doing anything.
  presenceStaleMs: 600_000,
});

/** Lowest accepted value per key: a typo must degrade to "slow", never to "unusable". */
const TIMING_FLOORS: Readonly<Record<keyof LinkTimings, number>> = Object.freeze({
  handshakeTimeoutMs: 1_000,
  pairingWindowMs: 5_000,
  heartbeatIntervalMs: 1_000,
  heartbeatMissesBeforeDrop: 1,
  clientHubSilenceTimeoutMs: 1_000,
  rpcTimeoutMs: 1_000,
  transferInactivityMs: 1_000,
  transferAbsoluteMs: 1_000,
  discoveryProbeMs: 100,
  grantDefaultMs: 1_000,
  compactTimeoutMs: 1_000,
  fileAckTimeoutMs: 1_000,
  execTimeoutMs: 1_000,
  messageReceiptMs: 50,
  // Tests need a short one; a floor in the seconds would make the expiry untestable.
  holdExpiryMs: 100,
  presenceStaleMs: 1_000,
});

export interface LinkConfig {
  configVersion?: number;
  terminalName?: string;
  /** Absent means `loopback` (F15). See `NetworkMode`. */
  network?: NetworkMode;
  currentRoomId?: string;
  /** Always an array after `loadConfig`, never undefined. */
  rooms?: RoomRecord[];
  timings?: Partial<LinkTimings>;
  /** Keys this build does not know about are carried through untouched. */
  [key: string]: unknown;
}

export interface LoadedConfig {
  /** Never null. Defaults plus whatever the file could contribute. */
  config: LinkConfig;
  /** Fully populated: every key present, every value a positive integer. */
  timings: LinkTimings;
  /** Absolute path of the file that was read (or would be written). */
  path: string;
  /** The file existed on disk. */
  exists: boolean;
  /** No recognised setting came from the file, so pure defaults are in force. */
  usedDefaults: boolean;
  /** A pre-`configVersion` (<= 3.4.0) file was read and forward-migrated in memory. */
  migrated: boolean;
  /**
   * The `configVersion` the file itself declared, before `loadConfig` normalised
   * `config.configVersion` to this build's value. 0 when the file had none.
   *
   * Kept separate from `config.configVersion` because that field is rewritten on every load,
   * which erases the information `saveConfig` needs in order not to lower it.
   */
  declaredVersion: number;
  /** Human-readable, already naming the next action. Null when the file was clean. */
  warning: string | null;
}

/** A room record is only usable if every field routing depends on is a real string. */
function validRoom(value: unknown): RoomRecord | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (typeof r.roomId !== "string" || !r.roomId) return null;
  if (typeof r.hubPrincipalId !== "string" || typeof r.hubFingerprint !== "string") return null;
  if (typeof r.endpoint !== "string" || !r.endpoint) return null;
  return {
    roomId: r.roomId,
    label: typeof r.label === "string" && r.label ? r.label : "link",
    hubPrincipalId: r.hubPrincipalId,
    hubFingerprint: r.hubFingerprint,
    endpoint: r.endpoint,
    lastJoinedAt: typeof r.lastJoinedAt === "number" ? r.lastJoinedAt : 0,
    ...(r.hostedBy === "serve" ? { hostedBy: "serve" as const } : {}),
  };
}

/**
 * Per-key coercion: one bad entry never poisons its neighbours, and callers are promised
 * positive integers so nobody re-clamps at the use site.
 *
 * `adjusted` is separate from `rejected` because the two need different sentences: a rejected key
 * fell back to its default, an adjusted key is the operator's own value moved to the nearest
 * value that satisfies an invariant between keys.
 */
function coerceTimings(raw: unknown): { timings: LinkTimings; rejected: string[]; adjusted: string[] } {
  const timings = { ...DEFAULT_TIMINGS } as LinkTimings;
  const rejected: string[] = [];
  const adjusted: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    if (raw !== undefined) rejected.push("timings");
    return { timings, rejected, adjusted };
  }
  const bag = raw as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_TIMINGS) as (keyof LinkTimings)[]) {
    const value = bag[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      rejected.push(key);
      continue;
    }
    const floored = Math.floor(value);
    timings[key] = floored < TIMING_FLOORS[key] ? TIMING_FLOORS[key] : floored;
  }

  // Cross-key invariant (AGENTS.md #26): a client that declares its hub dead triggers local hub
  // succession, and a spurious takeover is worse than a stale roster. The client's silence
  // budget must therefore stay strictly ABOVE the hub's own drop budget
  // (heartbeatIntervalMs x heartbeatMissesBeforeDrop). The per-key loop above cannot see this
  // relationship, so a typo in either key silently arms every client on the network to time out
  // against a hub that is working fine — a cascade of hub takeovers, roster churn and
  // `peer_connection_superseded` evictions of healthy connections.
  //
  // The margin is one whole heartbeat interval, so clock skew and a single lost pong cannot
  // close the gap either. Raised to the minimum that satisfies the invariant rather than to the
  // default, so a deliberately fast link stays fast.
  const hubDropBudget = timings.heartbeatIntervalMs * timings.heartbeatMissesBeforeDrop;
  const minClientSilence = hubDropBudget + timings.heartbeatIntervalMs;
  if (timings.clientHubSilenceTimeoutMs <= hubDropBudget) {
    const requested = timings.clientHubSilenceTimeoutMs;
    timings.clientHubSilenceTimeoutMs = minClientSilence;
    adjusted.push(
      `clientHubSilenceTimeoutMs ${requested}ms is not longer than the hub's own drop budget of `
      + `${hubDropBudget}ms (heartbeatIntervalMs ${timings.heartbeatIntervalMs}ms x `
      + `heartbeatMissesBeforeDrop ${timings.heartbeatMissesBeforeDrop}); raised to ${minClientSilence}ms`,
    );
  }

  return { timings, rejected, adjusted };
}

function configPathFor(customOmpDir?: string): string {
  return path.join(customOmpDir || getOmpDir(), CONFIG_FILE_NAME);
}

function defaultsResult(file: string, warning: string | null, exists: boolean): LoadedConfig {
  return {
    config: { configVersion: CONFIG_SCHEMA_VERSION, rooms: [] },
    timings: { ...DEFAULT_TIMINGS },
    path: file,
    exists,
    usedDefaults: true,
    migrated: false,
    declaredVersion: 0,
    warning,
  };
}

/**
 * Read, validate, report and merge over defaults. Never throws: every failure mode degrades to
 * defaults plus a warning the caller shows once.
 */
export function loadConfig(customOmpDir?: string): LoadedConfig {
  let file: string;
  try {
    file = configPathFor(customOmpDir);
  } catch {
    // getOmpDir() touches the filesystem; a hostile HOME must not take the extension down.
    return defaultsResult(path.join(".", CONFIG_FILE_NAME), null, false);
  }

  let text: string;
  try {
    if (!fs.existsSync(file)) return defaultsResult(file, null, false);
    text = fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return defaultsResult(
      file,
      `${file} could not be read (${reason}), so defaults are in force. Fix the file's permissions or delete it to start clean.`,
      true,
    );
  }

  if (!text.trim()) {
    return defaultsResult(
      file,
      `${file} is empty, so defaults are in force. Use /link create <name> or /link join <ip:port>.`,
      true,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return defaultsResult(
      file,
      `${file} is not valid JSON, so it was ignored. Rooms and terminal name are stored there; delete the file to start clean.`,
      true,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultsResult(
      file,
      `${file} does not contain a JSON object, so it was ignored. Delete the file to start clean.`,
      true,
    );
  }

  let warning: string | null = null;
  /**
   * Every problem is reported. Assigning `warning =` directly made the last check win and the
   * earlier ones vanish, so a file that was both newer and partly corrupt reported only one of
   * the two. Appending keeps each sentence the operator has to act on.
   */
  const addWarning = (message: string): void => {
    warning = warning ? `${warning} ${message}` : message;
  };

  // Unknown keys are preserved: this file is also written by other tools.
  const config = { ...(raw as Record<string, unknown>) } as LinkConfig;

  const declaredVersion = typeof config.configVersion === "number" && Number.isFinite(config.configVersion)
    ? Math.floor(config.configVersion)
    : null;
  // A pre-3.5 file has no configVersion. Its shape is a subset of v1, so it is adopted silently.
  const migrated = declaredVersion === null;
  if (declaredVersion !== null && declaredVersion > CONFIG_SCHEMA_VERSION) {
    addWarning(`${file} was written by a newer omp-link (configVersion ${declaredVersion}); its settings are preserved but anything this build does not understand is ignored.`);
  }
  config.configVersion = CONFIG_SCHEMA_VERSION;

  const hadTerminalName = typeof config.terminalName === "string" && config.terminalName.trim() !== "";
  if (!hadTerminalName) delete config.terminalName;
  else config.terminalName = (config.terminalName as string).trim();

  const rawNetwork = config.network;
  const hadNetwork = normalizeNetworkMode(rawNetwork) !== null;
  if (hadNetwork) config.network = normalizeNetworkMode(rawNetwork) as NetworkMode;
  else delete config.network;
  // An unrecognised mode is not silently dropped into "the other default": before F15 a typo fell
  // through to `lan`, i.e. the *more exposed* setting. It now falls through to loopback, and the
  // operator is told, because a hub that answers nobody looks broken in a way they will notice.
  let networkRejected: string | null = null;
  if (rawNetwork !== undefined && !hadNetwork) {
    networkRejected = `network ${JSON.stringify(rawNetwork)} is not one of ${NETWORK_MODES.join(", ")}`;
  }

  const hadCurrentRoom = typeof config.currentRoomId === "string" && config.currentRoomId !== "";
  if (!hadCurrentRoom) delete config.currentRoomId;

  const declared = Array.isArray(config.rooms) ? config.rooms : [];
  const rooms = declared.map(validRoom).filter((r): r is RoomRecord => r !== null);
  if (config.rooms !== undefined && !Array.isArray(config.rooms)) {
    addWarning(`${file} has a "rooms" value that is not a list, so no room was loaded. Use /link create <name> or /link join <ip:port>.`);
  } else if (rooms.length < declared.length) {
    addWarning(`${file} contains ${declared.length - rooms.length} unusable room record(s); they were skipped. Use /link create <name> or /link join <ip:port>.`);
  }
  config.rooms = rooms;

  const { timings, rejected, adjusted } = coerceTimings(config.timings);
  if (networkRejected) {
    addWarning(`${file} has an unusable ${networkRejected}; the safe default (loopback) is in force, so other machines cannot join. Set "network": "lan" or "tailscale" to reach peers off this machine.`);
  }
  if (rejected.length > 0) {
    addWarning(`${file} has unusable timing value(s) (${rejected.join(", ")}); the built-in default was used for each. Timings must be positive numbers of milliseconds.`);
  }
  if (adjusted.length > 0) {
    const adjustment = `${file} has timing values that contradict each other (${adjusted.join("; ")}).`
      + ` A client that gives up on its hub before the hub would drop it triggers a local hub takeover,`
      + ` so clientHubSilenceTimeoutMs must stay the longer of the two.`;
    addWarning(adjustment);
  }
  if (config.timings !== undefined) config.timings = { ...(config.timings as Partial<LinkTimings>) };

  const usedDefaults =
    !hadTerminalName && !hadNetwork && !hadCurrentRoom && rooms.length === 0 && rejected.length === 0
    && adjusted.length === 0 && config.timings === undefined;

  return { config, timings, path: file, exists: true, usedDefaults, migrated, declaredVersion: declaredVersion ?? 0, warning };
}

/**
 * Merge `partial` over what is on disk and write it back atomically at 0600. Read-modify-write:
 * the caller supplies only the keys it owns, and unknown keys survive.
 *
 * The whole read-modify-write runs under the same cross-process lock the paired store uses: two
 * sibling terminals writing `link.json` at once otherwise each write back their own stale
 * superset and the later one silently drops the earlier one's room. A merge whose input must be
 * the freshest read (a room list being appended to) should go through `updateConfig` instead.
 */
export function saveConfig(partial: Partial<LinkConfig>, customOmpDir?: string): void {
  const baseDir = customOmpDir || getOmpDir();
  withPairedStoreLock(baseDir, () => {
    saveConfigUnlocked(partial, customOmpDir);
  });
}

/** The locked half of `saveConfig`; only `updateConfig` calls it outside `saveConfig` itself. */
function saveConfigUnlocked(partial: Partial<LinkConfig>, customOmpDir?: string): void {
  const file = configPathFor(customOmpDir);
  const onDisk = loadConfig(customOmpDir);
  // Never LOWER the declared version. Documented rule 4 says a newer file is preserved rather
  // than eaten; stamping this build's `CONFIG_SCHEMA_VERSION` over a higher one while keeping
  // every newer key made the file *claim* to be a schema it is not, and destroyed the very
  // signal rule 4 exists to keep: the next upgrade reads the rolled-back number and "migrates"
  // a file an older build had quietly downgraded.
  //
  // Read the version the FILE declared, not `onDisk.config.configVersion` — `loadConfig`
  // normalises that field to this build's value on every read, so reading it back here would
  // always yield the lower value and the guard would be inert.
  const asVersion = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
  const merged: LinkConfig = {
    ...onDisk.config,
    ...partial,
    configVersion: Math.max(CONFIG_SCHEMA_VERSION, asVersion(onDisk.declaredVersion), asVersion(partial.configVersion)),
  };
  atomicWriteSecureFile(file, JSON.stringify(merged, null, 2) + "\n");
  timingsCache.delete(file);
}

/**
 * Read-modify-write under the same cross-process lock: `fn` receives the freshest on-disk
 * config and returns the keys to write. The merge that matters is the room list — `serve`'s
 * startup merge and a sibling's `/link create` must each compute from the read the lock
 * serialises, or the later writer replaces the earlier one's room with its stale copy (L6).
 */
export function updateConfig(
  fn: (config: LinkConfig) => Partial<LinkConfig>,
  customOmpDir?: string,
): void {
  const baseDir = customOmpDir || getOmpDir();
  withPairedStoreLock(baseDir, () => {
    const config = loadConfig(customOmpDir).config;
    saveConfigUnlocked(fn(config), customOmpDir);
  });
}

/** The room `currentRoomId` points at, or null when it is unset or names a room that is gone. */
export function resolveCurrentRoom(config: LinkConfig): RoomRecord | null {
  if (!config.currentRoomId) return null;
  return (config.rooms || []).find((r) => r.roomId === config.currentRoomId) || null;
}

export function getCurrentRoom(customOmpDir?: string): RoomRecord | null {
  return resolveCurrentRoom(loadConfig(customOmpDir).config);
}

const timingsCache = new Map<string, LinkTimings>();

/**
 * Sync, never throws, fully populated. Cached per resolved state directory: a running terminal
 * reads its timings once, so editing `link.json` takes effect on the next start.
 */
export function getTimings(customOmpDir?: string): LinkTimings {
  let key: string;
  try {
    key = configPathFor(customOmpDir);
  } catch {
    return { ...DEFAULT_TIMINGS };
  }
  const cached = timingsCache.get(key);
  if (cached) return { ...cached };
  const timings = loadConfig(customOmpDir).timings;
  timingsCache.set(key, timings);
  return { ...timings };
}

/** Tests and `/link doctor` re-read after a write; production code never needs this. */
export function clearTimingsCache(): void {
  timingsCache.clear();
}
