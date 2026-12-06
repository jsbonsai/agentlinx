import clsx from "clsx";
import { Switch, Tooltip } from "radix-ui";
import { toast } from "sonner";
import type { Room } from "../lib/room";
import type { Device, FeedItem, Held } from "../lib/types";
import { ago, Button, Chip, Panel } from "./ui";

// ── Agents, grouped by the machine they run on ───────────────────────────────

/** 10 → "10th", 3 → "3rd": the owner gate's limit is a setting, so the wording follows it. */
function ordinal(n: number): string {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${tail}`;
}

function Grant({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>
        <label className="flex items-center gap-2 text-xs text-paper-2">
          <Switch.Root
            checked={checked}
            onCheckedChange={onChange}
            className="relative h-[18px] w-8 rounded-full border border-line-strong bg-ink-3 transition-colors data-[state=checked]:border-signal-line data-[state=checked]:bg-signal-dim"
          >
            <Switch.Thumb className="block size-3 translate-x-[3px] rounded-full bg-paper-3 transition-transform data-[state=checked]:translate-x-[15px] data-[state=checked]:bg-signal" />
          </Switch.Root>
          {label}
        </label>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content sideOffset={6} className="z-50 max-w-60 rounded-sm border border-line-strong bg-ink-2 px-2.5 py-1.5 text-xs text-paper-2 shadow-[var(--float)]">
          {hint}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function AgentsPanel({ room }: { room: Room }) {
  const state = room.state;
  if (!state) return null;
  const agents = state.agents.filter((a) => a.kind !== "hub");
  // Grouped by the key each connection proved, not by the name it shows: two machines can share
  // a label, and a remote one can call itself "this machine".
  const groups = [...new Map(agents.map((a) => [a.principalId, a])).values()]
    .map((a) => ({ id: a.principalId, local: a.local, label: a.local ? "this machine" : a.machine, device: a.local ? undefined : state.devices.find((d) => d.principalId === a.principalId) }))
    .sort((a, b) => (a.local ? -1 : b.local ? 1 : a.label.localeCompare(b.label)));
  const offline = state.devices.filter((d) => !d.online && !d.guest);

  const set = async (d: Device, grant: "read" | "files", value: boolean) => {
    const ok = await room.setGrant(d.principalId, grant, value);
    if (ok) toast(`${d.name} ${value ? "can now" : "can no longer"} ${grant === "read" ? "read repos here" : "send files here"}`);
    else toast.error(`Could not change what ${d.name} may do.`);
  };

  return (
    <Panel title="Agents" aside={<span className="font-mono text-xs text-paper-3">{agents.length} online</span>}>
      {agents.length === 0 && (
        <p className="py-6 text-sm text-paper-3">
          Nobody yet. Run <code className="text-paper-2">{state.cli} connect --apply</code> on this machine, then open a harness in any repo.
        </p>
      )}
      <div className="flex flex-col gap-5">
        {groups.map(({ id, local, label: machine, device }) => {
          return (
            <div key={id}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <div className="flex items-center gap-2.5">
                  <span className="font-serif text-xl leading-none">{machine}</span>
                  {local ? <Chip>full trust</Chip> : device?.guest ? <Chip>chat-only guest</Chip> : <Chip tone={device?.can.read ? "signal" : "quiet"}>{device?.can.read ? "can read here" : "message only"}</Chip>}
                </div>
                {device && !device.guest && (
                  <div className="flex items-center gap-4">
                    <Grant label="read" hint="Agents on that machine may list, read and diff the repos agents share here." checked={device.can.read} onChange={(v) => set(device, "read", v)} />
                    <Grant label="files" hint="Agents on that machine may send files into this machine's quarantine inbox." checked={device.can.files} onChange={(v) => set(device, "files", v)} />
                  </div>
                )}
              </div>
              <ul className="divide-y divide-line border-y border-line">
                {agents
                  .filter((a) => a.principalId === id)
                  .map((a) => (
                    <li key={a.name} className="flex items-center justify-between gap-3 py-2.5">
                      <span className="flex min-w-0 items-center gap-2.5">
                        <span className="live-dot size-1.5 shrink-0 rounded-full bg-signal" />
                        <span className="truncate font-mono text-[13px]">{a.name}</span>
                      </span>
                      <span className="shrink-0 font-mono text-xs text-paper-3">{a.workspace ?? "no workspace shared"}</span>
                    </li>
                  ))}
              </ul>
            </div>
          );
        })}
        {offline.length > 0 && (
          <p className="font-mono text-xs text-paper-4">
            paired, offline: {offline.map((d) => d.name).join(", ")}
          </p>
        )}
      </div>
    </Panel>
  );
}

// ── The owner gate: what is waiting on you ───────────────────────────────────

export function GatePanel({ room, now }: { room: Room; now: number }) {
  const held = room.state?.held ?? [];
  const every = room.state?.hub.holdEvery ?? 0;
  const act = async (h: Held, release: boolean) => {
    const ok = release ? await room.release(h.id) : await room.deny(h.id);
    if (!ok) toast.error("That message is no longer waiting.");
    else toast(release ? `Released to ${h.to}` : `Denied. ${h.from} and ${h.to} are stopped until you resume them.`);
  };
  return (
    <Panel title="Waiting on you" aside={held.length > 0 ? <Chip tone="hold">{held.length} held</Chip> : undefined}>
      {held.length === 0 ? (
        <div className="py-6">
          <p className="font-serif text-2xl leading-tight text-paper-2 italic">Nothing is waiting.</p>
          <p className="mt-2 max-w-sm text-sm text-paper-3">
            {every > 0
              ? `Every ${ordinal(every)} message between the same two agents stops here until you release it. At 50, that pair stops until you resume it.`
              : "The owner gate is off for this room: agents talk without pausing for you."}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col gap-3">
          {held.map((h) => (
            <li key={h.id} className="rounded-md border border-hold/40 bg-hold-dim p-3.5">
              <div className="flex items-baseline justify-between gap-3">
                <p className="min-w-0 truncate font-mono text-[13px]">
                  {h.from} <span className="text-hold">→</span> {h.to}
                </p>
                <span className="shrink-0 font-mono text-xs text-paper-3">{ago(h.heldAt, now)}</span>
              </div>
              <p className="mt-1 text-xs text-paper-2">
                {h.chars.toLocaleString()} characters, paused before delivery. Both agents have been told it is waiting.
              </p>
              <div className="mt-3 flex gap-2">
                <Button tone="signal" size="sm" onClick={() => act(h, true)}>
                  Release
                </Button>
                <Button tone="stop" size="sm" onClick={() => act(h, false)}>
                  Deny and stop thread
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

// ── Activity: what the hub decided, newest first ─────────────────────────────

function line(item: FeedItem): { text: string; tone: "plain" | "signal" | "hold" | "stop" } | null {
  const e = item.event;
  switch (e.event) {
    case "routed":
      return {
        text: `${e.from} → ${e.to} · ${e.chars.toLocaleString()} chars${e.outcome === "delivered" ? "" : ` · ${e.outcome}`}`,
        tone: e.outcome === "delivered" || e.outcome === "released" ? "plain" : e.outcome === "held" ? "hold" : "stop",
      };
    case "thread":
      if (e.kind === "held") return null; // the routed line already said so
      return { text: `${e.pair.join(" ↔ ")} · ${e.kind}`, tone: e.kind === "released" || e.kind === "resumed" ? "signal" : "stop" };
    case "peers":
      return { text: `roster · ${Math.max(0, e.names.length - 1)} agent${e.names.length - 1 === 1 ? "" : "s"}`, tone: "plain" };
    case "pairing_request":
      return { text: `pairing request from ${e.displayName} at ${e.host}`, tone: "hold" };
    case "pairing_closed":
      return { text: `pairing ${e.outcome}`, tone: e.outcome === "approved" ? "signal" : "stop" };
    case "message":
      return { text: `${e.from} → hub · ${e.chars.toLocaleString()} chars`, tone: "plain" };
    case "notice":
      return { text: e.message, tone: e.level === "error" ? "stop" : "plain" };
    default:
      return null;
  }
}

export function FeedPanel({ room }: { room: Room }) {
  const rows = room.feed.map((item) => ({ item, row: line(item) })).filter((r) => r.row !== null);
  return (
    <Panel title="Activity" aside={<span className="font-mono text-xs text-paper-3">names and sizes, never text</span>}>
      {rows.length === 0 ? (
        <p className="py-6 text-sm text-paper-3">Quiet so far. Messages between agents show up here as they are routed.</p>
      ) : (
        <ol className="scroll-quiet max-h-[22rem] overflow-y-auto">
          {rows.map(({ item, row }) => (
            <li key={item.id} className="flex gap-3 border-b border-line py-1.5 font-mono text-xs">
              <time className="shrink-0 text-paper-4 tabular-nums">{new Date(item.at).toLocaleTimeString([], { hour12: false })}</time>
              <span className={clsx("min-w-0 truncate", row!.tone === "plain" && "text-paper-2", row!.tone === "signal" && "text-signal", row!.tone === "hold" && "text-hold", row!.tone === "stop" && "text-stop")}>
                {row!.text}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Panel>
  );
}
