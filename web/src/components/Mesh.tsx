import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Room } from "../lib/room";
import type { Agent, Outcome } from "../lib/types";

// The room, drawn: the hub in the middle, every agent on a ring around it, grouped by machine.
// A message is a dot that travels sender → hub → recipient, because that is the real path: the
// hub routes everything. A held message stops at the hub and waits there.

interface Frame {
  w: number;
  h: number;
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  /** Narrow screens: labels sit under their node, centred, and drop the second line. */
  compact: boolean;
}

// Two drawings of the same room. An SVG scales as a picture, so a wide canvas squeezed onto a
// phone turns its labels into specks; the compact frame is drawn for that width instead.
const WIDE: Frame = { w: 1000, h: 500, cx: 500, cy: 256, rx: 330, ry: 172, compact: false };
const COMPACT: Frame = { w: 400, h: 430, cx: 200, cy: 205, rx: 140, ry: 150, compact: true };

interface Point {
  x: number;
  y: number;
  angle: number;
}

interface Pulse {
  id: number;
  from: Point;
  to: Point | null;
  outcome: Outcome;
}

const COLOR: Record<Outcome, string> = {
  delivered: "var(--signal)",
  released: "var(--signal)",
  held: "var(--hold)",
  denied: "var(--stop)",
  "not-delivered": "var(--stop)",
};

function layout(agents: Agent[], f: Frame): Map<string, Point> {
  const ring = agents
    .filter((a) => a.kind !== "hub")
    .sort((a, b) => (a.principalId === b.principalId ? a.name.localeCompare(b.name) : a.local ? -1 : b.local ? 1 : a.machine.localeCompare(b.machine)));
  const points = new Map<string, Point>();
  const n = ring.length;
  ring.forEach((agent, i) => {
    // Start at the upper left and go clockwise, leaving the very top and bottom clear for labels.
    const angle = n === 1 ? -Math.PI / 2 : -Math.PI * 0.92 + (i / n) * Math.PI * 2 + (Math.PI * 2) / n / 2;
    points.set(agent.name, { x: f.cx + Math.cos(angle) * f.rx, y: f.cy + Math.sin(angle) * f.ry, angle });
  });
  return points;
}

export function Mesh({ room, compact: forceCompact = false }: { room: Room; compact?: boolean }) {
  const agents = room.state?.agents ?? [];
  const hub = agents.find((a) => a.kind === "hub");
  // `compact` forces the small drawing for a narrow container on a wide screen (a homepage tile).
  const [frame, setFrame] = useState<Frame>(() => (forceCompact || window.matchMedia("(max-width: 640px)").matches ? COMPACT : WIDE));
  useEffect(() => {
    if (forceCompact) return;
    const query = window.matchMedia("(max-width: 640px)");
    const onChange = () => setFrame(query.matches ? COMPACT : WIDE);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, [forceCompact]);
  const { w: W, h: H, cx: CX, cy: CY, rx: RX, ry: RY, compact } = frame;
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const points = useMemo(() => layout(agents, frame), [agents, frame]);
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const [holding, setHolding] = useState(false);
  const nextId = useRef(0);

  useEffect(() => setHolding((room.state?.held.length ?? 0) > 0), [room.state?.held.length]);

  useEffect(
    () =>
      room.onEvent((event) => {
        if (event.event !== "routed") return;
        const center: Point = { x: frameRef.current.cx, y: frameRef.current.cy, angle: 0 };
        const from = pointsRef.current.get(event.from) ?? center;
        const to = event.outcome === "delivered" || event.outcome === "released" ? (pointsRef.current.get(event.to) ?? center) : null;
        nextId.current += 1;
        const pulse: Pulse = { id: nextId.current, from, to, outcome: event.outcome };
        // A burst never floods the canvas: the newest dozen are enough to read as traffic.
        setPulses((p) => [...p.slice(-11), pulse]);
      }),
    [room],
  );

  const ring = agents.filter((a) => a.kind !== "hub");

  return (
    <div className="relative">
      <div className="field pointer-events-none absolute inset-0" aria-hidden />
      <svg viewBox={`0 0 ${W} ${H}`} className="relative block h-auto w-full" role="img" aria-label={`Room mesh: ${ring.length} agents connected through the hub`}>
        {/* orbit */}
        <ellipse cx={CX} cy={CY} rx={RX} ry={RY} fill="none" stroke="var(--line)" strokeDasharray="2 7" />

        {/* spokes */}
        {ring.map((a) => {
          const p = points.get(a.name)!;
          return <line key={`s-${a.name}`} x1={CX} y1={CY} x2={p.x} y2={p.y} stroke="var(--line-strong)" strokeWidth={1} />;
        })}

        {/* traffic */}
        <AnimatePresence>
          {pulses.map((p) => (
            <motion.circle
              key={p.id}
              r={4.5}
              fill={COLOR[p.outcome]}
              initial={{ cx: p.from.x, cy: p.from.y, opacity: 0 }}
              animate={
                p.to
                  ? { cx: [p.from.x, CX, p.to.x], cy: [p.from.y, CY, p.to.y], opacity: [0, 1, 1, 0] }
                  : { cx: [p.from.x, CX], cy: [p.from.y, CY], opacity: [0, 1, 0] }
              }
              transition={{ duration: p.to ? 1.15 : 0.7, ease: [0.65, 0, 0.35, 1], times: p.to ? undefined : [0, 0.6, 1] }}
              onAnimationComplete={() => setPulses((all) => all.filter((x) => x.id !== p.id))}
              style={{ filter: `drop-shadow(0 0 6px ${COLOR[p.outcome]})` }}
            />
          ))}
        </AnimatePresence>

        {/* hub */}
        <g>
          {holding && (
            <motion.circle
              cx={CX}
              cy={CY}
              fill="none"
              stroke="var(--hold)"
              strokeWidth={1.5}
              initial={{ r: 22, opacity: 0.9 }}
              animate={{ r: 46, opacity: 0 }}
              transition={{ duration: 1.8, repeat: Infinity, ease: "easeOut" }}
            />
          )}
          <circle cx={CX} cy={CY} r={22} fill="var(--ink-0)" stroke={holding ? "var(--hold)" : "var(--signal)"} strokeWidth={1.5} />
          <circle cx={CX} cy={CY} r={5} fill={holding ? "var(--hold)" : "var(--signal)"} />
          <text x={CX} y={CY + 44} textAnchor="middle" className="fill-paper-2 font-mono" fontSize={12}>
            {hub?.name ?? "hub"}
          </text>
          <text x={CX} y={CY + 60} textAnchor="middle" className="fill-paper-4 font-mono" fontSize={10} letterSpacing="0.14em">
            {holding ? "HOLDING FOR YOU" : "HUB"}
          </text>
        </g>

        {/* agents */}
        {ring.map((a) => {
          const p = points.get(a.name)!;
          const right = Math.cos(p.angle) >= 0;
          const tx = p.x + (right ? 16 : -16);
          const remote = a.kind !== "local";
          const below = Math.sin(p.angle) >= 0;
          return (
            <g key={a.name}>
              <circle cx={p.x} cy={p.y} r={compact ? 6 : 7} fill={remote ? "var(--ink-0)" : "var(--paper)"} stroke="var(--paper)" strokeWidth={1.5} />
              {compact ? (
                <text x={Math.min(Math.max(p.x, 62), W - 62)} y={p.y + (below ? 22 : -14)} textAnchor="middle" className="fill-paper font-mono" fontSize={11}>
                  {a.name.length > 18 ? `${a.name.slice(0, 17)}…` : a.name}
                </text>
              ) : (
                <>
                  <text x={tx} y={p.y - 1} textAnchor={right ? "start" : "end"} className="fill-paper font-mono" fontSize={13}>
                    {a.name}
                  </text>
                  <text x={tx} y={p.y + 15} textAnchor={right ? "start" : "end"} className="fill-paper-3 font-mono" fontSize={10.5}>
                    {a.workspace ? `${a.workspace} · ` : ""}
                    {a.machine}
                  </text>
                </>
              )}
            </g>
          );
        })}

        {room.state && ring.length === 0 && (
          <text x={CX} y={CY - 70} textAnchor="middle" className="fill-paper-3 font-serif italic" fontSize={24}>
            Waiting for the first agent.
          </text>
        )}
      </svg>
    </div>
  );
}
