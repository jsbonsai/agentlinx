import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Shared JSON-RPC-over-stdio client for the real MCP binary, lifted out of mcp.test.mjs so the
// headless-serve regression tests can drive the same child the mcp suite drives.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MCP_BIN = path.join(REPO_ROOT, "bin", "omp-link-mcp.mjs");
export const AGENTLINX_MCP_BIN = path.join(REPO_ROOT, "bin", "agentlinx-mcp.mjs");

export const RPC_TIMEOUT_MS = 20_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function pollUntil(predicate, timeoutMs = 10_000, stepMs = 100) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started >= timeoutMs) return false;
    await sleep(stepMs);
  }
}

/**
 * A JSON-RPC-over-stdio client for the real binary.
 *
 * Every byte the child writes to stdout is kept verbatim in `stdoutRaw` so a test can assert what
 * the stream contained, not just what this client managed to parse.
 */
export class McpChild {
  /**
   * `ompDir` null runs `bin` with only `extraArgs` (the multi-room launcher takes no --omp-dir);
   * `cwd` and the home/state dirs then come from `opts`.
   */
  constructor(ompDir, extraArgs = [], opts = {}) {
    this.stdoutRaw = "";
    this.stderrRaw = "";
    this.pending = new Map();
    this.nextId = 1;
    this.exited = false;
    this.exitCode = null;
    const bin = opts.bin ?? MCP_BIN;
    const args = ompDir === null ? [bin, ...extraArgs] : [bin, "--omp-dir", ompDir, ...extraArgs];
    const env = ompDir === null ? { ...process.env, ...(opts.env ?? {}) } : { ...process.env, OMP_DIR: ompDir };
    if (ompDir === null) delete env.OMP_DIR;
    this.child = spawn(process.execPath, args, {
      // cwd is the node's workspaceRoot. Never the repo tree.
      cwd: opts.cwd ?? ompDir,
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });

    let buffer = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.stdoutRaw += chunk;
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        this.#deliver(line);
        nl = buffer.indexOf("\n");
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => { this.stderrRaw += chunk; });
    this.child.on("exit", (code) => {
      this.exited = true;
      this.exitCode = code;
      for (const { reject } of this.pending.values()) {
        reject(new Error(`server exited with code ${code} before answering\nstderr:\n${this.stderrRaw}`));
      }
      this.pending.clear();
    });
  }

  #deliver(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return; // Purity assertions inspect stdoutRaw; a corrupt line must not crash the client.
    }
    const waiter = this.pending.get(frame.id);
    if (!waiter) return;
    this.pending.delete(frame.id);
    waiter.resolve(frame);
  }

  /** Frames returned in order, one per newline-delimited line the child wrote. */
  frames() {
    return this.stdoutRaw.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l));
  }

  writeRaw(text) {
    this.child.stdin.write(text);
  }

  notify(method, params) {
    this.writeRaw(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  /** Sends a request and resolves with the whole response frame (result or error). */
  request(method, params, id = this.nextId++) {
    const waiter = {};
    const settled = new Promise((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    this.pending.set(id, waiter);
    this.writeRaw(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const timer = setTimeout(() => {
      if (!this.pending.delete(id)) return;
      waiter.reject(new Error(`${method} did not answer within ${RPC_TIMEOUT_MS}ms\nstderr:\n${this.stderrRaw}`));
    }, RPC_TIMEOUT_MS);
    return settled.finally(() => clearTimeout(timer));
  }

  /** Sends a raw line that is deliberately not a valid request, keyed to no id. */
  async requestRaw(line, id) {
    const waiter = {};
    const settled = new Promise((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    this.pending.set(id, waiter);
    this.writeRaw(line);
    const timer = setTimeout(() => {
      if (!this.pending.delete(id)) return;
      waiter.reject(new Error(`raw frame produced no answer within ${RPC_TIMEOUT_MS}ms`));
    }, RPC_TIMEOUT_MS);
    return settled.finally(() => clearTimeout(timer));
  }

  async handshake() {
    const res = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "omp-link-test-host", version: "0.0.0" },
    });
    this.notify("notifications/initialized");
    return res;
  }

  async callTool(name, args) {
    return this.request("tools/call", { name, arguments: args });
  }

  async signalAndWait(signal, timeoutMs = 10_000) {
    this.child.kill(signal);
    await pollUntil(() => this.exited, timeoutMs);
    return this.exitCode;
  }

  async close() {
    if (this.exited) return;
    try { this.child.stdin.end(); } catch {}
    if (!await pollUntil(() => this.exited, 5_000)) this.child.kill("SIGKILL");
  }
}