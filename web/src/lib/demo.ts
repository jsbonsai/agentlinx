// A simulated room, in exactly the shapes the dashboard server sends. It runs when the page has
// no session (a static host, `npm run demo`), so the public demo and the real dashboard are the
// same app showing different data.

import type { Agent, Device, HubEvent, Held, Outcome, RoomState } from "./types";

const HUB = "studio-hub";

const AGENTS: Agent[] = [
  { name: HUB, workspace: null, kind: "hub", local: true, machine: "this machine", principalId: "p-hub" },
  { name: "claude-web", workspace: "web-app", kind: "local", local: true, machine: "this machine", principalId: "p-hub" },
  { name: "codex-api", workspace: "api-server", kind: "local", local: true, machine: "this machine", principalId: "p-hub" },
  { name: "laptop.cursor-infra", workspace: "infra", kind: "remote", local: false, machine: "laptop", principalId: "p-laptop" },
  { name: "laptop.claude-docs", workspace: "docs", kind: "remote", local: false, machine: "laptop", principalId: "p-laptop" },
  { name: "buildbox.codex-ci", workspace: "pipelines", kind: "remote", local: false, machine: "buildbox", principalId: "p-build" },
];

const DEVICES: Device[] = [
  { principalId: "p-laptop", name: "laptop", online: true, guest: false, pairedAt: Date.now() - 86_400_000 * 3, can: { message: true, read: true, files: false, exec: false } },
  { principalId: "p-build", name: "buildbox", online: true, guest: false, pairedAt: Date.now() - 86_400_000, can: { message: true, read: false, files: false, exec: false } },
];

// A plausible afternoon: the lead hands out work, specialists read and reply.
const SCRIPT: [string, string, number][] = [
  ["claude-web", "codex-api", 412],
  ["codex-api", "claude-web", 96],
  ["claude-web", "laptop.cursor-infra", 288],
  ["laptop.cursor-infra", "claude-web", 640],
  ["codex-api", "buildbox.codex-ci", 174],
  ["buildbox.codex-ci", "codex-api", 1320],
  ["claude-web", "laptop.claude-docs", 205],
  ["laptop.claude-docs", "claude-web", 58],
  ["claude-web", "codex-api", 733],
];

export interface DemoRoom {
  state(): RoomState;
  subscribe(listener: (event: HubEvent) => void): () => void;
  release(id: string): void;
  deny(id: string): void;
  setGrant(principalId: string, grant: "read" | "files", value: boolean): void;
  invite(): { joinLine: string; expiresAt: number; grant: string[] };
  stop(): void;
}

export function createDemoRoom(options: { startHeld?: boolean } = {}): DemoRoom {
  const listeners = new Set<(event: HubEvent) => void>();
  const devices = DEVICES.map((d) => ({ ...d, can: { ...d.can } }));
  let held: (Held & { text: number })[] = [];
  let step = 0;
  let eventId = 0;
  const startedAt = Date.now() - 1000 * 60 * 47;

  const emit = (event: HubEvent): void => {
    eventId += 1;
    for (const l of [...listeners]) l(event);
  };

  const tick = (): void => {
    const [from, to, chars] = SCRIPT[step % SCRIPT.length];
    step += 1;
    // Every ninth message between the lead and the API agent trips the owner gate, once.
    const trip = step % 9 === 0 && held.length === 0;
    const outcome: Outcome = trip ? "held" : "delivered";
    if (trip) {
      const id = `held-${step}`;
      held = [{ id, from, to, chars, heldAt: Date.now(), expiresAt: Date.now() + 10 * 60_000, text: chars }];
      emit({ event: "routed", from, to, chars, outcome });
      emit({ event: "thread", kind: "held", pair: [from, to], from, to, chars, id });
      return;
    }
    emit({ event: "routed", from, to, chars, outcome });
  };
  // `?state=held` opens the demo with a message already waiting: the state worth a screenshot.
  if (options.startHeld) step = 8;
  const timer = setInterval(tick, 1900);
  const first = setTimeout(tick, 600);

  return {
    state: () => ({
      ok: true,
      version: "demo",
      room: "studio",
      cli: "npx -y agentlinx",
      startedAt,
      hub: {
        name: HUB,
        endpoint: "100.82.14.7:47900",
        reach: "tailscale",
        loopbackOnly: false,
        fingerprint: "7A:1C:E4:90:2B:5F:D3:88:16:AC:09:E1:44:B7:3D:F2:6E:05:C9:1A:8B:72:D4:3F:E0:59:A6:17:CB:84:2D:90",
        holdEvery: 10,
        postQuantum: true,
      },
      agents: AGENTS,
      devices,
      held: held.map(({ text: _t, ...h }) => h),
      inviteGrant: ["inspectMetadata", "readContent", "readDiff"],
      guestCommand: null,
      lastEventId: eventId,
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    release(id) {
      const h = held.find((x) => x.id === id);
      if (!h) return;
      held = [];
      emit({ event: "thread", kind: "released", pair: [h.from, h.to], from: h.from, to: h.to, chars: h.chars, id });
      emit({ event: "routed", from: h.from, to: h.to, chars: h.chars, outcome: "released" });
    },
    deny(id) {
      const h = held.find((x) => x.id === id);
      if (!h) return;
      held = [];
      emit({ event: "thread", kind: "denied", pair: [h.from, h.to], from: h.from, to: h.to, chars: h.chars, id });
    },
    setGrant(principalId, grant, value) {
      const d = devices.find((x) => x.principalId === principalId);
      if (!d) return;
      d.can[grant] = value;
      emit({ event: "devices" });
    },
    invite: () => ({
      joinLine: "AGENTLINX_TICKET=alx1.eyJlIjoiMTAwLjgyLjE0Ljc6NDc5MDAiLCJmIjoiN0ExQ0U0OTAyQjVGRDM4OCIsImMiOiJkZW1vIiwiciI6InN0dWRpbyJ9 npx -y agentlinx join --connect --grant read",
      expiresAt: Date.now() + 5 * 60_000,
      grant: ["inspectMetadata", "readContent", "readDiff"],
    }),
    stop() {
      clearInterval(timer);
      clearTimeout(first);
      listeners.clear();
    },
  };
}
