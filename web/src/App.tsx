import NumberFlow from "@number-flow/react";
import { Tooltip } from "radix-ui";
import { Command as CommandIcon, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast, Toaster } from "sonner";
import { AddAgent } from "./components/AddAgent";
import { CommandMenu } from "./components/CommandMenu";
import { Mesh } from "./components/Mesh";
import { AgentsPanel, FeedPanel, GatePanel } from "./components/Panels";
import { Button, Chip } from "./components/ui";
import { useRoom } from "./lib/room";

function Stat({ label, value, tone }: { label: string; value: number; tone?: "hold" }) {
  return (
    <div>
      <div className={`font-serif text-5xl leading-none tabular-nums ${tone === "hold" && value > 0 ? "text-hold" : ""}`}>
        <NumberFlow value={value} />
      </div>
      <div className="eyebrow mt-2">{label}</div>
    </div>
  );
}

export function App() {
  const room = useRoom();
  const state = room.state;
  // `?show=add` / `?show=menu` open a surface on load, so a link (or a screenshot) can point at it.
  const show = new URLSearchParams(location.search).get("show");
  const [adding, setAdding] = useState(show === "add");
  const [menu, setMenu] = useState(show === "menu");
  const [now, setNow] = useState(Date.now());
  // Two arrangements of the same parts: "open" (hairlines, one column of air) and "bento"
  // (tiles on a grid). `?layout=` picks one for a link; otherwise the last choice is kept.
  const [layout, setLayoutState] = useState<"open" | "bento">(() => {
    const asked = new URLSearchParams(location.search).get("layout");
    if (asked === "bento" || asked === "open") return asked;
    try {
      return localStorage.getItem("agentlinx.layout") === "bento" ? "bento" : "open";
    } catch {
      return "open";
    }
  });
  const setLayout = (next: "open" | "bento") => {
    setLayoutState(next);
    try {
      localStorage.setItem("agentlinx.layout", next);
    } catch {}
  };
  const roomRef = useRef(room);
  roomRef.current = room;

  // ⌘K / Ctrl-K opens the command menu.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setMenu((m) => !m);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Relative times ("12s") only need a clock while something is actually waiting.
  const waiting = (state?.held.length ?? 0) > 0;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, [waiting]);

  // A hold is the one thing that must not be missed: say so wherever the user is looking.
  useEffect(
    () =>
      room.onEvent((event) => {
        if (event.event === "thread" && event.kind === "held" && event.id) {
          const id = event.id;
          toast(`${event.from} → ${event.to} is waiting on you`, {
            description: "The owner gate paused this message before delivery.",
            duration: 12_000,
            action: { label: "Release", onClick: () => void roomRef.current.release(id) },
          });
        } else if (event.event === "pairing_request") {
          toast(`${event.displayName} asked to pair`, { description: "Compare the four words in the terminal where the room runs.", duration: 12_000 });
        }
      }),
    [room],
  );

  useEffect(() => {
    document.title = state ? `${state.held.length > 0 ? `(${state.held.length}) ` : ""}${state.room} · AgentLinx` : "AgentLinx";
  }, [state]);

  const agents = state?.agents.filter((a) => a.kind !== "hub") ?? [];
  const machines = new Set(agents.map((a) => a.principalId)).size;

  return (
    <Tooltip.Provider delayDuration={250}>
      <div className="mx-auto flex min-h-dvh max-w-[82rem] flex-col px-5 sm:px-8">
        {/* ── top bar ─────────────────────────────────────────────── */}
        <header className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b border-line py-4">
          <div className="flex items-center gap-4">
            <span className="flex items-center gap-2 font-mono text-[13px] tracking-tight">
              <span className="grid size-5 place-items-center rounded-sm bg-signal text-[11px] font-bold text-signal-ink">A</span>
              agentlinx
            </span>
            <span className="text-paper-4">/</span>
            <span className="font-mono text-[13px] text-paper-2">{state?.room ?? "…"}</span>
            {room.mode === "demo" && <Chip>demo data</Chip>}
          </div>
          <div className="flex items-center gap-2.5">
            <Chip tone={room.link === "live" ? "signal" : "hold"}>
              <span className={`size-1.5 rounded-full ${room.link === "live" ? "live-dot bg-signal" : "bg-hold"}`} />
              {room.link}
            </Chip>
            <span className="hidden items-center gap-2.5 md:flex">
              {state && <Chip>{state.hub.loopbackOnly ? "this machine only" : state.hub.reach}</Chip>}
              {state?.hub.postQuantum && <Chip>pq tls 1.3</Chip>}
            </span>
            <Button tone="ghost" size="sm" onClick={() => setMenu(true)} aria-label="Open the command menu">
              <CommandIcon size={13} />
              <span className="hidden sm:inline">K</span>
            </Button>
            <Button tone="signal" onClick={() => setAdding(true)}>
              <Plus size={15} />
              Add agent
            </Button>
          </div>
        </header>

        {/* ── the room ───────────────────────────────────────────── */}
        {layout === "bento" ? (
          <main className="flex-1 py-4">
            <div className="bento">
              <div className="tile flex flex-col justify-between" style={{ gridColumn: "span 4", gridRow: "span 2" }}>
                <p className="eyebrow">Room</p>
                <div>
                  <h1 className="font-serif text-6xl leading-[0.95] tracking-tight">
                    {!state ? "Finding the room." : agents.length === 0 ? "An empty room." : `${agents.length === 1 ? "One agent" : `${agents.length} agents`},`}
                    {state && agents.length > 0 && (
                      <>
                        <br />
                        <em className="text-paper-2">{machines === 1 ? "one machine." : `${machines} machines.`}</em>
                      </>
                    )}
                  </h1>
                  <div className="mt-8 grid grid-cols-3 gap-4">
                    <Stat label="routed" value={room.routed} />
                    <Stat label="held" value={state?.held.length ?? 0} tone="hold" />
                    <Stat label="devices" value={state?.devices.filter((d) => !d.guest).length ?? 0} />
                  </div>
                </div>
              </div>
              <div className="tile tile-plain !p-2" style={{ gridColumn: "span 8", gridRow: "span 2" }}>
                <Mesh room={room} />
              </div>
              {state && (
                <>
                  <div className={`tile ${waiting ? "!border-hold/50" : ""}`} style={{ gridColumn: "span 5" }}>
                    <GatePanel room={room} now={now} />
                  </div>
                  <div className="tile" style={{ gridColumn: "span 7", gridRow: "span 2" }}>
                    <AgentsPanel room={room} />
                  </div>
                  <div className="tile" style={{ gridColumn: "span 5" }}>
                    <FeedPanel room={room} />
                  </div>
                </>
              )}
            </div>
          </main>
        ) : (
        <main className="flex-1">
          <section className="grid items-end gap-x-10 gap-y-6 pt-10 pb-2 lg:grid-cols-[minmax(0,19rem)_minmax(0,1fr)]">
            <div className="pb-6">
              <p className="eyebrow mb-4">Room</p>
              <h1 className="font-serif text-6xl leading-[0.95] tracking-tight sm:text-7xl">
                {!state ? (
                  <>Finding the <em className="text-paper-2">room.</em></>
                ) : agents.length === 0 ? (
                  <>An empty <em className="text-paper-2">room.</em></>
                ) : (
                  <>
                    {agents.length === 1 ? "One agent" : `${agents.length} agents`}
                    <br />
                    <em className="text-paper-2">{machines === 1 ? "one machine." : `${machines} machines.`}</em>
                  </>
                )}
              </h1>
              <div className="mt-10 grid grid-cols-3 gap-6">
                <Stat label="routed" value={room.routed} />
                <Stat label="held" value={state?.held.length ?? 0} tone="hold" />
                <Stat label="devices" value={state?.devices.filter((d) => !d.guest).length ?? 0} />
              </div>
            </div>
            <Mesh room={room} />
          </section>

          {/* Nothing below the mesh is drawn until the first snapshot: a panel that guesses is worse than one that waits. */}
          {state && (
            <section className="grid gap-x-10 gap-y-10 pt-6 pb-16 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
              <AgentsPanel room={room} />
              {/* On a narrow screen a held message outranks the roster: it moves above it. */}
              <div className={`flex flex-col gap-10 ${waiting ? "order-first lg:order-none" : ""}`}>
                <GatePanel room={room} now={now} />
                <FeedPanel room={room} />
              </div>
            </section>
          )}
        </main>
        )}

        <footer className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2 border-t border-line py-5 font-mono text-[11px] text-paper-4">
          <span>
            {state ? `v${state.version} · hub ${state.hub.endpoint}` : "connecting"}
          </span>
          <span className="truncate">{state ? `key ${state.hub.fingerprint.slice(0, 23)}…` : ""}</span>
          <span>mutual TLS 1.3 · no cloud · no account</span>
        </footer>
      </div>

      <AddAgent room={room} open={adding} onOpenChange={setAdding} />
      <CommandMenu room={room} open={menu} onOpenChange={setMenu} onAddAgent={() => setAdding(true)} layout={layout} onLayout={setLayout} />
      <Toaster
        position="bottom-right"
        theme="dark"
        toastOptions={{
          style: {
            background: "var(--ink-2)",
            border: "1px solid var(--line-strong)",
            color: "var(--paper)",
            borderRadius: "var(--radius-2)",
            fontFamily: "var(--font-ui)",
            fontSize: "13px",
          },
          actionButtonStyle: {
            background: "var(--signal)",
            color: "var(--signal-ink)",
            borderRadius: "var(--radius-1)",
            fontWeight: 600,
          },
        }}
      />
    </Tooltip.Provider>
  );
}
