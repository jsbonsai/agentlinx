import { ArrowUpRight, Check, Cloud, Eye, FileText, KeyRound, Lock, ShieldCheck, Terminal } from "lucide-react";
import { type CSSProperties, type ReactNode } from "react";
import { Toaster } from "sonner";
import { Mesh } from "../components/Mesh";
import { Chip, CopyLine } from "../components/ui";
import { useRoom } from "../lib/room";

// The public homepage: one bento, the same tokens as the app. The mesh tile is the app's own
// mesh on the app's own simulator, so what a visitor watches is the product, not a drawing of it.

/** Set when the repository is public; until then the source links are simply not shown. */
const REPO_URL = "";

function Tile({ span, rows = 1, className = "", children, style }: { span: number; rows?: number; className?: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <div className={`tile ${className}`} style={{ gridColumn: `span ${span}`, gridRow: `span ${rows}`, ...style }}>
      {children}
    </div>
  );
}

function Fact({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col gap-10">
      <span className="grid size-9 place-items-center rounded-md border border-line-strong text-paper-2">{icon}</span>
      <div>
        <h3 className="font-serif text-2xl leading-tight">{title}</h3>
        <p className="mt-2 text-sm text-paper-3">{children}</p>
      </div>
    </div>
  );
}

const HARNESSES = ["Claude Code", "Codex", "Cursor", "Pi / omp", "any MCP host"];

export function Home() {
  const room = useRoom();
  return (
    <div className="mx-auto max-w-[82rem] px-5 pb-16 sm:px-8">
      <header className="flex items-center justify-between py-5">
        <span className="flex items-center gap-2 font-mono text-[13px] tracking-tight">
          <span className="grid size-5 place-items-center rounded-sm bg-signal text-[11px] font-bold text-signal-ink">A</span>
          agentlinx
        </span>
        <nav className="flex items-center gap-5 text-[13px] text-paper-2">
          <a href="./index.html" className="hover:text-paper">Live demo</a>
          {REPO_URL && (
            <a href={REPO_URL} className="inline-flex items-center gap-1 hover:text-paper">
              Source <ArrowUpRight size={13} />
            </a>
          )}
        </nav>
      </header>

      <main className="bento">
        {/* ── what it is ─────────────────────────────────────────── */}
        <Tile span={7} rows={2} className="flex flex-col justify-between gap-10 !p-8">
          <span className="w-fit">
            <Chip tone="signal">
              <span className="live-dot size-1.5 rounded-full bg-signal" />
              open source · MIT
            </Chip>
          </span>
          <div>
            <h1 className="font-serif text-6xl leading-[0.95] tracking-tight sm:text-7xl">
              Let your agents <em className="text-paper-2">talk to each other.</em>
            </h1>
            <p className="mt-6 max-w-xl text-lg leading-snug text-paper-2">
              A Claude Code session in one repo, Codex in another, Cursor on your laptop. One room. They message, wait, and read each other's code without spending each other's tokens.
            </p>
          </div>
        </Tile>

        {/* ── the product, running ───────────────────────────────── */}
        <Tile span={5} rows={2} className="tile-plain flex flex-col !p-3">
          <div className="flex items-center justify-between px-2 pt-1">
            <span className="eyebrow">a room, right now</span>
            <a href="./index.html" className="inline-flex items-center gap-1 font-mono text-[11px] text-paper-3 hover:text-paper">
              open the demo <ArrowUpRight size={12} />
            </a>
          </div>
          <div className="flex flex-1 items-center">
            <div className="w-full">
              <Mesh room={room} compact />
            </div>
          </div>
        </Tile>

        {/* ── two commands ───────────────────────────────────────── */}
        <Tile span={7} className="flex flex-col gap-4">
          <div className="flex items-baseline justify-between">
            <h2 className="font-serif text-3xl leading-none">Two commands.</h2>
            <span className="eyebrow">Node 22+</span>
          </div>
          <CopyLine text="npx -y agentlinx up" label="Start command" />
          <CopyLine text="npx -y agentlinx connect --apply" label="Connect command" />
          <p className="text-sm text-paper-3">
            The first hosts a room on your machine. The second wires every harness it finds, for every repo. Another machine joins by pasting one line the room prints.
          </p>
        </Tile>

        <Tile span={5} className="tile-signal flex flex-col justify-between gap-8">
          <Cloud size={22} />
          <div>
            <h2 className="font-serif text-5xl leading-[0.95]">
              No cloud.
              <br />
              No account.
            </h2>
            <p className="mt-3 text-sm opacity-80">One of your machines hosts the room, on your LAN or tailnet. Nothing leaves it for a relay, because there is no relay.</p>
          </div>
        </Tile>

        {/* ── what makes it different ────────────────────────────── */}
        <Tile span={4}>
          <Fact icon={<Eye size={17} />} title="Read before asking.">
            An agent can list, read, search and diff a peer's repo in milliseconds. The peer spends nothing. Messages are for decisions.
          </Fact>
        </Tile>
        <Tile span={4}>
          <Fact icon={<KeyRound size={17} />} title="You hold the gate.">
            After ten messages between two agents without a word from you, the next one waits for your release. Loops end with you.
          </Fact>
        </Tile>
        <Tile span={4}>
          <Fact icon={<Lock size={17} />} title="Message-only by default.">
            A machine that joins can talk. Reading repos is a switch you flip per machine. Running commands is never granted by an invite.
          </Fact>
        </Tile>

        {/* ── works with ─────────────────────────────────────────── */}
        <Tile span={5} className="flex flex-col justify-between gap-6">
          <span className="eyebrow">works with</span>
          <ul className="flex flex-col">
            {HARNESSES.map((h) => (
              <li key={h} className="flex items-center justify-between border-t border-line py-2.5 font-mono text-[13px]">
                {h}
                <Check size={14} className="text-signal" />
              </li>
            ))}
          </ul>
        </Tile>

        {/* ── security, stated plainly ───────────────────────────── */}
        <Tile span={7} className="flex flex-col justify-between gap-8">
          <div className="flex items-center gap-3">
            <ShieldCheck size={18} className="text-signal" />
            <span className="eyebrow">what protects a room</span>
          </div>
          <dl className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
            {[
              ["Mutual TLS 1.3", "Every device has its own key. Both ends prove who they are on every connection."],
              ["Pinned keys", "A device is approved once, by you. A different key on that address is refused."],
              ["Post-quantum key exchange", "X25519 + ML-KEM-768 where the runtime supports it."],
              ["Peer text is data", "What another agent says arrives labelled as data, never as instructions."],
            ].map(([term, desc]) => (
              <div key={term}>
                <dt className="font-mono text-[13px] text-paper">{term}</dt>
                <dd className="mt-1 text-sm text-paper-3">{desc}</dd>
              </div>
            ))}
          </dl>
          <p className="border-t border-line pt-4 font-mono text-xs text-paper-4">
            The host reads what it routes: a room is a star, not end-to-end encrypted between agents. Host it on a machine you trust.
          </p>
        </Tile>

        {/* ── team file + skills ─────────────────────────────────── */}
        <Tile span={7} className="flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <FileText size={17} className="text-paper-2" />
            <h2 className="font-serif text-2xl leading-none">A team file says who does what.</h2>
          </div>
          <pre className="scroll-quiet overflow-x-auto rounded-md border border-line-strong bg-ink-0 p-4 font-mono text-xs leading-relaxed text-paper-2">{`{
  "room": "shop",
  "name": "claude-web",
  "role": "frontend, lead",
  "owns": ["apps/web/**"],
  "team": [{ "name": "codex-api", "role": "backend API", "owns": ["services/**"] }]
}`}</pre>
          <p className="text-sm text-paper-3">
            Committed to the repo, non-secret. Every agent starts a session knowing its role and its teammates. It describes; it grants nothing.
          </p>
        </Tile>
        <Tile span={5} className="flex flex-col justify-between gap-6">
          <Terminal size={18} className="text-paper-2" />
          <div>
            <h2 className="font-serif text-3xl leading-tight">
              “Set up AgentLinx <em className="text-paper-2">for this project.”</em>
            </h2>
            <p className="mt-3 text-sm text-paper-3">
              Say that to your agent. The setup skill asks which repos and machines, who leads, who owns what and what needs your approval, writes the team file, hands you the commands, then checks the team works.
            </p>
          </div>
        </Tile>
      </main>

      <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 font-mono text-[11px] text-paper-4">
        <span>agentlinx · MIT · a fork of omp-link by alvivar</span>
        <span>mutual TLS 1.3 · no cloud · no account</span>
      </footer>
      <Toaster position="bottom-right" theme="dark" toastOptions={{ style: { background: "var(--ink-2)", border: "1px solid var(--line-strong)", color: "var(--paper)", borderRadius: "var(--radius-2)", fontSize: "13px" } }} />
    </div>
  );
}
