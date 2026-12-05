import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createDemoRoom, type DemoRoom } from "./demo";
import type { FeedItem, HubEvent, Invite, RoomState } from "./types";

export type Mode = "live" | "demo";
export type Link = "connecting" | "live" | "reconnecting";

const FEED_CAP = 80;

function sessionToken(): string | null {
  const token = document.querySelector('meta[name="agentlinx-session"]')?.getAttribute("content") ?? "";
  return /^[a-f0-9]{16,128}$/.test(token) ? token : null;
}

export interface Room {
  mode: Mode;
  link: Link;
  state: RoomState | null;
  feed: FeedItem[];
  /** Messages routed since this page opened. */
  routed: number;
  /** Subscribe to hub events as they arrive (the mesh animates from these). */
  onEvent(listener: (event: HubEvent) => void): () => void;
  release(id: string): Promise<boolean>;
  deny(id: string): Promise<boolean>;
  setGrant(principalId: string, grant: "read" | "files", value: boolean): Promise<boolean>;
  invite(): Promise<Invite | null>;
}

/**
 * One room, live or simulated. Live: a single Server-Sent Events stream; the server pushes a
 * snapshot on connect and after every change, so nothing here ever asks on a timer.
 */
export function useRoom(): Room {
  const token = useMemo(sessionToken, []);
  const mode: Mode = token ? "live" : "demo";
  const [state, setState] = useState<RoomState | null>(null);
  const [link, setLink] = useState<Link>("connecting");
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [routed, setRouted] = useState(0);
  const listeners = useRef(new Set<(event: HubEvent) => void>());
  const demo = useRef<DemoRoom | null>(null);
  const localId = useRef(0);

  const take = useCallback((item: FeedItem) => {
    if (item.event.event === "routed") setRouted((n) => n + 1);
    // Roster snapshots and store refreshes are state, not news.
    if (item.event.event !== "devices") setFeed((f) => [item, ...f].slice(0, FEED_CAP));
    for (const l of [...listeners.current]) l(item.event);
  }, []);

  useEffect(() => {
    if (mode === "demo") {
      const room = createDemoRoom({ startHeld: new URLSearchParams(location.search).get("state") === "held" });
      demo.current = room;
      setState(room.state());
      setLink("live");
      const off = room.subscribe((event) => {
        localId.current += 1;
        take({ id: localId.current, at: Date.now(), event });
        setState(room.state());
      });
      return () => {
        off();
        room.stop();
        demo.current = null;
      };
    }
    const stream = new EventSource(`api/events?t=${encodeURIComponent(token!)}`);
    stream.addEventListener("state", (e) => setState(JSON.parse((e as MessageEvent).data)));
    stream.addEventListener("hub", (e) => take(JSON.parse((e as MessageEvent).data)));
    // Recent history, sent once per connection: listed, never animated or counted.
    stream.addEventListener("backlog", (e) => {
      const items = (JSON.parse((e as MessageEvent).data) as FeedItem[]).filter((i) => i.event.event !== "devices");
      setFeed((current) => {
        const seen = new Set(current.map((i) => i.id));
        return [...current, ...items.reverse().filter((i) => !seen.has(i.id))].sort((a, b) => b.id - a.id).slice(0, FEED_CAP);
      });
    });
    stream.onopen = () => setLink("live");
    stream.onerror = () => setLink("reconnecting");
    return () => stream.close();
  }, [mode, token, take]);

  const post = useCallback(
    async (path: string, body: unknown): Promise<Record<string, unknown> | null> => {
      try {
        const res = await fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-AgentLinx-Ui-Token": token ?? "" },
          body: JSON.stringify(body),
        });
        return (await res.json()) as Record<string, unknown>;
      } catch {
        return null;
      }
    },
    [token],
  );

  return {
    mode,
    link,
    state,
    feed,
    routed,
    onEvent(listener) {
      listeners.current.add(listener);
      return () => listeners.current.delete(listener);
    },
    async release(id) {
      if (demo.current) return demo.current.release(id), true;
      return (await post("api/held/release", { id }))?.ok === true;
    },
    async deny(id) {
      if (demo.current) return demo.current.deny(id), true;
      return (await post("api/held/deny", { id }))?.ok === true;
    },
    async setGrant(principalId, grant, value) {
      if (demo.current) return demo.current.setGrant(principalId, grant, value), true;
      return (await post("api/devices/permissions", { principalId, grant, value }))?.ok === true;
    },
    async invite() {
      if (demo.current) return demo.current.invite();
      const res = await post("api/invite", {});
      return res?.ok === true ? (res as unknown as Invite) : null;
    },
  };
}
