// Single source of truth for the omp-link command surface.
//
// Plain ESM so `bin/*.mjs` can import it under bare `node` (no loader, no build
// step) while `index.ts` imports it typed through the hand-written
// `command-registry.d.mts` under NodeNext resolution.
//
// Every help text, alias, arity rule and exit code lives here exactly once.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// ── Exit codes ───────────────────────────────────────────────────────────────

export const EXIT = Object.freeze({
  /** Command completed. */
  OK: 0,
  /** Command ran and failed. */
  ERROR: 1,
  /** Caller's fault: unknown command, unknown flag, bad arity, wrong surface. */
  USAGE: 2,
  /** A required runtime, binary or state directory is missing. */
  UNAVAILABLE: 3,
  /** Refused on purpose: ownership unproven, confirmation withheld. */
  REFUSED: 4,
});

// ── Version (read from package.json, never hardcoded) ────────────────────────

const PACKAGE_JSON_PATH = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "package.json");

let cachedVersion = null;

export function getVersion() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
    cachedVersion = typeof pkg.version === "string" && pkg.version ? pkg.version : "unknown";
  } catch {
    cachedVersion = "unknown";
  }
  return cachedVersion;
}

// ── Program name ─────────────────────────────────────────────────────────────

/**
 * The name this CLI was invoked as. `bin/agentlinx.mjs` sets "agentlinx"; the legacy `omp-link`
 * and `pi-link` bins keep the default, so their help reads the way their users typed it.
 */
let programName = "omp-link";

export function setProgramName(name) {
  if (typeof name === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(name)) programName = name;
}

export function getProgramName() {
  return programName;
}

function brand(text) {
  return programName === "omp-link" ? text : text.replaceAll("omp-link", programName);
}

// ── Flags ────────────────────────────────────────────────────────────────────

/**
 * Accepted on every command. `surface` is where the flag is actually honoured: a flag advertised
 * on a surface that ignores it is a lie, so the parser rejects it there instead.
 */
export const GLOBAL_FLAGS = Object.freeze([
  Object.freeze({
    name: "--json",
    kind: "boolean",
    surface: "cli",
    summary: "Emit machine-readable JSON instead of a rendered card",
  }),
  Object.freeze({
    name: "--no-input",
    kind: "boolean",
    surface: "cli",
    summary: "Never prompt; refuse instead of waiting for a human",
  }),
  Object.freeze({
    name: "--room",
    kind: "value",
    placeholder: "label",
    surface: "cli",
    summary: "Act on this room's state (~/.agentlinx/rooms/<label>) instead of the default state dir",
  }),
  Object.freeze({
    name: "--yes",
    kind: "boolean",
    surface: "both",
    summary: "Pre-approve the confirmation a command would otherwise ask for",
  }),
]);

/** The global flags a given surface honours. */
export function globalFlagsFor(surface) {
  return GLOBAL_FLAGS.filter((f) => f.surface === "both" || f.surface === surface);
}

function flag(name, kind, summary, placeholder) {
  return Object.freeze({ name, kind, summary, placeholder: placeholder ?? null });
}

// ── Commands ─────────────────────────────────────────────────────────────────

function command(spec) {
  return Object.freeze({
    name: spec.name,
    aliases: Object.freeze(spec.aliases ?? []),
    surface: spec.surface,
    usage: spec.usage,
    summary: spec.summary,
    details: Object.freeze(spec.details ?? []),
    flags: Object.freeze(spec.flags ?? []),
    minArgs: spec.minArgs ?? 0,
    maxArgs: spec.maxArgs ?? 0,
    hubOnly: spec.hubOnly ?? false,
  });
}

/**
 * The complete v3.4.0 command set. `surface` says where a command is real:
 * "agent" needs the live LinkNode inside OMP/Pi, "cli" only makes sense from a
 * shell, "both" works in either place.
 */
export const COMMANDS = Object.freeze([
  command({
    name: "whoami",
    surface: "cli",
    usage: "whoami",
    summary: "This seat's name, principal, room, hub and effective options (no need to read ps)",
    details: ["Prints what this state directory is: terminal name, device principal, current room and hub endpoint, and every option with its source."],
  }),
  command({
    name: "log",
    surface: "cli",
    usage: "log [--pair A B] [--id MESSAGE-ID] [--since T] [--type X] [--limit N]",
    summary: "Query this machine's audit.log (read-only; it is never rotated or edited)",
    details: [
      "log --pair A B              records naming both A and B (a thread, a hold, a denial, a rename)",
      "log --id <message-id>       one message's whole path: sent, held, released, delivered",
      "log --since 2h              ISO time or a relative age: 90s, 15m, 2h, 7d",
      "log --type message_held     one record type; --limit N keeps the newest N (default 200)",
      "audit.log is the ground truth: this command only reads it.",
    ],
    flags: [
      flag("--pair", "value", "Both names, as A,B", "A,B"),
      flag("--id", "value", "One message id (also follows a released hold's new id)", "MESSAGE_ID"),
      flag("--since", "value", "ISO time or relative age (90s, 15m, 2h, 7d)", "T"),
      flag("--type", "value", "Only this record type", "type"),
      flag("--limit", "value", "Newest N records (default 200)", "N"),
    ],
  }),
  command({
    name: "config",
    surface: "cli",
    usage: "config show [--effective]",
    summary: "Show every behavior option, its value and where the value came from",
    details: [
      "config show --effective      every option: value, source (flag, env, config, default), env name",
      "Precedence: command-line flag > environment variable > `options` in link.json > default.",
      "Set one in the config file with: {\"options\": {\"presence\": \"minimal\"}}. Reference: docs/options.md.",
    ],
    maxArgs: 1,
    flags: [flag("--effective", "boolean", "Accepted for clarity: config show always prints the effective values")],
  }),
  command({
    name: "status",
    surface: "both",
    usage: "status [name | --all] [--verbose]",
    summary: "Show the live link status card (this is the default command)",
    details: [
      "Reports role, authentication state and roster. A terminal that is not",
      "authenticated is never rendered as active.",
      "With a name, or --all, shows what those agents last said about themselves (working or",
      "idle, model, context use, last turn end), read from the hub with no agent woken. A row",
      "is stale when its record is older than 10 minutes; an agent that never published is",
      "unknown. From a terminal this asks the local hub over RPC, like peers and held.",
    ],
    flags: [
      flag("--verbose", "boolean", "Include raw SPKI principals, ports and grant details"),
      flag("--all", "boolean", "Show every agent's presence instead of the status card"),
    ],
    maxArgs: 1,
  }),
  command({
    name: "receipts",
    surface: "cli",
    usage: "receipts <message-id>",
    summary: "Show how one message fared: delivered, read, held (and what releases it) or rejected",
    details: [
      "The id is what link_send returned. States only, never message text. Asks the local hub",
      "over RPC, so it runs on the machine that hosts the room.",
    ],
    minArgs: 1,
    maxArgs: 1,
  }),
  command({
    name: "presence",
    surface: "cli",
    usage: "presence <hook | snippet>",
    summary: "Claude Code presence: `hook` is the command its hooks run; `snippet` prints the settings to add",
    details: [
      "`hook` reads one Claude Code hook event on stdin and records working, idle or waiting-input",
      "for this machine's room; the agent's MCP server publishes it to the hub. It never prints,",
      "never fails the hook, and never reads message content.",
      "AGENTLINX_PRESENCE=minimal sends the state only; =off sends nothing.",
    ],
    minArgs: 1,
    maxArgs: 1,
  }),
  command({
    name: "on",
    surface: "agent",
    usage: "on",
    summary: "Rejoin the room this machine last used",
    details: [
      "Resumes a remembered room, reusing its pinned host identity. It never creates a room",
      "and never joins something merely because it was discovered: use `create` or `join`.",
    ],
  }),
  command({
    name: "off",
    aliases: ["leave", "link-leave"],
    surface: "agent",
    usage: "off",
    summary: "Leave the mesh from this terminal only",
    details: ["Other terminals, including a room you host, keep running. Use `end` to stop hosting."],
  }),
  command({
    name: "create",
    surface: "agent",
    usage: "create <name>",
    summary: "Host a new room called <name>",
    details: [
      "Always creates. It never silently joins something it found.",
      "A name may contain spaces; it is a label for humans, never sent on the wire.",
    ],
    minArgs: 1,
    maxArgs: 6,
  }),
  command({
    name: "join",
    aliases: ["link-join"],
    surface: "both",
    usage: "join <endpoint> <invite-secret> <fingerprint>",
    summary: "Join an existing room by endpoint or invite code (or by AGENTLINX_TICKET)",
    details: [
      "Positionals: <endpoint> [<invite-secret> <fingerprint>]. A secret without the host's",
      "fingerprint is refused before anything is sent: paste the whole line /link invite printed.",
      "Never creates a room. Discovery offers candidates; you choose one.",
      "From a terminal, --omp-dir names a state directory whose fresh identity joins by the",
      "invite (default ~/.agentlinx/rooms/<room>), and the room is remembered in that",
      "directory's link.json before the CLI exits; --connect also registers it and wires this",
      "machine's agents. A secret of - is read from AGENTLINX_INVITE_CODE (or",
      "OMP_LINK_INVITE_CODE), so it stays off the command line.",
      "--name is the name the host stores for the joined device and routes it by from then on",
      "(default: this machine's short hostname); --room labels the room in link.json.",
      "With no positionals, AGENTLINX_TICKET (the single line `up` prints) supplies the endpoint,",
      "fingerprint, invite and room; the room is then registered in rooms.json for `mcp --rooms`.",
    ],
    flags: [
      flag("--omp-dir", "value", "State directory whose fresh identity joins (default: the usual state dir)", "dir"),
      flag("--name", "value", "Name the host stores and routes the joined device by (terminal only)", "name"),
      flag("--room", "value", "Local label for the joined room in link.json (terminal only)", "label"),
      flag("--dir", "value", "Alias for --omp-dir (default with a ticket: ~/.agentlinx/rooms/<room>)", "dir"),
      flag("--connect", "boolean", "After joining, wire this machine's harnesses (same as connect --apply)"),
      flag("--grant", "value", "Let the host's agents do more than message this machine: read, files", "caps"),
      flag("--file", "value", "Rooms file to register the room in (default ~/.config/agentlinx/rooms.json)", "path"),
    ],
    maxArgs: 3,
  }),
  command({
    name: "release",
    surface: "both",
    usage: "release <id>",
    summary: "Deliver a held message to its recipient (the owner's approve)",
    details: [
      "The held message is re-minted under a fresh id and dispatched exactly once to the",
      "recipient; the pair keeps its count. S4's `thread_release` decision.",
    ],
    minArgs: 1,
    maxArgs: 1,
  }),
  command({
    name: "resume",
    surface: "both",
    usage: "resume <pairA> <pairB>",
    summary: "Un-stop a stopped thread; the owner's second word",
    details: ["Order-insensitive. A held message in the pair is released first."],
    minArgs: 2,
    maxArgs: 2,
  }),
  command({
    name: "send",
    surface: "both",
    usage: "send <to> <text...>",
    summary: "Send a message as the room owner (from the hub's own identity)",
    details: [
      "`to` is a connected terminal name or `*` for everyone. The frames go to the hub, which",
      "dispatches them from its own identity: they count as the owner's word for the hold",
      "gate and arrive as ordinary (untrusted) message frames on the receiving side.",
    ],
    minArgs: 2,
    maxArgs: 100,
  }),
  command({
    name: "end",
    surface: "agent",
    usage: "end",
    summary: "Stop hosting for everyone (hub only)",
    details: ["Every joined peer is disconnected. The impact is named before it happens."],
    hubOnly: true,
  }),
  command({
    name: "scan",
    surface: "both",
    usage: "scan",
    summary: "Probe loopback, LAN and Tailnet for reachable hubs",
    details: ["Discovery is not trust: results are unverified until you pair."],
  }),
  command({
    name: "peers",
    surface: "both",
    usage: "peers",
    summary: "List connected terminals, their workspace and what each may do here",
  }),
  command({
    name: "held",
    surface: "both",
    usage: "held",
    summary: "List messages the hub is holding for the owner's decision",
    details: [
      "Sender, recipient, length, held-at and id only — never the message text.",
      "From a terminal this asks the local hub over RPC; a non-sibling caller is",
      "refused and the refusal is audited, like the thread_* owner actions.",
    ],
  }),
  command({
    name: "invite",
    surface: "both",
    usage: "invite",
    summary: "Mint a single-use, 5-minute pairing invite",
    flags: [
      flag("--grant", "value", "Admit the joiner with more than messaging: read, files, or capability names (never exec)", "caps"),
    ],
    details: [
      "An invite admits a device message-only. --grant read lets the invited device also read",
      "what this machine's agents share (metadata, content, diff); --grant read,files adds the",
      "file inbox. That decision is yours, taken here, before the line leaves your screen.",
      "--json adds endpoint, fingerprint, room and joinCommand: the one line the other machine",
      "pastes. It passes the secret in AGENTLINX_INVITE_CODE for that command, never on argv.",
    ],
  }),
  command({
    name: "accept",
    surface: "both",
    usage: "accept <id> <code>",
    summary: "Approve a pending pairing request",
    details: ["The 4-word SAS code is required. Compare it out of band first."],
    flags: [flag("--allow", "value", "Permissions to store, comma separated", "perms")],
    minArgs: 2,
    maxArgs: 2,
  }),
  command({
    name: "deny",
    surface: "both",
    usage: "deny <id>",
    summary: "Reject a pairing request or a held message",
    details: [
      "A numeric id denies a pending pairing request (the device is told and disconnected).",
      "Any other id is a held-message id: the owner rejects it and the pair stops until",
      "`resume` (S4's `thread_deny` decision).",
    ],
    minArgs: 1,
    maxArgs: 1,
  }),
  command({
    name: "devices",
    surface: "both",
    usage: "devices [list|show|allow|deny|rename|workspace|remove]",
    summary: "Inspect and edit paired device trust",
    details: [
      "devices                      list paired devices",
      "devices show <device>        full record for one device",
      "devices allow <device> <p1,p2>   add permissions (read = metadata,content,diff; files)",
      "devices deny <device> <p1,p2>    remove permissions",
      "devices rename <device> <new-name>  move a device (and its agents) to another name; owner only,",
      "                             audited. A name another device holds is refused: free it first.",
      "                             Accepts the name a seat is shown by, including a collision",
      "                             suffix (<name>@<6 hex>), so a suffixed seat can be renamed as seen.",
      "                             Hold/stop counters follow the device, not the name.",
      "From a terminal, allow and deny reach a running hub through the owner gate, or edit this",
      "machine's own trust store when no hub runs here (a machine that only joined a room).",
      "devices workspace <device> <w1,w2>  scope a device to workspaces",
      "devices remove <device>      unpair (see also `revoke`)",
    ],
    maxArgs: 3,
  }),
  command({
    name: "pairing",
    surface: "both",
    usage: "pairing",
    summary: "List the pending pairing requests the hub is waiting on",
    details: [
      "A read snapshot, never a decision: it lists the id `accept`/`deny` take, the",
      "sanitized device name, the four SAS words to compare on the joining screen,",
      "and when the request expires. Approving and refusing are `accept` and `deny`.",
      "From a terminal this asks the local hub over the sibling RPC and is answered",
      "only for a terminal of the hub's own device — the same gate as `accept`.",
    ],
  }),
  command({
    name: "grant",
    surface: "agent",
    usage: 'grant <device> --command "<cmd>" | --unbound',
    summary: "Grant single-use remote exec to a paired device",
    details: [
      "The grant is bound to this agent instance. `--command` names the exact command: its sha256",
      "is recorded and every execution is compared against it. Quote a command that contains a",
      "space: --command \"npm test\".",
      "`--unbound` records no digest and therefore authorises ANY command the peer chooses for",
      "the grant's lifetime - it is local-user access, and must be explicit.",
      "`--workspace <id>` optionally confines the grant to one workspace; without it the grant",
      "is `*`, any workspace the peer names.",
    ],
    flags: [
      flag("--workspace", "value", "Confine the grant to one workspace (default * = any)", "id"),
      flag("--command", "value", "Exact command this grant authorises (sha256-bound)", "cmd"),
      flag("--unbound", "boolean", "Authorise any command (no digest). Explicit and dangerous", null),
      flag("--for", "value", "Lifetime, e.g. 10m (default 10m)", "duration"),
      flag("--uses", "value", "Number of executions (default 1)", "n"),
    ],
    minArgs: 1,
    maxArgs: 1,
  }),
  command({
    name: "revoke",
    surface: "both",
    usage: "revoke <principal>",
    summary: "Revoke a device: drops its exec grants and unpairs it",
    details: [
      "One verb, no half state. Re-pairing requires a fresh SAS.",
      "The argument is the device name, fingerprint or principal from `devices`. From the",
      "agent, `revoke` with no argument still revokes every live grant and leaves pairings",
      "alone; the terminal needs the device to unpair it.",
    ],
    minArgs: 0,
    maxArgs: 1,
  }),
  command({
    name: "shared",
    surface: "both",
    usage: "shared [--limit <n>]",
    summary: "Sharing receipt: what this machine shared and decided",
    details: ["Rendered from the audit log, not from memory, so it survives restarts."],
    flags: [flag("--limit", "value", "Maximum receipt entries (default 20)", "n")],
  }),
  command({
    name: "doctor",
    aliases: ["link-doctor"],
    surface: "both",
    usage: "doctor",
    summary: "Measured diagnostics: identity, TLS, ports, listeners, policy",
    details: ["Reports observed values, never adjectives."],
  }),
  command({
    name: "cleanup",
    surface: "cli",
    usage: "cleanup [--apply]",
    summary: "Preview link-owned leftovers; only --apply changes anything",
    details: [
      "A terminal command: it inspects processes, ports and symlinks, which is",
      "shell work, not agent work. Targets are limited to state this tool owns:",
      "a legacy `hub` entry in link.json, orphaned inbox staging directories whose",
      "owner process is gone, and dead omp-link symlinks. A listening hub is only",
      "ever stopped when its ownership is proven and you confirm.",
    ],
    flags: [flag("--apply", "boolean", "Actually perform the previewed cleanup")],
  }),
  command({
    name: "serve",
    surface: "cli",
    usage: "serve [--network <mode>] [--bind <addr>] [--room <label>] [--name <name>] [--hold-every <n>] [--port <n>] [--omp-dir <dir>] [--allow-any-interface]",
    summary: "Host a room from a shell with no agent attached (a headless hub)",
    details: [
      "Hosts the room: peers can join, pair and chat against it, and it answers",
      "/status. The pid file is recorded in the state directory.",
      "Binds loopback unless told otherwise: --network lan or tailscale opts in.",
      "--network lan without --bind binds this machine's LAN address; a wildcard",
      "0.0.0.0/:: bind needs --allow-any-interface.",
      "Approves nothing: a pairing request prints its code on stderr and expires",
      "unanswered.",
      "Runs until Ctrl-C (SIGINT) or SIGTERM stops it.",
    ],
    flags: [
      flag("--network", "value", "Reach: loopback (default), lan or tailscale", "mode"),
      flag("--bind", "value", "Listen on this one address instead of the one --network picks", "addr"),
      flag("--room", "value", "Human label for the room (default link)", "label"),
      flag("--name", "value", "Display name of this hub (default <hostname>-hub)", "name"),
      flag("--hold-every", "value", "Hold every n-th message of a thread for the owner; the 50th stops it (default 10; 0 never holds or stops)", "n"),
      flag("--port", "value", "TCP port to listen on (default 47900; 0 binds a free port)", "n"),
      flag("--omp-dir", "value", "State directory (default: the usual state dir, or $OMP_DIR)", "dir"),
      flag("--allow-any-interface", "boolean", "Permit a 0.0.0.0/:: bind, which answers on every interface"),
    ],
  }),
  command({
    name: "rooms",
    surface: "cli",
    usage: "rooms [list | add <name> <dir> [--name <terminal>] | remove <name>]",
    summary: "Manage the multi-room config (~/.config/agentlinx/rooms.json)",
    maxArgs: 3,
    details: [
      "Edits the rooms file read by `agentlinx-mcp --rooms`.",
      "  rooms list                          List configured rooms (default)",
      "  rooms add <name> <dir> [--name X]   Add or update a room entry",
      "  rooms remove <name>                 Remove a room entry",
    ],
    flags: [
      flag("--file", "value", "Rooms file path (default ~/.config/agentlinx/rooms.json)", "path"),
      flag("--name", "value", "Optional per-room terminalName for `rooms add`", "terminal"),
    ],
  }),
  command({
    name: "up",
    surface: "cli",
    usage: "up [--room <label>] [--network loopback|lan|tailscale] [--ui] [--detach]",
    summary: "Host a room on this machine and print the one line another machine pastes to join",
    maxArgs: 0,
    details: [
      "One command to start (`npx -y agentlinx up`).",
      "First offers, once, to add AgentLinx to the agent apps it finds (same as `connect --apply`;",
      "skip with --no-connect; --yes answers for you). Running `up` again on a running room",
      "reports it instead of starting a second one.",
      "Starts the mutual-TLS hub, registers the room in ~/.config/agentlinx/rooms.json, mints a",
      "5-minute single-use invite, and prints: how to wire this machine's agents, and one line",
      "to paste on another machine. --detach keeps the room up after this terminal closes;",
      "`down` stops it. --ui opens the localhost dashboard.",
      "A remote HTTPS guest URL is printed only when the endpoint has a publicly trusted",
      "certificate (--network tailscale with `tailscale cert`).",
      "A joined machine is message-only unless you say otherwise: --grant read lets machines",
      "that join by this room's tickets read what agents here share, and adds --grant read to",
      "the printed join line so the joining machine offers the same in return.",
    ],
    flags: [
      flag("--room", "value", "Room name (default lab)", "label"),
      flag("--network", "value", "Reach: loopback (default), lan or tailscale", "mode"),
      flag("--ui", "boolean", "Start the localhost dashboard (http://127.0.0.1:47980/)"),
      flag("--grant", "value", "What a machine joining by this room's tickets may do beyond messaging: read, files", "caps"),
      flag("--detach", "boolean", "Run in the background; stop with `down`"),
      flag("--port", "value", "Hub TCP port (default 47900; 0 binds a free port)", "n"),
      flag("--mcp-port", "value", "HTTPS MCP port (default 47910; 0 binds a free port)", "n"),
      flag("--ui-port", "value", "Dashboard port (default 47980; 0 for ephemeral)", "n"),
      flag("--name", "value", "Display name of this hub (default <hostname>-hub)", "name"),
      flag("--hold-every", "value", "Hold every n-th message for the owner (default 10; 0 disables)", "n"),
      flag("--omp-dir", "value", "State directory override (default ~/.agentlinx/rooms/<room>)", "dir"),
      flag("--dir", "value", "Alias for --omp-dir", "dir"),
      flag("--token", "value", "Bearer token for HTTPS MCP (default: random 256-bit hex)", "secret"),
      flag("--file", "value", "Rooms file to register the room in (default ~/.config/agentlinx/rooms.json)", "path"),
      flag("--allow-any-interface", "boolean", "Permit a 0.0.0.0/:: bind"),
      flag("--no-connect", "boolean", "Do not offer to add AgentLinx to this computer's agent apps"),
    ],
  }),
  command({
    name: "down",
    surface: "cli",
    usage: "down [--room <label>]",
    summary: "Stop the room this machine hosts (started by `up` or `serve`)",
    maxArgs: 0,
    details: [
      "Signals the hub recorded in the room's serve.pid and waits for it to exit.",
      "Only a process that still owns that pid file is signalled.",
    ],
    flags: [
      flag("--room", "value", "Room name (default lab)", "label"),
      flag("--omp-dir", "value", "State directory override (default ~/.agentlinx/rooms/<room>)", "dir"),
      flag("--dir", "value", "Alias for --omp-dir", "dir"),
    ],
  }),
  command({
    name: "connect",
    surface: "cli",
    usage: "connect [--apply] [--harness <app>]",
    summary: "Add AgentLinx to this computer's agent apps (Claude Code, Codex, Antigravity, OpenCode, Pi, omp, Claude Desktop, Grok Build)",
    maxArgs: 0,
    details: [
      "Without --apply, prints which agent apps were found and what would change.",
      "With --apply, copies AgentLinx to ~/.agentlinx/app (from npm; a checkout is used in place),",
      "adds one MCP server entry to each app found, by absolute path, and copies the two agent",
      "skills where each app reads skills. Re-running changes nothing that is already set.",
      "Anything it cannot do itself is reported as a manual step with the entry to paste.",
    ],
    flags: [
      flag("--apply", "boolean", "Make the changes (default: preview only)"),
      flag("--harness", "value", "Limit to one app: claude, codex, antigravity, opencode, pi, omp, claude-desktop, cursor", "app"),
    ],
  }),
  command({
    name: "uninstall",
    surface: "cli",
    usage: "uninstall [--purge] [--yes]",
    summary: "Remove AgentLinx from every agent app, stop this computer's rooms, delete ~/.agentlinx/app",
    maxArgs: 0,
    details: [
      "Takes the MCP server entry and the skill copies out of every agent app `connect` wires,",
      "stops the rooms this computer hosts, and deletes the copy in ~/.agentlinx/app.",
      "Device keys, pinned computers, room transcripts, the room list and logs stay unless --purge.",
    ],
    flags: [
      flag("--purge", "boolean", "Also delete ~/.agentlinx, ~/.config/agentlinx and ~/.local/state/agentlinx (keys, pins, transcripts, room list, logs)"),
    ],
  }),
  command({
    name: "mcp",
    surface: "cli",
    usage: "mcp [--rooms] [--name <name>] [--harness <id>] [--workspace <dir>]",
    summary: "Run the MCP server an AI harness launches (same as the agentlinx-mcp bin)",
    details: [
      "This is what `connect` registers: `npx -y agentlinx mcp --rooms --harness <id>`.",
      "Everything after `mcp` goes to the MCP launcher unchanged; run `omp-link mcp --help`.",
    ],
    maxArgs: 64,
  }),
  command({
    name: "help",
    aliases: ["--help", "-h"],
    surface: "both",
    usage: "help [command]",
    summary: "Show this help, or detailed help for one command",
    maxArgs: 1,
  }),
  command({
    name: "update",
    surface: "cli",
    usage: "update",
    summary: "Pull the latest omp-link and re-run setup",
  }),
  command({
    name: "version",
    aliases: ["--version", "-v"],
    surface: "cli",
    usage: "version",
    summary: "Print the installed omp-link version",
  }),
]);

/** Release that dropped the verbs below; used verbatim in the error text. */
const REMOVED_IN = "3.4.0";

/**
 * Verbs removed in v3.4.0, mapped to their replacement (or null when the verb
 * described something that never existed). Kept so both surfaces can fail with
 * a useful sentence instead of a generic "unknown command".
 */
export const REMOVED_COMMANDS = Object.freeze({
  start: "create",
  "link-start": "create",
  "revoke-grant": "revoke",
  unpair: "revoke",
  clean: "cleanup",
  reset: "cleanup",
  kill: "cleanup",
  find: "scan",
  discover: "scan",
  search: "scan",
  "link-network": null,
  "link-pin": null,
});

const BY_NAME = new Map();
for (const spec of COMMANDS) {
  BY_NAME.set(spec.name, spec);
  for (const alias of spec.aliases) BY_NAME.set(alias, spec);
}

export function findCommand(nameOrAlias) {
  if (typeof nameOrAlias !== "string") return null;
  return BY_NAME.get(nameOrAlias.trim().toLowerCase()) ?? null;
}

// ── Invocation parsing ───────────────────────────────────────────────────────

function flagKey(name) {
  return name.replace(/^-+/, "").replace(/-([a-z0-9])/g, (_m, c) => c.toUpperCase());
}

function knownFlags(spec, surface) {
  const map = new Map();
  for (const f of [...globalFlagsFor(surface), ...spec.flags]) map.set(f.name, f);
  return map;
}

function invocationPrefix(surface) {
  return surface === "agent" ? "/link" : programName;
}

function usageLine(spec, surface) {
  return `Usage: ${invocationPrefix(surface)} ${spec.usage}`;
}

function fail(command, error) {
  return { command, positionals: [], flags: {}, error };
}

/**
 * Parse an argument vector (already stripped of the program name) against the
 * registry. Unknown flags and unknown commands are errors — never ignored.
 */
export function parseInvocation(argv, options) {
  const tokens = Array.isArray(argv) ? argv.filter((t) => typeof t === "string") : [];
  const surface = options?.surface ?? "cli";
  const defaultCommand = options?.defaultCommand ?? "status";

  if (tokens.some((t) => t === "--help" || t === "-h")) {
    const named = tokens.find((t) => !t.startsWith("-") && findCommand(t));
    return { command: "help", positionals: named ? [findCommand(named).name] : [], flags: {}, error: null };
  }

  const head = tokens[0];
  let spec;
  let rest;

  if (head !== undefined && head.startsWith("-") && findCommand(head)) {
    // A flag spelling of a verb: `--version`, `--help`.
    spec = findCommand(head);
    rest = tokens.slice(1);
  } else if (head === undefined || head.startsWith("-")) {
    // Leading global flags are allowed: `omp-link --json status` names the status command.
    const verbIndex = tokens.findIndex((t) => !t.startsWith("-") && findCommand(t));
    if (verbIndex >= 0) {
      spec = findCommand(tokens[verbIndex]);
      rest = tokens.filter((_t, i) => i !== verbIndex);
    } else {
      spec = findCommand(defaultCommand);
      rest = tokens;
    }
  } else {
    spec = findCommand(head);
    rest = tokens.slice(1);
    if (!spec) {
      const lowered = head.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(REMOVED_COMMANDS, lowered)) {
        const replacement = REMOVED_COMMANDS[lowered];
        return fail(
          null,
          replacement
            ? `"${lowered}" was removed in v${REMOVED_IN}. Use "${invocationPrefix(surface)} ${replacement}" instead.`
            : `"${lowered}" was removed in v${REMOVED_IN}. It never had an implementation. Run "${invocationPrefix(surface)} help".`,
        );
      }
      return fail(null, `Unknown command "${head}". Run "${invocationPrefix(surface)} help" for the command list.`);
    }
  }

  if (!spec) return fail(null, `Unknown command "${defaultCommand}".`);

  if (spec.surface !== "both" && spec.surface !== surface) {
    const where =
      spec.surface === "agent"
        ? `runs inside the agent — type "/link ${spec.name}" in OMP or Pi`
        : `runs in a terminal — type "${programName} ${spec.name}" in a shell`;
    return fail(spec.name, `"${spec.name}" ${where}.`);
  }

  const accepted = knownFlags(spec, surface);
  const flags = {};
  const positionals = [];
  let literal = false;

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];

    if (literal || !token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      literal = true;
      continue;
    }

    const eq = token.indexOf("=");
    const name = eq === -1 ? token : token.slice(0, eq);
    const inlineValue = eq === -1 ? null : token.slice(eq + 1);
    const known = accepted.get(name);

    if (!known) {
      const offered = [...accepted.keys()].join(", ");
      return fail(
        spec.name,
        `Unknown flag "${name}" for "${spec.name}". Accepted: ${offered}.\n${usageLine(spec, surface)}`,
      );
    }

    if (known.kind === "boolean") {
      if (inlineValue !== null) {
        return fail(spec.name, `Flag "${name}" takes no value.\n${usageLine(spec, surface)}`);
      }
      flags[flagKey(name)] = true;
      continue;
    }

    const value = inlineValue !== null ? inlineValue : rest[++i];
    if (value === undefined || value === "") {
      return fail(spec.name, `Flag "${name}" needs a value.\n${usageLine(spec, surface)}`);
    }
    flags[flagKey(name)] = value;
  }

  if (positionals.length < spec.minArgs) {
    return fail(spec.name, `"${spec.name}" needs ${spec.minArgs} argument(s).\n${usageLine(spec, surface)}`);
  }
  if (positionals.length > spec.maxArgs) {
    const extra = positionals.slice(spec.maxArgs).join(" ");
    return fail(spec.name, `Unexpected argument(s) "${extra}".\n${usageLine(spec, surface)}`);
  }

  return { command: spec.name, positionals, flags, error: null };
}

// ── Help rendering ───────────────────────────────────────────────────────────

/** Widest usage column before a row wraps its summary onto the next line. */
const COLUMN_WIDTH = 40;

function pad(text, width) {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function renderFlagList(flags, indent) {
  const rows = flags.map((f) => [f.kind === "value" ? `${f.name} <${f.placeholder ?? "value"}>` : f.name, f.summary]);
  const width = Math.max(...rows.map((r) => r[0].length));
  return rows.map(([left, right]) => `${indent}${pad(left, width)}  ${right}`).join("\n");
}

function renderCommandList(specs, prefix) {
  const rows = specs.map((spec) => [`${prefix} ${spec.usage}`, spec.summary]);
  const fitting = rows.map((r) => r[0].length).filter((len) => len <= COLUMN_WIDTH);
  const width = fitting.length > 0 ? Math.max(...fitting) : COLUMN_WIDTH;
  return rows
    .map(([left, right]) =>
      left.length > width ? `  ${left}\n  ${" ".repeat(width)}  ${right}` : `  ${pad(left, width)}  ${right}`,
    )
    .join("\n");
}

function renderOverview(surface) {
  const agentCommands = COMMANDS.filter((c) => c.surface === "agent" || c.surface === "both");
  const cliCommands = COMMANDS.filter((c) => c.surface === "cli" || c.surface === "both");

  const header = programName === "omp-link"
    ? [
      `omp-link v${getVersion()} — peer-hosted coordination mesh for Oh My Pi and Pi`,
      "",
      "Usage:",
      "  omp-link [agent-options...]   Launch OMP/Pi with the omp-link extension loaded",
      "  omp-link <command> [args]     Run a terminal command",
      "  /link <command> [args]        Run a command inside the agent",
    ]
    : [
      `AgentLinx v${getVersion()} — let AI agents talk across harnesses, repos and machines`,
      "",
      "Start here:",
      `  ${programName} up                 Start a room on this computer and add AgentLinx to your agent apps`,
      `  ${programName} status             The room, and the agents in it`,
      `  ${programName} join               Join a room from another computer (paste the line \`up\` printed)`,
      `  ${programName} connect --apply    Add AgentLinx to agent apps installed later (Claude Code, Codex,`,
      "                               Antigravity, OpenCode, Pi, omp, Claude Desktop, Grok Build)",
      `  ${programName} down               Stop the room`,
      `  ${programName} uninstall          Remove AgentLinx from every agent app`,
      "",
      "Usage:",
      `  ${programName} <command> [args]     Run a terminal command`,
      "  /link <command> [args]        Run a command inside an omp or Pi agent",
    ];

  const sections = [
    ["In a terminal:", renderCommandList(cliCommands, "omp-link")],
    [programName === "omp-link" ? "In the agent:" : "In an omp or Pi agent:", renderCommandList(agentCommands, "/link")],
  ];
  if (programName === "omp-link") sections.reverse();

  return brand([
    ...header,
    "",
    sections[0][0],
    sections[0][1],
    "",
    sections[1][0],
    sections[1][1],
    "",
    surface === "agent" ? "Global flags (in the agent):" : "Global flags:",
    renderFlagList([...globalFlagsFor(surface)], "  "),
    "",
    `Aliases: ${COMMANDS.filter((c) => c.aliases.length > 0)
      .map((c) => `${c.aliases.join(", ")} -> ${c.name}`)
      .join("; ")}`,
    "",
    `Detailed help: omp-link help <command>`,
    "",
  ].join("\n"));
}

function renderCommand(spec, surface) {
  const lines = [
    `${spec.name} — ${spec.summary}`,
    "",
    `  In the agent : ${spec.surface === "cli" ? "not available" : `/link ${spec.usage}`}`,
    `  In a terminal: ${spec.surface === "agent" ? "not available" : `omp-link ${spec.usage}`}`,
  ];
  if (spec.hubOnly) lines.push("  Requires     : hosting this room");
  if (spec.aliases.length > 0) lines.push(`  Aliases      : ${spec.aliases.join(", ")}`);
  if (spec.details.length > 0) {
    lines.push("", ...spec.details.map((d) => `  ${d}`));
  }
  if (spec.flags.length > 0) {
    lines.push("", "  Flags:", renderFlagList([...spec.flags], "    "));
  }
  lines.push("", "  Global flags:", renderFlagList([...globalFlagsFor(surface)], "    "), "");
  return brand(lines.join("\n"));
}

/**
 * The one and only source of help text for both surfaces. `surface` decides which global flags
 * are advertised, because each surface only honours some of them.
 */
export function renderHelp(name, surface) {
  const where = surface === "agent" ? "agent" : "cli";
  if (name === undefined || name === null || name === "") return renderOverview(where);

  const spec = findCommand(name);
  if (spec) return renderCommand(spec, where);

  const lowered = String(name).trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(REMOVED_COMMANDS, lowered)) {
    const replacement = REMOVED_COMMANDS[lowered];
    const note = replacement
      ? `"${lowered}" was removed in v${REMOVED_IN}. Use "${replacement}" instead.`
      : `"${lowered}" was removed in v${REMOVED_IN}. It never had an implementation.`;
    return `${note}\n\n${renderOverview(where)}`;
  }
  return `Unknown command "${name}".\n\n${renderOverview(where)}`;
}
