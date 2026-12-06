import { AnimatePresence, motion, useInView, useReducedMotion } from "motion/react";
import { RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import data from "./replay-data.json";

// The hero: one real round trip between two agent apps, replayed from the traces the apps
// themselves recorded during a verification run (scripts/verify-real-apps.mjs, turned into
// replay-data.json by scripts/homepage-replay.mjs). Tool names, arguments and outputs are the
// recorded ones; long outputs are trimmed for the pane, never rewritten.

type Call = { tool: string; args: Record<string, unknown>; output: string | null; isError: boolean };
type Side = "sender" | "receiver";
type Step =
  | { kind: "call"; side: Side; call: Call; pending?: boolean }
  | { kind: "result"; side: Side; call: Call }
  | { kind: "packet"; from: Side; label: string };

const APP_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", omp: "omp" };

/** What the model was shown, as one readable line: the text form if the result carries one. */
function shown(output: string | null): string {
  if (!output) return "";
  try {
    const j = JSON.parse(output);
    if (j && typeof j === "object") {
      if (typeof j.text === "string") return j.text;
      if (Array.isArray(j.messages)) return j.messages.map((m: { from?: string; text?: string }) => `from ${m.from}: "${m.text}"`).join("\n");
    }
  } catch {}
  return output;
}

function trim(s: string, n = 150): string {
  const one = s.replace(/\n(\d+ messages? waiting.*)$/s, "").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

function argLine(args: Record<string, unknown>): string {
  return Object.entries(args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("  ");
}

/** The round trip as steps, found by content: the PING send and the PONG send. */
function buildSteps(): Step[] {
  const ping = `PING-${data.nonce}`;
  const pong = `PONG-${data.nonce}`;
  const s = data.sender.calls as Call[];
  const r = data.receiver.calls as Call[];
  const sSend = s.find((c) => c.tool === "link_send" && String(c.args.message ?? "").includes(ping));
  const sWait = s.find((c) => c.tool === "link_wait" && shown(c.output).includes(pong));
  const rWait = r.find((c) => c.tool === "link_wait" && shown(c.output).includes(ping));
  const rSend = r.find((c) => c.tool === "link_send" && String(c.args.message ?? "").includes(pong));
  if (!sSend || !sWait || !rWait || !rSend) return [];
  return [
    { kind: "call", side: "receiver", call: rWait, pending: true },
    { kind: "call", side: "sender", call: sSend },
    { kind: "result", side: "sender", call: sSend },
    { kind: "packet", from: "sender", label: ping },
    { kind: "result", side: "receiver", call: rWait },
    { kind: "call", side: "receiver", call: rSend },
    { kind: "result", side: "receiver", call: rSend },
    { kind: "call", side: "sender", call: sWait, pending: true },
    { kind: "packet", from: "receiver", label: pong },
    { kind: "result", side: "sender", call: sWait },
  ];
}

const STEP_MS = 1100;

function Line({ step }: { step: Step }) {
  if (step.kind === "call") {
    return (
      <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }} className="leading-relaxed">
        <span className="text-paper-4 select-none">› </span>
        <span className="text-signal">{step.call.tool}</span>
        <span className="text-paper-2">  {argLine(step.call.args)}</span>
      </motion.div>
    );
  }
  if (step.kind === "result") {
    const text = trim(shown(step.call.output));
    return (
      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.4 }} className={`mb-2 border-l pl-2.5 leading-relaxed whitespace-pre-wrap ${step.call.isError ? "border-stop text-stop" : "border-line-strong text-paper-3"}`}>
        {text}
      </motion.div>
    );
  }
  return null;
}

function Pane({ side, steps, active }: { side: Side; steps: Step[]; active: boolean }) {
  const who = data[side];
  const waiting = steps.length > 0 && steps[steps.length - 1].kind === "call" && (steps[steps.length - 1] as { pending?: boolean }).pending;
  return (
    <div className={`flex min-h-0 flex-1 flex-col rounded-md border bg-ink-0 transition-colors duration-500 ${active ? "border-signal-line" : "border-line-strong"}`}>
      <div className="flex items-center justify-between border-b border-line px-3 py-2">
        <span className="font-mono text-[11px] text-paper">{APP_LABEL[who.app] ?? who.app}</span>
        <span className="font-mono text-[11px] text-paper-3">{who.name}</span>
      </div>
      <div className="scroll-quiet min-h-[7.5rem] flex-1 overflow-hidden px-3 py-2.5 font-mono text-[11.5px]">
        {steps.map((st, i) => <Line key={i} step={st} />)}
        {waiting && (
          <span className="inline-flex items-center gap-1.5 text-paper-4">
            <span className="live-dot size-1.5 rounded-full bg-signal" /> waiting for a message
          </span>
        )}
      </div>
    </div>
  );
}

export function Replay() {
  const steps = useMemo(buildSteps, []);
  const reduce = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, { amount: 0.35 });
  const [n, setN] = useState(0);
  const [run, setRun] = useState(0);

  useEffect(() => {
    if (reduce) { setN(steps.length); return; }
    if (!inView) return;
    if (n >= steps.length) return;
    const t = setTimeout(() => setN((x) => x + 1), n === 0 ? 500 : STEP_MS);
    return () => clearTimeout(t);
  }, [n, inView, reduce, steps.length, run]);

  if (steps.length === 0) return null;
  const shownSteps = steps.slice(0, n);
  const packet = shownSteps.length && shownSteps[shownSteps.length - 1].kind === "packet" ? (shownSteps[shownSteps.length - 1] as Extract<Step, { kind: "packet" }>) : null;
  const last = shownSteps[shownSteps.length - 1];
  const activeSide: Side | null = last ? (last.kind === "packet" ? (last.from === "sender" ? "receiver" : "sender") : last.side) : null;
  const of = (side: Side) => shownSteps.filter((st) => st.kind !== "packet" && st.side === side);
  const day = new Date(data.source.recordedAt).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

  return (
    <div ref={ref} className="flex h-full flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className="eyebrow">a real round trip, replayed</span>
        <button
          onClick={() => { setN(0); setRun((x) => x + 1); }}
          className="inline-flex items-center gap-1.5 font-mono text-[11px] text-paper-3 hover:text-paper"
          aria-label="Replay from the start"
        >
          <RotateCcw size={12} /> replay
        </button>
      </div>
      <div className="relative flex flex-1 flex-col gap-3">
        <Pane side="sender" steps={of("sender")} active={activeSide === "sender"} />
        <div className="relative h-6" aria-hidden>
          <div className="absolute inset-x-6 top-1/2 h-px bg-line-strong" />
          <AnimatePresence>
            {packet && (
              <motion.div
                key={`${run}-${packet.label}`}
                initial={{ left: packet.from === "sender" ? "8%" : "80%", opacity: 0 }}
                animate={{ left: packet.from === "sender" ? "80%" : "8%", opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.9, ease: [0.65, 0, 0.35, 1] }}
                className="absolute top-1/2 -translate-y-1/2 rounded-sm bg-signal px-1.5 py-0.5 font-mono text-[10px] font-semibold text-signal-ink shadow-[0_0_24px_rgba(200,240,49,0.35)]"
              >
                {packet.label}
              </motion.div>
            )}
          </AnimatePresence>
          <span className="absolute top-1/2 left-0 -translate-y-1/2 font-mono text-[10px] text-paper-4">room</span>
        </div>
        <Pane side="receiver" steps={of("receiver")} active={activeSide === "receiver"} />
      </div>
      <p className="font-mono text-[10.5px] leading-relaxed text-paper-4">
        Recorded {day} by our test harness: {APP_LABEL[data.sender.app]} and {APP_LABEL[data.receiver.app]} in two repos on one computer, a random code each way. Tool calls and outputs as the apps logged them; long lines trimmed.
      </p>
    </div>
  );
}
