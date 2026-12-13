import * as crypto from "node:crypto";
import { packageVersion } from "./version.js";
import { getOption, loadConfigOptions } from "./options.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { type TLSSocket } from "node:tls";
import { exec } from "node:child_process";
// Bun compatibility (bun-ws): import the real `ws` package by path. Under Bun (omp's runtime) the
// bare "ws" specifier is replaced by Bun's own shim, which ignores key/cert/checkServerIdentity, so
// an agent inside omp could never complete the mutual-TLS handshake. Node resolves the same file.
// The types still come from the "ws" package (type-only, erased at run time).
import type { WebSocket as WsWebSocket, WebSocketServer as WsWebSocketServer } from "ws";
// Where that file is depends on how this package was installed: nested beside these sources in a
// checkout (and under omp), hoisted to a parent `node_modules` when installed with npm or run by
// npx. The nested path is tried first because it is the one proven under Bun; otherwise the
// package is located the way Node itself would, and its wrapper is loaded by path all the same.
const realWs: unknown = await (async () => {
  const nested = new URL("../node_modules/ws/wrapper.mjs", import.meta.url);
  if (fs.existsSync(fileURLToPath(nested))) return import(nested.href);
  const main = createRequire(import.meta.url).resolve("ws");
  return import(pathToFileURL(path.join(path.dirname(main), "wrapper.mjs")).href);
})();
const WebSocketServer = (realWs as unknown as { WebSocketServer: typeof WsWebSocketServer }).WebSocketServer;
type WebSocketServer = WsWebSocketServer;
const WebSocket = (realWs as unknown as { WebSocket: typeof WsWebSocket }).WebSocket;
type WebSocket = WsWebSocket;

import {
  type DeviceIdentity,
  type PairedDevice,
  type DevicePermissions,
  DEFAULT_PERMISSIONS,
  NO_PERMISSIONS,
  FULL_PERMISSIONS,
  getOrCreateDeviceIdentity,
  getOmpDir,
  loadPairedDevices,
  savePairedDevice,
  removePairedDevice,
  getPairedDevice,
  normalizeFingerprint,
  canonicalPrincipalId,
  verifyAndConsumeInvite,
  deriveLocalSas,
  createInvite,
  sanitizeInviteGrant,
  inviteDefaultPermissions,
} from "./identity.js";

import {
  PROTOCOL_VERSION,
  type WireMessage,
  type ApplicationMessage,
  type ClientHelloMsg,
  type ServerHelloMsg,
  type PairRequestMsg,
  type PairResponseMsg,
  type PairVerifyMsg,
  type StatusUpdateMsg,
  type CompactRequestMsg,
  type CompactResponseMsg,
  type FileOfferMsg,
  type FileChunkMsg,
  type FileAckMsg,
  type RpcRequestMsg,
  type RpcResponseMsg,
  type DirectMsg,
  parseWireMessage,
  sanitizePeerText,
  sanitizeAgentLabel,
  sanitizeDisplayName,
  MAX_PEER_MESSAGE_LENGTH,
  HANDSHAKE_MESSAGE_TYPES,
} from "./protocol-schema.js";

import {
  ThreadJournal,
  journalFileName,
  pairKey,
  JOURNAL_MAX_BYTES,
  type JournalOutcome,
  type JournalStatus,
} from "./journal.js";

import {
  getServerTlsOptions,
  getClientTlsOptions,
  extractPeerCertificate,
  verifyPinnedSpkiAfterHandshake,
  willVerifyServerIdentity,
  anchoredPinFailureCode,
  type PeerCertificateInfo,
  getNegotiatedKeyExchange,
} from "./tls.js";

import {
  type ConnectionContext,
  createConnectionContext,
  validateMessagePhase,
  checkMessageDeduplication,
  markConnectionAlive,
  setConnectionPhase,
  cleanupConnectionContext,
} from "./connection-state.js";

import {
  isActionPermitted,
  isCorrelatedResponse,
  bindMessageOrigin,
  checkAndConsumeExecGrant,
  revokeGrantsForPrincipal,
  revokeAllGrants,
  getActiveGrants,
  updateDevicePermissions,
} from "./authorization.js";

import {
  safeGitStatus,
  safeGitDiff,
  safeGitLog,
  safeGitGrep,
  safeReadFile,
  safeListDir,
  getRegisteredWorkspace,
  registerWorkspace,
  validateOutboundFile,
  isOverbroadWorkspaceRoot,
  OVERBROAD_WORKSPACE_REFUSAL,
} from "./inspection.js";

import { TransferReceiver } from "./transfer-receiver.js";
import { computeFileHashStreaming, streamFileChunks } from "./transfer-sender.js";
import { appendAuditLog, getAuditLogStatus } from "./audit.js";
import {
  outboxKnows,
  readOutbox,
  recordOutboxEvent,
  recordOutboxSend,
} from "./receipt-outbox.js";
import {
  classifyRefusal,
  PresenceStore,
  ReceiptStore,
  buildPresenceRecord,
  receiptSummary,
  type PresencePublish,
  type ReceiptEvent,
  type ReceiptState,
} from "./presence.js";
import { startUdpDiscoveryResponder, getNetworkInfo, resolveListenAddresses, DEFAULT_PORT, UDP_DISCOVERY_PORT, hubAdvertisedHost } from "./discovery.js";
import {
  getTimings,
  isLoopbackBind,
  isWildcardBind,
  lanExposureNotice,
  loadConfig,
  loopbackOnlyNotice,
  resolveBindPlan,
  LOOPBACK_BIND_HOST,
  type BindPlan,
  type LinkTimings,
  type NetworkMode,
} from "./config.js";

export interface LinkNodeOptions {
  customOmpDir?: string;
  port?: number;
  /**
   * Explicit bind address. Setting it is itself the opt-in to non-loopback reach: with no
   * `networkMode` supplied, a named address means `lan`. See `resolveBindPlan` in `config.ts`.
   */
  bindHost?: string;
  /** `loopback` when unset (F15). `lan` and `tailscale` bind exactly as before. */
  networkMode?: NetworkMode;
  /**
   * Permit a wildcard bind (`0.0.0.0`/`::`) explicitly named via `bindHost`/`--bind`/
   * `OMP_LINK_BIND`. A wildcard listens on every interface; without this flag such a bind is
   * refused at `startHub()`. `lan` mode without a named address still resolves to a concrete
   * LAN address and needs no flag.
   */
  allowAnyInterface?: boolean;
  terminalName?: string;
  /**
   * What this agent calls itself on its own machine. Sent as `client_hello.agentLabel`; a hub
   * that knows this device routes the agent as `<device name>.<label>`. See `scopedAgentName`.
   */
  agentLabel?: string;
  sessionId?: string;
  /** Opaque room identity. Generated when hosting a new room; supplied when rejoining a known one. */
  roomId?: string;
  allowRemoteExec?: boolean;
  workspaceRoot?: string;
  /**
   * Hub only: hold every N-th message of a thread since the owner last spoke for the owner;
   * 0 or absent holds nothing. A hub built without it behaves exactly as before.
   */
  holdEvery?: number;
}

export type NodeRole = "hub" | "client" | "disconnected";

/** One running terminal in a room. Identity is the pair; `name` is a mutable label. */
export interface TerminalDescriptor {
  principalId: string;
  agentInstanceId: string;
  name: string;
  workspaceLabel?: string;
  isSelf?: boolean;
  /** Verified local-sibling connection (this device's own principal); filtered from peer lists. */
  ephemeral?: boolean;
}

/**
 * Per unordered pair of names, how many messages the hub has routed and how many since the
 * hub terminal itself last spoke in that pair. Names are hub-owned and unique among live
 * connections (invariant 22), so a job renamed or a terminal that reconnects keeps its counts.
 */
export interface ThreadCounters {
  pair: [string, string];
  /**
   * What the counters are keyed by: the two seats (device principal + agent instance), not the
   * names. A name is a label the owner can move (`devices rename`), so a thread must never follow
   * it to a different agent. `seats[i]` is the seat whose current name is `pair[i]`.
   */
  key: string;
  seats: [string, string];
  count: number;
  sinceOwner: number;
  lastAt: number;
  /** 0 or 1: a pair holds at most one message for the owner (see threadGate). */
  held: number;
  /** Stop reasons; null means the pair routes normally. */
  stopped: "limit" | "owner" | null;
  /** When the pair was stopped; `stoppedAt` makes an old stopped thread evictable again. */
  stoppedAt: number | null;
  /** `status --json` only: what is waiting on this pair, ids and sizes, never the body. */
  heldMessages?: Array<{ id: string; chars: number; heldAt: number; expiresAt: number }>;
}

/** One chat/direct message a hub with `holdEvery` kept for the owner instead of dispatching. */
interface HeldMessage {
  id: string;
  pair: [string, string];
  /** The thread's seat key at hold time: a rename between hold and release must not lose it. */
  threadKey: string;
  msg: ApplicationMessage;
  senderSocket: any;
  senderCtx: ConnectionContext;
  heldAt: number;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

/** Result of waiting for a delivery receipt on a sent chat/direct message. */
export interface SendOutcome {
  delivered: boolean;
  reason?: string;
  /** The message's id: what `agentlinx receipts <id>` takes. Absent for a refusal before an id existed. */
  id?: string;
  /**
   * Client side, hubs that send positive receipts only. true: the hub said it routed the message.
   * false: this hub confirmed earlier sends and said nothing about this one, so it may be
   * silent or frozen and the message may be lost. Absent: the hub does not send them (an older
   * hub), so silence proves nothing.
   */
  confirmed?: boolean;
}

/** The sender's verdict on one file transfer. `readBack` says whether the receiver verified it. */
export interface FileSendResult {
  ok: boolean;
  error?: string;
  /** The receiver's read-back hash when it verified, else what was sent (see `readBack`). */
  sha256?: string;
  /** What this sender computed over the bytes it streamed. Always present on success. */
  sentSha256?: string;
  /** What the receiver computed over the bytes on its own disk. Absent from a pre-3.5.2 peer. */
  receiverSha256?: string;
  sizeBytes?: number;
  readBack?: boolean;
}

/**
 * Turn a receiver's `file_ack` into the sender's result. A peer that does not implement the
 * read-back hash (every build before 3.5.2) answers `ok: true` with no `sha256`; that still
 * counts as sent, but `readBack` stays false so nobody mistakes it for a verified delivery.
 * Exported because it is the code path an old peer takes and it is testable without one.
 */
export function fileSendResult(
  ack: FileAckMsg,
  sent: { sha256: string; sizeBytes: number },
): FileSendResult {
  if (!ack.ok) return { ok: false, error: ack.error, sentSha256: sent.sha256 };
  if (ack.sha256) {
    if (ack.sha256.toLowerCase() !== sent.sha256.toLowerCase() || (ack.sizeBytes !== undefined && ack.sizeBytes !== sent.sizeBytes)) {
      return {
        ok: false,
        error: `The receiver's read-back hash (${ack.sha256}) differs from the file sent (${sent.sha256}). Treat the file as not delivered.`,
        sentSha256: sent.sha256,
        receiverSha256: ack.sha256,
      };
    }
    return { ok: true, sha256: ack.sha256, sentSha256: sent.sha256, receiverSha256: ack.sha256, sizeBytes: sent.sizeBytes, readBack: true };
  }
  return { ok: true, sha256: sent.sha256, sentSha256: sent.sha256, sizeBytes: sent.sizeBytes, readBack: false };
}

/**
 * The sentence both tool surfaces print for a file result. One function so pi and MCP cannot
 * phrase the unverified case differently: for a peer with no read-back hash the text must say
 * "NOT a verified delivery", not merely "transferred".
 */
export function fileDeliveryProof(res: FileSendResult): string {
  if (!res.ok) return `not delivered: ${res.error ?? "refused"}`;
  if (res.receiverSha256) {
    return `the sender computed ${res.sentSha256} and the receiver recomputed ${res.receiverSha256} from its own disk; the two match`;
  }
  return `the sender computed ${res.sentSha256 ?? res.sha256} and the receiver is an older version that returned no read-back hash, so this is NOT a verified delivery`;
}

/**
 * What a connection attempt actually achieved. "Connected" is not a synonym for "socket open":
 * a caller must be able to tell an admitted agent from one still waiting to be verified.
 */
export type ConnectOutcome =
  | { state: "authenticated" }
  | { state: "pairing-required"; sasCode: string };

/**
 * How long stop() waits for peers to answer their close frame before dropping their sockets.
 * `ws` would otherwise hold each unanswered close for its own 30 s timeout, and the HTTPS
 * server's close callback waits on those sockets — so quitting a terminal would stall 30 s.
 */
const CLOSE_HANDSHAKE_GRACE_MS = 250;

/** Upper bound on a hub-published roster. Membership feeds routing, so it is never unbounded. */
const MAX_ROSTER_ENTRIES = 64;

/**
 * A safety limit on how far two agents can run with no word from a human, deliberately not a
 * `LinkTimings` key or an option (invariant 27): `--hold-every` sets how often the owner is
 * asked, never how long the run may be.
 */
const THREAD_STOP_AT = 50;
/** The hub's positive receipt text. Only sent to clients whose hello said `receipts: true`. */
const RECEIPT_DELIVERED = "delivered";
/** `--port 0` with a loopback twin: how many ephemeral picks before 127.0.0.1's clash is final. */
const LOOPBACK_TWIN_PORT0_ATTEMPTS = 5;

/**
 * Upper bound on tracked thread pairs. The roster cap bounds live names, not names seen over a
 * hub's lifetime; past this, the least-recently-touched pair is evicted — a pair with a held
 * message or a stopped thread is never evicted (see `threadFor`).
 */
const MAX_THREADS = 4096;

/**
 * A stopped thread is evictable again once it has sat like this long; with everything held or
 * freshly stopped the hub refuses new pairs rather than growing past `MAX_THREADS`. 24 h beats
 * the ~5 h of expiring holds per pair, so a noisy peer cannot defeat the cap by stopping pairs.
 */
const STOPPED_THREAD_EVICT_MS = 24 * 60 * 60 * 1000;

/** Transfers remembered as already refused (see `sendDenial`); the oldest is forgotten first. */
const MAX_REFUSED_TRANSFER_IDS = 256;

/** Ceiling on distinct rate-limit keys before stale buckets are swept. */
const MAX_RATE_LIMIT_KEYS = 1024;

/**
 * One source — the local machine's loopback class, or one remote address — may hold at most
 * this many pending pairing requests. Without it a single noisy process fills all 16 queue
 * slots while the owner decides (L3): the backstop bounds its spam on the decision channel
 * however fast it tries.
 */
const MAX_PAIRING_PENDING_PER_SOURCE = 5;

// ── Liveness ──────────────────────────────────────────────────────────────────
// Timings come from `getTimings(customOmpDir)` in src/config.ts — keys `heartbeatIntervalMs`
// (15 s), `heartbeatMissesBeforeDrop` (2) and `clientHubSilenceTimeoutMs` (45 s). Nothing in
// this file hardcodes a liveness number; an operator retunes them in link.json.
//
// Semantics: every interval a side sends a WebSocket ping. Any inbound traffic — a pong OR any
// frame — marks the peer alive. A hub drops a peer once `heartbeatMissesBeforeDrop` whole
// intervals pass with nothing inbound at all (30 s by default). The client's own deadline is
// deliberately longer: a client that declares its hub dead too eagerly triggers local hub
// succession, and a spurious takeover is worse than 15 s of stale roster.

/** Close code for a peer that stopped answering. 4408 is this protocol's "timed out". */
const CLOSE_CODE_LIVENESS_TIMEOUT = 4408;

/** Close code for a connection replaced by a newer one from the same agent instance. */
const CLOSE_CODE_SUPERSEDED = 4409;

/**
 * A WebSocket close reason must fit in 123 bytes; `ws` throws a RangeError otherwise — inside
 * the same synchronous socket callback that is trying to report the problem, which kills the
 * process. Some reasons quote peer-supplied text (an unrecognised message type), so every close
 * in this file goes through `closeSocket`.
 */
/**
 * `getOmpDir()` resolves the state root from the environment and may throw if nothing can be
 * resolved. Outbound-path defence must not be the thing that crashes a send, so failures here
 * resolve to "no extra root to protect" — the workspace containment check in
 * `validateOutboundFile` still applies.
 */
/**
 * A peer-authored command string, made safe for the audit log. `params` is not one of the
 * `PEER_TEXT_FIELDS` the wire parser sanitises, so an `rpc_request` carries its command through
 * untouched; `omp-link shared` then renders that field to the operator's terminal. Without this
 * the audit tool becomes the delivery mechanism for screen clears, cursor moves, OSC title
 * changes and forged lines chosen by the peer it is reporting on.
 */
function peerCommandForLog(command: unknown): string | undefined {
  if (command === undefined || command === null) return undefined;
  return sanitizePeerText(String(command));
}

/**
 * Every key of `FULL_PERMISSIONS` except the legacy `inspect` alias is true. The thread owner
 * is the hub's own device, so only a sibling admitted with full capabilities (invariant 10)
 * may drive the owner's decisions.
 */
function isFullPermissions(perms: DevicePermissions | undefined): boolean {
  if (!perms) return false;
  return (Object.keys(FULL_PERMISSIONS) as (keyof DevicePermissions)[])
    .filter((k) => k !== "inspect")
    .every((k) => perms[k] === true);
}

function safeGetOmpDir(): string | null {
  try {
    return getOmpDir();
  } catch {
    return null;
  }
}

/**
 * One pairing source per class: every loopback address (127.0.0.1, ::1) is the same local
 * machine, so its attempts share one budget and can never be split across addresses or spent by
 * (or spend) a remote address. Each remote address stays its own source (L3).
 */
function pairingSourceKey(address: string | undefined): string {
  // A `::` bind reports an IPv4 client as `::ffff:a.b.c.d`; normalise it so a local process
  // shares the loopback budget instead of getting a bucket of its own.
  let a = address || "unknown";
  if (a.toLowerCase().startsWith("::ffff:")) a = a.slice(7);
  return a === "::1" || a === "localhost" || a.startsWith("127.") ? "loopback" : a;
}

function truncateCloseReason(reason: string): string {
  if (Buffer.byteLength(reason, "utf8") <= 123) return reason;
  const head = Buffer.from(reason, "utf8").subarray(0, 120).toString("utf8").replace(/\uFFFD+$/, "");
  return `${head}...`;
}

function closeSocket(socket: WebSocket | null | undefined, code: number, reason?: string): void {
  if (!socket) return;
  try {
    socket.close(code, reason === undefined ? undefined : truncateCloseReason(reason));
  } catch {}
}

function extractTlsSocket(ws: WebSocket | null | undefined): TLSSocket | null {
  if (!ws) return null;
  // `ws` exposes the live TLS socket only through an internal field: there is no public
  // accessor, and no runtime check could establish more than its presence.
  const internals = ws as unknown as { _socket?: TLSSocket };
  return internals._socket ?? null;
}

export class LinkNode {
  public identity: DeviceIdentity;
  public role: NodeRole = "disconnected";

  /**
   * Identifies this running terminal. The device principal is shared by every terminal on a
   * machine, so authorization and routing key on the pair (principalId, agentInstanceId).
   */
  public readonly agentInstanceId: string = crypto.randomUUID();

  /** Opaque room identity. A room is (roomId, hub principalId) — never a display label. */
  public roomId: string;

  /** Roster as reported by the hub. Clients have no inbound connections of their own. */
  private hubRoster: TerminalDescriptor[] = [];
  /** The name the hub gives its own row in the roster it attests (the row it marks `isSelf`). */
  private hubOwnName: string | null = null;
  /** The principal on the hub's own attested roster row (`isSelf`): the hub's device. */
  private hubOwnPrincipal: string | null = null;
  /** Client only: the name the hub's roster lists for this terminal (see `absorbRoster`). */
  private hubAssignedName: string | null = null;
  /** The label this agent sends in its hello, or null when it sends none. */
  private readonly agentLabel: string | null;
  /** When this client last re-read its stored record of the hub after a refusal. */
  private lastHubPermissionRefreshAt = 0;

  /** Settles the in-flight connectToHub() promise once the handshake reaches a real verdict. */
  private clientConnectSettle?: (outcome?: ConnectOutcome, err?: Error) => void;

  public get isAuthenticated(): boolean {
    if (this.role === "hub") return true;
    return this.clientContext?.phase === "authenticated";
  }

  /** The verified certificate of the hub this agent is connected to, or null. */
  public getHubIdentity(): PeerCertificateInfo | null {
    return this.role === "client" ? this.capturedServerCert : null;
  }

  /**
   * The TLS version actually negotiated on the live socket. Diagnostics must report what was
   * measured, not what the implementation intends.
   */
  public getNegotiatedProtocol(): string | null {
    const socket = extractTlsSocket(this.clientWs);
    return socket?.getProtocol?.() ?? null;
  }

  /**
   * The TLS 1.3 key-exchange group actually negotiated on the live socket (e.g. `X25519MLKEM768`
   * for hybrid post-quantum ML-KEM-768 + X25519, or `X25519` on older OpenSSL 3.0 peers).
   */
  public getNegotiatedKeyExchange(): string | null {
    const socket = extractTlsSocket(this.clientWs);
    return getNegotiatedKeyExchange(socket);
  }
  public currentSessionId: string;
  public terminalName: string;
  public port: number;
  public bindHost: string;
  public networkMode: NetworkMode;
  /** Hub only: an explicit `0.0.0.0`/`::` bind was permitted (`--allow-any-interface`). */
  public readonly allowAnyInterface: boolean;
  /** True when this node's bind address admits connections from this machine only. */
  public get loopbackOnly(): boolean {
    return isLoopbackBind(this.bindHost);
  }

  /** The concrete addresses this hub is reachable on, after the bind is resolved. */
  public listenAddresses(): string[] {
    const addresses = resolveListenAddresses(this.bindHost);
    if (this.loopbackServer !== null && this.role === "hub" && !addresses.includes(LOOPBACK_BIND_HOST)) {
      addresses.push(LOOPBACK_BIND_HOST);
    }
    return addresses;
  }

  /** Hub only: the LAN discovery responder's state, for `status --json` and `serve`. */
  public udpDiscoveryStatus(): { state: "answering" | "off" | "unavailable"; port: number; error: string | null } {
    return { state: this.udpDiscovery.state, port: UDP_DISCOVERY_PORT, error: this.udpDiscovery.error };
  }
  /**
   * How `bindHost`/`networkMode` were decided and why, kept so `status` and `doctor` can name
   * the source instead of guessing. Resolved once, in the constructor, from every channel.
   */
  public readonly bindPlan: BindPlan;
  public customOmpDir?: string;
  public allowRemoteExec: boolean;
  public workspaceRoot: string;
  /** Hub hold frequency: every N-th message of a thread since the owner spoke is held; 0 = never. */
  public readonly holdEvery: number;

  /**
   * Operational timings, read once from `link.json` at construction. Every value is already
   * validated and floored by `getTimings`, so nothing here re-clamps; editing link.json takes
   * effect on the next terminal start.
   */
  private readonly timings: LinkTimings;

  // Rate limiting maps: IP -> timestamp[]
  private connectionRateMap = new Map<string, number[]>();
  /** Per-key connection budget for paired devices and this hub's own key (F25). */
  private knownDeviceConnectionRateMap = new Map<string, number[]>();
  private pairingRateMap = new Map<string, number[]>();
  /**
   * Separate, tighter bucket for invite-secret submissions. The invite path completes pairing
   * with no human interaction on the hub side, so it must not be the branch that escapes the
   * admission guard — and it needs its own bucket so burning pairing attempts on ordinary
   * pairings cannot mask (or be masked by) a flood against the secret.
   */
  private inviteRateMap = new Map<string, number[]>();
  /**
   * Bucket for the unauthenticated `/status` endpoint. It is public by design, which makes it a
   * free enumeration primitive — one GET per host reveals a deployment, its long-lived device
   * identity and its room id — so a sweep must not be free.
   */
  private statusRateMap = new Map<string, number[]>();

  /**
   * Liveness sweepers. Deliberately not `unref()`d: a leaked interval must keep the process
   * alive so a lifecycle test can see it, rather than hiding a teardown bug behind the event
   * loop. `stop()` clears both.
   */
  private hubHeartbeatTimer: NodeJS.Timeout | null = null;
  private clientHeartbeatTimer: NodeJS.Timeout | null = null;

  // Hub components
  private httpsServer: HttpsServer | null = null;
  private wss: WebSocketServer | null = null;
  private udpSocket: any = null;
  /**
   * Hub only: the 127.0.0.1 listener a LAN or tailnet hub runs beside its primary socket, so
   * this machine's own terminals, MCP server and CLI reach it. Null for a loopback or wildcard
   * bind (those already answer on loopback).
   */
  private loopbackServer: HttpsServer | null = null;
  /** Hub only: whether the UDP discovery responder answers (`lan` mode), and why not if not. */
  private udpDiscovery: { state: "answering" | "off" | "unavailable"; error: string | null } = { state: "off", error: null };
  private hubConnections = new Map<any, ConnectionContext>(); // socket -> context
  /** Per-pair thread counters, keyed `a + "\n" + b` (a `\n` cannot survive sanitizeDisplayName). */
  private threads = new Map<string, ThreadCounters>();
  /** Messages held for the owner, in hold order (the map's insertion order). */
  private heldMessages = new Map<string, HeldMessage>();
  /** Direct messages waiting for a paired device that is offline (offlineQueueMax > 0), by name. */
  private offlineQueue = new Map<string, Array<{ msg: ApplicationMessage; fromName: string; fromPrincipal: string; fromInstance: string; expiresAt: number }>>();
  /** Append-only hub journal; opened lazily on the first routed chat/direct message. */
  private threadJournal: ThreadJournal | null = null;
  private nextPairingReqId = 1;
  private pendingPairRequests = new Map<number, {
    id: number;
    socket: any;
    peerCert: PeerCertificateInfo;
    displayName: string;
    clientNonce: string;
    hubNonce: string;
    sasCode: string;
    host: string;
    /** The rate-budget class (loopback, or one remote address) this request counts under. */
    sourceKey: string;
    createdAt: number;
    timer: NodeJS.Timeout;
    // Permission names the joining device asked for, if a future build lets it ask (S10b).
    requestedPermissions?: string[];
  }>();

  // Transfers `sendDenial` has already answered with a refusal, so each is answered once.
  private refusedTransferIds = new Set<string>();

  // Concurrency tracking for RPCs
  private activeRpcsByPeer = new Map<string, number>();
  public static readonly MAX_CONCURRENT_RPCS = 3;

  // Client components
  private clientWs: WebSocket | null = null;
  private clientContext: ConnectionContext | null = null;
  private capturedServerCert: PeerCertificateInfo | null = null;
  /**
   * The SPKI this client pinned for the live session (canonicalised colon-hex), or null when the
   * session was established unpinned. Recorded before the socket opens so the handshake handlers
   * can tell "we demanded this identity" from "we accepted whatever answered" without re-deriving
   * it from a certificate they may not be able to read.
   *
   * Set in `connectToHub()`, cleared in `finalizeClientDisconnect()`.
   */
  private pinnedHubFingerprint: string | null = null;
  /**
   * Whether the `client_hello` of the live attempt carried an invite secret. The hello goes out
   * before the host has proved anything, so a refusal must be able to say what it disclosed.
   * Set in `connectToHub()`, cleared in `finalizeClientDisconnect()`.
   */
  private helloCarriedInviteSecret = false;
  public lastClientNonce: string | null = null;
  public currentLocalSas: string | null = null;

  // File transfers
  public transferReceiver: TransferReceiver;
  private pendingRpcRequests = new Map<string, {
    expectedPrincipalId?: string;
    expectedAction?: string;
    resolve: (res: RpcResponseMsg) => void;
    reject: (err: Error) => void;
    timeout: NodeJS.Timeout;
  }>();
  private pendingCompactRequests = new Map<string, {
    expectedPrincipalId?: string;
    resolve: (res: CompactResponseMsg) => void;
    reject: (err: Error) => void;
    timeout: NodeJS.Timeout;
  }>();
  private pendingFileAcks = new Map<string, {
    expectedPrincipalId?: string;
    /**
     * The one connection a hub is streaming to. Terminals of one device share a principal, so
     * the loss of a sibling must not fail a transfer to this terminal (`rejectPendingRequests`).
     */
    targetAgentInstanceId?: string;
    resolve: (ack: FileAckMsg) => void;
    reject: (err: Error) => void;
    /** Armed after the last chunk: `fileAckTimeoutMs` is the wait for the final ack. */
    timeout?: NodeJS.Timeout;
  }>();

  // Client role only: sent chat/direct_message frames waiting for a hub receipt. The frame's
  // own `id` keys the entry so a receipt's `inReplyTo` matches exactly the send it answers.
  private lastHubCloseCode: number | null = null;
  /** True once this connection's hub has sent a positive receipt; reset when the link ends. */
  private hubConfirmsReceipts = false;
  /** Hub role only: what each member last said about itself, and how each message fared. */
  private presenceStore: PresenceStore | null = null;
  private receiptStore: ReceiptStore | null = null;
  private presenceOf(): PresenceStore {
    return (this.presenceStore ??= new PresenceStore(this.timings.presenceStaleMs));
  }
  private receiptsOf(): ReceiptStore {
    return (this.receiptStore ??= new ReceiptStore());
  }

  /** The state directory this terminal owns; a sender's receipt record lives there. */
  private senderStateDir(): string | null {
    return this.customOmpDir ?? safeGetOmpDir();
  }

  /**
   * Client role: file what the hub said about one of this seat's own sends. Called for the receipt
   * that answers a live wait and for one that arrives late (the wait has already ended), so a
   * held message that expires an hour later still updates the sender's record.
   */
  private noteOutboxReceipt(id: string, text: string): void {
    const dir = this.senderStateDir();
    if (!dir || !outboxKnows(dir, id)) return;
    if (text === RECEIPT_DELIVERED) {
      recordOutboxEvent(dir, id, { state: "delivered", at: Date.now() });
      return;
    }
    // The pair this seat sent to, which the refusal sentence itself never names, so the stored
    // `releases` can carry the exact command rather than a placeholder.
    const to = this.senderOutboxPeer(id);
    const c = classifyRefusal(text, { pair: to ? [this.terminalName, to] : undefined, id });
    recordOutboxEvent(dir, id, { state: c.state, at: Date.now(), reason: c.reason, releases: c.releases });
  }

  /** The peer of one of this seat's own sends, from its local receipt record. */
  private senderOutboxPeer(id: string): string | undefined {
    const dir = this.senderStateDir();
    if (!dir) return undefined;
    try {
      return readOutbox(dir, id)[0]?.to;
    } catch {
      return undefined;
    }
  }

  private pendingReceipts = new Map<string, {
    resolve: (outcome: SendOutcome) => void;
    timeout: NodeJS.Timeout;
  }>();

  // Event handlers
  public onMessage?: (msg: ApplicationMessage) => void;
  public onPeerStatusUpdate?: (peer: string, status: any, context?: any) => void;
  public onPairingRequested?: (req: { id: number; displayName: string; fingerprint: string; sasCode: string; host: string }) => void;
  public onPairingApproved?: (device: PairedDevice) => void;
  public onPairingDenied?: (id: number) => void;
  /**
   * Owner-gate events: counts and names only, never text, so `serve` can print them (invariant
   * 31). `kind` names the decision; `id` is the held message's id where there is one.
   */
  public onThreadEvent?: (ev: {
    kind: "held" | "released" | "denied" | "expired" | "stopped" | "resumed";
    pair: [string, string];
    id?: string;
    from?: string;
    to?: string;
    chars?: number;
  }) => void;
  /**
   * Hub only: one call per chat or direct message the hub decided on (delivered, held, refused,
   * released). Names and a character count, never the text.
   */
  public onRouted?: (ev: { from: string; to: string; chars: number; outcome: JournalOutcome }) => void;
  public onTerminalsChanged?: (terminals: string[]) => void;
  /**
   * Fired when the hub connection of a client node goes away, after local state is cleared.
   * The host decides whether that loss is worth acting on (local hub succession) or expected
   * (a deliberate `/link off`) — this node only reports it.
   */
  public onHubDisconnected?: () => void;
  public onNotification?: (msg: string, level: "info" | "warning" | "error") => void;
  public onCompactRequest?: (msg: CompactRequestMsg) => Promise<{ ok: boolean; reason?: string }>;

  constructor(options: LinkNodeOptions = {}) {
    this.customOmpDir = options.customOmpDir;
    this.identity = getOrCreateDeviceIdentity(this.customOmpDir);
    loadConfigOptions(this.customOmpDir ?? safeGetOmpDir() ?? undefined);
    this.timings = getTimings(this.customOmpDir);
    // `?? `, not `||`: port 0 means "bind an ephemeral port", and startHub() writes the real
    // port back to this.port once listening.
    this.port = options.port ?? DEFAULT_PORT;
    // F15: the default bind is loopback. One resolver, in `config.ts`, weighs the programmatic
    // option, the `--bind` launch flag, the environment and `link.json` so no entry point can
    // disagree about what "unset" means. Reading the config file here is deliberate: an
    // embedder that passes nothing gets the safe answer from the lowest layer, not a courtesy
    // extended by the extension above it.
    this.bindPlan = resolveBindPlan({
      networkMode: options.networkMode,
      bindHost: options.bindHost,
      config: loadConfig(this.customOmpDir).config,
    });
    this.networkMode = this.bindPlan.networkMode;
    this.bindHost = this.bindPlan.bindHost;
    this.allowAnyInterface = options.allowAnyInterface === true;
    // Strip format characters from our own name so the key we route by is the string every hub
    // will render and store: `handleHubClientHello` sanitises the hello we send, so an invisible
    // override in the local name would otherwise leave us addressed by one string locally and
    // another remotely. Only when a usable name survives — a name that sanitises to nothing must
    // still reach the hub's wire-boundary refusal rather than a fallback nobody asked for.
    const requestedName = options.terminalName || this.identity.deviceName;
    this.terminalName = sanitizeDisplayName(requestedName || "") || requestedName;
    this.agentLabel = sanitizeAgentLabel(options.agentLabel);
    // 0 or absent: a hub built without the option holds nothing (S3 behaviour). Only an integer
    // 1..THREAD_STOP_AT-1 qualifies; serve validates 1..49 at the CLI already.
    this.holdEvery = Number.isInteger(options.holdEvery) && (options.holdEvery ?? 0) >= 1 && (options.holdEvery ?? 0) < THREAD_STOP_AT
      ? (options.holdEvery as number)
      : 0;
    this.currentSessionId = options.sessionId || "team-link";
    this.roomId = options.roomId || crypto.randomUUID();
    this.allowRemoteExec = options.allowRemoteExec ?? false;
    this.workspaceRoot = options.workspaceRoot || process.cwd();
    this.transferReceiver = new TransferReceiver(this.customOmpDir);

    // Register canonical workspace root
    try {
      registerWorkspace({ id: "default", rootDir: this.workspaceRoot });
    } catch {}
  }

  // ── Hub Lifecycle ─────────────────────────────────────────────────────────

  /**
   * Sliding-window limiter. Empty buckets are dropped and the map is capped: a long-lived hub on
   * a Tailnet otherwise accumulates one entry per source address it has ever seen.
   */
  private checkRateLimit(map: Map<string, number[]>, key: string | undefined, maxPerWindow: number, windowMs = 60_000): boolean {
    const safeKey = key || "unknown";
    const now = Date.now();
    const timestamps = (map.get(safeKey) || []).filter((t) => now - t < windowMs);
    if (timestamps.length >= maxPerWindow) {
      map.set(safeKey, timestamps);
      return false;
    }
    timestamps.push(now);
    map.set(safeKey, timestamps);

    if (map.size > MAX_RATE_LIMIT_KEYS) {
      for (const [k, stamps] of map) {
        if (stamps.length === 0 || now - stamps[stamps.length - 1] >= windowMs) map.delete(k);
      }
    }
    return true;
  }

  // ── Liveness ──────────────────────────────────────────────────────────────
  //
  // A TCP connection outlives its peer. A SIGKILLed agent on the same host resets promptly, but
  // a suspended process, a closed laptop lid or a dropped Wi-Fi link leaves an established
  // socket that neither end will notice for minutes, and a hub with no keepalive keeps naming
  // that agent in `link_list` the whole time. Worse, a SIGSTOPped process still ACKs at the TCP
  // layer, so nothing below the application can tell it apart from an idle peer — only an
  // unanswered WebSocket ping can.

  /** Arms the hub-side sweeper. Idempotent: restarting a hub never stacks two intervals. */
  private startHubHeartbeat(): void {
    this.stopHubHeartbeat();
    this.hubHeartbeatTimer = setInterval(() => {
      try {
        this.sweepHubLiveness();
      } catch {
        // A sweep is best-effort maintenance. It runs on a bare timer callback, where a throw
        // has no caller and would take the host process down.
      }
    }, this.timings.heartbeatIntervalMs);
  }

  private stopHubHeartbeat(): void {
    if (this.hubHeartbeatTimer) {
      clearInterval(this.hubHeartbeatTimer);
      this.hubHeartbeatTimer = null;
    }
  }

  /**
   * Pings every authenticated peer and drops the ones that have gone quiet. Connections that
   * have not authenticated yet are the handshake deadline's business, not this sweep's.
   */
  private sweepHubLiveness(): void {
    const deadlineMs = this.timings.heartbeatIntervalMs * this.timings.heartbeatMissesBeforeDrop;
    const now = Date.now();
    // Snapshot: dropping a peer mutates hubConnections while we are walking it.
    for (const [socket, ctx] of [...this.hubConnections]) {
      if (ctx.phase !== "authenticated") continue;

      const silentMs = now - ctx.lastInboundAt;
      if (silentMs > deadlineMs) {
        appendAuditLog({
          type: "peer_liveness_timeout",
          timestamp: now,
          roomId: this.roomId,
          principalId: ctx.principalId,
          agentInstanceId: ctx.agentInstanceId,
          peer: ctx.displayName,
          silentMs,
        });
        this.onNotification?.(
          `"${ctx.displayName}" stopped responding (${Math.round(silentMs / 1000)}s) and was removed from the room.`,
          "warning",
        );
        this.dropHubConnection(
          socket,
          ctx,
          CLOSE_CODE_LIVENESS_TIMEOUT,
          `No response for ${Math.round(deadlineMs / 1000)}s`,
        );
        continue;
      }

      try {
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      } catch {}
    }
  }

  /**
   * Removes a hub-side connection now, without waiting for a close handshake the peer may never
   * answer. The close frame is written first so a peer that is merely frozen learns why when it
   * thaws, then teardown runs immediately and the socket is dropped: `ws` would otherwise hold
   * an unanswered close for its own 30 s timeout, and the roster must be honest before that.
   */
  private dropHubConnection(socket: WebSocket, ctx: ConnectionContext, code: number, reason: string): void {
    closeSocket(socket, code, reason);
    this.handleHubSocketClose(socket, ctx);
    try { socket.terminate(); } catch {}
  }

  /**
   * A terminal that reconnects — after a crash, a sleep, or a network flap — presents the same
   * `agentInstanceId`. Its previous connection may still look alive to this hub, and leaving it
   * in place double-counts the agent in the roster, splits routing between two sockets by
   * display name, and keeps the dead connection's exec grants. The newcomer proved possession of
   * the same device key on a fresh TLS session, so the older context is evicted.
   */
  private evictSupersededInstance(socket: WebSocket, principalId: string, agentInstanceId: string | undefined): void {
    if (!agentInstanceId) return;
    for (const [otherSocket, otherCtx] of [...this.hubConnections]) {
      if (otherSocket === socket) continue;
      if (otherCtx.principalId !== principalId) continue;
      if (otherCtx.agentInstanceId !== agentInstanceId) continue;
      appendAuditLog({
        type: "peer_connection_superseded",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId,
        agentInstanceId,
        peer: otherCtx.displayName,
      });
      this.dropHubConnection(
        otherSocket,
        otherCtx,
        CLOSE_CODE_SUPERSEDED,
        "Superseded by a newer connection from the same agent",
      );
    }
  }

  /** Arms the client-side sweeper against the hub. Idempotent. */
  private startClientHeartbeat(): void {
    this.stopClientHeartbeat();
    this.clientHeartbeatTimer = setInterval(() => {
      try {
        this.sweepClientLiveness();
      } catch {}
    }, this.timings.heartbeatIntervalMs);
  }

  private stopClientHeartbeat(): void {
    if (this.clientHeartbeatTimer) {
      clearInterval(this.clientHeartbeatTimer);
      this.clientHeartbeatTimer = null;
    }
  }

  /**
   * The client half of the same check. A hub that has gone silent must move this node to
   * `disconnected` rather than leave it reporting a room it can no longer reach — that
   * transition is what fires `onHubDisconnected`, and local hub succession hangs off it.
   */
  private sweepClientLiveness(): void {
    const ws = this.clientWs;
    const ctx = this.clientContext;
    if (!ws || !ctx) {
      this.stopClientHeartbeat();
      return;
    }

    const silentMs = Date.now() - ctx.lastInboundAt;
    if (silentMs > this.timings.clientHubSilenceTimeoutMs) {
      appendAuditLog({
        type: "hub_liveness_timeout",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: ctx.principalId,
        silentMs,
      });
      this.onNotification?.(
        `Lost contact with the link hub (silent for ${Math.round(silentMs / 1000)}s). Disconnected.`,
        "warning",
      );
      // Tear down with the real reason before dropping the socket: an in-flight caller told
      // only "connection closed" would go looking for a close nobody sent. The subsequent
      // "close" event is then a no-op, and terminate() rather than close() because a hub that
      // is not answering will not answer a close handshake either.
      this.finalizeClientDisconnect(
        ws,
        `Hub stopped responding (silent for ${Math.round(silentMs / 1000)}s)`,
      );
      try { ws.terminate(); } catch {}
      return;
    }

    try {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    } catch {}
  }

  public async startHub(): Promise<void> {
    if (this.role !== "disconnected") {
      await this.stop();
    }

    if (this.networkMode === "tailscale") {
      const net = getNetworkInfo();
      if (!net.tailscaleIp) {
        throw new Error("Tailscale IPv4 address not found. Ensure Tailscale is running or switch to LAN mode.");
      }
      this.bindHost = net.tailscaleIp;
    } else if (this.networkMode === "loopback") {
      this.bindHost = LOOPBACK_BIND_HOST;
    } else if (this.networkMode === "lan" && isWildcardBind(this.bindHost)) {
      // `lan` reached the wildcard either as the plan's placeholder (no address was named) or as
      // an explicit operator choice. A placeholder must become a concrete LAN address; a named
      // wildcard listens on every interface and is refused unless the operator opted in.
      if (this.bindPlan.explicitBindHost !== null) {
        if (!this.allowAnyInterface) {
          throw new Error(
            `wildcard bind ${this.bindHost} listens on every interface; pass --allow-any-interface to permit it, or name one address (--bind <addr>)`,
          );
        }
      } else {
        const lanIp = getNetworkInfo().lanIps[0];
        if (!lanIp) {
          throw new Error(
            "no LAN address found on this machine: --network lan needs an interface with a private address, or pass --bind <addr>",
          );
        }
        this.bindHost = lanIp;
      }
    }

    const tlsOptions = getServerTlsOptions(this.identity);

    // A hub bound to one LAN or tailnet address is unreachable from its own machine at
    // 127.0.0.1, and every local attach path (sibling terminals, the MCP server, the CLI's owner
    // verbs) dials loopback. So such a hub also listens on 127.0.0.1 at the same port: one hub,
    // one identity, two sockets. A wildcard bind already covers loopback and a loopback bind is
    // loopback, so neither gets a second listener.
    const wantsLoopbackTwin = !isLoopbackBind(this.bindHost) && !isWildcardBind(this.bindHost);
    // `--port 0` picks the port on the first socket; when 127.0.0.1 happens to hold that same
    // number the pick is retried, never reported as "port 0 in use".
    const attempts = wantsLoopbackTwin && this.port === 0 ? LOOPBACK_TWIN_PORT0_ATTEMPTS : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.listenHub(tlsOptions, wantsLoopbackTwin);
        return;
      } catch (err) {
        if (attempt >= attempts || (err as { loopbackTwin?: boolean })?.loopbackTwin !== true) throw err;
        this.port = 0;
      }
    }
  }

  private listenHub(tlsOptions: ReturnType<typeof getServerTlsOptions>, wantsLoopbackTwin: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      // One handler for both sockets: the loopback twin answers `/status` and upgrades exactly
      // like the primary, under the same rate-limit maps (loopback is one bucket, as it always
      // was for a loopback hub).
      const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
        // Minimal, public status endpoint with strict security headers (no sensitive session name exposed)
        if (req.method === "GET" && (req.url === "/status" || req.url?.startsWith("/status?"))) {
          // Unauthenticated by design, so it is rate limited: `omp-link scan` and `link_discover`
          // sweep ranges, and the answer must not be free to enumerate.
          if (!this.checkRateLimit(this.statusRateMap, req.socket?.remoteAddress, 30)) {
            res.writeHead(429, {
              "Content-Type": "text/plain",
              "Cache-Control": "no-store",
              "Retry-After": "60",
            });
            res.end("Too many status requests\n");
            return;
          }
          // Measured, not asserted. `pairingAvailable: true` was a literal that advertised an
          // availability independent of the pairing queue being full or this address's pairing
          // budget being spent — a probe could not tell a hub that would answer from one that
          // would refuse, and the field existed only to be read. The source key is the same the
          // pairing gate uses, so the probe's answer matches the door it is probing.
          const sourceKey = pairingSourceKey(req.socket?.remoteAddress);
          const pairingAvailable =
            this.pendingPairRequests.size < 16
            && this.countPendingPairingsForSource(sourceKey) < MAX_PAIRING_PENDING_PER_SOURCE
            && this.rateLimitHasHeadroom(this.pairingRateMap, sourceKey, 10);
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(
            JSON.stringify({
              service: "omp-link",
              protocolVersion: PROTOCOL_VERSION,
              roomId: this.roomId,
              spkiFingerprint: this.identity.fingerprint,
              certificateFingerprint: this.identity.fingerprint,
              principalId: this.identity.principalId,
              pairingAvailable,
              transport: "wss",
            }),
          );
          return;
        }

        // All other HTTP routes rejected
        res.writeHead(404, {
          "Content-Type": "text/plain",
          "Cache-Control": "no-store",
        });
        res.end("Not Found");
      };
      this.httpsServer = createHttpsServer(tlsOptions, handleRequest);

      // One idempotent handler on BOTH emitters. `ws` forwards the underlying server's "error"
      // to the WebSocketServer (ws/lib/websocket-server.js), so an unhandled wss "error" kills
      // the host process on EADDRINUSE. Neither the promise executor nor a try/catch around
      // listen() can catch it: it is emitted on a later tick.
      let listening = false;
      let startupError: NodeJS.ErrnoException | null = null;

      const handleServerError = (err: NodeJS.ErrnoException): void => {
        if (listening) {
          // Runtime failure after a successful start. Rejecting a settled promise does nothing;
          // transition state and tear down instead.
          appendAuditLog({
            type: "hub_server_error",
            timestamp: Date.now(),
            roomId: this.roomId,
            port: this.port,
            code: err.code,
            message: err.message,
          });
          this.onNotification?.(`Link hub transport error: ${err.code || err.message}`, "error");
          void this.stop();
          return;
        }
        // Startup failure. Both emitters report the same error; only the first one counts.
        if (startupError) return;
        startupError = err;
        appendAuditLog({
          type: "hub_start_failed",
          timestamp: Date.now(),
          roomId: this.roomId,
          port: this.port,
          bindHost: this.bindHost,
          code: err.code,
          message: err.message,
        });
        const failedWss = this.wss;
        const failedHttps = this.httpsServer;
        const failedTwin = this.loopbackServer;
        this.wss = null;
        this.httpsServer = null;
        this.loopbackServer = null;
        this.role = "disconnected";
        try { failedWss?.close(); } catch {}
        try { failedHttps?.close(); } catch {}
        try { failedTwin?.close(); } catch {}
        reject(err);
      };

      this.httpsServer.on("error", handleServerError);

      this.wss = new WebSocketServer({
        server: this.httpsServer,
        maxPayload: 2 * 1024 * 1024,
        perMessageDeflate: false,
      });
      this.wss.on("error", handleServerError);

      this.wss.on("connection", (socket, req) => {
        this.handleHubInboundConnection(socket, req);
      });

      const finishStart = (): void => {
        listening = true;
        this.role = "hub";
        this.udpDiscovery = { state: "off", error: null };
        if (this.networkMode === "lan") {
          this.udpSocket = startUdpDiscoveryResponder(this.port, {
            bindHost: this.bindHost,
            enabled: true,
            onError: (err) => {
              // Another program holding 9901 without address reuse (two omp-link hubs share it)
              // costs this hub its LAN discovery, never its listener: say so once, keep serving.
              this.udpSocket = null;
              this.udpDiscovery = { state: "unavailable", error: err.code || err.message };
              this.onNotification?.(
                `LAN discovery is off: UDP ${UDP_DISCOVERY_PORT} could not be opened (${err.code || err.message}). `
                + `Peers can still join by address: ${hubAdvertisedHost(this)}:${this.port}`,
                "warning",
              );
            },
          });
          if (this.udpSocket) this.udpDiscovery = { state: "answering", error: null };
        } else {
          this.udpSocket = null;
        }
        this.startHubHeartbeat();
        appendAuditLog({
          type: "hub_started",
          timestamp: Date.now(),
          roomId: this.roomId,
          port: this.port,
          principalId: this.identity.principalId,
          agentInstanceId: this.agentInstanceId,
          bindHost: this.bindHost,
          networkMode: this.networkMode,
          listen: this.listenAddresses(),
        });
        // Said once, here, because this is the one moment that knows what it actually bound to.
        // `status` and `doctor` repeat the same sentence from the same helper; a peer-facing
        // error is never this one — a peer that cannot connect has no route, and telling it why
        // would be a map of the operator's topology.
        if (isLoopbackBind(this.bindHost)) {
          this.onNotification?.(loopbackOnlyNotice(this.bindHost, this.port), "warning");
        } else {
          this.onNotification?.(lanExposureNotice(), "warning");
        }
        resolve();
      };

      // listen() reports failure through the "error" event, never synchronously.
      this.httpsServer.listen(this.port, this.bindHost, () => {
        const bound = this.httpsServer?.address();
        if (bound && typeof bound === "object") this.port = bound.port;
        if (!wantsLoopbackTwin) {
          finishStart();
          return;
        }
        // The loopback twin: same TLS identity, same request handler, and its upgrades are
        // handed to the one WebSocketServer, so a connection is the same connection whichever
        // socket it arrived on. A twin that cannot bind fails the start (marked, so a `--port 0`
        // start can pick again): a hub whose own machine reaches some other process at
        // 127.0.0.1:<port> would pin-fail every local tool.
        const twin = createHttpsServer(tlsOptions, handleRequest);
        this.loopbackServer = twin;
        twin.on("error", (err: NodeJS.ErrnoException) => {
          if (!listening) (err as NodeJS.ErrnoException & { loopbackTwin?: boolean }).loopbackTwin = true;
          handleServerError(err);
        });
        twin.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
          const wss = this.wss;
          if (!wss) {
            socket.destroy();
            return;
          }
          wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit("connection", ws, req);
          });
        });
        twin.listen(this.port, LOOPBACK_BIND_HOST, () => finishStart());
      });
    });
  }

  private handleHubInboundConnection(socket: any, req: any): void {
    const remoteAddress = req.socket?.remoteAddress || "unknown";

    const peerCert = extractPeerCertificate(req.socket);

    // Rate limit connections per IP (max 60/min). That budget is for keys this hub does not
    // know: every process on the hub's own machine shares one address, and so does every device
    // behind one NAT, so a flood of unknown keys spent the budget the owner's agents need and
    // they were refused (F25). A key that has proved over mutual TLS that it is a paired device
    // or this hub itself gets a budget of its own, which no stranger can spend. The store read
    // happens only once an address is over budget, so normal admissions cost what they did.
    if (!this.checkRateLimit(this.connectionRateMap, remoteAddress, 60)) {
      const fp = peerCert ? normalizeFingerprint(peerCert.fingerprint) : null;
      const known = fp !== null
        && (fp === normalizeFingerprint(this.identity.fingerprint) || loadPairedDevices(this.customOmpDir).has(fp));
      if (!known || !this.checkRateLimit(this.knownDeviceConnectionRateMap, fp!, 60)) {
        closeSocket(socket, 4429, "Connection rate limit exceeded");
        return;
      }
    }

    if (!peerCert) {
      // Mutual TLS required
      closeSocket(socket, 4403, "Mutual TLS client certificate required");
      return;
    }

    const ctx = createConnectionContext({
      socket,
      remoteAddress,
      peerCert,
      isLocal: remoteAddress === "127.0.0.1" || remoteAddress === "::1",
      handshakeTimeoutMs: this.timings.handshakeTimeoutMs,
      onHandshakeTimeout: () => {
        closeSocket(socket, 4408, `Handshake timeout (${Math.round(this.timings.handshakeTimeoutMs / 1000)}s)`);
      },
    });

    this.hubConnections.set(socket, ctx);

    // Check paired status
    const canonicalFp = normalizeFingerprint(peerCert.fingerprint);
    const pairedDevices = loadPairedDevices(this.customOmpDir);
    const paired = pairedDevices.get(canonicalFp);

    if (paired) {
      ctx.principalId = paired.principalId;
      ctx.displayName = paired.deviceName;
      ctx.permissions = paired.permissions;
      // Do NOT write `lastSeen`/`lastAddress` back here.
      //
      // `savePairedDevice()` takes the cross-process paired-store lock, and that lock is waited
      // on with `Atomics.wait` (`sleepSync` in identity.ts), which parks the ENTIRE JS thread for
      // up to `PAIRED_STORE_LOCK_WAIT_MS` (2s). This is the inbound-connection path, driven by a
      // remote peer at up to 60 connections/min/IP. Under contention — sibling terminals on one
      // machine pairing or revoking while a remote peer connects — the hub stops serving
      // `/status`, stops answering pongs and stops processing frames for the duration. Peers then
      // see a dead hub, `sweepClientLiveness` fires on them, and their succession logic starts:
      // a reconnect loop plus local store churn turns a serialisation primitive into a room-wide
      // denial-of-service lever.
      //
      // Nothing on this path needs the write. `lastSeen` is recorded where it is actually
      // meaningful and human-paced: pairing approval, invite redemption and permission changes.
      // While a device is connected, `/link devices show` reads the live value from the
      // connection (`getLivePeerLastSeenMs`) instead of the stored one, so the field stays
      // honest without a disk write per connection.
      //
      // Longer term the lock itself should not block the main thread: a queued async lock, or at
      // minimum a far shorter deadline than the 2s it waits today.
    }

    socket.on("message", (data: any) => {
      this.handleHubSocketMessage(socket, ctx, data, req);
    });

    // `ws` answers an inbound ping itself, so a peer only stops ponging when its process is
    // gone or wedged — which is exactly the case a TCP-level check cannot see.
    socket.on("pong", () => {
      markConnectionAlive(ctx);
    });

    socket.on("close", () => {
      this.handleHubSocketClose(socket, ctx);
    });

    socket.on("error", () => {
      this.handleHubSocketClose(socket, ctx);
    });
  }

  /**
   * The single inbound authorization pipeline. Both roles MUST run it: a relay's permission to
   * carry a message never grants the sender access to the receiver's files, so a client applies
   * exactly the same gates to traffic arriving from its hub as the hub applies to its peers.
   *
   * Order is the security model: dedupe -> capability -> authoritative origin.
   * Returns the origin-bound message, or null when the frame was rejected.
   */
  private gateInboundApplicationMessage(
    socket: WebSocket,
    ctx: ConnectionContext,
    appMsg: ApplicationMessage,
  ): ApplicationMessage | null {
    if (!checkMessageDeduplication(ctx, appMsg.id)) return null;

    // Correlated responses are authorized by their pending request, not by a standing
    // capability. Gating them here would drop a denied peer's error reply and hang the caller
    // until its timeout instead of failing fast.
    if (isCorrelatedResponse(appMsg)) {
      return this.attributeOrigin(ctx, appMsg);
    }

    // The hub's positive receipt answers a send this client made. Like any correlated response
    // it is not authorized by a standing capability: it never reaches `onMessage` (the handler
    // below consumes or drops it), so a client that muted the hub is not made to refuse it.
    if (
      this.role === "client" && ctx === this.clientContext
      && appMsg.type === "direct_message" && appMsg.text === RECEIPT_DELIVERED
      && typeof appMsg.inReplyTo === "string"
    ) {
      return this.attributeOrigin(ctx, appMsg);
    }

    // A file from a sender the owner of this machine granted (`fileSenders`), carried by the hub.
    if (
      this.role === "client" && ctx === this.clientContext
      && (appMsg.type === "file_offer" || appMsg.type === "file_chunk")
      && this.fileSenderAllowed(appMsg.originPrincipalId)
    ) {
      return this.attributeOrigin(ctx, appMsg);
    }

    let permCheck = isActionPermitted(ctx.permissions, appMsg);
    if (!permCheck.permitted && this.role === "client" && ctx === this.clientContext) {
      // What the hub may do here is this machine's own stored record of it, read when the
      // connection was made. The owner may have raised it since (`devices allow` edits the store
      // from another process), so before refusing, read it again: at most once a second, so a
      // peer that keeps asking cannot turn refusals into disk reads. Lowering a capability needs
      // no such step: `resolveRelayedCaller` reads the store on every relayed request.
      const now = Date.now();
      if (now - this.lastHubPermissionRefreshAt >= 1000) {
        this.lastHubPermissionRefreshAt = now;
        this.applyStoredHubPermissions();
        permCheck = isActionPermitted(ctx.permissions, appMsg);
      }
    }
    if (!permCheck.permitted) {
      appendAuditLog({
        type: "authorization_denied",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: ctx.principalId,
        agentInstanceId: this.agentInstanceId,
        action: appMsg.type,
        required: permCheck.required,
        reason: permCheck.reason,
      });
      this.sendDenial(socket, ctx, appMsg, permCheck.reason || "Access denied");
      return null;
    }

    return this.attributeOrigin(ctx, appMsg);
  }

  /**
   * A hub authenticates its peers directly, so it overwrites any claimed origin from the TLS
   * context. A client's only peer IS the hub: the hub's attribution of relayed traffic is the
   * attestation the star topology rests on, and rewriting it here would relabel every relayed
   * message as coming from the hub itself. The client instead verifies that attestation
   * against the roster when it matches a pending request.
   */
  private attributeOrigin(ctx: ConnectionContext, appMsg: ApplicationMessage): ApplicationMessage {
    return this.role === "hub" ? bindMessageOrigin(appMsg, ctx) : appMsg;
  }

  /**
   * Answer a refused request in its own protocol shape. A denial delivered as a chat frame
   * never matches the caller's pending map, so the caller waits out its full timeout instead
   * of learning it was refused.
   *
   * Only a request that waits for an answer is answered (`rpc_request`, `compact_request`, and a
   * transfer's `file_offer` / `file_chunk`), and only once: every answer is a correlated
   * response, which no gate refuses, so a refusal can never be refused in turn. A chat, direct
   * message or status update expects no answer and gets none; the refusal is on the receipt.
   * Answering those with an "[Access Denied]" chat is what looped: on a client the refusal goes
   * to the relayed origin, and when that origin's client also refuses its hub's `message`, it
   * refused the refusal with another chat, back and forth at network speed with an audit line
   * per frame, until one side disconnected.
   */
  private sendDenial(
    socket: WebSocket,
    ctx: ConnectionContext,
    appMsg: ApplicationMessage,
    reason: string,
  ): void {
    const isTransfer = appMsg.type === "file_offer" || appMsg.type === "file_chunk";
    if (!isTransfer && appMsg.type !== "rpc_request" && appMsg.type !== "compact_request") return;
    // An rpc or compact id is answered once already (`checkMessageDeduplication`). A refused
    // transfer is followed by the chunks the sender had in flight, all refused by the same gate:
    // one file_ack says so, the rest are only audited.
    if (isTransfer) {
      const transferId = (appMsg as FileOfferMsg | FileChunkMsg).transferId;
      if (this.refusedTransferIds.has(transferId)) return;
      this.refusedTransferIds.add(transferId);
      if (this.refusedTransferIds.size > MAX_REFUSED_TRANSFER_IDS) {
        const oldest = this.refusedTransferIds.values().next().value;
        if (oldest !== undefined) this.refusedTransferIds.delete(oldest);
      }
    }

    // On a client every inbound frame arrived relayed, so the refusal goes back to the frame's
    // origin through the hub. Addressed to the hub, it lands there as an answer to nothing and
    // the requester waits out its full timeout. A frame the hub itself sent names the hub.
    const relayed = this.role === "client";
    const envelope = {
      version: PROTOCOL_VERSION,
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      to: relayed ? (appMsg.from || ctx.displayName) : ctx.displayName,
      toPrincipalId: relayed ? (appMsg.originPrincipalId || ctx.principalId) : ctx.principalId,
      ok: false,
      ts: Date.now(),
    };

    // A denial must never throw: it is emitted from the inbound gate, which runs in a socket
    // callback, and the phase can already forbid application frames.
    if (appMsg.type === "rpc_request") {
      this.trySendApplicationFrame(socket, ctx, { ...envelope, type: "rpc_response", id: appMsg.id, error: reason } as WireMessage);
      return;
    }
    if (appMsg.type === "compact_request") {
      this.trySendApplicationFrame(socket, ctx, { ...envelope, type: "compact_response", id: appMsg.id, reason } as WireMessage);
      return;
    }
    if (appMsg.type === "file_offer" || appMsg.type === "file_chunk") {
      this.trySendApplicationFrame(socket, ctx, {
        ...envelope,
        type: "file_ack",
        id: `ack-${appMsg.transferId}`,
        transferId: appMsg.transferId,
        error: reason,
      } as WireMessage);
    }
  }

  private handleHubSocketMessage(socket: any, ctx: ConnectionContext, rawData: any, req?: any): void {
    // A peer that is talking is a peer that is alive, whatever the frame turns out to be.
    markConnectionAlive(ctx);
    const parsed = parseWireMessage(rawData);
    if (!parsed.ok) {
      closeSocket(socket, parsed.closeCode, parsed.error);
      return;
    }

    const msg = parsed.message;

    // Phase validation
    const phaseCheck = validateMessagePhase(ctx, msg.type);
    if (!phaseCheck.allowed) {
      closeSocket(socket, phaseCheck.closeCode || 4403, phaseCheck.reason);
      return;
    }

    // Handshake handling
    if (msg.type === "client_hello") {
      this.handleHubClientHello(socket, ctx, msg as ClientHelloMsg, req);
      return;
    }

    if (msg.type === "pair_request") {
      this.handleHubPairRequest(socket, ctx, msg as PairRequestMsg, req);
      return;
    }

    if (msg.type === "pair_verify") {
      this.handleHubPairVerify(socket, ctx, msg as PairVerifyMsg);
      return;
    }

    // Application message handling
    // A handshake frame reaching this point has no branch above. Handing it to the application
    // gate answers the denial with an application frame in a pre-authenticated phase, and
    // `sendApplicationFrame` throws there — synchronously inside a socket callback, so an
    // unpaired peer could kill this process with one frame. Refuse the frame instead.
    if (HANDSHAKE_MESSAGE_TYPES.has(msg.type)) {
      appendAuditLog({
        type: "unexpected_handshake_frame",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: ctx.principalId,
        remoteAddress: ctx.remoteAddress,
        messageType: msg.type,
        phase: ctx.phase,
      });
      closeSocket(socket, 4400, `Unexpected handshake frame "${msg.type}"`);
      return;
    }

    const appMsg = msg as ApplicationMessage;

    const boundMsg = this.gateInboundApplicationMessage(socket, ctx, appMsg);
    if (!boundMsg) return;

    this.routeApplicationMessage(socket, ctx, boundMsg);
  }

  /**
   * Names route messages, so no two devices may answer to one. Every entry point that sets
   * `ctx.displayName` goes through here: the handshake, and the moment an operator approves a
   * pairing. A collision suffixes the newcomer with a fingerprint stub and is audited, because
   * a silently renamed peer is a peer the operator will address by the wrong name.
   *
   * Two things the live-connection scan alone gets wrong:
   *
   * - **An offline device still owns its name.** `approvePairing` persists `deviceName`, and
   *   `handleHubClientHello` prefers the stored name for a known device. Checking only live
   *   sockets lets a newcomer be stored under an absent device's exact name; when that device
   *   returns, both are served the same routing key and the legitimate one is the one that
   *   gets suffixed. So the persisted store is part of the taken set.
   * - **`alice` and `alice\u200b` are the same name to a human.** `sanitizeDisplayName` now
   *   strips format characters at the wire boundary, so a live peer cannot send the pair; the
   *   comparison is still on an NFKC, format-stripped, case-folded key because names already
   *   persisted in the paired store by an older build can contain them. The key is deliberately
   *   stricter than the sanitiser: it also case-folds, which the rendered name must not.
   */
  private uniqueDisplayName(
    preferred: string,
    socket: WebSocket,
    peerCert: PeerCertificateInfo,
    agentInstanceId: string | undefined,
    // The hello path already holds the store; making it re-read a file that embeds a full PEM per
    // paired device just to answer "is this name taken?" was most of the admission cost.
    pairedDevices?: Map<string, PairedDevice>,
  ): string {
    const canonicalFp = normalizeFingerprint(peerCert.fingerprint);
    const key = (name: string): string =>
      name.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
    let store: Map<string, PairedDevice> | undefined = pairedDevices;
    // True when `name` sits under another device's `<device>.` prefix. Kept apart from "taken"
    // because the remedy differs: a taken name gets a suffix, but a suffix cannot leave a
    // namespace (`laptop.x@1a2b3c` is still under `laptop.`), so appending one would never end.
    // One lazy read for both questions below; the hello path passes the store in, so on that
    // path nothing is read here at all.
    const devices = (): Map<string, PairedDevice> => (store ??= loadPairedDevices(this.customOmpDir));
    const inForeignNamespace = (name: string): boolean => {
      const wanted = key(name);
      for (const [fp, device] of devices()) {
        if (fp === canonicalFp) continue;
        const owned = key(device.deviceName);
        if (owned.length > 0 && wanted.startsWith(`${owned}.`)) return true;
      }
      return false;
    };
    const isTaken = (name: string): boolean => {
      const wanted = key(name);
      // The hub is in the room under its own name, and routing reads that name as "the hub":
      // a sibling terminal left with it (every terminal of a device defaults to the same name)
      // had every reply addressed to it consumed by the hub.
      if (key(this.terminalName) === wanted) return true;
      for (const [s, c] of this.hubConnections) {
        if (s !== socket && c.phase === "authenticated" && c.agentInstanceId !== agentInstanceId && key(c.displayName) === wanted) {
          return true;
        }
      }
      for (const [fp, device] of devices()) {
        if (fp !== canonicalFp && key(device.deviceName) === wanted) return true;
      }
      return false;
    };

    // `<device>.` is that device's namespace for its own agents (`scopedAgentName`). Device names
    // may contain dots, so without this a newcomer could be stored as `laptop.claude-web` while
    // the laptop's agent of that name is away, and collect its mail when it returns suffixed.
    // A name asked for inside someone else's namespace is moved out of every namespace: its dots
    // become dashes, and the result is then made unique like any other name.
    if (inForeignNamespace(preferred)) {
      const moved = preferred.replace(/\./g, "-");
      appendAuditLog({
        type: "display_name_collision",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: peerCert.principalId,
        agentInstanceId,
        requested: preferred,
        assigned: moved,
      });
      preferred = moved;
    }
    if (!isTaken(preferred)) return preferred;

    // Siblings share the fingerprint, so the stub alone repeats for a third terminal of the
    // same device; a counter keeps it unique among the names in use.
    const stub = `${preferred}@${canonicalFp.replace(/:/g, "").slice(0, 6)}`;
    let assigned = stub;
    // Bounded on purpose: this runs on the hub's event loop during a handshake, and a naming rule
    // that can never be satisfied must cost a peer its pretty name, not the hub its liveness.
    for (let n = 2; isTaken(assigned); n++) {
      assigned = n <= 64 ? `${stub}-${n}` : `${stub}-${crypto.randomBytes(4).toString("hex")}`;
      if (n > 72) break;
    }
    appendAuditLog({
      type: "display_name_collision",
      timestamp: Date.now(),
      roomId: this.roomId,
      principalId: peerCert.principalId,
      agentInstanceId,
      requested: preferred,
      assigned,
    });
    return assigned;
  }

  /**
   * The routed name of one agent on a device this hub already knows.
   *
   * Invariant 22 stands: the device part is the name stored on THIS machine when the device was
   * approved, never the one on the wire. What a known device may add is a label under its own
   * name, `<device>.<label>`, so two agents on one joined machine are `laptop.claude-web` and
   * `laptop.codex-api` instead of `laptop` and `laptop@1a2b3c`. The label alphabet has no dot
   * and no `@`, so the device part cannot be forged, extended or made to look like a collision
   * suffix; the result still goes through `uniqueDisplayName`, so it cannot land on a name any
   * other device or connection holds. A label equal to the device name adds nothing and is
   * dropped, which keeps a device with one terminal on its plain name.
   */
  private scopedAgentName(deviceName: string, label: string | undefined): string {
    const clean = sanitizeAgentLabel(label);
    if (!clean || clean === deviceName) return deviceName;
    const scoped = `${deviceName}.${clean}`;
    // Names are routing keys with a length ceiling at the wire boundary; a device name already
    // near it keeps its plain name rather than a truncated, ambiguous label.
    return sanitizeDisplayName(scoped) === scoped ? scoped : deviceName;
  }

  private handleHubClientHello(
    socket: any,
    ctx: ConnectionContext,
    msg: ClientHelloMsg,
    req?: any,
    pairedDevices?: Map<string, PairedDevice>,
  ): void {
    // One read of the paired store for the whole hello. Before this, a single `client_hello` read
    // and parsed the entire file — PEM certificate per paired device included — four times: once
    // for the name-collision scan, once for the known-device lookup, once again for the
    // already-paired branch, and once in `handleHubInboundConnection`. With ten paired devices
    // that is tens of kilobytes parsed four times per connection, and it is the dominant cost of
    // admission under reconnect churn.
    const store = pairedDevices || loadPairedDevices(this.customOmpDir);
    ctx.helloReceived = true;
    const peerCert = ctx.peerCert!;
    const canonicalFp = normalizeFingerprint(peerCert.fingerprint);
    // Two terminals on one machine share a device certificate. They are distinct agents, and
    // the hub must be able to tell them apart for routing, grants and the roster.
    ctx.agentInstanceId = msg.agentInstanceId;
    ctx.wantsReceipts = msg.receipts === true;
    ctx.agentLabel = sanitizeAgentLabel(msg.agentLabel) ?? undefined;
    ctx.workspaceLabel = msg.cwd ? path.basename(msg.cwd) : undefined;

    // Before anything is admitted or renamed: if this exact agent already holds a connection
    // here, that one is stale by definition — this hello arrived on a new TLS session from the
    // same terminal. Dropping it first keeps the roster and the display-name check honest.
    this.evictSupersededInstance(socket, peerCert.principalId, msg.agentInstanceId);
    // A restarted agent says which instance it was. Same device key, so the same trust domain:
    // the stale connection still holding that instance (half-open, not yet swept) is dropped
    // now, and the newcomer takes its own name back rather than `name@<fp>` beside a ghost.
    ctx.clientVersion = msg.clientVersion;
    if (msg.previousAgentInstanceId && msg.previousAgentInstanceId !== msg.agentInstanceId) {
      this.evictSupersededInstance(socket, peerCert.principalId, msg.previousAgentInstanceId);
    }

    // A display name is a routing key, so it must not be peer-asserted for a device we already
    // know. For a paired device the authoritative name is the one stored locally when the
    // operator approved it; the wire name is honoured only for a device with no local record,
    // i.e. during pairing, which is the one case where it is the operator's own input.
    const knownDevice = store.get(canonicalFp);
    if (knownDevice?.deviceName && typeof msg.displayName === "string") {
      const asked = sanitizeDisplayName(msg.displayName);
      if (asked && asked !== knownDevice.deviceName) {
        // Kept, not silent: the client is told through the roster (absorbRoster) and the
        // operator through this line.
        appendAuditLog({
          type: "display_name_stored_kept",
          timestamp: Date.now(),
          roomId: this.roomId,
          principalId: peerCert.principalId,
          agentInstanceId: msg.agentInstanceId,
          requested: asked,
          stored: knownDevice.deviceName,
        });
      }
    }
    ctx.displayName = this.uniqueDisplayName(
      knownDevice?.deviceName ? this.scopedAgentName(knownDevice.deviceName, msg.agentLabel) : msg.displayName,
      socket,
      peerCert,
      msg.agentInstanceId,
      store,
    );

    // Check one-time invite secret if provided.
    //
    // This branch runs BEFORE `initiatePairingForSocket()`, which is where the per-IP pairing
    // rate limit lives — so until now the invite path was the one pairing entry point with no
    // rate limit at all. The secret is 256-bit, so brute force is not the practical concern;
    // the concern is that the single guard on pairing admission was attached to only one of its
    // two branches, which is exactly the asymmetry that breaks when a branch changes.
    if (msg.inviteSecret) {
      if (!this.enforceInviteRateLimit(socket, ctx)) return;
      const inviteRes = verifyAndConsumeInvite(msg.inviteSecret);
      if (inviteRes.valid) {
        // Automatically pair and approve. An invite is a no-confirmation credential, so the
        // joiner does NOT get the caller's default rights (observe + message): it can send and
        // receive messages only, and everything else (roster, files, exec) stays locked until
        // the operator raises the device's permissions deliberately (S5b).
        const paired: PairedDevice = {
          principalId: peerCert.principalId,
          fingerprint: canonicalFp,
          certPem: peerCert.certPem,
          deviceName: ctx.displayName,
          // ...unless the host decided, when it minted this invite, that it also admits read
          // access or the file inbox (`up --grant`, `invite --grant`). That is the same owner
          // decision taken earlier, bounded by INVITE_GRANTABLE; exec is never in it.
          permissions: { ...NO_PERMISSIONS, message: true, ...inviteDefaultPermissions(), ...sanitizeInviteGrant(inviteRes.invite?.grant) },
          pairedAt: Date.now(),
          lastSeen: Date.now(),
          lastAddress: ctx.remoteAddress,
        };
        savePairedDevice(paired, this.customOmpDir);
        ctx.principalId = paired.principalId;
        ctx.permissions = paired.permissions;

        this.sendHandshakeFrame(socket, ctx, {
          type: "server_hello",
          version: PROTOCOL_VERSION,
          roomId: this.roomId,
          hubPrincipalId: this.identity.principalId,
          hubFingerprint: this.identity.fingerprint,
          hubNonce: crypto.randomBytes(32).toString("hex"),
          requiresPairing: false,
          host: os.hostname(),
          terminals: this.helloTerminals(ctx),
        } as ServerHelloMsg);

        setConnectionPhase(ctx, "authenticated");

        this.broadcastTerminalList();
        if (this.onPairingApproved) this.onPairingApproved(paired);
        return;
      }
    }

    // A peer presenting THIS device's own certificate is another terminal of the same user on
    // the same machine: it proved possession of this device's private key. Asking the user to
    // verify a code against themselves is theatre, and local compromise of the state directory
    // already defeats device identity (SECURITY.md, explicit non-goal). Distinct terminals stay
    // distinguishable by agentInstanceId, which is what grants and routing key on.
    if (peerCert.principalId === this.identity.principalId) {
      ctx.principalId = peerCert.principalId;
      ctx.permissions = { ...FULL_PERMISSIONS };
      appendAuditLog({
        type: "local_sibling_admitted",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: peerCert.principalId,
        agentInstanceId: msg.agentInstanceId,
        remoteAddress: ctx.remoteAddress,
      });
      this.sendHandshakeFrame(socket, ctx, {
        type: "server_hello",
        version: PROTOCOL_VERSION,
        roomId: this.roomId,
        hubPrincipalId: this.identity.principalId,
        hubFingerprint: this.identity.fingerprint,
        hubNonce: crypto.randomBytes(32).toString("hex"),
        requiresPairing: false,
        host: os.hostname(),
        terminals: this.helloTerminals(ctx),
      } as ServerHelloMsg);
      setConnectionPhase(ctx, "authenticated");
      this.broadcastTerminalList();
      return;
    }

    // Already paired device
    const paired = store.get(canonicalFp);

    if (paired) {
      ctx.principalId = paired.principalId;
      ctx.permissions = paired.permissions;

      this.sendHandshakeFrame(socket, ctx, {
        type: "server_hello",
        version: PROTOCOL_VERSION,
        roomId: this.roomId,
        hubPrincipalId: this.identity.principalId,
        hubFingerprint: this.identity.fingerprint,
        hubNonce: crypto.randomBytes(32).toString("hex"),
        requiresPairing: false,
        host: os.hostname(),
        terminals: this.helloTerminals(ctx),
      } as ServerHelloMsg);

      setConnectionPhase(ctx, "authenticated");

      this.broadcastTerminalList();
      return;
    }

    // Unpaired device -> enter pairing queue
    this.initiatePairingForSocket(socket, ctx, msg.clientNonce, ctx.displayName, undefined, req);
  }

  /**
   * Non-destructive peek at a sliding-window limiter: would `key` still be admitted?
   * `checkRateLimit` records a hit, so it cannot be used to answer a question.
   */
  private rateLimitHasHeadroom(
    map: Map<string, number[]>,
    key: string | undefined,
    maxPerWindow: number,
    windowMs = 60_000,
  ): boolean {
    const safeKey = key || "unknown";
    const now = Date.now();
    return (map.get(safeKey) || []).filter((t) => now - t < windowMs).length < maxPerWindow;
  }

  /** How many pending pairing requests this source holds (the queue backstop, L3). */
  private countPendingPairingsForSource(sourceKey: string): number {
    let n = 0;
    for (const req of this.pendingPairRequests.values()) {
      if (req.sourceKey === sourceKey) n++;
    }
    return n;
  }

  /**
   * Rate limit for invite-secret submissions, on their own bucket, applied on every branch that
   * accepts one. Returns false (and has closed the socket) when the caller is over budget.
   */
  private enforceInviteRateLimit(socket: any, ctx: ConnectionContext): boolean {
    if (this.checkRateLimit(this.inviteRateMap, ctx.remoteAddress, 5)) return true;
    appendAuditLog({
      type: "pairing_rate_limited",
      timestamp: Date.now(),
      roomId: this.roomId,
      remoteAddress: ctx.remoteAddress,
      path: "invite",
    });
    closeSocket(socket, 4429, "Invite rate limit exceeded");
    return false;
  }

  private handleHubPairRequest(socket: any, ctx: ConnectionContext, msg: PairRequestMsg, req?: any): void {
    if (ctx.pairingRequested) {
      closeSocket(socket, 4400, "Pairing request already active on this connection");
      return;
    }
    this.initiatePairingForSocket(socket, ctx, msg.clientNonce, msg.displayName, msg.inviteSecret, req);
  }

  private initiatePairingForSocket(
    socket: any,
    ctx: ConnectionContext,
    clientNonce: string,
    displayName: string,
    inviteSecret?: string,
    req?: any,
  ): void {
    // Rate limit pairing attempts per source (max 10/min): every loopback address is one class
    // (the local machine), each remote address its own bucket, so one noisy local process can
    // never spend a remote device's budget and vice versa (L3). Audited like the invite bucket:
    // a flood on the SAS path is the same "someone is working through addresses" signal, and a
    // refusal that leaves no record tells the operator nothing happened.
    const sourceKey = pairingSourceKey(ctx.remoteAddress);
    if (!this.checkRateLimit(this.pairingRateMap, sourceKey, 10)) {
      appendAuditLog({
        type: "pairing_rate_limited",
        timestamp: Date.now(),
        roomId: this.roomId,
        remoteAddress: ctx.remoteAddress,
        path: "sas",
      });
      closeSocket(socket, 4429, "Pairing rate limit exceeded");
      return;
    }

    const peerCert = ctx.peerCert!;
    const canonicalFp = normalizeFingerprint(peerCert.fingerprint);

    if (inviteSecret) {
      if (!this.enforceInviteRateLimit(socket, ctx)) return;
      const inviteRes = verifyAndConsumeInvite(inviteSecret);
      if (inviteRes.valid) {
        const paired: PairedDevice = {
          principalId: peerCert.principalId,
          fingerprint: canonicalFp,
          certPem: peerCert.certPem,
          deviceName: displayName,
          // Same owner-decided grant as the hello path above. (That path consumes a valid
          // invite first, so this one is reached only by a secret that was already refused;
          // it is kept consistent rather than left to diverge.)
          permissions: { ...DEFAULT_PERMISSIONS, ...sanitizeInviteGrant(inviteRes.invite?.grant) },
          pairedAt: Date.now(),
          lastSeen: Date.now(),
          lastAddress: ctx.remoteAddress,
        };
        savePairedDevice(paired, this.customOmpDir);
        ctx.principalId = paired.principalId;
        ctx.displayName = displayName;
        ctx.permissions = paired.permissions;

        this.sendHandshakeFrame(socket, ctx, {
          type: "server_hello",
          version: PROTOCOL_VERSION,
          roomId: this.roomId,
          hubPrincipalId: this.identity.principalId,
          hubFingerprint: this.identity.fingerprint,
          hubNonce: crypto.randomBytes(32).toString("hex"),
          requiresPairing: false,
          terminals: this.helloTerminals(ctx),
        } as ServerHelloMsg);

        setConnectionPhase(ctx, "authenticated");

        this.broadcastTerminalList();
        return;
      }
    }

    // The queue backstop, checked before the global cap so one source cannot fill it: a noisy
    // process holds at most MAX_PAIRING_PENDING_PER_SOURCE slots whatever its rate (L3).
    if (this.countPendingPairingsForSource(sourceKey) >= MAX_PAIRING_PENDING_PER_SOURCE) {
      appendAuditLog({
        type: "pairing_rate_limited",
        timestamp: Date.now(),
        roomId: this.roomId,
        remoteAddress: ctx.remoteAddress,
        path: "queue",
      });
      closeSocket(socket, 4429, `Too many pending pairing requests from this source (maximum ${MAX_PAIRING_PENDING_PER_SOURCE})`);
      return;
    }

    if (this.pendingPairRequests.size >= 16) {
      closeSocket(socket, 4429, "Pairing queue full (maximum 16 requests)");
      return;
    }

    const reqId = this.nextPairingReqId++;
    const hubNonce = crypto.randomBytes(32).toString("hex");

    // Independently derived and bound to this TLS channel. If the runtime cannot export keying
    // material there is no safe code to show, so pairing fails closed rather than degrading.
    const tlsSocket = req?.socket || extractTlsSocket(socket);
    let sasCode: string;
    try {
      sasCode = deriveLocalSas(
        tlsSocket,
        this.identity.spkiDer,
        peerCert.spkiDer,
        Buffer.from(hubNonce, "hex"),
        Buffer.from(clientNonce, "hex"),
      );
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      appendAuditLog({
        type: "pairing_aborted_no_channel_binding",
        timestamp: Date.now(),
        principalId: peerCert.principalId,
        reason,
      });
      this.onNotification?.(
        `Pairing refused: no channel-bound verification code could be derived (${reason})`,
        "error",
      );
      closeSocket(socket, 4409, "Pairing unsupported on this runtime");
      return;
    }

    ctx.pairingRequested = true;
    // Not a raw assignment: entering this phase must disarm the 10s handshake deadline, or the
    // socket is closed 4408 long before the operator has compared the code.
    setConnectionPhase(ctx, "awaiting-pairing");
    ctx.sasCode = sasCode;
    ctx.displayName = displayName;

    const pairingWindowMs = this.timings.pairingWindowMs;
    const timer = setTimeout(() => {
      this.pendingPairRequests.delete(reqId);
      closeSocket(socket, 4408, `Pairing request timed out after ${Math.round(pairingWindowMs / 1000)}s`);
    }, pairingWindowMs);

    this.pendingPairRequests.set(reqId, {
      id: reqId,
      socket,
      peerCert,
      displayName,
      clientNonce,
      hubNonce,
      sasCode,
      host: ctx.remoteAddress || "unknown",
      sourceKey,
      createdAt: Date.now(),
      timer,
    });

    // Send server_hello WITHOUT transmitting the SAS code over the wire
    this.sendHandshakeFrame(socket, ctx, {
      type: "server_hello",
      version: PROTOCOL_VERSION,
      roomId: this.roomId,
      hubPrincipalId: this.identity.principalId,
      hubFingerprint: this.identity.fingerprint,
      hubNonce,
      requiresPairing: true,
    } as ServerHelloMsg);

    if (this.onPairingRequested) {
      this.onPairingRequested({
        id: reqId,
        displayName,
        fingerprint: canonicalFp,
        sasCode,
        host: ctx.remoteAddress || "unknown",
      });
    }
  }

  private handleHubPairVerify(socket: any, ctx: ConnectionContext, msg: PairVerifyMsg): void {
    const expected = ctx.sasCode ? Buffer.from(ctx.sasCode, "utf8") : null;
    const given = typeof msg.sasCode === "string" ? Buffer.from(msg.sasCode, "utf8") : null;
    const matches = !!expected && !!given
      && expected.length === given.length
      && crypto.timingSafeEqual(expected, given);
    if (!matches) {
      // A wrong SAS over pair_verify is the peer working through codes: it must be on the
      // oracle. Never the code itself — a guessed code is still a secret in play. The SAS is
      // the only secret the peer sends, so a line naming the device and address costs nothing.
      appendAuditLog({
        type: "pairing_rejected_invalid_sas",
        timestamp: Date.now(),
        principalId: ctx.peerCert?.principalId ?? null,
        remoteAddress: ctx.remoteAddress,
        reason: "SAS verification mismatch on pair_verify",
      });
      closeSocket(socket, 4403, "SAS verification mismatch");
    }
  }

  /**
   * Refuse a pending pairing request and tell the peer, so its connect attempt fails now
   * instead of hanging until the 60s pairing timer fires.
   */
  private rejectPendingPairing(id: number, reason: string): null {
    const req = this.pendingPairRequests.get(id);
    if (!req) return null;
    clearTimeout(req.timer);
    this.pendingPairRequests.delete(id);
    const ctx = this.hubConnections.get(req.socket);
    try {
      if (ctx) {
        this.sendHandshakeFrame(req.socket, ctx, {
          type: "pair_response",
          version: PROTOCOL_VERSION,
          approved: false,
          reason,
        } as PairResponseMsg);
      }
      closeSocket(req.socket, 4403, reason);
    } catch {}
    return null;
  }

  /**
   * Approve a pending pairing request. The verification code is REQUIRED: an approval without
   * a compared code is a keystroke, not a decision, and would let anyone who can reach this hub
   * be admitted by an operator who never looked at the other screen.
   */
  public approvePairing(
    id: number,
    permissions: DevicePermissions = DEFAULT_PERMISSIONS,
    code?: string,
  ): PairedDevice | null {
    const req = this.pendingPairRequests.get(id);
    if (!req) return null;

    if (!code || !code.trim()) {
      appendAuditLog({
        type: "pairing_rejected_missing_sas",
        timestamp: Date.now(),
        reqId: id,
        principalId: req.peerCert.principalId,
      });
      return this.rejectPendingPairing(id, "Verification code required");
    }

    const cleanExpected = req.sasCode.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    const cleanGiven = code.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    const expBuf = Buffer.from(cleanExpected, "utf8");
    const givBuf = Buffer.from(cleanGiven, "utf8");
    if (expBuf.length !== givBuf.length || !crypto.timingSafeEqual(expBuf, givBuf)) {
      appendAuditLog({
        type: "pairing_rejected_invalid_sas",
        timestamp: Date.now(),
        reqId: id,
        principalId: req.peerCert.principalId,
      });
      return this.rejectPendingPairing(id, "Verification code did not match");
    }

    clearTimeout(req.timer);
    this.pendingPairRequests.delete(id);

    // Persist the name the operator will actually see and address. Two devices approved under
    // one name would otherwise both answer to it forever, not just for this connection.
    const deviceName = this.uniqueDisplayName(
      req.displayName,
      req.socket,
      req.peerCert,
      this.hubConnections.get(req.socket)?.agentInstanceId,
    );

    const paired: PairedDevice = {
      principalId: req.peerCert.principalId,
      fingerprint: normalizeFingerprint(req.peerCert.fingerprint),
      certPem: req.peerCert.certPem,
      deviceName,
      permissions,
      pairedAt: Date.now(),
      lastSeen: Date.now(),
      lastAddress: req.host,
    };

    savePairedDevice(paired, this.customOmpDir);

    const ctx = this.hubConnections.get(req.socket);
    if (ctx) {
      ctx.principalId = paired.principalId;
      ctx.displayName = paired.deviceName;
      ctx.permissions = paired.permissions;

      this.sendHandshakeFrame(req.socket, ctx, {
        type: "pair_response",
        version: PROTOCOL_VERSION,
        approved: true,
        permissions: paired.permissions,
      } as PairResponseMsg);

      setConnectionPhase(ctx, "authenticated");

      this.broadcastTerminalList();
    }

    appendAuditLog({
      type: "pairing_approved",
      timestamp: Date.now(),
      principalId: paired.principalId,
      deviceName: paired.deviceName,
      permissions,
    });

    if (this.onPairingApproved) this.onPairingApproved(paired);
    return paired;
  }

  public denyPairing(id: number): boolean {
    const req = this.pendingPairRequests.get(id);
    if (!req) return false;

    clearTimeout(req.timer);
    this.pendingPairRequests.delete(id);

    const ctx = this.hubConnections.get(req.socket);
    try {
      if (ctx) {
        this.sendHandshakeFrame(req.socket, ctx, {
          type: "pair_response",
          version: PROTOCOL_VERSION,
          approved: false,
          reason: "Pairing request was denied by the host",
        } as PairResponseMsg);
      }
      closeSocket(req.socket, 4403, "Pairing denied");
    } catch {}

    appendAuditLog({
      type: "pairing_denied",
      timestamp: Date.now(),
      principalId: req.peerCert.principalId,
      deviceName: req.displayName,
    });

    if (this.onPairingDenied) this.onPairingDenied(id);
    return true;
  }

  /**
   * Every held message, in hold order, with the text (the caller is the owner's own device —
   * the same user who holds the 0600 journal, so text may cross this API and `thread_held`).
   */
  public getHeldMessages(): Array<{
    id: string;
    pair: [string, string];
    from: string;
    fromPrincipal: string | null;
    to: string;
    chars: number;
    text: string;
    heldAt: number;
    expiresAt: number;
  }> {
    return [...this.heldMessages.values()].map((h) => ({
      id: h.id,
      pair: h.pair,
      from: h.msg.from || "",
      fromPrincipal: h.msg.originPrincipalId ?? null,
      to: h.msg.to || "",
      chars: typeof h.msg.text === "string" ? h.msg.text.length : 0,
      text: h.msg.text,
      heldAt: h.heldAt,
      expiresAt: h.expiresAt,
    }));
  }

  /**
   * "Deliver": re-send the held message under a fresh id — the sender's connection consumed
   * the old one in its dedupe and its receipt wait ended on it. `from`/`originPrincipalId`/
   * `originAgentId` stay as the hub bound them: the hub re-sends on the sender's behalf, which
   * is what a hub's attestation is for (invariant 2). Not an owner word: `sinceOwner` is
   * untouched, so with `holdEvery` N the owner is asked again N messages later.
   */
  public approveMessage(id: string, by: string = "local"): boolean {
    const held = this.heldMessages.get(id);
    if (!held) return false;
    const thread = this.threads.get(held.threadKey) ?? null;
    if (!thread) return false; // held pair is never evicted; unreachable
    clearTimeout(held.timer);
    this.heldMessages.delete(id);

    thread.held = 0;
    const released: ApplicationMessage = { ...held.msg, id: crypto.randomUUID() };
    this.journalThreadMessage(released, "released", undefined, held.id);
    appendAuditLog({
      type: "message_released",
      timestamp: Date.now(),
      roomId: this.roomId,
      pair: thread.pair,
      heldId: held.id,
      messageId: released.id,
      principalId: released.originPrincipalId ?? null,
      peer: released.from ?? null,
      to: released.to ?? null,
      by,
    });

    // The holder's wait ended when the message was held, so this is a late receipt: the
    // sender's own record turns held -> delivered and `agentlinx receipts <held id>` answers.
    this.recordReceipt(held.msg, held.senderCtx, { state: "delivered", at: Date.now() });
    if (held.senderCtx.wantsReceipts) this.sendReceipt(held.senderSocket, held.senderCtx, held.msg, RECEIPT_DELIVERED);

    // The stored socket if its context is still authenticated, else the sender's live
    // connection, else the stored one (a broadcast release still excludes the sender and a
    // late receipt is simply dropped by trySendApplicationFrame).
    let socket = held.senderSocket;
    let ctx = held.senderCtx;
    if (!ctx || ctx.phase !== "authenticated" || ctx.agentInstanceId !== released.originAgentId) {
      for (const [s, c] of this.hubConnections) {
        if (c.phase === "authenticated" && c.agentInstanceId === released.originAgentId) {
          socket = s;
          ctx = c;
          break;
        }
      }
    }
    // S3's dispatch journals the new id's delivered/not-delivered as a second line and sends
    // the "is not here" receipt if the target left; it does not count (the count happened
    // when the message was held).
    this.dispatchApplicationMessage(socket, ctx, released);
    this.fireThreadEvent({
      kind: "released",
      pair: thread.pair,
      id: held.id,
      from: released.from,
      to: released.to,
      chars: typeof released.text === "string" ? released.text.length : 0,
    });
    return true;
  }

  /**
   * "Stop thread": deny the held message and stop the pair until `resumeThread`. The receipt
   * to the sender tells the agent not to retry (it arrives as an ordinary hub-authored message
   * when the sender's wait ended long ago — S1's late-receipt rule).
   */
  public denyMessage(id: string, by: string = "local"): boolean {
    const held = this.heldMessages.get(id);
    if (!held) return false;
    const thread = this.threads.get(held.threadKey) ?? null;
    if (!thread) return false; // held pair is never evicted; unreachable
    clearTimeout(held.timer);
    this.heldMessages.delete(id);

    thread.held = 0;
    thread.stopped = "owner";
    thread.stoppedAt = Date.now();
    this.journalThreadMessage(held.msg, "denied", "owner");
    this.sendReceipt(held.senderSocket, held.senderCtx, held.msg, "not delivered: the owner stopped this thread");
    this.sendHoldNotice(held.msg, "was not released by the room owner and will not arrive");
    appendAuditLog({
      type: "message_denied",
      timestamp: Date.now(),
      roomId: this.roomId,
      pair: thread.pair,
      messageId: held.msg.id,
      principalId: held.msg.originPrincipalId ?? null,
      peer: held.msg.from ?? null,
      to: held.msg.to ?? null,
      by,
    });
    appendAuditLog({
      type: "thread_stopped",
      timestamp: Date.now(),
      roomId: this.roomId,
      pair: thread.pair,
      reason: "owner",
      count: thread.count,
      by,
    });
    this.fireThreadEvent({
      kind: "denied",
      pair: thread.pair,
      id: held.msg.id,
      from: held.msg.from,
      to: held.msg.to,
      chars: typeof held.msg.text === "string" ? held.msg.text.length : 0,
    });
    this.fireThreadEvent({ kind: "stopped", pair: thread.pair, id: held.msg.id });
    return true;
  }

  /**
   * "Resume": un-stop a pair and reset `sinceOwner` (the resume is the owner's second word).
   * Order-insensitive; resuming a thread that is not stopped just resets the count — the owner
   * saying "go on". A held message left in the pair is released with `approveMessage`.
   */
  public resumeThread(a: string, b: string, by: string = "local"): boolean {
    const thread = this.findThread(a, b);
    if (!thread) return false;
    thread.stopped = null;
    thread.stoppedAt = null;
    thread.sinceOwner = 0;
    if (thread.held > 0) {
      for (const held of this.heldMessages.values()) {
        if (held.threadKey === thread.key) {
          this.approveMessage(held.id, by);
          break;
        }
      }
    }
    appendAuditLog({
      type: "thread_resumed",
      timestamp: Date.now(),
      roomId: this.roomId,
      pair: thread.pair,
      by,
    });
    this.fireThreadEvent({ kind: "resumed", pair: thread.pair });
    return true;
  }

  /** The held message's expiry timer: denied as expired, thread NOT stopped, count untouched. */
  private expireHeldMessage(id: string): void {
    const held = this.heldMessages.get(id);
    if (!held) return;
    this.heldMessages.delete(id);
    const thread = this.threads.get(held.threadKey) ?? null;
    if (!thread) return; // held pair is never evicted; unreachable
    thread.held = 0;
    this.journalThreadMessage(held.msg, "denied", "expired");
    this.sendReceipt(held.senderSocket, held.senderCtx, held.msg, "not delivered: held message expired");
    this.sendHoldNotice(held.msg, "expired before the room owner released it and will not arrive");
    appendAuditLog({
      type: "message_hold_expired",
      timestamp: Date.now(),
      roomId: this.roomId,
      pair: thread.pair,
      messageId: held.msg.id,
      principalId: held.msg.originPrincipalId ?? null,
      peer: held.msg.from ?? null,
      to: held.msg.to ?? null,
    });
    this.fireThreadEvent({
      kind: "expired",
      pair: thread.pair,
      id: held.msg.id,
      from: held.msg.from,
      to: held.msg.to,
      chars: typeof held.msg.text === "string" ? held.msg.text.length : 0,
    });
  }

  /**
   * Owner-gate event out of a socket callback: a throw from an observer must not take the hub
   * down, exactly like `onHubDisconnected`.
   */
  private fireThreadEvent(ev: Parameters<NonNullable<LinkNode["onThreadEvent"]>>[0]): void {
    if (!this.onThreadEvent) return;
    try {
      this.onThreadEvent(ev);
    } catch {}
  }

  public revokeDevice(fingerprintOrPrincipal: string): boolean {
    const removed = removePairedDevice(fingerprintOrPrincipal, this.customOmpDir);
    revokeGrantsForPrincipal(fingerprintOrPrincipal, undefined, "Device pairing revoked");

    // `fingerprintOrPrincipal` is a display name, a principal id or a bare fingerprint.
    // `normalizeFingerprint` throws on anything but a bare 64-hex fingerprint, and a principal
    // (or name) reaching the comparison would take the whole revoke down after the device was
    // already removed — so a non-fingerprint is a name/principal match only, never an error.
    let canonicalTarget: string | null = null;
    try { canonicalTarget = normalizeFingerprint(fingerprintOrPrincipal); } catch {}
    for (const [socket, ctx] of this.hubConnections) {
      const matchesFp = ctx.peerCert && (
        ctx.peerCert.principalId === fingerprintOrPrincipal
        || (canonicalTarget !== null && normalizeFingerprint(ctx.peerCert.fingerprint) === canonicalTarget)
      );
      const matchesName = ctx.displayName === fingerprintOrPrincipal;
      if (matchesFp || matchesName) {
        if (ctx.principalId) revokeGrantsForPrincipal(ctx.principalId, undefined, "Device pairing revoked");
        try {
          closeSocket(socket, 4403, "Device pairing revoked");
        } catch {}
        this.handleHubSocketClose(socket, ctx);
      }
    }

    appendAuditLog({
      type: "device_revoked",
      timestamp: Date.now(),
      target: fingerprintOrPrincipal,
    });

    this.broadcastTerminalList();
    return removed;
  }

  /**
   * Last time this machine saw traffic from `principalId` on a live, authenticated hub
   * connection, or null when the device is not connected here.
   *
   * Exists so `/link devices show` can report honest liveness without the inbound-connection
   * path writing `lastSeen` through the blocking paired-store lock (see
   * `handleHubInboundConnection`). The stored field is the last *persisted* sighting; this is
   * the current one.
   */
  public getLivePeerLastSeenMs(principalId: string): number | null {
    let latest: number | null = null;
    for (const [, ctx] of this.hubConnections) {
      if (ctx.phase !== "authenticated" || ctx.principalId !== principalId) continue;
      if (latest === null || ctx.lastInboundAt > latest) latest = ctx.lastInboundAt;
    }
    return latest;
  }

  public updatePeerPermissions(
    fingerprintOrPrincipal: string,
    updates: Partial<DevicePermissions>,
  ): boolean {
    const updated = updateDevicePermissions(fingerprintOrPrincipal, updates, this.customOmpDir);
    if (!updated) return false;

    // `fingerprintOrPrincipal` may be a principal id or a device name, neither of which is a
    // fingerprint; `normalizeFingerprint` throws on those. Comparing must never throw here: the
    // store is already written, and a throw would leave every live connection on its old rights.
    const sameFingerprint = (a: string, b: string): boolean => {
      try {
        return normalizeFingerprint(a) === normalizeFingerprint(b);
      } catch {
        return false;
      }
    };

    // Update active connection context immediately
    for (const [_, ctx] of this.hubConnections) {
      const matchesFp = ctx.peerCert && (
        ctx.peerCert.principalId === fingerprintOrPrincipal ||
        sameFingerprint(ctx.peerCert.fingerprint, fingerprintOrPrincipal)
      );
      const matchesName = ctx.displayName === fingerprintOrPrincipal;
      if (matchesFp || matchesName) {
        ctx.permissions = {
          ...(ctx.permissions || DEFAULT_PERMISSIONS),
          ...updates,
        };
      }
    }

    // A client's own hub connection is a peer connection too: granting the hub a capability
    // must take effect now, not at the next reconnect.
    if (this.clientContext?.principalId) {
      const stored = getPairedDevice(this.clientContext.principalId, this.customOmpDir);
      const matchesClientHub = stored && (
        stored.principalId === fingerprintOrPrincipal ||
        sameFingerprint(stored.fingerprint, fingerprintOrPrincipal) ||
        stored.deviceName === fingerprintOrPrincipal
      );
      if (matchesClientHub) this.applyStoredHubPermissions();
    }

    appendAuditLog({
      type: "permissions_updated",
      timestamp: Date.now(),
      target: fingerprintOrPrincipal,
      updates,
    });

    return true;
  }

  private routeApplicationMessage(
    senderSocket: any,
    senderCtx: ConnectionContext,
    msg: ApplicationMessage,
  ): void {
    // 1. Status update
    if (msg.type === "status_update") {
      if (this.onPeerStatusUpdate) {
        this.onPeerStatusUpdate(senderCtx.displayName, msg.status, msg.context);
      }
      // Broadcast to other authenticated connections
      this.broadcastToOthers(senderSocket, msg);
      return;
    }

    // Count before dispatch and journal inside it, so S4 can put its hold decision between the
    // two and can re-dispatch a released frame without counting it again. Frames the gate
    // refused never reach this point, so a refused chat is neither counted nor journaled.
    if (this.role === "hub" && (msg.type === "chat" || msg.type === "direct_message")) {
      // The first half of a message's path in the audit log: its id, who sent it and how big it
      // was. Never the body (that stays in the 0600 journal), so `agentlinx log --id` can follow
      // sent -> held -> released -> delivered without reading message content.
      appendAuditLog({
        type: "message_sent",
        timestamp: Date.now(),
        roomId: this.roomId,
        pair: [msg.from || senderCtx.displayName, msg.to ?? this.terminalName],
        messageId: msg.id,
        principalId: msg.originPrincipalId ?? null,
        peer: msg.from ?? senderCtx.displayName,
        to: msg.to ?? null,
        chars: typeof msg.text === "string" ? msg.text.length : 0,
      });
      this.threadGate(senderSocket, senderCtx, msg);
      return;
    }
    this.dispatchApplicationMessage(senderSocket, senderCtx, msg);
  }

  /**
   * The hold line between counting and dispatch. A hub with `holdEvery > 0` keeps every N-th
   * message of a pair since the owner last spoke for the owner and refuses further messages in
   * that pair until the owner acts; at `THREAD_STOP_AT` messages since the owner spoke the
   * pair stops. A hub with `holdEvery === 0` takes only the dispatch branch (S3 behaviour).
   * `from`/`to` are the bound origin, never the wire claim.
   */
  private threadGate(
    senderSocket: any,
    senderCtx: ConnectionContext,
    msg: ApplicationMessage,
  ): void {
    const from = msg.from || senderCtx.displayName;
    const to = msg.to || this.terminalName;
    const thread = this.threadFor(from, to);
    if (!thread) {
      // Never insert past the cap: when everything is held or freshly stopped, refuse. The
      // receipt tells the sender why (their wait ends in the receipt's own shape) and the
      // audit names the pair, so an operator can see the noisy neighbor.
      const reason = "thread map is full and every thread is held or freshly stopped";
      this.journalThreadMessage(msg, "not-delivered", reason);
      this.sendReceipt(senderSocket, senderCtx, msg, `not delivered: ${reason}`);
      appendAuditLog({
        type: "thread_map_full",
        timestamp: Date.now(),
        roomId: this.roomId,
        pair: [from, to],
        principalId: msg.originPrincipalId ?? null,
        peer: from,
        to,
      });
      return;
    }
    const pair = thread.pair;
    const chars = typeof msg.text === "string" ? msg.text.length : 0;

    // 1. Stopped: refuse without counting, whatever the owner's reason was.
    if (thread.stopped !== null) {
      const reason = thread.stopped === "limit"
        ? "thread stopped at 50 messages"
        : "the owner stopped this thread";
      this.journalThreadMessage(msg, "not-delivered", reason);
      this.sendReceipt(senderSocket, senderCtx, msg, `not delivered: ${reason}`);
      return;
    }

    // 2. One held message per pair is the rule: queuing the rest behind it would deliver a
    // reply to a message the receiver never saw, and refusing with a sentence loses nothing.
    if (thread.held > 0) {
      this.journalThreadMessage(msg, "not-delivered", "held");
      this.sendReceipt(senderSocket, senderCtx, msg, "not delivered: thread held for the owner");
      return;
    }

    this.countThreadMessage(from, to, false);
    this.warnNearStop(senderSocket, senderCtx, thread, to);

    if (this.holdEvery > 0 && thread.sinceOwner >= THREAD_STOP_AT) {
      // The 50th is the one refused: "Stopped at 50 messages".
      thread.stopped = "limit";
      thread.stoppedAt = Date.now();
      this.journalThreadMessage(msg, "not-delivered", "thread stopped at 50 messages");
      // The sender is told the cap was reached AND the one command that lifts it, with the names
      // bound here rather than left as a placeholder.
      this.sendReceipt(
        senderSocket,
        senderCtx,
        msg,
        `not delivered: thread stopped at 50 messages; resume it with: agentlinx resume "${pair[0]}" "${pair[1]}"`,
      );
      appendAuditLog({
        type: "thread_stopped",
        timestamp: Date.now(),
        roomId: this.roomId,
        pair,
        reason: "limit",
        count: thread.count,
      });
      this.fireThreadEvent({ kind: "stopped", pair, id: msg.id, from, to, chars });
      return;
    }

    if (this.holdEvery > 0 && thread.sinceOwner % this.holdEvery === 0) {
      // Not `unref()`d, like the liveness sweepers: a leaked timer must keep the process alive
      // so a lifecycle test can see it. `stop()` clears them all.
      const timer = setTimeout(() => {
        this.expireHeldMessage(msg.id);
      }, this.timings.holdExpiryMs);
      thread.held = 1;
      this.heldMessages.set(msg.id, {
        id: msg.id,
        pair,
        threadKey: thread.key,
        msg,
        senderSocket,
        senderCtx,
        heldAt: Date.now(),
        expiresAt: Date.now() + this.timings.holdExpiryMs,
        timer,
      });
      this.journalThreadMessage(msg, "held");
      this.sendReceipt(senderSocket, senderCtx, msg, "held for the owner");
      this.sendHoldNotice(msg, "is waiting for the room owner to release it. Nothing is needed from you; it arrives if the owner releases it");
      appendAuditLog({
        type: "message_held",
        timestamp: Date.now(),
        roomId: this.roomId,
        pair,
        messageId: msg.id,
        principalId: msg.originPrincipalId ?? null,
        peer: msg.from ?? null,
        to: msg.to ?? null,
      });
      this.fireThreadEvent({ kind: "held", pair, id: msg.id, from, to, chars });
      return;
    }

    this.dispatchApplicationMessage(senderSocket, senderCtx, msg);
  }

  /** A hub-authored direct_message receipt answering one held/refused frame (S1's shape). */
  /** Hub role: remember how a message fared, for `agentlinx receipts <id>` and the sender's tools. */
  private recordReceipt(
    msg: ApplicationMessage,
    senderCtx: ConnectionContext,
    event: ReceiptEvent,
    targetCtx?: ConnectionContext | null,
  ): void {
    if (this.role !== "hub" || typeof msg.id !== "string") return;
    const store = this.receiptsOf();
    if (store.get(msg.id)) {
      store.add(msg.id, event);
      return;
    }
    store.open({
      id: msg.id,
      from: senderCtx.displayName,
      fromPrincipal: senderCtx.principalId ?? "",
      fromInstance: senderCtx.agentInstanceId ?? "",
      to: msg.to ?? "",
      toPrincipal: targetCtx?.principalId ?? msg.toPrincipalId ?? null,
      toInstance: targetCtx?.agentInstanceId ?? null,
      sentAt: Date.now(),
    }, event);
  }

  /** A hub refusal sentence, filed as the state it means. The positive receipt is not one. */
  private noteRefusalReceipt(msg: ApplicationMessage, senderCtx: ConnectionContext, text: string): void {
    if (text === RECEIPT_DELIVERED) return;
    const c = classifyRefusal(text, { pair: [senderCtx.displayName, msg.to ?? this.terminalName], id: typeof msg.id === "string" ? msg.id : undefined });
    this.recordReceipt(msg, senderCtx, { state: c.state, at: Date.now(), reason: c.reason, releases: c.releases });
  }

  private sendReceipt(
    senderSocket: any,
    senderCtx: ConnectionContext,
    inReplyTo: ApplicationMessage,
    text: string,
  ): void {
    this.noteRefusalReceipt(inReplyTo, senderCtx, text);
    this.trySendApplicationFrame(senderSocket, senderCtx, {
      type: "direct_message",
      version: PROTOCOL_VERSION,
      id: crypto.randomUUID(),
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      to: senderCtx.displayName,
      toPrincipalId: senderCtx.principalId,
      text,
      inReplyTo: inReplyTo.id,
      ts: Date.now(),
    } as DirectMsg);
  }

  /**
   * Tell the intended recipient of a held message that it exists and what became of it.
   *
   * Invariant 32 is untouched: the held frame itself is never dispatched and never reaches
   * `onMessage`. This is a separate, hub-authored message that carries the sender's name and
   * nothing of the body, so an agent blocked on a reply learns why none has come instead of
   * waiting out its timeout in silence. It goes straight to the recipient's socket, outside the
   * thread gate, so it is never counted, held or journaled as part of the pair's conversation.
   * A recipient that is the hub itself, or is not connected, gets nothing.
   */
  /**
   * Tell the sender, once, that its pair is close to the stop. Without it the stop at 50 arrives
   * as a refusal in the middle of work. Sent as the hub's own direct message; never counted.
   */
  private warnNearStop(senderSocket: any, senderCtx: ConnectionContext, thread: ThreadCounters, to: string): void {
    const at = getOption<number>("threadWarnAt");
    if (this.holdEvery <= 0 || at <= 0 || thread.sinceOwner !== at) return;
    this.trySendApplicationFrame(senderSocket, senderCtx, {
      type: "direct_message",
      version: PROTOCOL_VERSION,
      id: crypto.randomUUID(),
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      to: senderCtx.displayName,
      toPrincipalId: senderCtx.principalId,
      text: `[owner gate] ${at} of ${THREAD_STOP_AT} messages with "${sanitizePeerText(to)}" since the room owner last spoke. At ${THREAD_STOP_AT} the thread stops until the owner runs: agentlinx resume "${sanitizePeerText(senderCtx.displayName)}" "${sanitizePeerText(to)}". Send the owner a summary now if the work is not finished.`,
      ts: Date.now(),
    } as DirectMsg);
    appendAuditLog({
      type: "thread_limit_warning",
      timestamp: Date.now(),
      roomId: this.roomId,
      pair: thread.pair,
      count: thread.sinceOwner,
    });
  }

  private sendHoldNotice(heldMsg: ApplicationMessage, outcome: string): void {
    const to = heldMsg.to;
    if (!to || to === "*" || to === this.terminalName) return;
    for (const [socket, ctx] of this.hubConnections) {
      if (ctx.phase !== "authenticated" || ctx.displayName !== to) continue;
      if (heldMsg.toPrincipalId && ctx.principalId !== heldMsg.toPrincipalId) continue;
      this.trySendApplicationFrame(socket, ctx, {
        type: "direct_message",
        version: PROTOCOL_VERSION,
        id: crypto.randomUUID(),
        from: this.terminalName,
        originPrincipalId: this.identity.principalId,
        to: ctx.displayName,
        toPrincipalId: ctx.principalId,
        text: `[owner gate] A message to you from "${sanitizePeerText(String(heldMsg.from ?? "a peer"))}" ${outcome}${typeof heldMsg.id === "string" ? ` (held message id ${heldMsg.id}; only the room owner releases it)` : ""}.`,
        ts: Date.now(),
      } as DirectMsg);
      return;
    }
  }

  /**
   * Owner decision: give a paired device another name. The device's stored name is the root of
   * every name its agents carry (`<device>` or `<device>.<label>`), so this changes the record,
   * re-derives the name of every live connection of that device, republishes the roster and
   * audits the change. It refuses a name any other device or live connection already holds, so
   * a swap is two renames in order (free the name, then take it); nothing is ever merged or
   * suffixed. Counters follow the seat, not the name (`threadFor`), so the new holder of an old
   * name inherits nothing.
   */
  /**
   * The device a rename names. Besides the forms the paired store already resolves (device name,
   * principal, fingerprint), accept the name a seat is actually reached by: a colliding seat is
   * shown as `<requested>@<fingerprint prefix>` (invariant 22), and that prefix is the only
   * handle an operator has when two stored devices share the requested name and the lookup is
   * therefore ambiguous. Nothing is guessed: the prefix must resolve, and the text before the
   * `@` must be that device's own stored name or one of its agent names.
   */
  private resolveRenameTarget(target: string): PairedDevice | undefined {
    const direct = getPairedDevice(target, this.customOmpDir);
    if (direct) return direct;
    const m = /^(.+)@([0-9a-fA-F]{6,64})$/.exec(target.trim());
    if (!m) return undefined;
    // The display suffix is 6 hex, shorter than the store's own minimum prefix, so match it
    // here and only when exactly one device carries it: a guess between two devices is worse
    // than a refusal.
    const hex = m[2].replace(/:/g, "").toUpperCase();
    const matches = [...loadPairedDevices(this.customOmpDir).values()]
      .filter((d) => d.fingerprint.replace(/:/g, "").toUpperCase().startsWith(hex));
    if (matches.length !== 1) return undefined;
    const bySuffix = matches[0];
    const base = m[1].normalize("NFKC").trim();
    const owned = bySuffix.deviceName;
    return base === owned || base.startsWith(`${owned}.`) ? bySuffix : undefined;
  }

  public renameDevice(
    target: string,
    newName: string,
    by: string = "local",
  ): { ok: true; result: { principalId: string; from: string; to: string } } | { ok: false; error: string } {
    if (this.role !== "hub") return { ok: false, error: "only the hub renames devices" };
    const device = this.resolveRenameTarget(target);
    if (!device) return { ok: false, error: `no paired device "${sanitizePeerText(target)}"` };
    const clean = sanitizeDisplayName(newName);
    if (!clean || clean !== newName.trim()) {
      return { ok: false, error: "that name is not allowed: no control or invisible characters, 1 to 64 characters" };
    }
    const norm = (x: string) => x.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
    const wanted = norm(clean);
    if (norm(device.deviceName) === wanted && device.deviceName === clean) {
      return { ok: false, error: `"${sanitizePeerText(clean)}" is already this device's name` };
    }
    if (norm(this.terminalName) === wanted) return { ok: false, error: `"${sanitizePeerText(clean)}" is the hub's own name` };
    for (const other of loadPairedDevices(this.customOmpDir).values()) {
      if (other.fingerprint === device.fingerprint) continue;
      const o = norm(other.deviceName);
      if (o === wanted || wanted.startsWith(`${o}.`) || o.startsWith(`${wanted}.`)) {
        return { ok: false, error: `"${sanitizePeerText(clean)}" belongs to the paired device "${sanitizePeerText(other.deviceName)}"; rename that one first` };
      }
    }
    for (const c of this.hubConnections.values()) {
      if (c.phase !== "authenticated" || c.principalId === device.principalId) continue;
      if (norm(c.displayName) === wanted) {
        return { ok: false, error: `"${sanitizePeerText(clean)}" is held by a connected agent; rename that one first` };
      }
    }
    const from = device.deviceName;
    savePairedDevice({ ...device, deviceName: clean }, this.customOmpDir);
    for (const c of this.hubConnections.values()) {
      if (c.phase !== "authenticated" || c.principalId !== device.principalId) continue;
      const before = c.displayName;
      c.displayName = this.scopedAgentName(clean, c.agentLabel);
      const seat = this.seatKey(c);
      for (const t of this.threads.values()) {
        for (let i = 0; i < 2; i++) if (t.seats[i] === seat) t.pair[i] = c.displayName;
      }
      appendAuditLog({
        type: "device_renamed",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: device.principalId,
        agentInstanceId: c.agentInstanceId,
        from: before,
        to: c.displayName,
        by,
      });
    }
    appendAuditLog({
      type: "device_renamed",
      timestamp: Date.now(),
      roomId: this.roomId,
      principalId: device.principalId,
      from,
      to: clean,
      by,
    });
    this.broadcastTerminalList();
    return { ok: true, result: { principalId: device.principalId, from, to: clean } };
  }

  /**
   * The instance this agent ran as before it last restarted, but only when that process is gone
   * (a live one is a sibling terminal, and claiming its instance would evict it). Written under
   * the agent's own name and label, so siblings of one state dir do not read each other's.
   */
  private previousInstanceClaim(): { previousAgentInstanceId?: string } {
    const file = path.join(this.customOmpDir ?? getOmpDir(), "instances.json");
    const slot = `${this.terminalName}|${this.agentLabel ?? ""}`;
    let previous: string | undefined;
    let all: Record<string, { id: string; pid: number }> = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object") all = parsed;
      const rec = all[slot];
      if (rec && typeof rec.id === "string" && Number.isInteger(rec.pid) && rec.id !== this.agentInstanceId) {
        let alive = true;
        try { process.kill(rec.pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; }
        if (!alive) previous = rec.id;
      }
    } catch {
      // No record, or an unreadable one: no claim, which is the old behaviour.
    }
    try {
      all[slot] = { id: this.agentInstanceId, pid: process.pid };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // Best effort: a state dir we cannot write only loses the restart shortcut.
    }
    return previous ? { previousAgentInstanceId: previous } : {};
  }

  /**
   * The seat a name points at right now: `<device principal>#<agent instance>` of the live
   * connection that holds it (the hub's own terminal included). A name nobody holds has no seat;
   * it keys as `name:<name>` so a thread with a departed peer can still be found by its names.
   */
  private seatOf(name: string): string {
    const norm = (x: string) => x.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
    const wanted = norm(name);
    if (norm(this.terminalName) === wanted) return `${this.identity.principalId}#hub`;
    for (const c of this.hubConnections.values()) {
      if (c.phase === "authenticated" && c.principalId && norm(c.displayName) === wanted) return this.seatKey(c);
    }
    return `name:${wanted}`;
  }

  /**
   * One agent's identity for counting. A device's principal is stable across restarts (a
   * reconnecting agent keeps its counts), the label tells two agents of one device apart. The
   * hub's own device is the exception: its sibling terminals are many different agents with one
   * key, so they are told apart by instance, and the hub terminal's voice (the owner's word)
   * is its own seat.
   */
  private seatKey(c: ConnectionContext): string {
    const p = c.principalId ?? "";
    if (p === this.identity.principalId) return `${p}#${c.agentInstanceId ?? ""}`;
    return `${p}#${c.agentLabel ?? ""}`;
  }

  /** The thread between two names, by their current seats; falls back to the names last used. */
  private findThread(a: string, b: string): ThreadCounters | null {
    const sa = this.seatOf(a);
    const sb = this.seatOf(b);
    const direct = this.threads.get([sa, sb].sort().join("\n"));
    if (direct) return direct;
    const [pa, pb] = pairKey(a, b);
    for (const t of this.threads.values()) if (t.pair[0] === pa && t.pair[1] === pb) return t;
    return null;
  }

  /** Get-or-create the counters for an unordered pair of seats, enforcing MAX_THREADS. */
  private threadFor(a: string, b: string): ThreadCounters | null {
    const [pa, pb] = pairKey(a, b);
    const seatA = this.seatOf(pa);
    const seatB = this.seatOf(pb);
    const key = [seatA, seatB].sort().join("\n");
    let t = this.threads.get(key);
    if (t) {
      t.pair = [pa, pb];
      t.seats = [seatA, seatB];
      return t;
    }
    if (this.threads.size >= MAX_THREADS) {
      // Names accumulate over a hub's lifetime, so evict the least-recently-touched pair. A
      // pair with a held message or a stopped thread is never evicted: the owner's decision
      // (or the held message's expiry) must stay reachable.
      let oldestKey: string | null = null;
      let oldest: ThreadCounters | null = null;
      for (const [k, v] of this.threads) {
        if (v.held > 0 || v.stopped !== null) continue;
        if (!oldest || v.lastAt < oldest.lastAt) {
          oldest = v;
          oldestKey = k;
        }
      }
      if (oldestKey === null) {
        // Everything is held or recently stopped: evict the oldest stopped pair past the 24 h
        // age, else the map is genuinely full and the new pair is refused (never insert past
        // the cap). Stopped threads are evictable again after 24 h exactly so this can't block.
        const cutoff = Date.now() - STOPPED_THREAD_EVICT_MS;
        for (const [k, v] of this.threads) {
          if (v.stopped === null || v.stoppedAt === null || v.stoppedAt >= cutoff) continue;
          if (!oldest || v.stoppedAt < (oldest.stoppedAt ?? 0)) {
            oldest = v;
            oldestKey = k;
          }
        }
      }
      if (oldestKey !== null) this.threads.delete(oldestKey);
      else return null;
    }
    t = { pair: [pa, pb], key, seats: [seatA, seatB], count: 0, sinceOwner: 0, lastAt: Date.now(), held: 0, stopped: null, stoppedAt: null };
    this.threads.set(key, t);
    return t;
  }

  /**
   * Count one routed chat/direct message on the pair (from, to). An owner word is a message the
   * hub terminal itself sends into the pair (`deliverFromHub`); an inbound frame from a sibling
   * terminal of this device (same principal, different agent instance) is NOT one: on a machine
   * where every terminal shares the device key, the principal cannot identify the owner — only
   * the hub terminal's own voice can (e.g. `agentlinx send` through the
   * hub's own key). (`resumeThread` is the second owner word.)
   */
  private countThreadMessage(from: string, to: string, ownerWord: boolean): ThreadCounters | null {
    const t = this.threadFor(from, to);
    if (!t) return null;
    t.count += 1;
    t.sinceOwner = ownerWord ? 0 : t.sinceOwner + 1;
    t.lastAt = Date.now();
    return t;
  }

  /** Append one journal line for a message the hub routed. Never throws, never blocks routing. */
  private journalThreadMessage(msg: ApplicationMessage, outcome: JournalOutcome, reason?: string, heldId?: string): void {
    if (this.role !== "hub") return;
    if (!this.threadJournal) {
      const ompDir = this.customOmpDir ?? safeGetOmpDir();
      if (ompDir === null) return; // a client never opens one; surfaced by getThreadJournalStatus
      this.threadJournal = new ThreadJournal(path.join(ompDir, "journal", journalFileName(this.currentSessionId)));
    }
    // `from`/`originPrincipalId` are the ones the hub bound (bindMessageOrigin for inbound
    // frames, buildMessageFrame for its own) — never the wire claim. Look up, never increment
    // and never create: a map-full refusal has no thread, and its line carries the refused
    // pair with count 0 — the receipt and the audit already said why.
    const from = msg.from || this.terminalName;
    const to = msg.to || this.terminalName;
    const [pa, pb] = pairKey(from, to);
    const t = this.findThread(from, to);
    this.threadJournal.append({
      ts: msg.ts ?? Date.now(),
      pair: t ? t.pair : [pa, pb],
      id: msg.id ?? crypto.randomUUID(),
      from,
      fromPrincipal: msg.originPrincipalId ?? null,
      to,
      text: msg.text,
      outcome,
      count: t?.count ?? 0,
      sinceOwner: t?.sinceOwner ?? 0,
      ...(reason !== undefined ? { reason } : {}),
      ...(heldId !== undefined ? { heldId } : {}),
    });
    // The same decision, as an event for whoever embeds this hub: who, to whom, how long and
    // what became of it. Never the text (invariant 31): the body stays in the 0600 journal.
    if (this.onRouted) {
      try {
        this.onRouted({ from, to, chars: typeof msg.text === "string" ? msg.text.length : 0, outcome });
      } catch {}
    }
  }

  /**
   * The routing half of a chat/direct/status message: the `*` fan-out, named-socket resolution,
   * hub-addressed branch, routed branch and the receipt. The three chat/direct decision points
   * each journal their outcome exactly once; `handleLocalApplicationMessage` is only reachable
   * from here, so the broadcast's local hand-off is covered by the `*` line and writes nothing.
   */
  private dispatchApplicationMessage(
    senderSocket: any,
    senderCtx: ConnectionContext,
    msg: ApplicationMessage,
  ): void {
    // 1b. A client's `*` chat is a room-wide broadcast: every other peer, the hub terminal
    // included. The frame is already origin-bound by the gate, so each receiver sees the hub's
    // attestation and dedupes on `id`; never rebuild it. `direct_message` to `*` is not a
    // broadcast and falls through to the receipt below.
    if (msg.type === "chat" && msg.to === "*") {
      this.journalThreadMessage(msg, "delivered");
      this.broadcastToOthers(senderSocket, msg);
      // Fire-and-forget from a socket callback: an unhandled rejection here kills the host.
      this.handleLocalApplicationMessage(msg, senderSocket, senderCtx).catch((err: unknown) => {
        appendAuditLog({
          type: "message_dispatch_failed",
          timestamp: Date.now(),
          roomId: this.roomId,
          principalId: senderCtx.principalId,
          messageType: msg.type,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    }

    // Terminals of one device share its principal, so `toPrincipalId` alone cannot tell this hub
    // from a sibling client of the same device, or two terminals of one device apart: a request
    // one sibling addressed to another was answered by the hub, and the reply was then consumed
    // here as if it were for the hub too. Among the connections holding the addressed principal,
    // the name (unique among live connections, see `uniqueDisplayName`) picks the terminal. The
    // hub's own name, or no name, still means the hub.
    let namedSocket: any = null;
    let namedCtx: ConnectionContext | null = null;
    if (msg.toPrincipalId && msg.to && msg.to !== this.terminalName) {
      for (const [s, c] of this.hubConnections) {
        if (c.phase === "authenticated" && c.principalId === msg.toPrincipalId && c.displayName === msg.to) {
          namedSocket = s;
          namedCtx = c;
          break;
        }
      }
    }

    // 2. Addressed to the hub itself
    const isForHub = !namedCtx && (
      (msg.toPrincipalId && msg.toPrincipalId === this.identity.principalId) ||
      (!msg.toPrincipalId && (msg.to === this.terminalName || !msg.to)));

    if (isForHub) {
      if (msg.type === "chat" || msg.type === "direct_message") {
        this.journalThreadMessage(msg, "delivered");
      }
      // Fire-and-forget from a socket callback: an unhandled rejection here kills the host.
      this.handleLocalApplicationMessage(msg, senderSocket, senderCtx).catch((err: unknown) => {
        appendAuditLog({
          type: "message_dispatch_failed",
          timestamp: Date.now(),
          roomId: this.roomId,
          principalId: senderCtx.principalId,
          messageType: msg.type,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    }

    // 3. Routed to another peer
    let targetSocket: any = namedSocket;
    let targetCtx: ConnectionContext | null = namedCtx;
    for (const [s, c] of this.hubConnections) {
      if (targetCtx) break;
      if (c.phase === "authenticated") {
        if (msg.toPrincipalId && c.principalId === msg.toPrincipalId) {
          targetSocket = s;
          targetCtx = c;
          break;
        } else if (!msg.toPrincipalId && c.displayName === msg.to) {
          targetSocket = s;
          targetCtx = c;
          break;
        }
      }
    }

    if (targetSocket && targetCtx) {
      if (msg.type === "chat" || msg.type === "direct_message") {
        this.journalThreadMessage(msg, "delivered");
      }
      this.sendApplicationFrame(targetSocket, targetCtx, msg);
      if (msg.type === "chat" || msg.type === "direct_message") {
        // The last half of the path, under the id the frame actually went out with (a released
        // hold is re-minted; `message_released` names both ids so `--id` can follow it).
        appendAuditLog({
          type: "message_delivered",
          timestamp: Date.now(),
          roomId: this.roomId,
          pair: [msg.from || senderCtx.displayName, msg.to ?? targetCtx.displayName],
          messageId: msg.id,
          principalId: msg.originPrincipalId ?? null,
          peer: msg.from ?? null,
          to: msg.to ?? null,
        });
      }
      if ((msg.type === "chat" || msg.type === "direct_message") && msg.to !== "*") {
        this.recordReceipt(msg, senderCtx, { state: "delivered", at: Date.now() }, targetCtx);
        // A positive receipt, to clients that ask for one: without it a sender cannot tell a
        // message the hub routed from one a silent hub never saw. `*` is a broadcast, not a send.
        if (senderCtx.wantsReceipts) this.sendReceipt(senderSocket, senderCtx, msg, RECEIPT_DELIVERED);
      }
    } else {
      // Recipient not found. A chat or direct message that cannot be routed is answered in its
      // own shape so the sender's wait fails fast instead of reporting "Message sent". New id
      // on purpose: the sender's dedupe would be the only thing between it and a replay.
      if (msg.type === "rpc_request") {
        this.sendApplicationFrame(senderSocket, senderCtx, {
          type: "rpc_response",
          version: PROTOCOL_VERSION,
          id: msg.id,
          from: this.terminalName,
          to: senderCtx.displayName,
          originPrincipalId: this.identity.principalId,
          ok: false,
          error: `Target peer "${msg.toPrincipalId || msg.to}" is not online`,
          ts: Date.now(),
        } as RpcResponseMsg);
      } else if (msg.type === "chat" || msg.type === "direct_message") {
        const queued = msg.type === "direct_message" ? this.enqueueOffline(msg, senderCtx) : 0;
        if (queued > 0) {
          this.journalThreadMessage(msg, "not-delivered", `${msg.to} is offline; queued`);
          this.sendReceipt(senderSocket, senderCtx, msg, `not delivered: ${msg.to} is offline; queued (${queued} waiting), delivers when it reconnects`);
        } else {
          this.journalThreadMessage(msg, "not-delivered", `${msg.to} is not here`);
          this.sendReceipt(senderSocket, senderCtx, msg, `not delivered: ${msg.to} is not here`);
        }
      }
    }
  }

  /** Did this machine's owner name `principal` in `fileSenders`? Empty list: nobody. */
  private fileSenderAllowed(principal: string | undefined): boolean {
    return !!principal && getOption<string[]>("fileSenders").includes(principal);
  }

  /** Is `name` a paired device (or an agent under one) that is simply not connected? */
  private isKnownOfflineName(name: string): boolean {
    const wanted = name.normalize("NFKC").trim().toLowerCase();
    for (const d of loadPairedDevices(this.customOmpDir).values()) {
      const own = d.deviceName.normalize("NFKC").trim().toLowerCase();
      if (wanted === own || wanted.startsWith(`${own}.`)) return true;
    }
    return false;
  }

  /** Queue a direct message for an offline paired device. Returns how many wait for it, or 0 when not queued. */
  private enqueueOffline(msg: ApplicationMessage, senderCtx: ConnectionContext): number {
    const max = getOption<number>("offlineQueueMax");
    const to = typeof msg.to === "string" ? msg.to : "";
    if (this.role !== "hub" || max <= 0 || !to || to === "*" || !this.isKnownOfflineName(to)) return 0;
    this.pruneOfflineQueue();
    const key = to.normalize("NFKC").trim().toLowerCase();
    const list = this.offlineQueue.get(key) ?? [];
    if (list.length >= max) return 0;
    list.push({
      msg, fromName: senderCtx.displayName, fromPrincipal: senderCtx.principalId ?? "", fromInstance: senderCtx.agentInstanceId ?? "",
      expiresAt: Date.now() + getOption<number>("offlineQueueTtlSec") * 1000,
    });
    this.offlineQueue.set(key, list);
    appendAuditLog({ type: "message_queued_offline", timestamp: Date.now(), roomId: this.roomId, peer: senderCtx.displayName, to, messageId: msg.id, waiting: list.length });
    return list.length;
  }

  /** Expired queue entries are audited and their receipts turn to rejected: nothing disappears quietly. */
  private pruneOfflineQueue(): void {
    const now = Date.now();
    for (const [key, list] of this.offlineQueue) {
      const live = [];
      for (const q of list) {
        if (q.expiresAt > now) { live.push(q); continue; }
        appendAuditLog({ type: "queued_message_expired", timestamp: now, roomId: this.roomId, peer: q.fromName, to: key, messageId: q.msg.id });
        if (typeof q.msg.id === "string") this.receiptsOf().add(q.msg.id, { state: "expired", at: now, reason: "queue-expired" });
      }
      if (live.length) this.offlineQueue.set(key, live); else this.offlineQueue.delete(key);
    }
  }

  /** How many messages wait for each offline name (the owner's view). */
  public getOfflineQueueCounts(): Record<string, number> {
    this.pruneOfflineQueue();
    return Object.fromEntries([...this.offlineQueue].map(([k, v]) => [k, v.length]));
  }

  /** Deliver queued messages, in order, to any recipient that is connected now. */
  private flushOfflineQueue(): void {
    if (this.role !== "hub" || this.offlineQueue.size === 0) return;
    this.pruneOfflineQueue();
    for (const [key, list] of [...this.offlineQueue]) {
      for (const [socket, ctx] of this.hubConnections) {
        if (ctx.phase !== "authenticated" || ctx.displayName.normalize("NFKC").trim().toLowerCase() !== key) continue;
        for (const q of list) {
          const frame = { ...q.msg, toPrincipalId: ctx.principalId } as ApplicationMessage;
          this.sendApplicationFrame(socket, ctx, frame);
          this.journalThreadMessage(frame, "delivered");
          const fake = { displayName: q.fromName, principalId: q.fromPrincipal, agentInstanceId: q.fromInstance } as ConnectionContext;
          this.recordReceipt(frame, fake, { state: "delivered", at: Date.now() }, ctx);
          appendAuditLog({ type: "queued_message_delivered", timestamp: Date.now(), roomId: this.roomId, peer: q.fromName, to: ctx.displayName, messageId: q.msg.id });
        }
        this.offlineQueue.delete(key);
        break;
      }
    }
  }

  /** Hub role: one row per live member (unknown when it never published) plus seats that left. */
  private presenceRows(): unknown[] {
    const versions = new Map<string, string>();
    for (const c of this.hubConnections.values()) {
      if (c.agentInstanceId && c.clientVersion) versions.set(c.agentInstanceId, c.clientVersion);
    }
    if (this.role === "hub") versions.set(this.agentInstanceId, packageVersion());
    const members = this.getConnectedTerminalsList()
      .filter((t) => typeof t.agentInstanceId === "string")
      .map((t) => ({
        name: t.name,
        principal: t.principalId ?? "",
        agentInstanceId: t.agentInstanceId as string,
        clientVersion: versions.get(t.agentInstanceId as string),
      }));
    return this.presenceOf().list(members, Date.now());
  }

  /**
   * Names that did not come out the way their owner meant: an agent the hub had to suffix with
   * `@<fingerprint>` because its name was taken, and paired devices whose names overlap (equal, or
   * one is the other plus a `.label`). Either way a peer is reached by a different name than the
   * one people type, so it is reported, not left to be noticed.
   */
  public getNameCollisions(): Array<{ kind: "suffixed" | "overlap"; name: string; with?: string; detail: string }> {
    const out: Array<{ kind: "suffixed" | "overlap"; name: string; with?: string; detail: string }> = [];
    const norm = (x: string) => x.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().toLowerCase();
    for (const c of this.hubConnections.values()) {
      if (c.phase !== "authenticated") continue;
      const m = /^(.+)@[0-9a-f]{6}$/i.exec(c.displayName);
      if (m) {
        out.push({ kind: "suffixed", name: c.displayName, with: m[1], detail: `"${m[1]}" was already taken, so this agent is reachable only as "${c.displayName}". Rename one of the devices: agentlinx devices rename <device> <new-name>` });
      }
    }
    const devices = [...loadPairedDevices(this.customOmpDir).values()];
    for (let i = 0; i < devices.length; i++) {
      for (let j = i + 1; j < devices.length; j++) {
        const a = norm(devices[i].deviceName);
        const b = norm(devices[j].deviceName);
        if (a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`)) {
          out.push({ kind: "overlap", name: devices[i].deviceName, with: devices[j].deviceName, detail: `devices "${devices[i].deviceName}" and "${devices[j].deviceName}" overlap; rename one: agentlinx devices rename <device> <new-name>` });
        }
      }
    }
    return out;
  }

  private receiptView(e: ReturnType<ReceiptStore["get"]> & object): Record<string, unknown> {
    return {
      id: e.id,
      from: e.from,
      to: e.to,
      status: receiptSummary(e),
      sent_at: e.sentAt,
      events: e.events.map((x) => ({ state: x.state, at: x.at, reason: x.reason ?? null, releases: x.releases ?? null })),
    };
  }

  /** What this agent says about itself to the hub. Never throws; a link that is down just drops it. */
  public async publishPresence(p: PresencePublish): Promise<boolean> {
    try {
      if (this.role === "hub") {
        const rec = buildPresenceRecord(p, { name: this.terminalName, principal: this.identity.principalId, agentInstanceId: this.agentInstanceId }, Date.now());
        return this.presenceOf().publish(rec, Date.now());
      }
      const hub = this.hubPrincipalId;
      if (this.role !== "client" || !hub) return false;
      const res = await this.executeRemoteRpc(hub, "presence_publish", p);
      return res.ok === true;
    } catch {
      return false;
    }
  }

  /** The receiver's word that a message reached its context (`read`) or is parked (`held`). */
  public async reportReceipt(id: string, state: "read" | "held", reason?: string, releases?: string): Promise<boolean> {
    try {
      if (this.role === "hub") {
        if (!this.receiptsOf().isAddressee(id, this.identity.principalId, this.agentInstanceId)) return false;
        return this.receiptsOf().add(id, { state, at: Date.now(), reason, releases });
      }
      const hub = this.hubPrincipalId;
      if (this.role !== "client" || !hub) return false;
      const res = await this.executeRemoteRpc(hub, "receipt_update", { id, state, reason, releases });
      return res.ok === true;
    } catch {
      return false;
    }
  }

  /** Everyone in the room and what they last said. Throws only when there is no link at all. */
  /** The caller's own threads from the last `fetchPresence`: how close each pair is to the stop. */
  public lastThreads: Array<{ with: string; sinceOwner: number; stopAt: number; count: number; held: boolean; stopped: boolean }> = [];

  /** Hub: the threads one connected seat is part of, from that seat's own point of view. */
  private threadsOfSeat(ctx: ConnectionContext | undefined): typeof this.lastThreads {
    if (!ctx) return [];
    const mine = this.seatKey(ctx);
    const out: typeof this.lastThreads = [];
    for (const t of this.threads.values()) {
      const i = t.seats.indexOf(mine);
      if (i < 0) continue;
      out.push({ with: t.pair[1 - i], sinceOwner: t.sinceOwner, stopAt: THREAD_STOP_AT, count: t.count, held: t.held > 0, stopped: t.stopped !== null });
    }
    return out;
  }

  public async fetchPresence(): Promise<unknown[]> {
    if (this.role === "hub") return this.presenceRows();
    const hub = this.hubPrincipalId;
    if (this.role !== "client" || !hub) throw new Error("Node not connected");
    const res = await this.executeRemoteRpc(hub, "presence_list", {});
    if (!res.ok) throw new Error(res.error ?? "presence_list failed");
    this.lastThreads = Array.isArray(res.result?.threads) ? res.result.threads : [];
    return Array.isArray(res.result?.presence) ? res.result.presence : [];
  }

  /**
   * Hub-role counters, newest `lastAt` first; a client has no inbound view and returns [].
   */
  public getThreadCounters(): ThreadCounters[] {
    if (this.role !== "hub") return [];
    return [...this.threads.values()]
      .map((t) => ({
        ...t,
        // What is waiting on this pair, so `status --json` says which message and how big
        // without reading the journal. Ids and sizes only: never the body (invariant 31).
        heldMessages: [...this.heldMessages.values()]
          .filter((h) => h.threadKey === t.key)
          .map((h) => ({
            id: h.id,
            chars: typeof h.msg.text === "string" ? h.msg.text.length : 0,
            heldAt: h.heldAt,
            expiresAt: h.expiresAt,
          })),
      }))
      .sort((x, y) => y.lastAt - x.lastAt);
  }

  /**
   * Hub journal status, opened or not; a client never writes one and reports null. When the
   * hub has no usable state directory the status names the failure instead of an empty file.
   */
  public getThreadJournalStatus(): JournalStatus | null {
    if (this.role !== "hub") return null;
    if (this.threadJournal) return this.threadJournal.status();
    const ompDir = this.customOmpDir ?? safeGetOmpDir();
    if (ompDir === null) return { path: "", written: 0, error: "no state directory", size: 0, capBytes: JOURNAL_MAX_BYTES };
    const file = path.join(ompDir, "journal", journalFileName(this.currentSessionId));
    let size = 0;
    try { size = fs.statSync(file).size; } catch {}
    return {
      path: file,
      written: 0,
      error: null,
      size,
      capBytes: JOURNAL_MAX_BYTES,
    };
  }

  private async handleLocalApplicationMessage(
    msg: ApplicationMessage,
    senderSocket: any,
    senderCtx: ConnectionContext,
  ): Promise<void> {
    if (msg.type === "chat" || msg.type === "direct_message") {
      if (this.onMessage) this.onMessage(msg);
      return;
    }

    if (msg.type === "rpc_request") {
      await this.handleLocalRpcRequest(msg as RpcRequestMsg, senderSocket, senderCtx);
      return;
    }

    if (msg.type === "rpc_response") {
      const resp = msg as RpcResponseMsg;
      const pending = this.pendingRpcRequests.get(resp.id);
      if (pending) {
        if (pending.expectedPrincipalId && senderCtx.principalId && senderCtx.principalId !== pending.expectedPrincipalId) {
          appendAuditLog({
            type: "rpc_response_origin_mismatch",
            timestamp: Date.now(),
            expectedPrincipalId: pending.expectedPrincipalId,
            actualPrincipalId: senderCtx.principalId,
          });
          return;
        }
        clearTimeout(pending.timeout);
        this.pendingRpcRequests.delete(resp.id);
        pending.resolve(resp);
      }
      return;
    }

    if (msg.type === "file_ack") {
      const ack = msg as FileAckMsg;
      const pending = this.pendingFileAcks.get(ack.transferId);
      if (pending) {
        if (pending.expectedPrincipalId && senderCtx.principalId && senderCtx.principalId !== pending.expectedPrincipalId) {
          appendAuditLog({
            type: "file_ack_origin_mismatch",
            timestamp: Date.now(),
            expectedPrincipalId: pending.expectedPrincipalId,
            actualPrincipalId: senderCtx.principalId,
          });
          return;
        }
        clearTimeout(pending.timeout);
        this.pendingFileAcks.delete(ack.transferId);
        pending.resolve(ack);
      }
      return;
    }

    if (msg.type === "compact_response") {
      const cResp = msg as CompactResponseMsg;
      const pending = this.pendingCompactRequests.get(cResp.id);
      if (pending) {
        if (pending.expectedPrincipalId && senderCtx.principalId && senderCtx.principalId !== pending.expectedPrincipalId) {
          appendAuditLog({
            type: "compact_response_origin_mismatch",
            timestamp: Date.now(),
            expectedPrincipalId: pending.expectedPrincipalId,
            actualPrincipalId: senderCtx.principalId,
          });
          return;
        }
        clearTimeout(pending.timeout);
        this.pendingCompactRequests.delete(cResp.id);
        pending.resolve(cResp);
      }
      return;
    }

    if (msg.type === "file_offer") {
      const offer = msg as FileOfferMsg;
      const res = this.transferReceiver.handleOffer(offer, this.currentSessionId);
      if (!res.ok) {
        this.sendApplicationFrame(senderSocket, senderCtx, {
          type: "file_ack",
          version: PROTOCOL_VERSION,
          id: `ack-${offer.transferId}`,
          transferId: offer.transferId,
          from: this.terminalName,
          to: senderCtx.displayName,
          originPrincipalId: this.identity.principalId,
          ok: false,
          error: res.error,
          ts: Date.now(),
        } as FileAckMsg);
      }
      return;
    }

    if (msg.type === "file_chunk") {
      const chunk = msg as FileChunkMsg;
      const res = this.transferReceiver.handleChunk(chunk);
      if (res.complete || !res.ok) {
        this.sendApplicationFrame(senderSocket, senderCtx, {
          type: "file_ack",
          version: PROTOCOL_VERSION,
          id: `ack-${chunk.transferId}`,
          transferId: chunk.transferId,
          from: this.terminalName,
          to: senderCtx.displayName,
          originPrincipalId: this.identity.principalId,
          ok: res.ok,
          error: res.error,
          ...(res.ok && res.sha256 ? { sha256: res.sha256, sizeBytes: res.sizeBytes } : {}),
          ts: Date.now(),
        } as FileAckMsg);

        if (res.ok) {
          appendAuditLog({
            type: "file_transfer_received",
            timestamp: Date.now(),
            transferId: chunk.transferId,
            from: senderCtx.displayName,
            finalPath: res.finalPath,
          });
        }
      }
      return;
    }

    if (msg.type === "compact_request") {
      let ok = true;
      let reason: string | undefined;
      if (this.onCompactRequest) {
        try {
          const cRes = await this.onCompactRequest(msg as CompactRequestMsg);
          ok = cRes.ok;
          reason = cRes.reason;
        } catch (err: any) {
          ok = false;
          reason = err.message;
        }
      }
      // The peer may have disconnected during an interactive confirm; a late answer is dropped.
      this.trySendApplicationFrame(senderSocket, senderCtx, {
        type: "compact_response",
        version: PROTOCOL_VERSION,
        id: msg.id,
        from: this.terminalName,
        to: senderCtx.displayName,
        originPrincipalId: this.identity.principalId,
        ok,
        reason,
        ts: Date.now(),
      } as CompactResponseMsg);
      return;
    }
  }

  private async handleLocalRpcRequest(
    req: RpcRequestMsg,
    senderSocket: any,
    senderCtx: ConnectionContext | null,
  ): Promise<void> {
    // On a client, `senderCtx` is the HUB's connection context: in the star topology every
    // peer frame arrives relayed over the single hub socket. Authorizing and auditing that
    // frame as the hub means (a) any peer borrows the hub's capability set — grant the hub
    // `readContent` and every peer in the room can read this machine through it, including
    // ones paired with `readContent:false`; (b) an exec grant issued to the hub device is
    // spendable by any peer the hub happens to relay for; and (c) `exec_blocked` /
    // `exec_executed` name the hub as the actor, so the security receipt blames the wrong
    // machine. `attributeOrigin()` already refuses to rewrite a client's wire `from` for
    // exactly this reason; the RPC handler must read the same field.
    //
    // The hub stamped the real sender into `originPrincipalId` / `originAgentId` in
    // `bindMessageOrigin()` after authenticating it on its own inbound socket.
    const relayed = this.role === "client";
    const callerPrincipalId = relayed
      ? req.originPrincipalId
      : (senderCtx?.principalId || req.originPrincipalId);
    const callerAgentInstanceId = relayed ? req.originAgentId : senderCtx?.agentInstanceId;
    const callerDisplayName = relayed
      ? req.from
      : (senderCtx?.displayName || req.from);
    // A relayed caller's capabilities come from THIS machine's record of that peer, never from
    // the hub's record. No local record means no capabilities, not the hub's.
    const relayedCaller = relayed ? this.resolveRelayedCaller(req) : null;
    const callerDevice = relayedCaller
      ? relayedCaller.device
      : (callerPrincipalId ? getPairedDevice(callerPrincipalId, this.customOmpDir) : undefined);
    const callerPermissions = relayedCaller
      ? relayedCaller.permissions
      : (senderCtx?.permissions || callerDevice?.permissions || NO_PERMISSIONS);

    const sendRes = (ok: boolean, result?: any, error?: string) => {
      const resp: RpcResponseMsg = {
        type: "rpc_response",
        version: PROTOCOL_VERSION,
        id: req.id,
        from: this.terminalName,
        originPrincipalId: this.identity.principalId,
        to: req.from || callerDisplayName || "unknown",
        toPrincipalId: req.originPrincipalId,
        ok,
        result,
        error,
        ts: Date.now(),
      };
      // A response computed across an await can outlive its requester: git, exec and file reads
      // all resolve on a later tick, by which time the peer may be gone.
      if (this.role === "hub") {
        this.trySendApplicationFrame(senderSocket, senderCtx, resp);
      } else if (this.role === "client") {
        this.trySendApplicationFrame(this.clientWs, this.clientContext, resp);
      }
    };

    // Concurrency limiting per peer
    const peerKey = callerPrincipalId || callerDisplayName || "unknown";

    // A relayed request must name a principal this machine can actually place: the hub itself,
    // or an entry in the hub-published roster. An anonymous or unknown relayed origin is
    // refused outright rather than executed under borrowed authority.
    if (relayedCaller && !relayedCaller.placeable) {
      appendAuditLog({
        type: "authorization_denied",
        timestamp: Date.now(),
        roomId: this.roomId,
        principalId: callerPrincipalId ?? null,
        action: req.action,
        reason: "Relayed RPC carries an origin this machine cannot place in its roster",
      });
      sendRes(false, undefined, "Relayed request refused: unplaceable origin principal");
      return;
    }

    const currentActive = this.activeRpcsByPeer.get(peerKey) || 0;
    if (currentActive >= LinkNode.MAX_CONCURRENT_RPCS) {
      sendRes(false, undefined, `Inspection concurrency limit exceeded (max ${LinkNode.MAX_CONCURRENT_RPCS} in flight)`);
      return;
    }
    this.activeRpcsByPeer.set(peerKey, currentActive + 1);

    const finishRpc = () => {
      const active = this.activeRpcsByPeer.get(peerKey) || 1;
      if (active <= 1) {
        this.activeRpcsByPeer.delete(peerKey);
      } else {
        this.activeRpcsByPeer.set(peerKey, active - 1);
      }
    };

    try {
      // Every action, including status, is checked before it runs. Status is not free: it
      // discloses the principal, roster and live grants.
      const permCheck = isActionPermitted(callerPermissions, req);
      if (!permCheck.permitted) {
        // The RPC path denied in silence before: the gate audits what it can reject up front,
        // but an action-level refusal never reached the receipt. "Someone tried to read this
        // machine and was refused" is exactly what the operator's log is for, and on a client
        // it must name the relayed origin rather than the hub that carried the frame.
        appendAuditLog({
          type: "authorization_denied",
          timestamp: Date.now(),
          roomId: this.roomId,
          principalId: callerPrincipalId ?? null,
          peer: callerDisplayName ?? null,
          action: req.action,
          reason: permCheck.reason,
        });
        sendRes(false, undefined, permCheck.reason);
        return;
      }

      // Presence and receipts. Hub only: a client has no record of anyone else.
      if (
        this.role === "hub"
        && (req.action === "presence_publish" || req.action === "presence_list"
          || req.action === "receipt_update" || req.action === "receipt_get")
      ) {
        const callerInstance = callerAgentInstanceId ?? "";
        if (req.action === "presence_publish") {
          const rec = buildPresenceRecord(
            req.params,
            { name: callerDisplayName ?? "unknown", principal: callerPrincipalId ?? "", agentInstanceId: callerInstance },
            Date.now(),
          );
          const kept = !!callerInstance && this.presenceOf().publish(rec, Date.now());
          sendRes(true, { accepted: kept });
          return;
        }
        if (req.action === "presence_list") {
          const me = [...this.hubConnections.values()].find((c) => c.phase === "authenticated" && c.principalId === callerPrincipalId && c.agentInstanceId === callerInstance);
          sendRes(true, { presence: this.presenceRows(), threads: this.holdEvery > 0 ? this.threadsOfSeat(me) : [] });
          return;
        }
        if (req.action === "receipt_update") {
          const p = (req.params ?? {}) as { id?: unknown; state?: unknown; reason?: unknown; releases?: unknown };
          const id = typeof p.id === "string" ? p.id : "";
          // Only the instance the message was routed to may say it read it.
          if (!this.receiptsOf().isAddressee(id, callerPrincipalId, callerInstance)) {
            sendRes(false, undefined, "not the addressee of that message");
            return;
          }
          if (p.state !== "read" && p.state !== "held") {
            sendRes(false, undefined, "state must be read or held");
            return;
          }
          const short = (v: unknown) => (typeof v === "string" ? v.replace(/[^\x20-\x7e]/g, "").slice(0, 120) : undefined);
          this.receiptsOf().add(id, { state: p.state as ReceiptState, at: Date.now(), reason: short(p.reason), releases: short(p.releases) });
          sendRes(true, { recorded: true });
          return;
        }
        // receipt_get: the sender's own message, nobody else's.
        const wanted = typeof (req.params as { id?: unknown } | undefined)?.id === "string" ? (req.params as { id: string }).id : "";
        const entry = this.receiptsOf().get(wanted);
        if (!entry || entry.fromPrincipal !== callerPrincipalId || entry.fromInstance !== callerInstance) {
          sendRes(false, undefined, "no such message sent by you");
          return;
        }
        sendRes(true, this.receiptView(entry));
        return;
      }

      if (req.action === "system_status") {
        const statusData = {
          service: "omp-link",
          protocolVersion: PROTOCOL_VERSION,
          hubPrincipalId: this.identity.principalId,
          hubFingerprint: this.identity.fingerprint,
          roomId: this.roomId,
          role: this.role,
          terminalName: this.terminalName,
          agentInstanceId: this.agentInstanceId,
          connectedPeers: this.getConnectedTerminalsList(),
          threads: this.getThreadCounters(),
          caller: {
            principalId: callerPrincipalId,
            displayName: callerDisplayName,
            permissions: callerPermissions,
            workspaces: callerDevice?.workspaces || [],
          },
          activeGrants: getActiveGrants().map((g) => ({
            grantId: g.grantId,
            principalId: g.principalId,
            agentInstanceId: g.agentInstanceId,
            displayName: g.displayName,
            workspaceId: g.workspaceId,
            remainingUses: g.remainingUses,
            expiresAt: g.expiresAt,
          })),
        };
        sendRes(true, statusData);
        return;
      }

      // `link_exec`'s action list does not change on either surface: `thread_*`, `snapshot_*`
      // and the S5b write actions are reachable only through `LinkNode.executeRemoteRpc`, which
      // is how `omp-link held|release|deny|resume|peers|status|devices|pairing|send|invite|accept|revoke`
      // and the agent's sibling asks connect as a sibling and ask. A terminal of the hub's own
      // device — a sibling admitted with FULL_PERMISSIONS (invariant 10) — is the only caller
      // allowed; the gate already refused every lesser capability above (`thread_held` and the
      // S5a snapshots need `observe`, `snapshot_pairing` and the pairing actions and revocation
      // need `execRequest`, `message_send` needs `message`).
      const ownerAction =
        req.action.startsWith("thread_")
        || req.action.startsWith("snapshot_")
        || req.action === "invite_create"
        || req.action === "pairing_accept"
        || req.action === "pairing_deny"
        || req.action === "device_revoke"
        || req.action === "device_permissions"
        || req.action === "device_rename"
        || req.action === "message_send";
      if (ownerAction) {
        const ownerOnly = this.role === "hub"
          && !relayed
          && senderCtx?.principalId === this.identity.principalId
          && isFullPermissions(callerPermissions);
        if (ownerOnly) {
          if (req.action === "thread_held") {
            // `text` is included: the caller holds the 0600 journal, and the owner deciding on
            // a hold may need the body. `held --json` reads `snapshot_held`, which
            // deliberately carries no text; the audit line and onThreadEvent never do either.
            sendRes(true, { held: this.getHeldMessages(), threads: this.getThreadCounters() });
            return;
          }
          if (req.action === "thread_release" || req.action === "thread_deny") {
            const id = req.params?.id;
            if (typeof id !== "string" || id.length > 128) {
              sendRes(false, undefined, "thread_* params: {id} or {pair:[a,b]}");
              return;
            }
            const done = req.action === "thread_release"
              ? this.approveMessage(id, callerAgentInstanceId || "local")
              : this.denyMessage(id, callerAgentInstanceId || "local");
            if (done) {
              sendRes(true, { done: true });
            } else {
              // `id` is peer text inside an error string.
              sendRes(false, undefined, `no held message with id "${sanitizePeerText(id)}"`);
            }
            return;
          }
          if (req.action === "thread_resume") {
            const pair = req.params?.pair;
            const okPair = Array.isArray(pair) && pair.length === 2
              && pair.every((p: unknown) => typeof p === "string" && p.length <= 64);
            if (!okPair) {
              sendRes(false, undefined, "thread_* params: {id} or {pair:[a,b]}");
              return;
            }
            if (this.resumeThread(pair[0], pair[1], callerAgentInstanceId || "local")) {
              sendRes(true, { done: true });
            } else {
              sendRes(false, undefined, "no such thread");
            }
            return;
          }
          if (req.action === "snapshot_status") {
            sendRes(true, {
              role: this.role,
              roomId: this.roomId,
              terminalName: this.terminalName,
              principalId: this.identity.principalId,
              fingerprint: this.identity.fingerprint,
              holdEvery: this.holdEvery,
              listen: this.listenAddresses(),
              discovery: this.udpDiscoveryStatus(),
              peers: this.getConnectedTerminalsList(),
              threads: this.getThreadCounters(),
              heldCount: this.heldMessages.size,
              journal: this.getThreadJournalStatus(),
              audit: getAuditLogStatus(),
            });
            return;
          }
          if (req.action === "snapshot_peers") {
            sendRes(true, { peers: this.getConnectedTerminalsList() });
            return;
          }
          if (req.action === "snapshot_presence") {
            sendRes(true, { presence: this.presenceRows(), queued: this.getOfflineQueueCounts(), collisions: this.getNameCollisions() });
            return;
          }
          if (req.action === "snapshot_receipt") {
            const wanted = typeof (req.params as { id?: unknown } | undefined)?.id === "string" ? (req.params as { id: string }).id : "";
            const entry = this.receiptsOf().get(wanted);
            if (!entry) {
              sendRes(false, undefined, "no such message");
              return;
            }
            sendRes(true, this.receiptView(entry));
            return;
          }
          if (req.action === "snapshot_held") {
            // Identities and counts only: the body stays on the hub's 0600 journal, so the
            // JSON snapshot API cannot leak it off this machine either (invariant 31).
            sendRes(true, {
              held: this.getHeldMessages().map((h) => ({
                id: h.id,
                pair: h.pair,
                from: h.from,
                to: h.to,
                chars: h.chars,
                heldAt: h.heldAt,
                expiresAt: h.expiresAt,
              })),
            });
            return;
          }
          if (req.action === "snapshot_devices") {
            sendRes(true, {
              devices: [...loadPairedDevices(this.customOmpDir).values()].map((d) => ({
                principalId: d.principalId,
                fingerprint: d.fingerprint,
                deviceName: d.deviceName,
                permissions: d.permissions,
                pairedAt: d.pairedAt,
                workspaces: d.workspaces || [],
                lastSeen: d.lastSeen ?? null,
              })),
            });
            return;
          }

          if (req.action === "snapshot_pairing") {
            // A read of the pending queue, never a decision: nothing here expires or answers a
            // request, and the queued IDs only ever shrink through accept/deny/expiry or the
            // queue-full close, all covered elsewhere. The SAS words reach only a sibling
            // terminal of the hub's own device — the same gate `pairing_accept` sits behind.
            const pairingWindowMs = this.timings.pairingWindowMs;
            sendRes(true, {
              requests: [...this.pendingPairRequests.values()].map((r) => ({
                id: r.id,
                deviceName: sanitizeDisplayName(r.displayName) ?? "unnamed",
                // Short display form, exactly like src/serve.ts prints a pairing request.
                fingerprint: `${String(r.peerCert.fingerprint).slice(0, 5)}:…`,
                sas: r.sasCode || null,
                requested: Array.isArray(r.requestedPermissions) ? [...r.requestedPermissions] : [],
                expiresAt: new Date(r.createdAt + pairingWindowMs).toISOString(),
              })),
            });
            return;
          }

          if (req.action === "invite_create") {
            // The secret is the credential and travels only inside this sibling reply, never in
            // any `--json` snapshot or audit line (S5b); createInvite defaults to 5 minutes.
            // `grant` is the owner's own decision, made at this terminal; sanitised to the
            // invite-grantable set inside createInvite.
            const invite = createInvite(this.identity, { grant: sanitizeInviteGrant(req.params?.grant) });
            const endpoint = `${hubAdvertisedHost(this)}:${this.port}`;
            sendRes(true, {
              code: invite.secret,
              expiresAt: invite.expiresAt,
              fingerprint: invite.hubFingerprint,
              principalId: this.identity.principalId,
              endpoint,
              // The local label (`serve --room`), so the joiner's link.json can carry the same
              // name. It reaches only this sibling caller; the operator decides to pass it on.
              room: this.currentSessionId,
              grant: Object.keys(invite.grant ?? {}),
            });
            return;
          }

          if (req.action === "pairing_accept") {
            const id = Number(req.params?.id);
            const code = typeof req.params?.code === "string" ? req.params.code : "";
            if (!Number.isInteger(id) || id <= 0 || !code || code.length > 256) {
              sendRes(false, undefined, "pairing_accept params: {id, code}");
              return;
            }
            // Same default and --allow handling as the agent's accept; approvals the CLI
            // drives are human decisions, not invitations. A caller-supplied `perms` is a
            // complete replacement list (observe stays granted unless explicitly false).
            let perms: DevicePermissions = { ...DEFAULT_PERMISSIONS };
            const allow = req.params?.perms;
            if (allow && typeof allow === "object" && !Array.isArray(allow)) {
              perms = { ...DEFAULT_PERMISSIONS };
              for (const key of Object.keys(allow) as (keyof DevicePermissions)[]) {
                if (key in perms && allow[key] === true) perms[key] = true;
              }
            }
            const paired = this.approvePairing(id, perms, code);
            if (paired) {
              sendRes(true, {
                approved: true,
                deviceName: paired.deviceName,
                principalId: paired.principalId,
                permissions: paired.permissions,
              });
            } else {
              // approvePairing already refused the device and audited the reason; never echo
              // the SAS or guess at whether it was the id or the code that failed.
              sendRes(false, undefined, "no pending pairing request answered this id with this code");
            }
            return;
          }

          if (req.action === "pairing_deny") {
            const id = Number(req.params?.id);
            if (!Number.isInteger(id) || id <= 0) {
              sendRes(false, undefined, "pairing_deny params: {id}");
              return;
            }
            if (this.denyPairing(id)) {
              sendRes(true, { denied: true, id });
            } else {
              sendRes(false, undefined, `no pending pairing request with id "${sanitizePeerText(String(id))}"`);
            }
            return;
          }

          if (req.action === "device_rename") {
            const device = typeof req.params?.device === "string" ? req.params.device.trim() : "";
            const to = typeof req.params?.to === "string" ? req.params.to : "";
            if (!device || device.length > 256 || !to || to.length > 128) {
              sendRes(false, undefined, "device_rename params: {device, to}");
              return;
            }
            const out = this.renameDevice(device, to, callerAgentInstanceId || "local");
            if (out.ok) sendRes(true, out.result);
            else sendRes(false, undefined, out.error);
            return;
          }
          if (req.action === "device_permissions") {
            // The terminal form of `/link devices allow|deny`. Same owner gate as revocation;
            // `updatePeerPermissions` writes the store under its lock, updates every live
            // connection of that device and audits `permissions_updated`.
            const target = typeof req.params?.device === "string" ? req.params.device.trim() : "";
            const fields = (v: unknown): (keyof DevicePermissions)[] | null => {
              if (v === undefined) return [];
              if (!Array.isArray(v) || v.length > 16) return null;
              const out: (keyof DevicePermissions)[] = [];
              for (const item of v) {
                if (typeof item !== "string" || !(item in NO_PERMISSIONS)) return null;
                out.push(item as keyof DevicePermissions);
              }
              return out;
            };
            const allow = fields(req.params?.allow);
            const deny = fields(req.params?.deny);
            if (!target || target.length > 256 || !allow || !deny || allow.length + deny.length === 0) {
              sendRes(false, undefined, "device_permissions params: {device, allow?: string[], deny?: string[]}");
              return;
            }
            const device = getPairedDevice(target, this.customOmpDir);
            if (!device) {
              sendRes(false, undefined, `no paired device "${sanitizePeerText(target)}"`);
              return;
            }
            const updates: Partial<DevicePermissions> = {};
            for (const f of allow) updates[f] = true;
            for (const f of deny) updates[f] = false; // a capability named on both sides ends denied
            if (!this.updatePeerPermissions(device.principalId, updates)) {
              sendRes(false, undefined, `could not update "${sanitizePeerText(device.deviceName)}"`);
              return;
            }
            const after = getPairedDevice(device.principalId, this.customOmpDir);
            sendRes(true, {
              deviceName: device.deviceName,
              principalId: device.principalId,
              permissions: after?.permissions ?? null,
            });
            return;
          }

          if (req.action === "device_revoke") {
            const target = typeof req.params?.principal === "string" ? req.params.principal.trim() : "";
            if (!target || target.length > 256) {
              sendRes(false, undefined, "device_revoke params: {principal}");
              return;
            }
            // revokeDevice is idempotent per device; a name or fingerprint resolves inside it.
            if (this.revokeDevice(target)) {
              sendRes(true, { revoked: true, principal: target });
            } else {
              sendRes(false, undefined, `no paired device "${sanitizePeerText(target)}"`);
            }
            return;
          }

          if (req.action === "message_send") {
            const to = typeof req.params?.to === "string" ? req.params.to.trim() : "";
            const text = typeof req.params?.text === "string" ? req.params.text : "";
            if (!to || to.length > 128 || !text) {
              sendRes(false, undefined, "message_send params: {to, text}");
              return;
            }
            if (text.length > MAX_PEER_MESSAGE_LENGTH) {
              sendRes(false, undefined, `message too long: ${text.length} characters (limit ${MAX_PEER_MESSAGE_LENGTH})`);
              return;
            }
            // The hub's own send: counted as the owner's word (S4) and routed as an ordinary
            // message frame, so the receiving side gates it like any other (S6).
            const delivered = this.sendMessage(to, text);
            if (delivered) {
              sendRes(true, { delivered: true, to, from: this.terminalName });
            } else {
              sendRes(false, undefined, `could not deliver to "${sanitizePeerText(to)}": no such terminal`);
            }
            return;
          }

          sendRes(false, undefined, `${req.action} is not an owner action`);
          return;
        }
        const deniedReason = "owner actions are for a terminal of the hub's own device";
        appendAuditLog({
          type: "authorization_denied",
          timestamp: Date.now(),
          roomId: this.roomId,
          action: req.action,
          principalId: callerPrincipalId ?? null,
          peer: callerDisplayName ?? null,
          reason: deniedReason,
        });
        sendRes(false, undefined, relayed ? `${deniedReason}; answer only on a hub` : deniedReason);
        return;
      }

      if (req.action === "exec") {
        if (!this.allowRemoteExec) {
          sendRes(false, undefined, "Remote execution is disabled on this node (requires --unsafe-remote-exec)");
          return;
        }

        // Require base capability first
        if (!callerPermissions?.execRequest) {
          sendRes(false, undefined, 'Permission denied: device does not have base "execRequest" capability');
          return;
        }

        // Check execution grant with workspace confinement & command digest.
        // Keyed on the REAL caller, not on the hub that relayed the frame: a grant issued to
        // the hub must not be spendable by every peer the hub relays for (invariant 9).
        const grantCheck = checkAndConsumeExecGrant(
          callerPrincipalId || "",
          callerAgentInstanceId || "",
          req.params?.workspace,
          req.params?.command,
        );
        if (!grantCheck.allowed) {
          appendAuditLog({
            type: "exec_blocked",
            timestamp: Date.now(),
            principalId: callerPrincipalId,
            peer: callerDisplayName,
            command: peerCommandForLog(req.params?.command),
            reason: grantCheck.reason,
          });
          sendRes(false, undefined, grantCheck.reason);
          return;
        }

        appendAuditLog({
          type: "exec_executed",
          timestamp: Date.now(),
          principalId: callerPrincipalId,
          peer: callerDisplayName,
          command: peerCommandForLog(req.params?.command),
        });

        // The grant's workspace binding has to mean something for `exec` too. Resolving it the
        // same way the inspection actions do keeps "confined to workspace X" from being a label
        // on a command that then ran in whatever `workspaceRoot` happened to be.
        const execWsId = req.params?.workspace || "default";
        const execWsPolicy = getRegisteredWorkspace(execWsId);
        const execCwd = execWsPolicy ? execWsPolicy.canonicalRoot : this.workspaceRoot;

        // Await the child rather than firing it off. The per-peer concurrency limit is released
        // in this function's `finally`, so returning here handed the slot back the moment the
        // process was *spawned*: a peer holding a multi-use grant could have N children running
        // at once with no cap at all, because the one action that actually consumes the machine
        // was the one the limiter did not cover. Waiting on 'close' (not 'exit') also keeps the
        // slot until stdio has drained, so the response is complete before the next one starts.
        await new Promise<void>((resolve) => {
          const child = exec(
            req.params?.command || "",
            { cwd: execCwd, timeout: this.timings.execTimeoutMs },
            (err, stdout, stderr) => {
              if (err) {
                sendRes(false, undefined, stderr || err.message);
              } else {
                sendRes(true, stdout || "[Command succeeded with no output]");
              }
            },
          );
          child.on("close", () => resolve());
          // A spawn failure (EACCES, ENOENT) surfaces on 'error' and, depending on the failure,
          // may never reach 'close'. Resolve on both so the slot cannot leak.
          child.on("error", () => resolve());
        });
        return;
      }

      const wsId = req.params?.workspace || "default";
      const wsPolicy = getRegisteredWorkspace(wsId);
      const cwd = wsPolicy ? wsPolicy.canonicalRoot : this.workspaceRoot;

      // Checked on the root these actions resolve, before any of them runs: a home folder or the
      // filesystem root shares nothing, whatever the peer was granted (isOverbroadWorkspaceRoot).
      if (isOverbroadWorkspaceRoot(cwd)) {
        appendAuditLog({
          type: "authorization_denied",
          timestamp: Date.now(),
          roomId: this.roomId,
          action: req.action,
          principalId: callerPrincipalId ?? null,
          peer: callerDisplayName ?? null,
          reason: "workspace is a home folder or the filesystem root",
        });
        sendRes(false, undefined, OVERBROAD_WORKSPACE_REFUSAL);
        return;
      }

      switch (req.action) {
        case "git_status": {
          const res = await safeGitStatus(cwd);
          sendRes(res.ok, res.output, res.error);
          break;
        }
        case "git_diff": {
          const res = await safeGitDiff(cwd);
          sendRes(res.ok, res.output, res.error);
          break;
        }
        case "git_log": {
          const res = await safeGitLog(cwd, req.params?.count || 10);
          sendRes(res.ok, res.output, res.error);
          break;
        }
        case "search_text": {
          const res = await safeGitGrep(cwd, req.params?.pattern || "");
          sendRes(res.ok, res.output, res.error);
          break;
        }
        case "read_file": {
          const res = await safeReadFile(cwd, req.params?.filePath || "");
          sendRes(res.ok, res.content, res.error);
          break;
        }
        case "list_dir": {
          const res = await safeListDir(cwd, req.params?.filePath || "");
          sendRes(res.ok, res.entries?.join("\n"), res.error);
          break;
        }
        default:
          sendRes(false, undefined, `Unsupported RPC action: "${req.action}"`);
          break;
      }
    } finally {
      finishRpc();
    }
  }

  private handleHubSocketClose(socket: any, ctx: ConnectionContext): void {
    // A liveness drop and an eviction both tear down and then terminate the socket, so `ws`
    // delivers a "close" (and often an "error") for a context that is already gone. Running
    // teardown twice re-audits a disconnect, revokes grants a second time and rebroadcasts a
    // roster that did not change.
    if (ctx.teardownComplete) return;
    ctx.teardownComplete = true;

    cleanupConnectionContext(ctx);
    this.hubConnections.delete(socket);

    const peerKey = ctx.principalId || ctx.displayName;
    this.activeRpcsByPeer.delete(peerKey);

    if (ctx.principalId) {
      revokeGrantsForPrincipal(ctx.principalId, ctx.agentInstanceId, "Peer disconnected");
      this.transferReceiver.cleanupPeerTransfers(ctx.principalId);
      this.transferReceiver.cleanupPeerTransfers(ctx.displayName);
      // Anything this hub was waiting on from that peer can never arrive. Without this a
      // file transfer to a peer that vanished mid-stream blocks its caller for the full ack
      // timeout (rpcTimeoutMs for an RPC, compactTimeoutMs for a compact) after the loss is
      // already known.
      this.rejectPendingRequests(`Peer "${ctx.displayName}" disconnected`, ctx.principalId, ctx.agentInstanceId);
      appendAuditLog({
        type: "peer_disconnected",
        timestamp: Date.now(),
        principalId: ctx.principalId,
        peer: ctx.displayName,
      });
    }

    // Clean any pending pairing request on this socket
    for (const [id, req] of this.pendingPairRequests) {
      if (req.socket === socket) {
        clearTimeout(req.timer);
        this.pendingPairRequests.delete(id);
      }
    }

    this.broadcastTerminalList();
  }

  // ── Client Lifecycle ──────────────────────────────────────────────────────

  public async connectToHub(
    hubUrl: string,
    pinnedFingerprint?: string,
    inviteSecret?: string,
  ): Promise<ConnectOutcome> {
    // `role` is only set once the socket opens, so an attempt still inside its TLS handshake
    // reads as disconnected. Supersede it explicitly: two live sockets otherwise race, and the
    // loser's close/error event settles the winner's promise.
    if (this.role !== "disconnected" || this.clientWs || this.clientConnectSettle) {
      await this.stop();
    }

    // Discovery is not trust. A pin comes from an explicit argument or from a stored record for
    // this exact endpoint — never from "there is only one paired device" or a substring match
    // of the URL against a device name.
    let effectiveFingerprint = pinnedFingerprint;
    let caCertPem: string | undefined;

    const paired = loadPairedDevices(this.customOmpDir);
    if (!effectiveFingerprint) {
      for (const [, dev] of paired) {
        if (dev.lastAddress && dev.lastAddress === hubUrl) {
          effectiveFingerprint = dev.fingerprint;
          caCertPem = dev.certPem;
          break;
        }
      }
    } else {
      const match = paired.get(normalizeFingerprint(effectiveFingerprint));
      if (match) {
        caCertPem = match.certPem;
      }
    }

    // Recorded before the socket opens so the handshake handlers can tell a pinned session from
    // an unpinned one without re-deriving it from a certificate they may not be able to read.
    this.pinnedHubFingerprint = effectiveFingerprint
      ? normalizeFingerprint(effectiveFingerprint)
      : null;

    // A pin we cannot also install as a TLS trust anchor is not enforced by node: with
    // `rejectUnauthorized: false` the `checkServerIdentity` callback never runs. Record it so
    // the operator can see that this session relies on the post-handshake SPKI check in
    // `ws.on("open")` rather than on the TLS layer.
    //
    // Except for a pin on this device's own fingerprint: that is a sibling terminal's room
    // (index.ts and the MCP server pin `identity.fingerprint` for every sibling join and
    // succession), there is never a paired record for self, and an "investigate" line on every
    // such join buried the event's real case — a typed fingerprint on a first join. The pin is
    // still enforced, fail-closed, after the handshake. It is not anchored on our own certificate
    // instead: an impostor would then be refused inside TLS with a bare chain error, where the
    // certificate it presented can only be read best-effort (see the "error" handler below).
    const pinIsOwnDevice = this.pinnedHubFingerprint !== null
      && this.pinnedHubFingerprint === normalizeFingerprint(this.identity.fingerprint);
    const pinAnchoredInTls = willVerifyServerIdentity({
      pinnedFingerprint: effectiveFingerprint,
      caCertPem,
      allowUnpaired: !effectiveFingerprint,
    });
    if (effectiveFingerprint && !pinIsOwnDevice && !pinAnchoredInTls) {
      appendAuditLog({
        type: "hub_pin_not_tls_enforced",
        timestamp: Date.now(),
        endpoint: hubUrl,
        pinnedFingerprint: this.pinnedHubFingerprint,
        reason: "no stored certificate for this fingerprint; pin enforced only after the handshake",
      });
    }

    let capturedServerCert: PeerCertificateInfo | null = null;
    const tlsOptions = getClientTlsOptions(this.identity, {
      pinnedFingerprint: effectiveFingerprint,
      caCertPem,
      allowUnpaired: !effectiveFingerprint,
      onServerCertificate: (certInfo) => {
        capturedServerCert = certInfo;
      },
    });

    return new Promise<ConnectOutcome>((resolve, reject) => {
      const ws = new WebSocket(hubUrl, {
        ...tlsOptions,
        maxPayload: 2 * 1024 * 1024,
        perMessageDeflate: false,
      });
      this.clientWs = ws;

      // With the stored certificate as the only trust anchor, node verifies the chain before
      // `checkServerIdentity` and destroys the socket on failure, so by the time "error" fires
      // the certificate a changed host presented is gone. Read it as the handshake completes:
      // node emits "secure" there and runs its own verification in an earlier listener, so this
      // one is prepended. `ws` exposes the request only as an internal field. Best effort: the
      // refusal below does not depend on it, only the fingerprint it records does.
      let presentedCert: PeerCertificateInfo | null = null;
      if (pinAnchoredInTls) {
        const req = (ws as unknown as {
          _req?: { once?: (event: "socket", listener: (socket: TLSSocket) => void) => unknown };
        })._req;
        req?.once?.("socket", (socket) => {
          if (typeof socket?.prependListener !== "function") return;
          socket.prependListener("secure", () => {
            try { presentedCert = extractPeerCertificate(socket, { beforeVerification: true }); } catch {}
          });
        });
      }

      // "Connected" means authenticated and admitted, or a definite answer that pairing is
      // needed. Resolving at socket open reports transport-open as a usable connection.
      let settled = false;
      const handshakeDeadline = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.clientConnectSettle = undefined;
        try { ws.terminate(); } catch {}
        reject(new Error("Handshake timed out before the hub admitted this agent"));
      }, this.timings.handshakeTimeoutMs);

      this.clientConnectSettle = (outcome, err) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeDeadline);
        this.clientConnectSettle = undefined;
        if (err) reject(err);
        else if (outcome) resolve(outcome);
      };

      ws.on("open", () => {
        if (this.clientWs !== ws) return;

        const tlsSocket = extractTlsSocket(ws);
        let peerCert: PeerCertificateInfo | null = capturedServerCert;
        if (!peerCert && tlsSocket) {
          try {
            peerCert = extractPeerCertificate(tlsSocket);
          } catch {}
        }
        if (peerCert) {
          this.capturedServerCert = peerCert;
        }

        if (effectiveFingerprint) {
          // The TLS layer may not have enforced the pin (see `willVerifyServerIdentity`), so
          // this check is load-bearing. It fails closed and never throws.
          const pinCheck = verifyPinnedSpkiAfterHandshake(peerCert, tlsSocket, effectiveFingerprint);
          if (!pinCheck.verified) {
            appendAuditLog({
              type: "hub_pin_mismatch",
              timestamp: Date.now(),
              expectedFingerprint: effectiveFingerprint,
              actualFingerprint: pinCheck.actual,
              error: pinCheck.error,
              endpoint: hubUrl,
            });
            ws.terminate();
            this.clientConnectSettle?.(undefined, new Error(`SPKI fingerprint mismatch: expected ${effectiveFingerprint}`));
            return;
          }
        }

        this.role = "client";
        this.clientContext = createConnectionContext({
          socket: ws,
          peerCert: this.capturedServerCert,
          isLocal: hubUrl.includes("127.0.0.1") || hubUrl.includes("localhost"),
          handshakeTimeoutMs: this.timings.handshakeTimeoutMs,
        });

        if (this.capturedServerCert) {
          this.clientContext.peerCert = this.capturedServerCert;
          this.clientContext.principalId = this.capturedServerCert.principalId;
        }
        // A hub starts with nothing. Its capabilities come from this machine's own stored
        // record once the handshake completes, never from its role or from the wire.
        this.clientContext.permissions = { ...NO_PERMISSIONS };

        const clientNonce = crypto.randomBytes(32).toString("hex");
        this.lastClientNonce = clientNonce;

        const hello: ClientHelloMsg = {
          type: "client_hello",
          version: PROTOCOL_VERSION,
          clientNonce,
          displayName: this.terminalName,
          agentInstanceId: this.agentInstanceId,
          inviteSecret,
          host: os.hostname(),
          cwd: process.cwd(),
          ...(this.agentLabel ? { agentLabel: this.agentLabel } : {}),
          receipts: true,
          clientVersion: packageVersion(),
          ...this.previousInstanceClaim(),
        };

        this.helloCarriedInviteSecret = !!inviteSecret;
        this.sendHandshakeFrame(ws, this.clientContext, hello);
      });

      ws.on("message", (data: unknown) => {
        if (this.clientWs !== ws) return;
        if (this.clientContext) markConnectionAlive(this.clientContext);
        // Dispatch is fire-and-forget from a socket callback: a rejection here has no caller
        // and would surface as an unhandled rejection, which kills the host process.
        this.handleClientSocketMessage(data).catch((err: unknown) => {
          appendAuditLog({
            type: "client_message_dispatch_failed",
            timestamp: Date.now(),
            roomId: this.roomId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });

      ws.on("pong", () => {
        if (this.clientWs !== ws) return;
        if (this.clientContext) markConnectionAlive(this.clientContext);
      });

      // Only the socket this node currently owns may settle the connect promise or reset node
      // state. A superseded attempt failing later must not report failure for the live one.
      ws.on("close", (code: number) => {
        if (this.clientWs === ws) this.lastHubCloseCode = typeof code === "number" ? code : null;
        this.finalizeClientDisconnect(
          ws,
          "Hub connection closed",
          new Error("Hub closed the connection before admitting this agent"),
        );
      });

      // A link that drops mid-session can reach this side as a transport or protocol error
      // followed by a close that the error handler used to swallow — it nulled `clientWs`, so
      // the close handler's ownership guard rejected its own socket and `onHubDisconnected`
      // never fired. That callback is what drives local hub succession, so the room silently
      // failed to recover from exactly the failure succession exists for. One path now, and
      // `finalizeClientDisconnect` is idempotent so the trailing close is a no-op.
      ws.on("error", (err) => {
        // A remembered, paired host is pinned by installing its stored certificate as the only
        // CA, so a changed key fails inside TLS with a bare chain error before any pin check
        // runs. That is a pin mismatch and must read as one: audited, and worded so the hosts
        // show it as blocked rather than as an unreachable room to retry. The key the host
        // presented decides when it could be read; the TLS code only when it could not (see
        // `anchoredPinFailureCode`: an impostor's expired certificate ends on CERT_HAS_EXPIRED).
        const chainFailure = pinAnchoredInTls && this.clientWs === ws
          ? anchoredPinFailureCode(err, presentedCert?.fingerprint, effectiveFingerprint)
          : null;
        if (chainFailure) {
          appendAuditLog({
            type: "hub_pin_mismatch",
            timestamp: Date.now(),
            expectedFingerprint: effectiveFingerprint,
            actualFingerprint: presentedCert?.fingerprint ?? null,
            error: err.message,
            tlsErrorCode: chainFailure,
            endpoint: hubUrl,
          });
          const mismatch = new Error(
            `SPKI fingerprint mismatch: expected ${effectiveFingerprint}, but the host presented `
            + `${presentedCert ? presentedCert.fingerprint : "a certificate"} that is not the one stored `
            + `for it (TLS ${chainFailure})`,
          );
          this.finalizeClientDisconnect(ws, mismatch.message, mismatch);
          return;
        }
        this.finalizeClientDisconnect(ws, `Hub connection failed: ${err.message}`, err);
      });
    });
  }

  /**
   * The one place a client link ends. Every route into it — a clean close, a transport error, a
   * liveness timeout, a terminate() — must leave the node in the same state and must report the
   * loss exactly once, because `onHubDisconnected` is what triggers local hub succession.
   *
   * `reason` is what an in-flight caller is told and must describe what actually happened;
   * `settleError` answers a connect promise that never got a verdict, which is a different
   * statement ("you were never admitted") and is only ever true while one is pending.
   *
   * Ownership guard first: a superseded connect attempt failing later must not tear down the
   * live one. Nulling `clientWs` makes this idempotent for the error-then-close pair.
   */
  private finalizeClientDisconnect(ws: WebSocket, reason: string, settleError?: Error): void {
    if (this.clientWs !== ws) return;
    // An attempt that never opened (a refused connection, a failed TLS handshake, a dead
    // endpoint) is a failed join, not a lost hub. Reporting it as a disconnect makes the host
    // run local hub succession for a room this agent was never in — `/link on` against a dead
    // endpoint would quietly start hosting, which `join never creates` forbids.
    const wasEstablished = this.role === "client" && this.clientContext !== null;
    this.stopClientHeartbeat();
    this.role = "disconnected";
    this.clientContext = null;
    this.clientWs = null;
    this.pinnedHubFingerprint = null;
    this.helloCarriedInviteSecret = false;
    this.hubRoster = [];
    this.hubOwnName = null;
    this.hubOwnPrincipal = null;
    this.hubAssignedName = null;
    this.hubConfirmsReceipts = false;
    this.rejectPendingRequests(reason);
    this.resolvePendingReceipts("not delivered: lost the hub");
    this.onTerminalsChanged?.(this.getConnectedTerminalsList().map((t) => t.name));
    this.clientConnectSettle?.(undefined, settleError ?? new Error(reason));
    if (wasEstablished) {
      try { this.onHubDisconnected?.(); } catch {}
    }
  }

  private async handleClientSocketMessage(rawData: unknown): Promise<void> {
    const parsed = parseWireMessage(rawData);
    if (!parsed.ok) {
      // A silently dropped frame turns a schema drift into a mystery disconnect.
      appendAuditLog({
        type: "client_frame_rejected",
        timestamp: Date.now(),
        roomId: this.roomId,
        error: parsed.error,
        closeCode: parsed.closeCode,
      });
      return;
    }

    const msg = parsed.message;
    const ctx = this.clientContext;
    if (!ctx) return;

    // Same phase machine as the hub. A hub cannot skip the handshake by sending application
    // traffic early any more than a client can.
    const phaseCheck = validateMessagePhase(ctx, msg.type);
    if (!phaseCheck.allowed) {
      appendAuditLog({
        type: "client_phase_violation",
        timestamp: Date.now(),
        principalId: ctx.principalId,
        messageType: msg.type,
        phase: ctx.phase,
        reason: phaseCheck.reason,
      });
      closeSocket(this.clientWs, phaseCheck.closeCode || 4403, phaseCheck.reason);
      return;
    }

    if (msg.type === "server_hello") {
      const sHello = msg as ServerHelloMsg;
      if (sHello.requiresPairing) {
        const tlsSocket = extractTlsSocket(this.clientWs);
        let sasWords: string | null = null;
        let sasError: string | null = null;
        if (tlsSocket && sHello.hubFingerprint && this.lastClientNonce && sHello.hubNonce) {
          try {
            // Use the certificate captured during checkServerIdentity: re-reading it from the
            // socket returns an empty object under app-level pinning, so it must not be the
            // source of the pairing code.
            const peerCert = this.capturedServerCert || extractPeerCertificate(tlsSocket);
            if (peerCert) {
              // Derived locally from this side's view of the channel. The code is never
              // transmitted, so a matching pair of words proves both ends share one TLS session.
              sasWords = deriveLocalSas(
                tlsSocket,
                peerCert.spkiDer,
                this.identity.spkiDer,
                Buffer.from(sHello.hubNonce, "hex"),
                Buffer.from(this.lastClientNonce, "hex"),
              );
              this.currentLocalSas = sasWords;
            }
          } catch (err: unknown) {
            sasError = err instanceof Error ? err.message : String(err);
          }
        }

        if (!sasWords) {
          const reason = sasError === "PAIRING_UNSUPPORTED_RUNTIME"
            ? "This runtime cannot derive a channel-bound verification code (TLS keying material export unavailable). Pairing is not possible here."
            : `Could not derive a verification code for this connection${sasError ? `: ${sasError}` : ""}`;
          this.onNotification?.(reason, "error");
          closeSocket(this.clientWs, 4409, "Pairing unsupported");
          this.clientConnectSettle?.(undefined, new Error(reason));
          return;
        }

        // Mirror the hub's phase. Until this connection is approved it may exchange pairing
        // frames and nothing else; leaving it in `tls-connected` makes the client reject the
        // very approval it is waiting for.
        setConnectionPhase(ctx, "awaiting-pairing");
        this.roomId = sHello.roomId || this.roomId;

        this.onNotification?.(
          `Pairing required. Compare this code on BOTH devices: ${sasWords}\n`
          + `The host approves with: /link accept <id> ${sasWords}`,
          "warning",
        );
        this.clientConnectSettle?.({ state: "pairing-required", sasCode: sasWords });
      } else {
        // "This device is already paired" is the hub's claim about its own memory. It is not
        // evidence to us: a rogue host can simply set `requiresPairing: false` and skip SAS
        // entirely, and `persistPairedHubIdentity()` would then mint a paired record with
        // DEFAULT_PERMISSIONS plus `lastAddress`, so the next `/link on` would pin to it.
        //
        // Honour the claim only when the SPKI actually presented on THIS TLS session is one we
        // can account for locally. The peer proved possession of that key during the handshake,
        // so an active attacker cannot borrow a fingerprint it does not hold:
        //   - a paired record for that exact SPKI already existed on this machine, or
        //   - the operator pinned that SPKI for this connect (a human confirmed it), or
        //   - it is this device's own certificate (a sibling terminal is hosting).
        // Anything else is refused before any permission is applied and before any record is
        // written: never create a paired-device record out of an unverified session.
        const sessionCert = this.capturedServerCert
          || extractPeerCertificate(extractTlsSocket(this.clientWs));
        if (sessionCert) this.capturedServerCert = sessionCert;
        const sessionFp = sessionCert ? normalizeFingerprint(sessionCert.fingerprint) : null;
        const pinnedFp = this.pinnedHubFingerprint;
        const isOwnDevice = !!sessionCert && sessionCert.principalId === this.identity.principalId;
        const pinnedThisSession = !!pinnedFp && !!sessionFp && pinnedFp === sessionFp;
        const preExisting = sessionFp
          ? loadPairedDevices(this.customOmpDir).get(sessionFp)
          : undefined;

        if (!sessionFp || (!isOwnDevice && !preExisting && !pinnedThisSession)) {
          const reason = sessionFp
            ? `Host claimed this device was already paired, but ${sessionFp} is not a device this machine has paired and it is not the pinned identity.`
            : "Host claimed this device was already paired, but this session presented no verifiable certificate identity.";
          appendAuditLog({
            type: "hub_claimed_known_identity_unverified",
            timestamp: Date.now(),
            roomId: sHello.roomId,
            hubPrincipalId: sHello.hubPrincipalId,
            pinnedFingerprint: pinnedFp,
            sessionFingerprint: sessionFp,
            hadLocalRecord: !!preExisting,
            endpoint: this.clientWs?.url ?? null,
            inviteSecretSent: this.helloCarriedInviteSecret,
          });
          // Say what the host already has. The hello went out as soon as the socket opened, before
          // this verdict: "nothing was sent" was false, and for `/link join <addr> <secret>` with no
          // fingerprint it hid that the invite secret — the credential — reached an unverified host.
          const disclosed = this.helloCarriedInviteSecret
            ? "this machine's hostname, working directory, terminal name and the invite secret"
            : "this machine's hostname, working directory and terminal name";
          this.onNotification?.(
            `${reason} Refusing to trust it. Nothing was recorded, but the join had already sent `
            + `that host ${disclosed}.`
            + (this.helloCarriedInviteSecret
              ? " Treat the invite as exposed: tell the host, and join with a new invite and its fingerprint."
              : "")
            + " Re-join with an explicit fingerprint, or pair so the code is compared by a human.",
            "error",
          );
          // Never let a refused, unverified host drive local hub succession: we were not admitted,
          // so there is no lost room for this terminal to take over.
          this.role = "disconnected";
          closeSocket(this.clientWs, 4403, "Unverified host asserted an existing pairing");
          this.clientConnectSettle?.(undefined, new Error(reason));
          return;
        }

        // The hub says this device is already known, and our own pinned/paired record agrees. The
        // authoritative principal is the one in the certificate we verified.
        this.persistPairedHubIdentity();
        setConnectionPhase(ctx, "authenticated");
        this.applyStoredHubPermissions();
        this.absorbRoster(sHello.terminals);
        this.roomId = sHello.roomId || this.roomId;
        // Admitted: from here on this node watches its hub as closely as the hub watches it.
        this.startClientHeartbeat();
        this.clientConnectSettle?.({ state: "authenticated" });
      }
      return;
    }

    if (msg.type === "pair_response") {
      const pResp = msg as PairResponseMsg;
      if (pResp.approved) {
        this.persistPairedHubIdentity();
        setConnectionPhase(ctx, "authenticated");
        this.applyStoredHubPermissions();
        this.startClientHeartbeat();
        this.onNotification?.("Device pairing approved by host", "info");
        this.clientConnectSettle?.({ state: "authenticated" });
      } else {
        this.onNotification?.(`Pairing rejected: ${pResp.reason}`, "error");
        this.clientConnectSettle?.(undefined, new Error(`Pairing rejected: ${pResp.reason || "no reason given"}`));
      }
      return;
    }

    // A handshake frame reaching this point has no branch above. Handing it to the application
    // gate answers the denial with an application frame in a pre-authenticated phase, and
    // `sendApplicationFrame` throws there — from inside a socket callback, taking the process
    // down. `validateMessagePhase` allows these frames for the side that consumes them, so the
    // side that does not must refuse them here.
    if (HANDSHAKE_MESSAGE_TYPES.has(msg.type)) {
      appendAuditLog({
        type: "client_unexpected_handshake_frame",
        timestamp: Date.now(),
        principalId: ctx.principalId,
        messageType: msg.type,
        phase: ctx.phase,
      });
      closeSocket(this.clientWs, 4400, `Unexpected handshake frame "${msg.type}"`);
      return;
    }

    // Everything below is application traffic and runs the same gate as the hub side.
    const appMsg = msg as ApplicationMessage;
    const bound = this.clientWs
      ? this.gateInboundApplicationMessage(this.clientWs, ctx, appMsg)
      : null;
    if (!bound) return;

    // The gate above checked the HUB's capabilities, which say nothing about who sent a relayed
    // frame. A request that acts on this machine is authorized as its real origin, the same way
    // `handleLocalRpcRequest` does for RPC: otherwise any peer behind the hub borrows the hub's
    // `compact` (its instructions reach this agent's compaction) or `fileInbox`.
    if (
      (bound.type === "compact_request" || bound.type === "file_offer" || bound.type === "file_chunk")
      && !this.authorizeRelayedRequest(bound, ctx)
    ) {
      return;
    }

    if (bound.type === "rpc_response") {
      const resp = bound as RpcResponseMsg;
      const pending = this.pendingRpcRequests.get(resp.id);
      if (!pending) return;
      if (!this.originMatchesPending(pending.expectedPrincipalId, resp.originPrincipalId, "rpc_response")) return;
      clearTimeout(pending.timeout);
      this.pendingRpcRequests.delete(resp.id);
      pending.resolve(resp);
      return;
    }

    if (bound.type === "file_ack") {
      const ack = bound as FileAckMsg;
      const pending = this.pendingFileAcks.get(ack.transferId);
      if (!pending) return;
      if (!this.originMatchesPending(pending.expectedPrincipalId, ack.originPrincipalId, "file_ack")) return;
      clearTimeout(pending.timeout);
      this.pendingFileAcks.delete(ack.transferId);
      pending.resolve(ack);
      return;
    }

    if (bound.type === "compact_response") {
      const cResp = bound as CompactResponseMsg;
      const pending = this.pendingCompactRequests.get(cResp.id);
      if (!pending) return;
      if (!this.originMatchesPending(pending.expectedPrincipalId, cResp.originPrincipalId, "compact_response")) return;
      clearTimeout(pending.timeout);
      this.pendingCompactRequests.delete(cResp.id);
      pending.resolve(cResp);
      return;
    }

    if (bound.type === "status_update") {
      const update = bound as StatusUpdateMsg;
      // Membership is the hub's attestation, and only the hub's. A relayed status_update
      // carries its author's principal (the hub stamps it in bindMessageOrigin), so a peer with
      // nothing but `observe` could otherwise rewrite this agent's roster — and the roster is
      // what resolveExpectedResponder trusts to decide who may answer an RPC.
      const hubPrincipalId = this.clientContext?.principalId;
      if (hubPrincipalId && update.originPrincipalId === hubPrincipalId) {
        this.absorbRoster(update.status?.terminals);
      } else if (update.status?.terminals) {
        appendAuditLog({
          type: "roster_update_rejected",
          timestamp: Date.now(),
          roomId: this.roomId,
          expectedPrincipalId: hubPrincipalId ?? null,
          actualPrincipalId: update.originPrincipalId ?? null,
        });
      }
      // A peer's own status is still peer status: it is reported, never treated as membership.
      if (update.from) {
        this.onPeerStatusUpdate?.(update.from, update.status, update.context);
      }
      return;
    }

    if (bound.type === "file_offer") {
      const offer = bound as FileOfferMsg;
      const res = this.transferReceiver.handleOffer(offer, this.currentSessionId);
      if (!res.ok) {
        this.sendToHub({
          type: "file_ack",
          version: PROTOCOL_VERSION,
          id: `ack-${offer.transferId}`,
          transferId: offer.transferId,
          from: this.terminalName,
          to: offer.from || "hub",
          originPrincipalId: this.identity.principalId,
          ok: false,
          error: res.error,
          ts: Date.now(),
        } as FileAckMsg);
      }
      return;
    }

    if (bound.type === "file_chunk") {
      const chunk = bound as FileChunkMsg;
      const res = this.transferReceiver.handleChunk(chunk);
      if (res.complete || !res.ok) {
        this.sendToHub({
          type: "file_ack",
          version: PROTOCOL_VERSION,
          id: `ack-${chunk.transferId}`,
          transferId: chunk.transferId,
          from: this.terminalName,
          to: chunk.from || "hub",
          originPrincipalId: this.identity.principalId,
          ok: res.ok,
          error: res.error,
          ...(res.ok && res.sha256 ? { sha256: res.sha256, sizeBytes: res.sizeBytes } : {}),
          ts: Date.now(),
        } as FileAckMsg);

        // A client that received a file must be able to say so. Until now only the hub's receive
        // path audited this, so a file landing on a client terminal left no receipt on that
        // machine: `/link shared` there showed nothing, and the quarantine directory was the only
        // evidence that anything arrived at all. The claim is "a file transfer shows up on both
        // surfaces", so both surfaces record it.
        if (res.ok) {
          appendAuditLog({
            type: "file_transfer_received",
            timestamp: Date.now(),
            transferId: chunk.transferId,
            from: chunk.from,
            finalPath: res.finalPath,
          });
        }
      }
      return;
    }

    if (bound.type === "rpc_request") {
      await this.handleLocalRpcRequest(bound as RpcRequestMsg, this.clientWs, ctx);
      return;
    }

    if (bound.type === "compact_request") {
      let ok = true;
      let reason: string | undefined;
      if (this.onCompactRequest) {
        try {
          const cRes = await this.onCompactRequest(bound as CompactRequestMsg);
          ok = cRes.ok;
          reason = cRes.reason;
        } catch (err: unknown) {
          ok = false;
          reason = err instanceof Error ? err.message : String(err);
        }
      }
      this.sendToHub({
        type: "compact_response",
        version: PROTOCOL_VERSION,
        id: bound.id,
        from: this.terminalName,
        to: bound.from,
        originPrincipalId: this.identity.principalId,
        ok,
        reason,
        ts: Date.now(),
      } as CompactResponseMsg);
      return;
    }

    // Chat stays gated on the hub's `message` capability alone, by design: a room is a
    // conversation the operator joined, and everyone in it speaks through the hub. Requests
    // that act on this machine are authorized per origin above.
    if (bound.type === "chat" || bound.type === "direct_message") {
      // A receipt answers the one send whose id it names, and only the verified hub may author
      // it: another peer that saw the broadcast's id must not be able to forge one. Anything
      // else — including a late receipt whose wait already ended — is an ordinary message.
      if (
        bound.type === "direct_message"
        && typeof bound.inReplyTo === "string"
        && bound.originPrincipalId === ctx.principalId
        && this.pendingReceipts.has(bound.inReplyTo)
      ) {
        const pending = this.pendingReceipts.get(bound.inReplyTo)!;
        this.pendingReceipts.delete(bound.inReplyTo);
        clearTimeout(pending.timeout);
        this.noteOutboxReceipt(bound.inReplyTo, bound.text);
        if (bound.text === RECEIPT_DELIVERED) {
          this.hubConfirmsReceipts = true;
          pending.resolve({ delivered: true, confirmed: true, id: bound.inReplyTo });
          return;
        }
        pending.resolve({ delivered: false, reason: bound.text, id: bound.inReplyTo });
        return;
      }
      // A positive receipt for a send nobody waits on any more (its window passed, or it came
      // through a path that never waited): consumed, never shown as a message.
      if (
        bound.type === "direct_message" && bound.text === RECEIPT_DELIVERED
        && typeof bound.inReplyTo === "string" && ctx === this.clientContext
      ) {
        this.noteOutboxReceipt(bound.inReplyTo, bound.text);
        this.hubConfirmsReceipts = true;
        return;
      }
      // A refusal that arrived after the sender's wait ended (a hold that expired later, or a
      // slow hub). It updates the sender's own record and is still shown as an ordinary message.
      if (
        bound.type === "direct_message" && typeof bound.inReplyTo === "string"
        && ctx === this.clientContext
      ) {
        this.noteOutboxReceipt(bound.inReplyTo, bound.text);
      }
      this.onMessage?.(bound);
      return;
    }
  }

  /**
   * The relayed-origin check for the requests that act on this machine without being RPCs:
   * `compact_request` (`compact`) and `file_offer` / `file_chunk` (`fileInbox`). Same
   * resolution as `handleLocalRpcRequest` — a placeable origin, this machine's own record of it,
   * no record means nothing. A refusal is answered in the request's own protocol shape and
   * audited against the origin, not against the hub that carried it.
   */
  private authorizeRelayedRequest(msg: ApplicationMessage, ctx: ConnectionContext): boolean {
    // A sender this machine's owner named in `fileSenders` is authorized by that explicit grant:
    // the hub attests the origin (the same binding every relayed request relies on), and the owner
    // here said yes to that principal for files. `message` never implies it.
    if ((msg.type === "file_offer" || msg.type === "file_chunk") && this.fileSenderAllowed(msg.originPrincipalId)) return true;
    const caller = this.resolveRelayedCaller(msg);
    const permCheck = isActionPermitted(caller.permissions, msg);
    if (caller.placeable && permCheck.permitted) return true;

    const reason = caller.placeable
      ? (permCheck.reason || "Access denied")
      : "Relayed request refused: unplaceable origin principal";
    appendAuditLog({
      type: "authorization_denied",
      timestamp: Date.now(),
      roomId: this.roomId,
      principalId: msg.originPrincipalId ?? null,
      peer: msg.from ?? null,
      action: msg.type,
      required: permCheck.required,
      reason,
    });
    if (this.clientWs) this.sendDenial(this.clientWs, ctx, msg, reason);
    return false;
  }

  /**
   * A correlated response only satisfies a pending request when it comes from the principal we
   * sent that request to. A response that omits its origin is unverifiable, so it is refused
   * rather than trusted by default.
   *
   * A missing *expectation* fails closed too. "We could not resolve who may answer" is the case
   * where this check matters most, not a licence to accept the frame from anyone: with an open
   * default, a caller that failed to resolve its target would have its `link_exec` answered by a
   * fabricated `rpc_response` from a compromised or buggy hub, with nothing to compare it
   * against and no way to tell the difference.
   */
  private originMatchesPending(
    expectedPrincipalId: string | undefined,
    actualPrincipalId: string | undefined,
    kind: string,
  ): boolean {
    if (!expectedPrincipalId) {
      appendAuditLog({
        type: `${kind}_unresolvable_responder`,
        timestamp: Date.now(),
        roomId: this.roomId,
        actualPrincipalId: actualPrincipalId ?? null,
        reason: "Pending request has no expected principal; refusing to resolve it from any origin",
      });
      return false;
    }
    if (actualPrincipalId === expectedPrincipalId) return true;
    appendAuditLog({
      type: `${kind}_origin_mismatch`,
      timestamp: Date.now(),
      expectedPrincipalId,
      actualPrincipalId: actualPrincipalId ?? null,
    });
    return false;
  }

  /**
   * Replace the roster with the hub's authoritative membership view. Entries are shape-checked
   * and capped: this list feeds routing and `resolveExpectedResponder`.
   */
  private absorbRoster(terminals: TerminalDescriptor[] | undefined): void {
    if (!Array.isArray(terminals)) return;
    // The hub's own row is the one it marks `isSelf` in its attestation. Kept before the flag is
    // cleared below. `--link-wake` exempts the hub's device (its principal), never a name.
    const hubRow = terminals.find((t) => !!t && t.isSelf === true && typeof t.name === "string");
    this.hubOwnName = hubRow ? hubRow.name : null;
    this.hubOwnPrincipal = hubRow && typeof hubRow.principalId === "string" && hubRow.principalId.length > 0 ? hubRow.principalId : null;
    // The hub routes this terminal by the name IT holds for it, which can differ from the one
    // this node asked for: a name taken in the room gets an `@<6 hex>` suffix, and a device
    // paired by invite keeps the name stored when it joined. Record it and say so once, so a
    // `--name` the hub did not honour is never a silent difference.
    const own = terminals.find(
      (t) => !!t && typeof t.agentInstanceId === "string" && t.agentInstanceId === this.agentInstanceId
        && typeof t.name === "string" && t.name.length > 0 && t.name.length <= 128,
    );
    if (own) this.noteHubAssignedName(own.name);
    this.hubRoster = terminals
      .filter(
        (t): t is TerminalDescriptor =>
          !!t &&
          typeof t.principalId === "string" &&
          typeof t.agentInstanceId === "string" &&
          typeof t.name === "string" &&
          t.agentInstanceId !== this.agentInstanceId,
      )
      // `isSelf` is meaningful only in the descriptor a node builds for itself. Over the wire
      // it is a claim about the sender, and preserving it makes a client's roster report two
      // "self" entries — a consumer that identifies itself by that flag then sees no reachable
      // peers at all and refuses perfectly good sends. Entries carrying our own
      // agentInstanceId are already filtered out, so this only clears the sender's claim.
      .map((t) => ({ ...t, isSelf: false }))
      .slice(0, MAX_ROSTER_ENTRIES);
    this.onTerminalsChanged?.(this.getConnectedTerminalsList().map((t) => t.name));
  }

  private noteHubAssignedName(name: string): void {
    const clean = sanitizeDisplayName(name) || "";
    if (!clean || clean === this.hubAssignedName) return;
    this.hubAssignedName = clean;
    if (clean !== this.terminalName) {
      this.onNotification?.(
        `The hub routes this terminal as "${clean}", not "${sanitizeDisplayName(this.terminalName) || this.terminalName}": `
        + "a name already taken in the room gets a suffix, and a device paired by invite keeps the name "
        + "stored when it joined (agentlinx join --name sets it).",
        "warning",
      );
    }
  }

  /**
   * Client only: the name the hub lists this terminal under, once it has listed it (null before
   * that). Peers address this terminal by this name, whatever `terminalName` asked for.
   */
  public getHubAssignedName(): string | null {
    return this.role === "client" ? this.hubAssignedName : null;
  }

  /** Client only: the hub's name for this terminal when it differs from the one asked for. */
  public getRoutedName(): string | null {
    const assigned = this.getHubAssignedName();
    return assigned && assigned !== this.terminalName ? assigned : null;
  }

  /** Capabilities for the hub come from this machine's own record, never from the wire. */
  private applyStoredHubPermissions(): void {
    const ctx = this.clientContext;
    if (!ctx?.principalId) return;
    if (ctx.principalId === this.identity.principalId) {
      // A hub run by a sibling terminal of this same device. See handleHubClientHello.
      ctx.permissions = { ...FULL_PERMISSIONS };
      return;
    }
    const stored = getPairedDevice(ctx.principalId, this.customOmpDir);
    ctx.permissions = stored?.permissions ? { ...stored.permissions } : { ...NO_PERMISSIONS };
  }

  /**
   * Who a frame relayed to this client really comes from, and what THIS machine lets that origin
   * do. The hub stamped the sender into `originPrincipalId` in `bindMessageOrigin()` after
   * authenticating it; the capabilities come from this machine's own paired record of that
   * principal, and no record means none — never the hub's. `placeable` is false for an origin
   * that is neither the hub nor in the hub-published roster; callers refuse those outright.
   *
   * One exception, the relayed twin of `applyStoredHubPermissions`: when the hub is a sibling
   * terminal of this device, a frame from this device's own principal — the hub itself, or
   * another sibling behind it — runs with full capabilities. There is never a paired record for
   * self, so without this every sibling request was refused. Through a FOREIGN hub the same
   * claim is only that hub's word, and honouring it would let any hub say "your sibling is
   * asking" and read this machine with capabilities nobody granted it.
   */
  private resolveRelayedCaller(msg: ApplicationMessage): {
    device: PairedDevice | undefined;
    permissions: DevicePermissions;
    placeable: boolean;
  } {
    const principalId = msg.originPrincipalId;
    const hubPrincipalId = this.clientContext?.principalId;
    const placeable = !!principalId && (
      principalId === hubPrincipalId
      || this.hubRoster.some((t) => t.principalId === principalId)
    );
    const device = principalId ? getPairedDevice(principalId, this.customOmpDir) : undefined;
    const ownDeviceThroughOwnHub = !!principalId
      && principalId === this.identity.principalId
      && hubPrincipalId === this.identity.principalId;
    const permissions = ownDeviceThroughOwnHub
      ? { ...FULL_PERMISSIONS }
      : (device?.permissions ?? NO_PERMISSIONS);
    return { device, permissions, placeable };
  }

  private persistPairedHubIdentity(): void {
    try {
      const peerCert = this.capturedServerCert || extractPeerCertificate(extractTlsSocket(this.clientWs));
      if (!peerCert) return;
      // Never record this device as a peer of itself: a sibling terminal's hub presents our
      // own certificate, and there is nothing to pin that we do not already hold.
      if (peerCert.principalId === this.identity.principalId) {
        if (this.clientContext) this.clientContext.principalId = peerCert.principalId;
        return;
      }
      const canonicalFp = normalizeFingerprint(peerCert.fingerprint);
      const existing = getPairedDevice(peerCert.principalId, this.customOmpDir);
      const pairedHub: PairedDevice = {
        // Derived from the certificate we verified. A wire-supplied principal id is a claim.
        principalId: peerCert.principalId,
        fingerprint: canonicalFp,
        certPem: peerCert.certPem,
        deviceName: existing?.deviceName || "hub",
        // A hub is a peer like any other: it gets the default capability set, not everything.
        permissions: existing?.permissions || DEFAULT_PERMISSIONS,
        pairedAt: existing?.pairedAt || Date.now(),
        lastSeen: Date.now(),
        lastAddress: this.clientWs?.url,
      };
      savePairedDevice(pairedHub, this.customOmpDir);
      if (this.clientContext) {
        this.clientContext.principalId = pairedHub.principalId;
      }
    } catch {}
  }

  // ── Operations & Helper Methods ───────────────────────────────────────────

  /**
   * Build the outbound chat/direct_message frame, refusing an oversized payload. The audit and
   * the refusal live here so `sendMessage` and `sendMessageWithReceipt` share them; the frame's
   * `id` stays visible to the caller of `buildMessageFrame` because the receipt wait keys on it.
   */
  private buildMessageFrame(to: string, text: string): ApplicationMessage | null {
    // Refuse an oversized payload here rather than writing it to the socket to be truncated on
    // the way through, or dropped by the peer's frame cap while this side reports success.
    if (typeof text !== "string" || text.length > MAX_PEER_MESSAGE_LENGTH) {
      appendAuditLog({
        type: "message_too_long",
        timestamp: Date.now(),
        roomId: this.roomId,
        to,
        length: typeof text === "string" ? text.length : 0,
        limit: MAX_PEER_MESSAGE_LENGTH,
      });
      return null;
    }
    const isBroadcast = to === "*";
    // Resolve the name to a principal here, so the frame carries the identity the caller meant
    // rather than a label another peer could be holding.
    const resolved = isBroadcast ? undefined : this.resolveExpectedResponder(to);
    const msg: ApplicationMessage = {
      type: isBroadcast ? "chat" : "direct_message",
      version: PROTOCOL_VERSION,
      id: crypto.randomUUID(),
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      to,
      toPrincipalId: resolved,
      text,
      ts: Date.now(),
    };
    return msg;
  }

  /**
   * A hub's own send: count the owner word, route, journal the outcome. The two public send
   * methods used to duplicate this loop; the counters and the journal must see every
   * hub-originated chat/direct message exactly once.
   */
  private deliverFromHub(msg: ApplicationMessage): { delivered: boolean; reason?: string } {
    const to = msg.to || this.terminalName;
    if (!this.countThreadMessage(this.terminalName, to, true)) {
      // The owner's own word is refused too: the cap is a cap, and the receipt tells them why.
      // Journaled exactly like an inbound refusal, so the transcript shows the message even
      // though no thread could be created for it.
      const reason = "thread map is full and every thread is held or freshly stopped";
      this.journalThreadMessage(msg, "not-delivered", reason);
      appendAuditLog({
        type: "thread_map_full",
        timestamp: Date.now(),
        roomId: this.roomId,
        pair: [this.terminalName, to],
        principalId: this.identity.principalId,
        peer: this.terminalName,
        to,
      });
      return { delivered: false, reason };
    }
    if (to === "*") {
      this.broadcastToOthers(null, msg);
      this.journalThreadMessage(msg, "delivered");
      return { delivered: true };
    }
    for (const [s, c] of this.hubConnections) {
      if (c.phase === "authenticated" && (c.displayName === to || c.principalId === to)) {
        msg.toPrincipalId = c.principalId;
        this.sendApplicationFrame(s, c, msg);
        this.journalThreadMessage(msg, "delivered");
        return { delivered: true };
      }
    }
    this.journalThreadMessage(msg, "not-delivered", `${to} is not here`);
    return { delivered: false, reason: `${to} is not here` };
  }

  public sendMessage(to: string, text: string): boolean {
    const msg = this.buildMessageFrame(to, text);
    if (!msg) return false;

    if (this.role === "hub") {
      return this.deliverFromHub(msg).delivered;
    } else if (this.role === "client" && this.clientWs && this.clientContext) {
      this.sendApplicationFrame(this.clientWs, this.clientContext, msg);
      return true;
    }
    return false;
  }

  /**
   * Send, then wait for the outcome: a hub answers from its live connections and never waits;
   * a client waits `messageReceiptMs` for the hub's receipt, resolving `delivered: true` when
   * none comes (the hub took the frame — not proof anyone read it). If the client's own record
   * of the hub denies `message`, the gate drops the receipt and the wait still ends true.
   */
  /** The long-standing outcome: delivered, and why not. Callers that want the id use `sendMessageDetailed`. */
  public async sendMessageWithReceipt(to: string, text: string): Promise<{ delivered: boolean; reason?: string }> {
    const o = await this.sendMessageDetailed(to, text);
    return o.reason === undefined ? { delivered: o.delivered } : { delivered: o.delivered, reason: o.reason };
  }

  /** As `sendMessageWithReceipt`, plus the message id and whether the hub confirmed it. */
  public async sendMessageDetailed(to: string, text: string): Promise<SendOutcome> {
    const msg = this.buildMessageFrame(to, text);
    if (!msg) return { delivered: false, reason: "not delivered: message too long" };

    if (this.role === "hub") {
      const outcome = this.deliverFromHub(msg);
      if (outcome.delivered) return { delivered: true, id: msg.id };
      return { delivered: false, reason: `not delivered: ${outcome.reason ?? `${to} is not here`}`, id: msg.id };
    }

    const ws = this.clientWs, ctx = this.clientContext;   // narrowed once: the callback below cannot re-narrow fields
    if (this.role === "client" && ws && ctx) {
      // The sender's own record opens here: until the hub answers, that is all it can know.
      recordOutboxSend(this.senderStateDir(), msg.id, to);
      return await new Promise<SendOutcome>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingReceipts.delete(msg.id);
          resolve(this.hubConfirmsReceipts ? { delivered: true, confirmed: false, id: msg.id } : { delivered: true, id: msg.id });
        }, this.timings.messageReceiptMs);
        this.pendingReceipts.set(msg.id, { resolve, timeout: timer });
        this.sendApplicationFrame(ws, ctx, msg);
      });
    }
    return { delivered: false, reason: "not delivered: not connected" };
  }

  public async executeRemoteRpc(
    to: string,
    action: string,
    params: any = {},
  ): Promise<RpcResponseMsg> {
    const id = crypto.randomUUID();
    // Order matters. A node with no usable peer must report that it is not connected rather than
    // blame the roster for a target it can no longer resolve at all — the operator's next action
    // differs completely.
    if (!this.canSendApplicationTraffic()) {
      throw new Error("Node not connected");
    }
    const expectedPrincipalId = this.resolveExpectedResponder(to);
    // Do not arm a pending entry we cannot correlate. Sending a request whose responder is
    // unknown means the response can only be accepted on trust (see originMatchesPending), and
    // the caller then waits its full timeout for an answer that could never be verified.
    if (!expectedPrincipalId) {
      throw new Error(
        `Cannot send "${action}" to "${to}": that target does not resolve to a known principal, `
        + `so its response could not be authenticated. Check the peer name with link_list.`,
      );
    }

    const msg: RpcRequestMsg = {
      type: "rpc_request",
      version: PROTOCOL_VERSION,
      id,
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      // The agent half of the origin. A relay overwrites both halves from its own authenticated
      // context (`bindMessageOrigin`), but a frame this node sends as a hub reaches its client
      // unrelayed, and the client keys exec grants on (principal, agent instance): without this
      // a grant issued to the hub's agent could never match, because the lookup key was
      // `hubPrincipal::`.
      originAgentId: this.agentInstanceId,
      to,
      toPrincipalId: expectedPrincipalId,
      action,
      params,
      ts: Date.now(),
    };

    return new Promise((resolve, reject) => {
      const rpcTimeoutMs = this.timings.rpcTimeoutMs;
      const timeout = setTimeout(() => {
        this.pendingRpcRequests.delete(id);
        reject(new Error(`RPC request to "${to}" timed out after ${Math.round(rpcTimeoutMs / 1000)}s`));
      }, rpcTimeoutMs);

      this.pendingRpcRequests.set(id, { expectedPrincipalId, resolve, reject, timeout });

      if (this.role === "hub") {
        let sent = false;
        for (const [s, c] of this.hubConnections) {
          if (c.phase === "authenticated" && (c.displayName === to || c.principalId === to)) {
            this.sendApplicationFrame(s, c, msg);
            sent = true;
            break;
          }
        }
        if (!sent) {
          clearTimeout(timeout);
          this.pendingRpcRequests.delete(id);
          reject(new Error(`Peer "${to}" not found`));
        }
      } else if (this.role === "client" && this.clientWs && this.clientContext) {
        this.sendApplicationFrame(this.clientWs, this.clientContext, msg);
      } else {
        clearTimeout(timeout);
        this.pendingRpcRequests.delete(id);
        reject(new Error("Node not connected"));
      }
    });
  }

  /**
   * Which principal is allowed to answer a request addressed to `to`. A hub reads it from the
   * live connection; a client reads it from the hub-published roster. Without this a correlated
   * response carrying no origin at all would satisfy any pending request.
   */
  private resolveExpectedResponder(to: string): string | undefined {
    // A principal id is `<keytype>-sha256:<32 octets of colon hex>`. `identity.ts` accepts
    // ed25519 AND ec, and `generateDeviceCertificate()` falls back to ec when ed25519 key
    // generation fails (older builds did so wherever openssl could not make an ed25519 key, e.g.
    // macOS's LibreSSL), so `ec-sha256:…` is ordinary in the field. A shortcut keyed on
    // one key type means a caller addressing a peer by the full principal that `link_status`
    // prints falls through to a roster lookup, resolves to nothing, and lands in the fail-open
    // branch — principal-addressed routing broken for half the identity population.
    const asPrincipal = canonicalPrincipalId(to);
    if (asPrincipal) return asPrincipal;
    if (this.role === "hub") {
      for (const [, c] of this.hubConnections) {
        if (c.phase === "authenticated" && (c.displayName === to || c.principalId === to)) {
          return c.principalId;
        }
      }
      return undefined;
    }
    return this.hubRoster.find((t) => t.name === to || t.principalId === to)?.principalId;
  }

  /**
   * Whether this node has a peer to carry application traffic at all. Checked before target
   * resolution so a disconnected node says "not connected" instead of blaming the roster.
   */
  private canSendApplicationTraffic(): boolean {
    return this.role === "hub" || (this.role === "client" && !!this.clientWs && !!this.clientContext);
  }

  public async requestCompact(
    to: string,
    instructions?: string,
  ): Promise<CompactResponseMsg> {
    const id = crypto.randomUUID();
    if (!this.canSendApplicationTraffic()) {
      throw new Error("Node not connected");
    }
    const expectedPrincipalId = this.resolveExpectedResponder(to);
    if (!expectedPrincipalId) {
      throw new Error(
        `Cannot request compaction from "${to}": that target does not resolve to a known principal, `
        + `so its response could not be authenticated. Check the peer name with link_list.`,
      );
    }

    const msg: CompactRequestMsg = {
      type: "compact_request",
      version: PROTOCOL_VERSION,
      id,
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      // See executeRemoteRpc: the full origin, not half of it.
      originAgentId: this.agentInstanceId,
      to,
      toPrincipalId: expectedPrincipalId,
      instructions,
      ts: Date.now(),
    };

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingCompactRequests.delete(id);
        reject(new Error(
          `Compact request to "${to}" timed out after ${Math.round(this.timings.compactTimeoutMs / 1000)}s`,
        ));
      }, this.timings.compactTimeoutMs);

      this.pendingCompactRequests.set(id, { expectedPrincipalId, resolve, reject, timeout });

      if (this.role === "hub") {
        let sent = false;
        for (const [s, c] of this.hubConnections) {
          if (c.phase === "authenticated" && (c.displayName === to || c.principalId === to)) {
            this.sendApplicationFrame(s, c, msg);
            sent = true;
            break;
          }
        }
        if (!sent) {
          clearTimeout(timeout);
          this.pendingCompactRequests.delete(id);
          reject(new Error(`Peer "${to}" not online`));
        }
      } else if (this.role === "client" && this.clientWs && this.clientContext) {
        this.sendApplicationFrame(this.clientWs, this.clientContext, msg);
      } else {
        clearTimeout(timeout);
        this.pendingCompactRequests.delete(id);
        reject(new Error("Node not connected"));
      }
    });
  }

  public async sendFile(to: string, filePath: string): Promise<FileSendResult> {
    // The state root is deliberately NOT an allowed outbound source. It holds
    // `paired-devices.json` (every device's principal, SPKI, X.509 certificate, permission set
    // and last address), `audit.log` (every grant, exec command and denial) and `link.json`
    // (room records with hub fingerprints and endpoints) — and none of those names match
    // `SENSITIVE_PATTERNS`, which is extension- and well-known-file based. Passing the state
    // root through `additionalAllowedRoots` made `link_send_file ~/.omp/audit.log` a successful
    // transfer of the security receipt, and `paired-devices.json` a transfer of the whole trust
    // graph, from a surface a prompt injection can drive (any agent turn, and MCP).
    // Workspace confinement is the control here; widening it to the secrets directory removes it
    // at exactly the wrong place.
    //
    // Both sides are canonicalised with `realpathSync.native` and compared by
    // `isPathWithinDenyRoot`: on macOS and Windows `~/.OMP/paired-devices.json` is the same file
    // as `~/.omp/paired-devices.json`, and the JS `realpathSync` keeps the caller's spelling, so a
    // case-sensitive compare let a differently-cased request past this deny.
    //
    // The deny runs inside `validateOutboundFile`, on the path it resolves and returns, and that
    // returned path is the only one streamed. It used to run here on `path.resolve` of the raw
    // request, which on POSIX keeps `\` as a filename character while `validateOutboundFile`
    // reads it as a separator: `.omp\paired-devices.json` was checked as one name and sent as
    // the trust graph. A literal path, a symlink planted in the workspace, a differently-cased
    // or a backslash spelling all reach the same check.
    const stateRoots: string[] = [];
    for (const root of [this.customOmpDir, safeGetOmpDir()]) {
      if (!root) continue;
      try { stateRoots.push(fs.realpathSync.native(root)); } catch { stateRoots.push(path.resolve(root)); }
    }

    const outboundCheck = validateOutboundFile(
      this.workspaceRoot,
      filePath,
      [],
      stateRoots,
    );
    if (outboundCheck.deniedRoot !== undefined) {
      const root = outboundCheck.deniedRoot;
      appendAuditLog({
        type: "outbound_state_dir_refused",
        timestamp: Date.now(),
        roomId: this.roomId,
        to,
        stateRoot: root,
        requested: filePath,
      });
      return {
        ok: false,
        error: `Outbound transfer from the omp-link state directory (${root}) is forbidden: it holds paired-device records, the audit log and room configuration.`,
      };
    }
    if (!outboundCheck.allowed || !outboundCheck.canonicalPath) {
      return { ok: false, error: outboundCheck.reason };
    }
    const realFilePath = outboundCheck.canonicalPath;

    const hashInfo = await computeFileHashStreaming(realFilePath);
    const transferId = crypto.randomUUID();
    const filename = path.basename(realFilePath);

    let targetPrincipalId: string | undefined;
    let targetSocket: any = null;
    let targetCtx: ConnectionContext | null = null;

    if (this.role === "hub") {
      for (const [s, c] of this.hubConnections) {
        if (c.phase === "authenticated" && (c.displayName === to || c.principalId === to)) {
          targetSocket = s;
          targetCtx = c;
          targetPrincipalId = c.principalId;
          break;
        }
      }
      if (!targetSocket || !targetCtx) return { ok: false, error: `Peer "${to}" not online` };
    } else if (this.role === "client" && this.clientWs && this.clientContext) {
      targetSocket = this.clientWs;
      targetCtx = this.clientContext;
      // The client's only peer is the hub, so the responder has to come from the roster. Without
      // this the ack pending entry is armed with no expectation and, now that an unknown
      // responder fails closed, a transfer that would otherwise complete could never be acked —
      // and a transfer whose ack could be produced by anyone should not be acked either.
      targetPrincipalId = this.resolveExpectedResponder(to);
      if (!targetPrincipalId) {
        return {
          ok: false,
          error: `"${to}" does not resolve to a known principal, so its transfer ack could not be `
            + `authenticated. Check the peer name with link_list.`,
        };
      }
    } else {
      return { ok: false, error: "Not connected" };
    }

    const offer: FileOfferMsg = {
      type: "file_offer",
      version: PROTOCOL_VERSION,
      id: crypto.randomUUID(),
      transferId,
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      // See executeRemoteRpc: the full origin, not half of it.
      originAgentId: this.agentInstanceId,
      to,
      toPrincipalId: targetPrincipalId,
      filename,
      sizeBytes: hashInfo.sizeBytes,
      totalChunks: hashInfo.totalChunks,
      sha256: hashInfo.sha256,
      ts: Date.now(),
    };

    // No timer yet: it starts after the last chunk (below). Armed here, `fileAckTimeoutMs`
    // capped the whole stream, so a large file on a slow link timed out mid-stream and, once
    // the stream stopped on the lost entry, never arrived at all.
    const ackPromise = new Promise<FileAckMsg>((resolve, reject) => {
      this.pendingFileAcks.set(transferId, {
        expectedPrincipalId: targetPrincipalId,
        targetAgentInstanceId: this.role === "hub" ? targetCtx?.agentInstanceId : undefined,
        resolve,
        reject,
      });
    });
    // This promise is awaited only after every chunk has been streamed, but it can be rejected
    // long before that — a peer disconnecting mid-stream fails it at once. A rejection with no
    // handler attached yet is reported as unhandled, and Node turns that into a fatal
    // uncaught exception. The real outcome is still awaited below; this only claims it early.
    ackPromise.catch(() => {});
    // A receiver answers before the last chunk only to refuse: an offer it will not take, or a
    // chunk it could not use. Every chunk sent after that is refused again, and audited again on
    // the receiver, so the stream stops once the ack has settled, and that outcome, not the
    // stream stopping, is what the caller gets. Mid-stream the ack settles only on the
    // receiver's answer or on the loss of the target's own link (`rejectPendingRequests`); no
    // timer runs and a sibling's disconnect does not touch it.
    const settled: { ack?: FileAckMsg; error?: string } = {};
    ackPromise.then(
      (ack) => { settled.ack = ack; },
      (err: unknown) => { settled.error = err instanceof Error ? err.message : String(err); },
    );

    this.sendApplicationFrame(targetSocket, targetCtx, offer);

    const sendChunkFn = (chunk: FileChunkMsg) => {
      if (settled.ack || settled.error !== undefined) return false;
      chunk.originPrincipalId = this.identity.principalId;
      chunk.originAgentId = this.agentInstanceId;
      chunk.toPrincipalId = targetPrincipalId;
      if (this.role === "hub") {
        if (targetSocket && targetCtx && targetCtx.phase === "authenticated") {
          this.sendApplicationFrame(targetSocket, targetCtx, chunk);
          return true;
        }
        return false;
      } else if (this.role === "client" && this.clientWs && this.clientContext) {
        this.sendApplicationFrame(this.clientWs, this.clientContext, chunk);
        return true;
      }
      return false;
    };

    try {
      await streamFileChunks(
        realFilePath,
        transferId,
        this.terminalName,
        to,
        hashInfo.totalChunks,
        hashInfo.sizeBytes,
        sendChunkFn,
        // Report no backpressure once the socket is gone: a dead socket's buffer never drains,
        // and the sender's poll loop has no other exit.
        () => (targetSocket?.readyState === WebSocket.OPEN ? targetSocket.bufferedAmount || 0 : 0),
      );
    } catch (err: unknown) {
      // Nothing will consume the ack once the stream itself failed: drop the pending entry so
      // nothing later settles it for a caller that already has an answer.
      const pending = this.pendingFileAcks.get(transferId);
      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingFileAcks.delete(transferId);
      }
      if (settled.ack) return this.fileResult(settled.ack, hashInfo);
      return { ok: false, error: settled.error ?? (err instanceof Error ? err.message : String(err)) };
    }

    // Every chunk is out: now the receiver has `fileAckTimeoutMs` to verify and answer.
    const awaiting = this.pendingFileAcks.get(transferId);
    if (awaiting) {
      awaiting.timeout = setTimeout(() => {
        this.pendingFileAcks.delete(transferId);
        awaiting.reject(new Error(
          `Transfer ack timeout for "${transferId}" (${Math.round(this.timings.fileAckTimeoutMs / 1000)}s)`,
        ));
      }, this.timings.fileAckTimeoutMs);
    }
    const finalAck = await ackPromise;
    return this.fileResult(finalAck, hashInfo);
  }

  /**
   * The sender's verdict on a transfer. A receiver that read the file back from its own disk
   * returns that hash; it must equal what was sent. A pre-3.5.2 receiver returns none: the send is
   * still reported, but `readBack` is false, so nobody mistakes it for a verified delivery.
   */
  private fileResult(ack: FileAckMsg, sent: { sha256: string; sizeBytes: number }): FileSendResult {
    return fileSendResult(ack, sent);
  }

  public async sendBounded(
    socket: any,
    msg: WireMessage,
    highWaterMark = 512 * 1024,
  ): Promise<void> {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error("Socket is not open");
    }
    while ((socket.bufferedAmount || 0) > highWaterMark) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (socket.readyState !== WebSocket.OPEN) {
        throw new Error("Socket closed during sendBounded");
      }
    }
    const data = JSON.stringify(msg);
    return new Promise<void>((resolve, reject) => {
      socket.send(data, (err: any) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  public sendHandshakeFrame(socket: any, ctx: ConnectionContext, msg: WireMessage): void {
    if (ctx.phase === "authenticated") {
      throw new Error(`Handshake frame "${msg.type}" strictly forbidden after connection is authenticated`);
    }
    this.sendToSocket(socket, msg);
  }

  public sendApplicationFrame(socket: any, ctx: ConnectionContext, msg: WireMessage): void {
    if (ctx.phase !== "authenticated") {
      throw new Error(`Application frame "${msg.type}" strictly forbidden before connection is authenticated`);
    }
    this.sendToSocket(socket, msg);
  }

  /**
   * Answer a peer that may already be gone. `sendApplicationFrame` throws in the wrong phase on
   * purpose, and that catches programmer errors — but a peer disconnecting while we are still
   * computing its answer is not one. By the time an awaited handler resolves, its context can be
   * closing and its socket dead; throwing from that continuation takes the host process down, so
   * a late answer is dropped instead.
   */
  private trySendApplicationFrame(
    socket: WebSocket | null | undefined,
    ctx: ConnectionContext | null,
    msg: WireMessage,
  ): boolean {
    if (!socket || !ctx || ctx.phase !== "authenticated") return false;
    if (socket.readyState !== WebSocket.OPEN) return false;
    this.sendApplicationFrame(socket, ctx, msg);
    return true;
  }

  private sendToSocket(socket: any, msg: WireMessage): void {
    try {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(msg));
      }
    } catch {}
  }

  private sendToHub(msg: WireMessage): void {
    if (this.clientWs && this.clientContext) {
      if (this.clientContext.phase === "authenticated") {
        this.sendApplicationFrame(this.clientWs, this.clientContext, msg);
      } else {
        this.sendHandshakeFrame(this.clientWs, this.clientContext, msg);
      }
    }
  }

  private broadcastToOthers(excludeSocket: any, msg: WireMessage): void {
    for (const [socket, ctx] of this.hubConnections) {
      if (socket !== excludeSocket && ctx.phase === "authenticated") {
        this.sendApplicationFrame(socket, ctx, msg);
      }
    }
  }

  private broadcastTerminalList(): void {
    this.flushOfflineQueue();
    const list = this.getConnectedTerminalsList();
    this.broadcastToOthers(null, {
      type: "status_update",
      version: PROTOCOL_VERSION,
      // Stamped so a client can tell the hub's membership attestation from a peer's own status
      // frame relayed through the hub. Without it the two are indistinguishable on the wire.
      //
      // Must be unique per broadcast, so it is a uuid and not a timestamp: the inbound gate
      // deduplicates on `id`, and `broadcastTerminalList()` fires several times inside one
      // millisecond during churn (evict-superseded -> socket-close -> broadcast, then the
      // newcomer's client_hello -> broadcast). Two frames stamped in the same millisecond
      // collapse into one on every receiving peer, which is left holding a stale roster that
      // omits a terminal the hub already considers live — and `resolveExpectedResponder` reads
      // that roster, so the peer then refuses to address a terminal that is actually there.
      id: `terms-${crypto.randomUUID()}`,
      from: this.terminalName,
      originPrincipalId: this.identity.principalId,
      status: { terminals: list },
      ts: Date.now(),
    } as WireMessage);

    this.onTerminalsChanged?.(list.map((t) => t.name));
  }

  /**
   * The hub's display name: this terminal's own name when it hosts, else the name the hub
   * gave its own row in the last roster it attested. Null while not in a room. The hub owner's
   * `omp-link send` arrives under this name.
   */
  public get hubTerminalName(): string | null {
    if (this.role === "hub") return this.terminalName;
    if (this.role === "client") return this.hubOwnName;
    return null;
  }

  /**
   * The hub's device principal: this node's own when it hosts, else the one on the hub's own row
   * of the last roster it attested over the pinned TLS connection. Null while not in a room.
   */
  /**
   * The WebSocket close code of the last hub connection this client owned (4403: the host
   * revoked or refused this device; 4409: superseded), or null for a transport loss with no
   * close frame seen yet. Read by the extension to decide whether a lost hub is worth retrying.
   */
  public get lastHubClose(): number | null {
    return this.lastHubCloseCode;
  }

  public get hubPrincipalId(): string | null {
    if (this.role === "hub") return this.identity.principalId;
    if (this.role === "client") return this.hubOwnPrincipal;
    return null;
  }

  /**
   * Authoritative membership. On a hub this is built from live connections; on a client it is
   * whatever the hub last published, because a client has no inbound connections of its own.
   */
  /**
   * The roster a `server_hello` carries. The connection being admitted is not authenticated yet
   * when its hello is built, so the plain list leaves it out, and the client learned the name the
   * hub routes it by (`<device>.<label>`, or an `@<hex>` collision suffix) only from the next
   * frame: a status read in between reported the name it asked for, which on the host can be a
   * different agent's name. Its own row goes in here, exactly as the next roster frame lists it;
   * clients already find themselves in rosters by `agentInstanceId`.
   */
  private helloTerminals(ctx: ConnectionContext): TerminalDescriptor[] {
    const list = this.getConnectedTerminalsList();
    if (ctx.agentInstanceId && typeof ctx.displayName === "string" && ctx.displayName.length > 0
      && !list.some((t) => t.agentInstanceId === ctx.agentInstanceId)) {
      list.push({
        principalId: ctx.principalId || "unknown",
        agentInstanceId: ctx.agentInstanceId,
        name: ctx.displayName,
        workspaceLabel: ctx.workspaceLabel,
      });
    }
    return list;
  }

  public getConnectedTerminalsList(): TerminalDescriptor[] {
    const self: TerminalDescriptor = {
      principalId: this.identity.principalId,
      agentInstanceId: this.agentInstanceId,
      // A client lists itself the way the hub routes it, not the way it asked to be called.
      name: (this.role === "client" && this.hubAssignedName) || this.terminalName,
      workspaceLabel: path.basename(this.workspaceRoot),
      isSelf: true,
    };
    if (this.role === "client") {
      return [self, ...this.hubRoster];
    }

    const res: TerminalDescriptor[] = [self];
    for (const [, ctx] of this.hubConnections) {
      if (ctx.phase !== "authenticated") continue;
      // Ephemeral marks this device's own short-lived CLI poll (`agentlinx status`/`peers`),
      // which is not a peer. It needs BOTH a verified local sibling (this device's own principal,
      // the check that admits full permissions) AND the CLI poll's name: a paired device cannot
      // hide itself by choosing an `omp-link-cli-…` name, and an agent running on the hub's own
      // computer (also a local sibling) stays a peer that every agent and the CLI can see. Set
      // the field only when true so other terminals' wire descriptors do not change.
      const isCliPoll = ctx.principalId === this.identity.principalId
        && typeof ctx.displayName === "string" && ctx.displayName.startsWith("omp-link-cli-");
      res.push({
        principalId: ctx.principalId || "unknown",
        agentInstanceId: ctx.agentInstanceId || "unknown",
        name: ctx.displayName,
        workspaceLabel: ctx.workspaceLabel,
        ...(isCliPoll ? { ephemeral: true } : {}),
      });
    }
    return res;
  }

  /**
   * Rejects every in-flight correlated request. A dropped link must fail its callers now: a
   * pending RPC otherwise waits out its full rpcTimeoutMs (compactTimeoutMs for a compact, fileAckTimeoutMs for a file
   * ack) after the peer is already known to be gone.
   */
  private rejectPendingRequests(reason: string, onlyPrincipalId?: string, onlyAgentInstanceId?: string): void {
    const drop = <T extends {
      expectedPrincipalId?: string;
      targetAgentInstanceId?: string;
      timeout?: NodeJS.Timeout;
      reject: (err: Error) => void;
    }>(
      map: Map<string, T>,
    ): void => {
      for (const [key, p] of map) {
        if (onlyPrincipalId !== undefined && p.expectedPrincipalId !== onlyPrincipalId) continue;
        // An entry bound to one terminal waits on that terminal only, not on its siblings.
        if (
          onlyAgentInstanceId !== undefined
          && p.targetAgentInstanceId !== undefined
          && p.targetAgentInstanceId !== onlyAgentInstanceId
        ) continue;
        clearTimeout(p.timeout);
        map.delete(key);
        p.reject(new Error(reason));
      }
    };
    drop(this.pendingRpcRequests);
    drop(this.pendingCompactRequests);
    drop(this.pendingFileAcks);
  }

  /** Fail every receipt wait on a dead link; the hub is gone and no receipt can follow it. */
  private resolvePendingReceipts(reason: string): void {
    for (const [, pending] of this.pendingReceipts) {
      clearTimeout(pending.timeout);
      pending.resolve({ delivered: false, reason });
    }
    this.pendingReceipts.clear();
  }

  public async stop(): Promise<void> {
    // First, before anything can re-arm them: an interval that outlives stop() keeps the whole
    // agent process alive, so `/link off` or quitting a terminal would simply hang.
    this.stopHubHeartbeat();
    this.stopClientHeartbeat();
    revokeAllGrants("Link stopping");
    this.transferReceiver.abortAllTransfers();
    this.activeRpcsByPeer.clear();
    this.rejectPendingRequests("Link stopped");

    // A connect attempt still inside its handshake owns an unsettled promise and an armed 10 s
    // deadline. Settling it releases both; leaving it keeps a timer alive past stop() and hands
    // the caller a timeout it never waited for.
    this.clientConnectSettle?.(undefined, new Error("Link stopped before the hub admitted this agent"));

    for (const [_, req] of this.pendingPairRequests) {
      clearTimeout(req.timer);
    }
    this.pendingPairRequests.clear();
    for (const [, held] of this.heldMessages) {
      clearTimeout(held.timer);
    }
    this.heldMessages.clear();

    if (this.udpSocket) {
      try { this.udpSocket.close(); } catch {}
      this.udpSocket = null;
    }

    if (this.wss) {
      const peers = [...this.wss.clients];
      for (const socket of peers) {
        closeSocket(socket, 1000, "Link shutting down");
      }
      this.wss.close();
      this.wss = null;
      // A peer that never answers its close frame must not hold the host process for ws's 30 s
      // closeTimeout: quitting the terminal has to be immediate. Bounded grace, then drop.
      const graceDeadline = Date.now() + CLOSE_HANDSHAKE_GRACE_MS;
      while (Date.now() < graceDeadline && peers.some((s) => s.readyState !== WebSocket.CLOSED)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      for (const socket of peers) {
        try { if (socket.readyState !== WebSocket.CLOSED) socket.terminate(); } catch {}
      }
    }

    const servers = [this.httpsServer, this.loopbackServer];
    this.httpsServer = null;
    this.loopbackServer = null;
    for (const server of servers) {
      if (!server) continue;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // An idle keep-alive or never-upgraded TLS connection keeps close() from ever calling
        // back, and /status is a public endpoint anyone can hold open.
        try { server.closeAllConnections(); } catch {}
      });
    }
    this.udpDiscovery = { state: "off", error: null };

    if (this.clientWs) {
      const ws = this.clientWs;
      this.clientWs = null;
      this.clientContext = null;
      // Nothing may wait on a socket that is gone; a receipt could never arrive on it.
      this.resolvePendingReceipts("not delivered: lost the hub");
      try {
        ws.removeAllListeners();
        // Closing a socket that is still in its opening handshake aborts it and emits `error` on
        // a later tick. With every listener removed that error is unhandled, and an unhandled
        // `error` event kills the host process where no try/catch can see it.
        ws.on("error", () => {});
        ws.close(1000, "Disconnected");
      } catch {}
    }

    // A context left in hubConnections still holds an armed handshake deadline. Marking it torn
    // down also keeps the socket's trailing "close" event from re-auditing a disconnect and
    // rebroadcasting a roster for a hub that no longer exists.
    for (const [, ctx] of this.hubConnections) {
      ctx.teardownComplete = true;
      cleanupConnectionContext(ctx);
    }
    this.hubConnections.clear();
    // A hub restart starts at zero and the file is the record; rebuilding counters from the
    // journal is not in scope.
    this.threadJournal?.close();
    this.threadJournal = null;
    this.threads.clear();
    this.hubRoster = [];
    this.hubOwnName = null;
    this.hubOwnPrincipal = null;
    this.hubAssignedName = null;
    this.role = "disconnected";
  }
}
