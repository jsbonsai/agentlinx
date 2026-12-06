import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Debug wire trace for the MCP servers.
 *
 * With `AGENTLINX_DEBUG_LOG=<file>` in the server's environment, every JSON-RPC frame the server
 * reads on stdin and writes on stdout is appended to `<file>`, one JSON object per line:
 *
 *   {"t":"2026-12-06T20:00:00.000Z","pid":123,"server":"agentlinx-mcp --rooms","dir":"in","frame":{...}}
 *
 * This is the exact wire a host sees, so it answers "what did the app actually receive?" without
 * guessing from the app's own transcript (which may show only part of a result: Claude Code shows
 * `structuredContent` instead of the text when both are present).
 *
 * Off unless the variable is set. The file holds message text and file contents, so it is created
 * owner-only (0600) and nothing is ever written to stdout. A write failure turns the trace off with
 * one stderr line instead of breaking the session. A line that is not JSON is kept as `raw`,
 * capped at 64 KiB.
 */
export type WireTrace = (dir: "in" | "out", frame: unknown) => void;

const RAW_CAP = 64 * 1024;

export function createWireTrace(server: string, env: NodeJS.ProcessEnv = process.env): WireTrace {
  const target = env.AGENTLINX_DEBUG_LOG;
  if (!target) return () => {};
  const file = path.resolve(target);
  let fd: number | null = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fd = fs.openSync(file, "a", 0o600);
    process.stderr.write(`[${server}] AGENTLINX_DEBUG_LOG: tracing every JSON-RPC frame to ${file}\n`);
  } catch (err: unknown) {
    process.stderr.write(`[${server}] AGENTLINX_DEBUG_LOG: cannot open ${file}: ${err instanceof Error ? err.message : String(err)}; tracing is off\n`);
    return () => {};
  }
  return (dir, frame) => {
    if (fd === null) return;
    let entry: Record<string, unknown>;
    if (typeof frame === "string") {
      try {
        entry = { frame: JSON.parse(frame) };
      } catch {
        entry = { raw: frame.length > RAW_CAP ? `${frame.slice(0, RAW_CAP)}…` : frame };
      }
    } else {
      entry = { frame };
    }
    try {
      fs.writeSync(fd, `${JSON.stringify({ t: new Date().toISOString(), pid: process.pid, server, dir, ...entry })}\n`);
    } catch (err: unknown) {
      try { fs.closeSync(fd); } catch {}
      fd = null;
      process.stderr.write(`[${server}] AGENTLINX_DEBUG_LOG: write failed (${err instanceof Error ? err.message : String(err)}); tracing is off\n`);
    }
  };
}
