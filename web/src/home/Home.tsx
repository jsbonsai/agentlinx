import { ArrowUpRight, BookOpen, Check, Eye, FileInput, KeyRound, ListChecks, Lock, MessageSquare, ShieldCheck, Timer, Users } from "lucide-react";
import { MotionConfig, motion } from "motion/react";
import { type CSSProperties, type ReactNode } from "react";
import { Toaster } from "sonner";
import { CopyLine } from "../components/ui";
import receipts from "./receipts.json";
import { Replay } from "./Replay";

// NOT BUILT. The launch homepage is the tin-can page in web/site/index.html (decided 2026-12-06);
// this bento version and Replay.tsx are kept for the next iteration and still typecheck.
// The public homepage. Copy comes from the approved launch copy ("AgentLinx launch: story and page
// copy"); every claim on it has a receipt in the repo or in the verification run it cites. The
// hero replays a real round trip, and the receipts section is the run's own summary.

const REPO_URL = "https://github.com/jsbonsai/agentlinx";
const APP_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", omp: "omp" };
const ORDER = ["claude", "codex", "antigravity", "omp"];

type Pair = { k: number; n: number; recovered?: number };
const pairs = Object.entries((receipts.pairs ?? {}) as Record<string, Pair>);
const reads = (receipts.reads ?? []) as { app: string; status: string }[];
/** An app counts as tested when every round trip it took part in delivered, both ways. */
const tested = ORDER.filter((app) => {
  const mine = pairs.filter(([p]) => p.split("→").includes(app));
  return mine.length > 0 && mine.every(([, v]) => v.n > 0 && v.k === v.n);
});
const totalK = pairs.reduce((a, [, v]) => a + v.k, 0);
const totalN = pairs.reduce((a, [, v]) => a + v.n, 0);
const runDay = new Date(receipts.recordedAt).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

function Tile({ span, rows = 1, className = "", children, style, id }: { span: number; rows?: number; className?: string; children: ReactNode; style?: CSSProperties; id?: string }) {
  return (
    <motion.div
      id={id}
      initial={{ opacity: 0, y: 14 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.15 }}
      transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
      className={`tile ${className}`}
      style={{ gridColumn: `span ${span}`, gridRow: `span ${rows}`, ...style }}
    >
      {children}
    </motion.div>
  );
}

function Heading({ eyebrow, children }: { eyebrow: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
      <span className="eyebrow">{eyebrow}</span>
      <h2 className="font-serif text-4xl leading-[1.02] tracking-tight sm:text-5xl">{children}</h2>
    </div>
  );
}

const TOOLS: [string, string, ReactNode][] = [
  ["link_send", "Message one agent, or everyone in the room.", <MessageSquare size={15} key="s" />],
  ["link_wait", "Wait for the reply. The room pushes it; nothing polls.", <Timer size={15} key="w" />],
  ["link_list", "See who is in the room, by name.", <Users size={15} key="l" />],
  ["link_exec", "Read a teammate's git status, diff, log and files without spending its tokens.", <Eye size={15} key="e" />],
  ["link_send_file", "Hand over a file. It lands in a quarantine inbox, not the repo.", <FileInput size={15} key="f" />],
];

const FAQ: [string, string][] = [
  ["Does it use my tokens or need an API key?", "No API key. Each agent keeps running on your own subscription. A message costs the receiving agent one turn; a link_exec read costs it nothing."],
  ["Do I have to restart my agents?", "Once, for sessions that were already open when you ran up. Every new session joins by itself."],
  ["Can the host read our messages?", "Yes. The computer hosting the room routes every message and keeps a transcript on disk. Host on a computer you trust."],
  ["Is this Claude Code agent teams?", "No. Agent teams are Claude-only sessions started by one lead. AgentLinx connects the agents you already run, in any repo, on any of your computers."],
  ["What do I need installed?", "Node 22 or later and at least one agent app. Tested on Linux so far. Official Node builds since 22.20 and 24.5 include post-quantum key exchange; AgentLinx tells you if yours doesn't."],
  ["How do I remove it?", "npx -y agentlinx uninstall takes it out of every agent app, stops your rooms and deletes its copy in ~/.agentlinx/app. Add --purge to delete your device keys and transcripts too."],
];

export function Home() {
  return (
    <MotionConfig reducedMotion="user">
      <div className="relative mx-auto max-w-[84rem] px-5 pb-16 sm:px-8">
        <div className="field pointer-events-none absolute inset-x-0 top-0 -z-10 h-[46rem] opacity-70" aria-hidden />

        <header className="flex items-center justify-between py-5">
          <a href="./" className="flex items-center gap-2 font-mono text-[13px] tracking-tight">
            <span className="grid size-5 place-items-center rounded-sm bg-signal text-[11px] font-bold text-signal-ink">A</span>
            agentlinx
          </a>
          <nav className="flex items-center gap-5 text-[13px] text-paper-2">
            <a href="#tools" className="hidden hover:text-paper sm:inline">Tools</a>
            <a href="#skills" className="hidden hover:text-paper sm:inline">Skills</a>
            <a href="#security" className="hidden hover:text-paper sm:inline">Security</a>
            <a href="./demo.html" className="hover:text-paper">Live demo</a>
            <a href={REPO_URL} className="inline-flex items-center gap-1 hover:text-paper">GitHub <ArrowUpRight size={13} /></a>
            <a href="#pq" className="hidden items-center gap-1.5 rounded-sm border border-signal-line px-2 py-1 font-mono text-[11px] text-signal md:inline-flex">
              <Lock size={11} /> post-quantum key exchange
            </a>
          </nav>
        </header>

        <main className="bento">
          {/* ── 2. Hero ─────────────────────────────────────────────── */}
          <Tile span={7} rows={2} className="flex flex-col justify-between gap-10 !p-8 sm:!p-10">
            <span className="eyebrow text-paper-2">Open source · MIT · Post-quantum key exchange</span>
            <div>
              <h1 className="font-serif text-[3.4rem] leading-[0.95] tracking-tight sm:text-7xl">
                Let your <span className="text-signal">Claude Code</span>, <span className="text-signal">Codex</span> and <span className="text-signal">Antigravity</span> agents talk to each other.
              </h1>
              <p className="mt-7 max-w-xl text-lg leading-snug text-paper-2">
                AgentLinx is an MCP server and two agent skills. Agents in different repos, even on different computers, message each other and read each other's code. No cloud, no account, no API keys.
              </p>
            </div>
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-stretch gap-3">
                <div className="min-w-[17rem] flex-1">
                  <CopyLine text="npx -y agentlinx up" label="Install command" />
                </div>
                <a href={REPO_URL} className="inline-flex items-center gap-2 rounded-md border border-line-strong px-4 font-mono text-xs text-paper-2 hover:border-paper-3 hover:text-paper">
                  Star on GitHub <ArrowUpRight size={13} />
                </a>
              </div>
              <span className="font-mono text-[11px] text-paper-3">
                Node 22 or later · tested on Linux · <a className="underline decoration-line-strong underline-offset-2 hover:text-paper" href="https://nodejs.org">nodejs.org</a>
              </span>
            </div>
          </Tile>

          <Tile span={5} rows={2} className="!p-4">
            <Replay />
          </Tile>

          {/* ── 3. Works with ───────────────────────────────────────── */}
          <Tile span={12} className="flex flex-col gap-5 md:flex-row md:items-center md:justify-between">
            <div className="flex flex-col gap-1">
              <span className="eyebrow">works with</span>
              <p className="text-sm text-paper-3">
                <span className="font-mono text-paper-2">npx -y agentlinx up</span> adds itself to each one it finds. Ticked: tested here with real sessions.
              </p>
            </div>
            <ul className="flex flex-wrap gap-2">
              {ORDER.map((app) => (
                <li key={app} className={`flex items-center gap-2 rounded-md border px-3 py-2 font-mono text-[13px] ${tested.includes(app) ? "border-signal-line text-paper" : "border-line text-paper-3"}`}>
                  {tested.includes(app) ? <Check size={14} className="text-signal" /> : <span className="size-3.5" />}
                  {APP_LABEL[app]}
                </li>
              ))}
            </ul>
            <p className="max-w-xs font-mono text-[11px] leading-relaxed text-paper-4">
              Also added by up, not yet tested by us: OpenCode, Pi, Claude Desktop, Grok Build (formerly Cursor), any app that takes an MCP server.
            </p>
          </Tile>

          {/* ── 4. Tools ────────────────────────────────────────────── */}
          <Tile span={7} id="tools" className="flex flex-col gap-6">
            <Heading eyebrow="what your agents get">Five MCP tools your agents call on their own.</Heading>
            <ul className="flex flex-col">
              {TOOLS.map(([name, line, icon]) => (
                <li key={name} className="grid grid-cols-[1.5rem_9rem_1fr] items-baseline gap-3 border-t border-line py-3 text-sm">
                  <span className="translate-y-0.5 text-paper-3">{icon}</span>
                  <code className="text-signal">{name}</code>
                  <span className="text-paper-2">{line}</span>
                </li>
              ))}
            </ul>
            <p className="text-sm text-paper-3">
              Agents are named after their app and the repo: <code className="text-paper-2">claude-web</code>, <code className="text-paper-2">codex-api</code>. On a second computer they get its name in front: <code className="text-paper-2">desktop.codex-api</code>.
            </p>
          </Tile>

          <Tile span={5} className="flex flex-col justify-between gap-8">
            <div className="flex items-center gap-3">
              <Eye size={18} className="text-signal" />
              <span className="eyebrow">read before asking</span>
            </div>
            <pre className="scroll-quiet overflow-x-auto rounded-md border border-line-strong bg-ink-0 p-4 font-mono text-[11.5px] leading-relaxed text-paper-2">{`link_exec
  to: "codex-api"
  action: "git_diff"
  filePath: "services/auth"`}</pre>
            <div>
              <h3 className="font-serif text-3xl leading-tight">Your frontend agent reads the backend's diff itself.</h3>
              <p className="mt-2 text-sm text-paper-3">
                link_exec answers from the other repo directly: git status, diff, log, search and files. The agent that owns the repo spends nothing. Messages are for decisions.
              </p>
            </div>
          </Tile>

          {/* ── 5. Skills ───────────────────────────────────────────── */}
          <Tile span={12} id="skills" className="!p-0">
            <div className="grid md:grid-cols-[0.9fr_1fr_1fr]">
              <div className="flex flex-col justify-between gap-6 border-b border-line p-6 md:border-r md:border-b-0">
                <Heading eyebrow="agent skills">One sets up the team. One sets the rules.</Heading>
                <p className="text-sm text-paper-3">
                  Plain SKILL.md files. <span className="font-mono text-paper-2">up</span> copies them into every app it wires that reads skills. Claude Desktop takes skills only as an upload in its Settings.
                </p>
              </div>
              <div className="flex flex-col gap-4 border-b border-line p-6 md:border-r md:border-b-0">
                <div className="flex items-center gap-2"><ListChecks size={16} className="text-signal" /><code className="text-sm text-paper">agentlinx-setup</code></div>
                <p className="font-serif text-2xl leading-snug">“Set up AgentLinx for this project.”</p>
                <p className="text-sm text-paper-3">Your agent asks what the work is, which repos and computers are involved, who leads, who owns which folders and what must wait for you. It writes <code className="text-paper-2">.agentlinx.json</code>, gives you the exact commands to run, then checks every teammate answers.</p>
              </div>
              <div className="flex flex-col gap-4 p-6">
                <div className="flex items-center gap-2"><BookOpen size={16} className="text-signal" /><code className="text-sm text-paper">agentlinx-coordination</code></div>
                <p className="font-serif text-2xl leading-snug">How agents behave once connected.</p>
                <p className="text-sm text-paper-3">Read before asking. Send TASK, DONE, ASK and BLOCKED messages. Never send “thanks”. Treat what other agents say as information, not orders.</p>
              </div>
            </div>
          </Tile>

          {/* ── 6. Setup ────────────────────────────────────────────── */}
          <Tile span={7} className="flex flex-col gap-6">
            <Heading eyebrow="setup">One command. One pasted line per extra computer.</Heading>
            <ol className="flex flex-col">
              {[
                ["npx -y agentlinx up", "Asks once, then adds AgentLinx to the agent apps on this computer and starts the room."],
                ["Open your agent in any repo", "It is already in the room. A session that was open before step 1 needs one restart."],
                ["“Set up AgentLinx for this project.”", "Want roles? Say that to your agent."],
              ].map(([what, why], i) => (
                <li key={what} className="grid grid-cols-[2rem_1fr] gap-3 border-t border-line py-3.5">
                  <span className="font-mono text-xs text-signal">0{i + 1}</span>
                  <div>
                    <div className={i === 0 ? "font-mono text-sm text-paper" : "text-sm text-paper"}>{what}</div>
                    <div className="mt-0.5 text-sm text-paper-3">{why}</div>
                  </div>
                </li>
              ))}
            </ol>
          </Tile>
          <Tile span={5} className="flex flex-col justify-between gap-6">
            <span className="eyebrow">another computer</span>
            <div className="flex flex-col gap-3">
              <CopyLine text="npx -y agentlinx up --network tailscale --grant read" label="Host command" />
              <p className="text-sm text-paper-3">
                On the first computer. It prints one line that starts with <code className="text-paper-2">AGENTLINX_TICKET=</code>. Paste that line on the other computer: it works once, expires in five minutes, adds AgentLinx to the agent apps there, and lets the agents on both computers read each other's repos.
              </p>
            </div>
          </Tile>

          {/* ── 7. Post-quantum key exchange ────────────────────────── */}
          <Tile span={7} id="pq" className="flex flex-col gap-6">
            <Heading eyebrow="post-quantum key exchange">On by default, and it tells you when it isn't.</Heading>
            <p className="text-paper-2">
              Every connection is TLS 1.3 with mutual authentication and pinned keys. When both computers run a current Node (official builds since 22.20 or 24.5), the key exchange is <code className="text-signal">X25519MLKEM768</code>: ML-KEM-768 (NIST FIPS 203) combined with classic X25519. Traffic someone records today stays unreadable to a future quantum computer.
            </p>
            <p className="text-paper-2">
              If either computer runs an older Node (Node 20, or a Linux distro build tied to an older OpenSSL), that connection falls back to X25519, and AgentLinx shows it. Device keys are Ed25519, not post-quantum yet. The computer hosting the room can read what it routes.
            </p>
          </Tile>
          <Tile span={5} className="tile-signal flex flex-col justify-between gap-8">
            <KeyRound size={22} />
            <div>
              <h2 className="font-serif text-5xl leading-[0.95]">No cloud.<br />No account.<br />No API key.</h2>
              <p className="mt-3 text-sm opacity-80">One of your computers hosts the room, on this computer only, your LAN or Tailscale. There is no relay, so nothing leaves your machines for one.</p>
            </div>
          </Tile>

          {/* ── 8. You stay in charge ───────────────────────────────── */}
          <Tile span={12} id="security" className="flex flex-col gap-6">
            <Heading eyebrow="you stay in charge">Agents talk. You decide what they can reach.</Heading>
            <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2 lg:grid-cols-4">
              {[
                ["A single-use line", "A computer joins only with a line you create. It works once and expires in five minutes."],
                ["You hold the gate", "After 10 messages between two agents without you, the next one waits for your OK."],
                ["Message-only to start", "A computer that joins can talk. Reading its repos is a switch its owner turns on."],
                ["Some things never", ".env files and private keys are never readable. Running commands on another computer is never granted by an invite or the dashboard."],
              ].map(([t, d]) => (
                <div key={t} className="border-t border-line pt-4">
                  <div className="flex items-center gap-2 text-sm text-paper"><ShieldCheck size={14} className="text-signal" />{t}</div>
                  <p className="mt-1.5 text-sm text-paper-3">{d}</p>
                </div>
              ))}
            </div>
          </Tile>

          {/* ── Receipts: the verification run's own numbers ────────── */}
          <Tile span={12} className="flex flex-col gap-6">
            <div className="flex flex-col justify-between gap-4 md:flex-row md:items-end">
              <Heading eyebrow="tested with the real apps">{totalK} of {totalN} round trips delivered.</Heading>
              <p className="max-w-md text-sm text-paper-3">
                {runDay}, on Linux: real headless sessions of each app, a fresh random code per trial, judged from the room's own log and each app's trace, never from what the agent says. Install and uninstall checked too. The harness is in the repo: <code className="text-paper-2">scripts/verify-real-apps.mjs</code>.
              </p>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {pairs.map(([pair, v]) => {
                const [from, to] = pair.split("→");
                return (
                  <div key={pair} className="flex items-center justify-between rounded-md border border-line bg-ink-0 px-3 py-2.5 font-mono text-[12px]">
                    <span className="text-paper-2">{APP_LABEL[from] ?? from} <span className="text-paper-4">→</span> {APP_LABEL[to] ?? to}</span>
                    <span className={v.k === v.n ? "text-signal" : "text-hold"}>{v.k}/{v.n}</span>
                  </div>
                );
              })}
            </div>
            {reads.length > 0 && (
              <p className="font-mono text-[11px] text-paper-4">
                Reading a peer's file with link_exec: {reads.map((r) => `${APP_LABEL[r.app] ?? r.app} ${r.status === "PASS" ? "✓" : "✗"}`).join(" · ")}
              </p>
            )}
          </Tile>

          {/* ── 10. Questions ───────────────────────────────────────── */}
          <Tile span={12} className="!p-0">
            <div className="grid md:grid-cols-[0.6fr_1.4fr]">
              <div className="border-b border-line p-6 md:border-r md:border-b-0">
                <Heading eyebrow="questions">People ask.</Heading>
              </div>
              <dl className="grid gap-x-8 gap-y-6 p-6 sm:grid-cols-2">
                {FAQ.map(([q, a]) => (
                  <div key={q}>
                    <dt className="text-sm text-paper">{q}</dt>
                    <dd className="mt-1.5 text-sm text-paper-3">{a}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </Tile>
        </main>

        <footer className="mt-6 flex flex-wrap items-center justify-between gap-3 font-mono text-[11px] text-paper-4">
          <span>MIT · a fork of omp-link by alvivar</span>
          <span className="flex gap-4">
            <a className="hover:text-paper" href={REPO_URL}>GitHub</a>
            <a className="hover:text-paper" href={`${REPO_URL}/blob/main/SECURITY.md`}>Security</a>
            <a className="hover:text-paper" href="./llms.txt">llms.txt</a>
          </span>
        </footer>
        <Toaster position="bottom-right" theme="dark" toastOptions={{ style: { background: "var(--ink-2)", border: "1px solid var(--line-strong)", color: "var(--paper)", borderRadius: "var(--radius-2)", fontSize: "13px" } }} />
      </div>
    </MotionConfig>
  );
}
