// Build-time rendering of the homepage's evidence sections, from the files
// scripts/homepage-replay.mjs writes out of one real-app verification run:
//   web/src/home/replay-data.json  one round trip: each app's AgentLinx tool calls and results
//   web/src/home/receipts.json     that run's verdict, counts per ordered pair, per-app checks
// The page is static HTML; nothing here runs in the visitor's browser. When the run is not a full,
// passing one, the page carries a DRAFT banner instead of quietly showing weaker evidence.

export type Call = { tool: string; args: Record<string, unknown>; output: string | null; isError: boolean };
type Side = { app: string; name: string; calls: Call[] };
export type ReplayData = { nonce: string; sender: Side; receiver: Side; source: { run: string; trial: string; recordedAt: string; repoCommit?: string | null; apps?: Record<string, string> } };
type Pair = { k: number; n: number; recovered?: number };
type Check = { app: string; status: string };
/** An app that could not run against this package, shown with its results from an earlier run. */
export type Carried = {
  run: string; verdict: string; recordedAt: string; repoCommit: string | null; tarballSha256: string; version: string | null;
  pairs: Record<string, Pair>; quotaBlocked: number; otherFailures: number; reads: Check[]; loads: Check[]; changedFiles: string[];
};
export type Receipts = {
  run: string; verdict: string; scope: string; counts: Record<string, number>; recordedAt: string;
  repoCommit: string | null; repoDirty?: number | null; tarballSha256?: string | null; apps: Record<string, string>;
  pairs: Record<string, Pair>; reads: Check[]; loads: Check[]; uninstall: { check: string; status: string }[];
  carried?: Record<string, Carried>;
};

export const APP_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity", omp: "omp" };
const ORDER = ["claude", "codex", "antigravity", "omp"];
const UNTESTED_ALSO = ["OpenCode", "Pi", "Claude Desktop", "Grok Build (formerly Cursor)"];

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
const label = (app: string) => APP_LABEL[app] ?? app;
// Apps report versions as their --version prints them ("2.1.337 (Claude Code)", "codex-cli 0.172.0",
// "omp/19.4.1"); the page shows the version number after the app's own label.
const version = (raw: string | undefined) => (raw ? (/\d+\.\d+(?:\.\d+)?/.exec(raw)?.[0] ?? raw) : "");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/**
 * A full, passing run from a clean commit, of a recorded package: the only kind the page shows
 * without a DRAFT banner. The one exception is stated on the page: a PARTIAL PASS whose only
 * missing apps are carried from an earlier run, each with its own run, package and counts.
 * scripts/launch-gate.mjs applies the same rule independently.
 */
export function isReleaseEvidence(r: Receipts): boolean {
  if (r.repoDirty !== 0 || !r.tarballSha256) return false;
  if (r.verdict === "PASS" && r.scope === "full") return true;
  const carried = Object.keys(r.carried ?? {}).sort();
  const missing = /^partial: apps ([a-z,]+) not run$/.exec(r.scope ?? "")?.[1]?.split(",").sort() ?? [];
  return r.verdict === "PARTIAL PASS" && carried.length > 0 && JSON.stringify(carried) === JSON.stringify(missing)
    && Object.values(r.carried ?? {}).every((c) => !!c.run && !!c.tarballSha256);
}

/**
 * An app is "tested" when every round trip it took part in delivered (both ways, every trial),
 * its in-app load check passed and its read of a peer's file passed. Missing evidence is not a pass.
 */
export function testedApps(r: Receipts): string[] {
  return ORDER.filter((app) => {
    const pairs = Object.entries(r.pairs ?? {}).filter(([p]) => p.split("→").includes(app));
    const loads = (r.loads ?? []).filter((c) => c.app === app);
    const reads = (r.reads ?? []).filter((c) => c.app === app);
    return pairs.length > 0 && pairs.every(([, v]) => v.n > 0 && v.k === v.n)
      && loads.length > 0 && loads.every((c) => c.status === "PASS")
      && reads.length > 0 && reads.every((c) => c.status === "PASS");
  });
}

export function renderDraft(r: Receipts): string {
  if (isReleaseEvidence(r)) return "";
  const why = [r.verdict !== "PASS" && `verdict ${r.verdict}`, r.scope !== "full" && `scope ${r.scope}`, r.repoDirty !== 0 && "not from a clean commit", !r.tarballSha256 && "no package recorded"].filter(Boolean).join(", ");
  return `<p class="draft" role="status">DRAFT: the test results on this page come from run ${esc(r.run)} (${esc(why)}), not from a full passing release run.</p>`;
}

export function renderApps(r: Receipts): string {
  const tested = testedApps(r);
  const carried = Object.keys(r.carried ?? {});
  const items = ORDER.map((app) =>
    tested.includes(app)
      ? `<li><span class="tick" aria-hidden="true">✓</span>${esc(label(app))}</li>`
      : carried.includes(app)
        ? `<li class="carried"><span class="tick" aria-hidden="true">◐</span>${esc(label(app))}</li>`
        : `<li class="untested">${esc(label(app))}</li>`,
  ).join("");
  const carriedNote = carried.length ? ` ◐ tested on the previous build, not this one: see below.` : "";
  return `</p><ul class="apps" aria-label="Agent apps">${items}</ul><p class="fine center">✓ passed every check in the run below.${carriedNote} Also added by <code>up</code>, not tested by us yet: ${UNTESTED_ALSO.map(esc).join(", ")}. Any other app that takes an MCP server works too: you add one entry to its settings.`;
}

/** What the model was shown, as readable text: a result's `text` field if it carries one. */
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
const trim = (s: string, n = 220) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const argLine = (args: Record<string, unknown>) => Object.entries(args).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("  ");

export function renderReplay(d: ReplayData): string {
  const ping = `PING-${d.nonce}`;
  const pong = `PONG-${d.nonce}`;
  const s = d.sender.calls;
  const r = d.receiver.calls;
  const sSend = s.find((c) => c.tool === "link_send" && String(c.args.message ?? "").includes(ping));
  const sWait = s.find((c) => c.tool === "link_wait" && shown(c.output).includes(pong));
  const rWait = r.find((c) => c.tool === "link_wait" && shown(c.output).includes(ping));
  const rSend = r.find((c) => c.tool === "link_send" && String(c.args.message ?? "").includes(pong));
  if (!sSend || !sWait || !rWait || !rSend) throw new Error(`replay-data.json (${d.source.trial}) lacks the PING/PONG calls; regenerate it with scripts/homepage-replay.mjs`);
  // Order of events in time: receiver waits, sender sends, receiver gets PING and answers, sender gets PONG.
  const events: [("sender" | "receiver"), Call][] = [["receiver", rWait], ["sender", sSend], ["receiver", rSend], ["sender", sWait]];
  let delay = 0.2;
  const steps = (side: "sender" | "receiver") => events.map(([who, call]) => {
    const t = delay;
    delay += 0.55;
    if (who !== side) return "";
    const out = trim(shown(call.output));
    return `<div class="step" style="animation-delay:${t.toFixed(2)}s"><div class="call">› <b>${esc(call.tool)}</b>  ${esc(argLine(call.args))}</div>`
      + `<div class="out${call.isError ? " err" : ""}">${esc(out)}</div></div>`;
  }).join("");
  delay = 0.2;
  const senderHtml = steps("sender");
  delay = 0.2;
  const receiverHtml = steps("receiver");
  const pane = (who: Side, body: string) => `<div class="pane"><header><span>${esc(label(who.app))}</span><span>${esc(who.name)}</span></header>${body}</div>`;
  const v = d.source.apps ?? {};
  return `<div class="replay">${pane(d.sender, senderHtml)}${pane(d.receiver, receiverHtml)}</div>`
    + `<p class="caption center">Recorded ${esc(day(d.source.recordedAt))} by <code>scripts/verify-real-apps.mjs</code> (run ${esc(d.source.run)}, trial ${esc(d.source.trial)}): `
    + `${esc(label(d.sender.app))} ${esc(version(v[d.sender.app]))} and ${esc(label(d.receiver.app))} ${esc(version(v[d.receiver.app]))} in two repos on one computer. Long results are trimmed, never rewritten.</p>`;
}

export function renderReceipts(r: Receipts): string {
  const pairs = Object.entries(r.pairs ?? {});
  const k = pairs.reduce((a, [, v]) => a + v.k, 0);
  const n = pairs.reduce((a, [, v]) => a + v.n, 0);
  const recovered = pairs.reduce((a, [, v]) => a + (v.recovered ?? 0), 0);
  const grid = pairs.map(([p, v]) => {
    const [from, to] = p.split("→");
    return `<div class="pair"><span>${esc(label(from))} → ${esc(label(to))}</span><span class="${v.k === v.n ? "ok" : "no"}">${v.k}/${v.n}</span></div>`;
  }).join("");
  const checks = (list: Check[], what: string) => list.length
    ? `<li>${esc(what)}: ${list.map((c) => `${esc(label(c.app))} ${c.status === "PASS" ? "✓" : `✗ (${esc(c.status)})`}`).join(" · ")}</li>`
    : `<li>${esc(what)}: not in this run</li>`;
  const uninstallPass = (r.uninstall ?? []).filter((c) => c.status === "PASS").length;
  const versions = Object.entries(r.apps ?? {}).filter(([app]) => pairs.some(([p]) => p.split("→").includes(app))).map(([app, ver]) => `${label(app)} ${version(ver)}`).join(" · ");
  const carried = Object.entries(r.carried ?? {}).map(([app, c]) => {
    const cp = Object.values(c.pairs ?? {});
    const ck = cp.reduce((a, v) => a + v.k, 0);
    const cn = cp.reduce((a, v) => a + v.n, 0);
    const mark = (list: Check[]) => (list.length && list.every((x) => x.status === "PASS") ? "✓" : "✗");
    const why = c.quotaBlocked > 0 ? `its account's usage quota ran out` : `it could not run`;
    return `<p class="caption center carried">${esc(label(app))} is not in this run: ${why}. Its results are from the previous build, run ${esc(c.run)} (${esc(day(c.recordedAt))}, ${esc(label(app))} ${esc(version(c.version ?? undefined))}, package sha256 ${esc(c.tarballSha256.slice(0, 16))}…): `
      + `${ck} of ${cn} round trips delivered${c.quotaBlocked ? `; the other ${c.quotaBlocked} never started, stopped by that quota` : ""}${c.otherFailures ? `; ${c.otherFailures} failed for other reasons` : ""}. `
      + `Loaded in a real session ${mark(c.loads ?? [])} · read a peer's file with link_exec ${mark(c.reads ?? [])}. `
      + `This build differs from that one in ${c.changedFiles.length} files: ${c.changedFiles.map((f) => `<code>${esc(f)}</code>`).join(", ")}.</p>`;
  }).join("");
  return `<p class="center" style="font: 800 34px/1.1 var(--display)">${k} of ${n} round trips delivered.</p>`
    + `<div class="pairs">${grid}</div>`
    + `<ul class="fine" style="list-style: none; padding: 0; text-align: center">`
    + checks(r.loads ?? [], "Loaded in a real session")
    + checks(r.reads ?? [], "Read a peer's file with link_exec")
    + `<li>Install and uninstall checks: ${uninstallPass} of ${(r.uninstall ?? []).length} passed</li>`
    + `<li>${recovered} of the ${k} delivered after the model retried a tool call (reported, not hidden)</li>`
    + `</ul>`
    + `<p class="caption center">Run ${esc(r.run)}, ${esc(day(r.recordedAt))}, on Linux, verdict ${esc(r.verdict)}${r.repoCommit ? `, commit ${esc(r.repoCommit.slice(0, 12))}` : ""}${r.tarballSha256 ? `, package sha256 ${esc(r.tarballSha256.slice(0, 16))}…` : ""}. ${esc(versions)}. The harness is in the repo: <code>scripts/verify-real-apps.mjs</code>.</p>`
    + carried;
}
