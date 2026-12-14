// One connection per room: the plain `agentlinx-mcp` (single-room) server run as a child
// process with the room's state dir, driven over its own stdio JSON-RPC.
//
// Why a child and not a LinkNode in this process: the link code keeps module-level state (audit
// log path from OMP_DIR, invites, exec grants), so two rooms in one process would share it. A
// child per room reuses the attach and trust code exactly as it ships.
//
// Messages: the child buffers peer messages until `link_status` or `link_wait` drains them. This
// class drains continuously into the multi-room server's queue: `link_wait` in a loop, plus a
// `link_status` poll for the roster. While attached, `link_status` answers from memory without
// probing the hub, so the poll costs the hub nothing.
//
// Manages one room's single-room MCP child process, draining messages and tracking roster.

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** A room this server serves: a name the agent uses, and the link state dir that holds it. */
export interface Room {
  /** The name tools take as `room`. */
  name: string;
  /** The state dir (OMP_DIR) whose link.json and identity this room's child uses. */
  dir: string;
  /** The terminal name this server presents in that room. */
  terminalName: string;
  /**
   * The directory peers may inspect through `link_exec`: the repo the agent was launched in.
   * Absent means an empty, isolated directory (remote HTTP guests, or a launch outside a project).
   */
  workspace?: string;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

const SAFE_CHILD_ENV_EXACT = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "OMP_LINK_MCP_RESTRIPPED",
  "PI_LINK_IGNORE_VERSION_CHECK",
]);
const SAFE_CHILD_ENV_PREFIX = /^(LC_|XDG_)/;

/**
 * Strict allowlist environment for room child processes.
 * Prevents leaking API keys, cloud creds, invite codes, LD_PRELOAD, NODE_OPTIONS,
 * or ambient OMP_DIR/AGENTLINX_* overrides into child processes.
 */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SAFE_CHILD_ENV_EXACT.has(k) || SAFE_CHILD_ENV_PREFIX.test(k)) {
      env[k] = v;
    }
  }
  return env;
}

export interface LinkMessage {
  /** The wire message id; the parent hands it back to mark the message read. */
  id?: string;
  from: string;
  text: string;
  receivedAt: number;
  originPrincipalId?: string;
}

export interface LinkRuntime {
  /** The program that runs omp-link's .mjs entry: node or omp (as Bun). */
  command: string;
  /** Flags before the script (Node type stripping). */
  preArgs: string[];
  /** Absolute path to omp-link's bin/the room's MCP child.mjs. */
  mcpScript: string;
  /** Where each child's stderr goes (<logDir>/<sfx>.log, 0600). */
  logDir: string;
  version: string;
}

export interface LinkHooks {
  onMessages(room: Room, msgs: LinkMessage[]): void;
  /**
   * The child's own `claude/channel` notice (already allowlisted and budgeted by the child, from
   * the room's own `push`/`pushFrom`/`wakeBudget`). `params` is passed through untouched.
   */
  onChannelNotice?(room: Room, params: Record<string, unknown>): void;
  onRoster(room: Room, names: string[]): void;
  /** Phase, detail or roster changed. Fired only on a real change, never per poll. */
  onChange?(room: Room): void;
  log(message: string): void;
}

export interface ToolOutcome {
  /** The call reached the tool and it did not report an error. */
  ok: boolean;
  text: string;
  data?: Record<string, unknown>;
  /** Transport or protocol failure (timeout, child gone), not a tool-level error. */
  failure?: string;
}

interface Pending {
  resolve: (frame: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}

const LOG_CAP_BYTES = 512 * 1024;
const POLL_ATTACHED_MS = 1000;
const POLL_WITH_WAIT_MS = 5000;
const POLL_DETACHED_MS = 5000;
/**
 * With push events the child tells us when anything changes, so the status call is no longer how
 * news arrives. It survives only as a heartbeat that notices a child which is alive but wedged.
 */
const HEARTBEAT_WITH_EVENTS_MS = 30_000;
const WAIT_SEC = 20;

// Mirrors the constants in `src/mcp-server.ts`. Kept as literals so this module never imports the
// link core: the whole point of a child per room is that the parent holds none of its state.
const EVENTS_CAPABILITY = "agentlinxEvents";
const EVENT_MESSAGES = "notifications/agentlinx/messages";
const EVENT_CHANGED = "notifications/agentlinx/changed";
// Mirrors src/mcp-server.ts. Literals on purpose: this module never imports the link core.
const CHANNEL_CAPABILITY = "claude/channel";
const CHANNEL_NOTICE = "notifications/claude/channel";

/** How guidance names the CLI: `agentlinx` in a source checkout, else `npx -y agentlinx` (mirrors `src/mcp-server.ts`). */
const AGENTLINX_CLI = (() => {
  try {
    const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
    return fs.existsSync(path.join(root, ".git")) ? "agentlinx" : "npx -y agentlinx";
  } catch {
    return "npx -y agentlinx";
  }
})();

export type LinkPhase = "starting" | "attached" | "detached" | "dead";

export class LinkConn {
  readonly room: Room;
  readonly name: string;
  phase: LinkPhase = "starting";
  detail = "Starting the link connection.";
  roster: string[] = [];
  /** The name the hub actually routes this agent by (differs from `name` after a collision). */
  routedAs = "";
  /** The key exchange the child's connection to the room negotiated (e.g. X25519MLKEM768), or null. */
  keyExchange: string | null = null;
  hasWait = false;
  /** The child accepted the push-events capability: messages and changes arrive as notifications. */
  hasEvents = false;
  /** The child declared `claude/channel`: it will send content-free push notices. */
  hasChannel = false;
  /** Was attached at least once in this child's life (decides whether backoff may reset). */
  everAttached = false;
  /** The child's own tools/list, kept so the multi-room server can pass the other tools through. */
  tools: Record<string, unknown>[] = [];
  startedAt = Date.now();
  exitedAt = 0;
  lastStatusAt = 0;

  private proc: ChildProcess | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private buf = "";
  private running = true;
  private ready: Promise<void>;
  private wake: (() => void) | null = null;
  private statusInFlight: Promise<void> | null = null;
  private statusQueued = false;
  private lastSignature = "";
  private exited: Promise<void>;
  private markExited: () => void = () => {};
  private readonly runtime: LinkRuntime;
  private readonly hooks: LinkHooks;

  constructor(room: Room, runtime: LinkRuntime, hooks: LinkHooks) {
    this.room = room;
    this.runtime = runtime;
    this.hooks = hooks;
    this.name = room.terminalName;
    this.exited = new Promise<void>((resolve) => {
      this.markExited = resolve;
    });
    this.ready = this.boot().catch((err: unknown) => {
      this.detail = `Could not start the room's MCP child: ${err instanceof Error ? err.message : String(err)}`;
      this.hooks.log(`${this.name}: ${this.detail}`);
      this.onExit();
    });
  }

  /** Resolves once the first status is in (attached or not), or after `ms`. */
  async whenReady(ms = 15_000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.ready.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  get attached(): boolean {
    return this.phase === "attached";
  }

  /** Resolves when this connection is dead for good (child exited, or it never started). */
  whenExited(): Promise<void> {
    return this.exited;
  }

  /** Where peers' `link_exec` lands for this connection: the launch repo, or an empty directory. */
  get workspaceDir(): string {
    return this.room.workspace ?? path.join(this.room.dir, "mcp-workspace");
  }

  private openLog(): number | "ignore" {
    try {
      fs.mkdirSync(this.runtime.logDir, { recursive: true, mode: 0o700 });
      const file = path.join(this.runtime.logDir, `${this.room.name.replace(/[^A-Za-z0-9._-]/g, "_")}.log`);
      const noFollow = fs.constants.O_NOFOLLOW ?? 0;
      let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollow;
      try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink()) return "ignore";
        if (st.size > LOG_CAP_BYTES) {
          flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | noFollow;
        }
      } catch {}
      return fs.openSync(file, flags, 0o600);
    } catch {
      return "ignore";
    }
  }

  private async boot(): Promise<void> {
    // Never create an identity: a state dir without one is a room nobody has created or joined
    // yet (that is a human step). The server retries later.
    if (!fs.existsSync(path.join(this.room.dir, "identity"))) {
      this.detail = `No room has been started or joined in ${this.room.dir} yet. A human runs \`${AGENTLINX_CLI} up\` to start one on this computer, or pastes a host's AGENTLINX_TICKET= line to join one; then call any link tool again.`;
      this.onExit();
      return;
    }
    // The child's cwd is the workspace its LinkNode registers for `link_exec`. With a workspace
    // that is the repo the agent was launched in; without one it is an empty directory, so the
    // private state dir itself is never what a peer inspects.
    const childWorkspace = this.workspaceDir;
    if (this.room.workspace === undefined) {
      try {
        fs.mkdirSync(childWorkspace, { recursive: true, mode: 0o700 });
      } catch {}
    }
    const logFd = this.openLog();
    const child = spawn(
      this.runtime.command,
      // `--label`: on a machine that joined a room, the hub routes this agent as
      // `<device name>.<label>`, so several agents of one device stay distinguishable.
      [...this.runtime.preArgs, this.runtime.mcpScript, "--omp-dir", this.room.dir, "--name", this.name, "--label", this.name],
      // AGENTLINX_MARK_READ: this parent holds the child's messages until the model asks for
      // them, so it, not the child, says when they were read (link_mark_read).
      { stdio: ["pipe", "pipe", logFd], env: { ...childEnv(), AGENTLINX_MARK_READ: "explicit" }, cwd: childWorkspace },
    );
    this.proc = child;
    if (typeof logFd === "number") {
      try {
        fs.closeSync(logFd);
      } catch {}
    }
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.onData(chunk));
    child.stdin?.on("error", () => {});
    child.on("error", (err) => {
      this.detail = `Could not start the room's MCP child: ${err.message}`;
      this.onExit();
    });
    child.on("exit", (code, signal) => {
      if (this.running) {
        this.detail = `the room's MCP child exited (${signal ?? `code ${code}`}); the server restarts it.`;
        this.hooks.log(`${this.name}: ${this.detail}`);
      }
      this.onExit();
    });

    const init = await this.request(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: { experimental: { [EVENTS_CAPABILITY]: {} } },
        clientInfo: { name: "agentlinx-multi", version: this.runtime.version },
      },
      20_000,
    );
    if (!isRecord(init.result)) {
      this.detail = `the room's MCP child did not initialize: ${errorText(init)}`;
      this.hooks.log(`${this.name}: ${this.detail}`);
      this.stop();
      return;
    }
    const caps = isRecord(init.result.capabilities) ? init.result.capabilities : {};
    this.hasEvents = isRecord(caps.experimental) && isRecord(caps.experimental[EVENTS_CAPABILITY]);
    this.hasChannel = isRecord(caps.experimental) && isRecord(caps.experimental[CHANNEL_CAPABILITY]);
    this.notify("notifications/initialized");
    const list = await this.request("tools/list", {}, 10_000);
    const tools = isRecord(list.result) && Array.isArray(list.result.tools) ? list.result.tools : [];
    this.tools = tools.filter(isRecord);
    this.hasWait = tools.some((t) => isRecord(t) && t.name === "link_wait");
    await this.pollStatus();
    void this.statusLoop();
    // With push events the child hands messages over as they arrive; the long-poll is the
    // fallback for a child that predates them.
    if (this.hasWait && !this.hasEvents) void this.waitLoop();
  }

  private onExit(): void {
    if (this.phase === "dead") return;
    this.phase = "dead";
    this.running = false;
    this.exitedAt = Date.now();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ id, error: { message: "the link connection exited" } });
    }
    this.pending.clear();
    this.wake?.();
    this.hooks.onChange?.(this.room);
    this.markExited();
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > 16 * 1024 * 1024 && !this.buf.includes("\n")) {
      this.buf = "";
      return;
    }
    let nl = this.buf.indexOf("\n");
    while (nl !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      nl = this.buf.indexOf("\n");
      if (!line) continue;
      let frame: unknown;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(frame)) continue;
      const id = num(frame.id);
      if (id === undefined) {
        this.onNotification(frame);
        continue;
      }
      const p = this.pending.get(id);
      if (!p) continue;
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.resolve(frame);
    }
  }

  /** A push from the child. Unknown methods are ignored, as JSON-RPC requires. */
  private onNotification(frame: Record<string, unknown>): void {
    // Not gated on `hasEvents`: a child sends these only if it agreed to, and its first push can
    // share a stdout chunk with the `initialize` result that sets the flag.
    if (this.phase === "dead") return;
    if (frame.method === EVENT_MESSAGES) {
      this.takeMessages(isRecord(frame.params) ? frame.params : undefined);
    } else if (frame.method === CHANNEL_NOTICE) {
      this.hooks.onChannelNotice?.(this.room, isRecord(frame.params) ? frame.params : {});
    } else if (frame.method === EVENT_CHANGED) {
      void this.pollStatus();
    }
  }

  private write(frame: Record<string, unknown>): boolean {
    const stdin = this.proc?.stdin;
    if (!stdin || stdin.destroyed || this.phase === "dead") return false;
    try {
      stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private notify(method: string): void {
    this.write({ jsonrpc: "2.0", method });
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ id, error: { message: `no answer from the room's MCP child in ${Math.round(timeoutMs / 1000)} s` } });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ id, error: { message: "the link connection is not running" } });
      }
    });
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 20_000): Promise<ToolOutcome> {
    const frame = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    if (!isRecord(frame.result)) return { ok: false, text: "", failure: errorText(frame) };
    const res = frame.result;
    const content = Array.isArray(res.content) ? res.content : [];
    const text = content
      .map((c) => (isRecord(c) && c.type === "text" ? (str(c.text) ?? "") : ""))
      .join("\n");
    const data = isRecord(res.structuredContent) ? res.structuredContent : undefined;
    return { ok: res.isError !== true, text, data };
  }

  private takeMessages(data: Record<string, unknown> | undefined): void {
    if (!data || !Array.isArray(data.messages) || data.messages.length === 0) return;
    const msgs: LinkMessage[] = [];
    for (const m of data.messages) {
      if (!isRecord(m)) continue;
      const text = str(m.text);
      if (text === undefined) continue;
      msgs.push({
        id: str(m.id),
        from: str(m.from) ?? "peer",
        text,
        receivedAt: num(m.receivedAt) ?? Date.now(),
        originPrincipalId: str(m.originPrincipalId),
      });
    }
    if (msgs.length > 0) this.hooks.onMessages(this.room, msgs);
  }

  /**
   * One `link_status`: phase, roster, and any messages waiting in the child.
   *
   * Single-flight: a burst of change events (five peers joining at once) costs one call in flight
   * plus at most one more after it, never one call per event.
   */
  pollStatus(): Promise<void> {
    if (this.statusInFlight) {
      this.statusQueued = true;
      return this.statusInFlight;
    }
    const run = async (): Promise<void> => {
      do {
        this.statusQueued = false;
        await this.pollStatusOnce();
      } while (this.statusQueued && this.phase !== "dead");
    };
    this.statusInFlight = run().finally(() => {
      this.statusInFlight = null;
    });
    return this.statusInFlight;
  }

  private async pollStatusOnce(): Promise<void> {
    const r = await this.callTool("link_status", {}, 20_000);
    if (this.phase === "dead") return;
    this.lastStatusAt = Date.now();
    if (r.failure) {
      this.phase = "detached";
      this.detail = r.failure;
      this.noteChange();
      return;
    }
    const d = r.data;
    if (!d) {
      this.phase = "detached";
      this.detail = r.text.slice(0, 400) || "link_status returned no data";
      this.noteChange();
      return;
    }
    const usable = d.usable === true;
    this.phase = usable ? "attached" : "detached";
    if (usable) this.everAttached = true;
    const attach = isRecord(d.attach) ? d.attach : {};
    this.detail = usable
      ? ""
      : (str(attach.detail) ?? str(d.state) ?? "not attached").slice(0, 600);
    const peers = Array.isArray(d.peers) ? d.peers : [];
    const names = peers.map((p) => (isRecord(p) ? (str(p.name) ?? "") : "")).filter((n) => n.length > 0);
    this.roster = names;
    this.routedAs = str(d.routedAs) ?? str(d.terminalName) ?? this.name;
    this.keyExchange = usable ? (str(d.keyExchange) ?? null) : null;
    this.hooks.onRoster(this.room, names);
    this.takeMessages(d);
    this.noteChange();
  }

  /** Tell the owner something observable changed, once per change. */
  private noteChange(): void {
    const signature = `${this.phase}\u0000${this.detail}\u0000${this.routedAs}\u0000${this.roster.join("\u0001")}`;
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.hooks.onChange?.(this.room);
  }

  private async pause(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private async statusLoop(): Promise<void> {
    while (this.running) {
      // Not attached: this call is also what retries the attach, so it keeps its short period.
      const ms = !this.attached
        ? POLL_DETACHED_MS
        : this.hasEvents
          ? HEARTBEAT_WITH_EVENTS_MS
          : this.hasWait ? POLL_WITH_WAIT_MS : POLL_ATTACHED_MS;
      await this.pause(ms);
      if (!this.running) break;
      await this.pollStatus();
    }
  }

  private async waitLoop(): Promise<void> {
    while (this.running) {
      if (!this.attached) {
        await sleepUnless(() => !this.running, 1000);
        continue;
      }
      const r = await this.callTool("link_wait", { timeoutSec: WAIT_SEC }, (WAIT_SEC + 10) * 1000);
      if (!this.running) break;
      if (r.failure) {
        await sleepUnless(() => !this.running, 2000);
        continue;
      }
      if (r.ok && (!r.data || !Array.isArray(r.data.messages))) {
        // Not the link_wait this class knows ({messages, timedOut}): stop using it, so nothing it
        // drains in another shape can be lost. link_status polling takes over at 1 s.
        this.hasWait = false;
        this.hooks.log(`${this.name}: link_wait answered in an unknown shape; polling link_status instead`);
        break;
      }
      if (!r.ok) {
        await sleepUnless(() => !this.running, 2000);
        continue;
      }
      this.takeMessages(r.data);
    }
  }

  /** Ask for a status now (after a send, or when a caller wants fresh data). */
  async refresh(): Promise<void> {
    if (this.phase === "dead") return;
    await this.pollStatus();
  }

  async send(to: string, message: string): Promise<{ delivered: boolean; reason: string }> {
    await this.whenReady();
    if (this.phase === "dead") return { delivered: false, reason: this.detail };
    const r = await this.callTool("link_send", { to, message }, 30_000);
    if (r.failure) return { delivered: false, reason: r.failure };
    return r.ok ? { delivered: true, reason: "" } : { delivered: false, reason: r.text.slice(0, 1000) };
  }

  /** Close stdin (the room's MCP child stops its node and exits on EOF), then signal if it lingers. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    const child = this.proc;
    if (!child || this.phase === "dead") return;
    try {
      child.stdin?.end();
    } catch {}
    const term = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, 3000);
    const kill = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
    }, 6000);
    await this.exited;
    clearTimeout(term);
    clearTimeout(kill);
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }
}

async function sleepUnless(stop: () => boolean, ms: number): Promise<void> {
  const step = 100;
  for (let waited = 0; waited < ms && !stop(); waited += step) {
    await new Promise((r) => setTimeout(r, step));
  }
}

function errorText(frame: Record<string, unknown>): string {
  const e = frame.error;
  if (isRecord(e)) return str(e.message) ?? "unknown error";
  return "unexpected answer";
}
