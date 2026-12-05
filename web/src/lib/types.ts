// The contract between the dashboard server (src/up-ui.ts in the package) and this app. The
// demo simulator produces exactly these shapes, so every view is exercised by both.

export type AgentKind = "hub" | "local" | "remote" | "guest";

export interface Agent {
  name: string;
  workspace: string | null;
  kind: AgentKind;
  /** True when the agent runs on the host itself (same device key). Never inferred from a name. */
  local: boolean;
  /** The machine this agent runs on, as the host knows it. A label only. */
  machine: string;
  principalId: string;
}

export interface Device {
  principalId: string;
  name: string;
  online: boolean;
  guest: boolean;
  pairedAt: number;
  can: { message: boolean; read: boolean; files: boolean; exec: boolean };
}

export interface Held {
  id: string;
  from: string;
  to: string;
  chars: number;
  heldAt: number;
  expiresAt: number;
}

export interface RoomState {
  ok: true;
  version: string;
  room: string;
  cli: string;
  startedAt: number;
  hub: {
    name: string;
    endpoint: string;
    reach: "loopback" | "lan" | "tailscale";
    loopbackOnly: boolean;
    fingerprint: string;
    holdEvery: number;
    postQuantum: boolean;
  };
  agents: Agent[];
  devices: Device[];
  held: Held[];
  inviteGrant: string[];
  guestCommand: string | null;
  lastEventId: number;
}

export type Outcome = "delivered" | "not-delivered" | "held" | "denied" | "released";

export type HubEvent =
  | { event: "peers"; names: string[] }
  | { event: "routed"; from: string; to: string; chars: number; outcome: Outcome }
  | { event: "message"; from: string; chars: number }
  | { event: "thread"; kind: "held" | "released" | "denied" | "expired" | "stopped" | "resumed"; pair: [string, string]; from?: string; to?: string; chars?: number; id?: string }
  | { event: "pairing_request"; id: number; displayName: string; host: string }
  | { event: "pairing_closed"; id: number | null; outcome: "approved" | "denied" }
  | { event: "devices" }
  | { event: "notice"; level: string; message: string };

export interface FeedItem {
  id: number;
  at: number;
  event: HubEvent;
}

export interface Invite {
  joinLine: string;
  expiresAt: number;
  grant: string[];
}
