// The bridge from a harness that has hooks but no extension (Claude Code) to the hub.
//
// A hook is a short-lived command, so it cannot hold a link. It writes one small file into the
// room's state dir; the agent's long-lived MCP server watches that file and publishes it. No
// model turn is involved on either side, and the file never holds message content.
//
// One Claude Code session per state dir: two sessions sharing a dir share the file.

import * as fs from "node:fs";
import * as path from "node:path";
import type { PresencePublish, PresenceState } from "./presence.js";
import { PRESENCE_STATES } from "./presence.js";

export const HOOK_FILE = "presence-hook.json";

/** Claude Code hook name to the state it means. Events not listed here are ignored. */
const CLAUDE_STATES: Record<string, PresenceState> = {
  SessionStart: "idle",
  UserPromptSubmit: "working",
  PreCompact: "working",
  Stop: "idle",
  SessionEnd: "idle",
  Notification: "waiting-input",
};

/** What a Claude Code hook's stdin says, as a presence record; null for an event we do not track. */
export function claudeHookToPresence(input: unknown, env: NodeJS.ProcessEnv, now = Date.now()): PresencePublish | null {
  if (!input || typeof input !== "object") return null;
  const i = input as Record<string, unknown>;
  const state = CLAUDE_STATES[String(i.hook_event_name ?? "")];
  if (!state) return null;
  const mode = (env.AGENTLINX_PRESENCE ?? "full").trim().toLowerCase();
  if (mode === "off") return null;
  const out: PresencePublish = {
    level: mode === "minimal" ? "minimal" : "full",
    state,
    harness: "claude-code",
    harnessVersion: env.CLAUDE_CODE_VERSION ?? env.AGENTLINX_HARNESS_VERSION ?? null,
    provider: "anthropic",
  };
  const model = typeof i.model === "string" ? i.model : (i.model as { id?: unknown } | undefined)?.id;
  if (typeof model === "string") out.model = model;
  if (state === "idle" && i.hook_event_name === "Stop") out.lastTurnEndedAt = now;
  return out;
}

function hookPath(dir: string): string {
  return path.join(dir, HOOK_FILE);
}

/** Atomic and owner-only: the state dir is the agent's own. */
export function writeHookFile(dir: string, record: PresencePublish): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${hookPath(dir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmp, hookPath(dir));
}

export function readHookFile(dir: string): PresencePublish | null {
  try {
    const raw = JSON.parse(fs.readFileSync(hookPath(dir), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const r = raw as PresencePublish;
    return (PRESENCE_STATES as readonly string[]).includes(r.state as string) ? r : null;
  } catch {
    return null;
  }
}

/** Fire `onChange` with the current record now and on every later write. Returns a stop function. */
export function watchHookFile(dir: string, onChange: (r: PresencePublish) => void): () => void {
  const initial = readHookFile(dir);
  if (initial) onChange(initial);
  let watcher: fs.FSWatcher | null = null;
  try {
    // The directory, not the file: an atomic rename replaces the file, which a file watch loses.
    watcher = fs.watch(dir, (_event, filename) => {
      if (filename && filename !== HOOK_FILE) return;
      const r = readHookFile(dir);
      if (r) onChange(r);
    });
    watcher.on("error", () => {});
    (watcher as unknown as { unref?: () => void }).unref?.();
  } catch {
    watcher = null;
  }
  return () => watcher?.close();
}
