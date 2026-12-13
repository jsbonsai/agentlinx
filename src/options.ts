// The one table of behavior options. Every option has one name, one default, one documented
// precedence, and shows up in `agentlinx config show --effective` with where its value came from:
//
//   command-line flag  >  environment variable  >  config file (`options` in link.json)  >  default
//
// Nothing here knows a fleet, a host or an address. A deployment sets these in its own launcher.
// Reference page: docs/options.md.

import * as fs from "node:fs";
import * as path from "node:path";

export type OptionType = "bool" | "int" | "string" | "enum" | "list";
export type OptionSource = "flag" | "env" | "config" | "default";

export interface OptionSpec {
  /** The key in the config file's `options` object, and the name `config show` prints. */
  readonly name: string;
  readonly type: OptionType;
  readonly default: boolean | number | string | string[];
  readonly env: string;
  /** The command-line flag, where one exists (no leading dashes). */
  readonly flag?: string;
  readonly values?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly doc: string;
}

export const OPTIONS: readonly OptionSpec[] = Object.freeze([
  {
    name: "fileSenders", type: "list", default: [], env: "AGENTLINX_FILE_SENDERS",
    doc: "The receiving owner's explicit grant: device principals (comma-separated) whose files this seat accepts through the hub. Empty: only senders this seat paired with directly and granted `fileInbox`. The hub must also have granted the sender `fileInbox`. Never implied by `message`.",
  },
  {
    name: "fileMaxBytes", type: "int", default: 5 * 1024 * 1024, env: "AGENTLINX_FILE_MAX_BYTES", min: 1, max: 50 * 1024 * 1024,
    doc: "Largest file this seat accepts from a sender in fileSenders (a directly paired sender keeps the 50 MB ceiling).",
  },
  {
    name: "inboxDir", type: "string", default: "", env: "AGENTLINX_INBOX_DIR",
    doc: "Absolute directory where received files land. Empty: <state dir>/inbox.",
  },
  {
    name: "threadWarnAt", type: "int", default: 45, env: "AGENTLINX_THREAD_WARN_AT", min: 0, max: 49,
    doc: "On a hub that holds threads (--hold-every), tell the sender once when a pair reaches this many messages since the owner last spoke, before the stop at 50. 0 turns the warning off.",
  },
  {
    name: "offlineQueueMax", type: "int", default: 0, env: "AGENTLINX_OFFLINE_QUEUE_MAX", min: 0, max: 1000,
    doc: "On a hub: keep up to this many direct messages for a paired device that is offline and deliver them when it reconnects. 0: refuse loudly instead (the sender is told the device is not here).",
  },
  {
    name: "offlineQueueTtlSec", type: "int", default: 86400, env: "AGENTLINX_OFFLINE_QUEUE_TTL_SEC", min: 60, max: 604800,
    doc: "How long a queued message waits for its offline device. An expired message is audited and its receipt turns to rejected; it never vanishes silently.",
  },
  {
    name: "holdEvery", type: "int", default: 0, env: "AGENTLINX_HOLD_EVERY", flag: "hold-every", min: 0, max: 49,
    doc: "On a hub: hold every N-th message of a pair since the owner last spoke for the owner, and stop the pair at 50. 0 never holds. Also serve and up --hold-every.",
  },
  {
    name: "wakeBudget", type: "int", default: 20, env: "AGENTLINX_WAKE_BUDGET", flag: "link-wake-budget", min: 0, max: 10000,
    doc: "With --link-wake: how many times per hour other agents may wake this seat. 0: never. OMP_LINK_WAKE_BUDGET is still read.",
  },
  {
    name: "presence", type: "enum", default: "full", values: ["full", "minimal", "off"], env: "AGENTLINX_PRESENCE",
    doc: "What this seat tells the hub about itself: full (state, model, context use), minimal (state and time only), off (nothing).",
  },
  {
    name: "presenceLastDone", type: "bool", default: false, env: "AGENTLINX_PRESENCE_LAST_DONE",
    doc: "Include the first line of the last finished task in presence. Off by default.",
  },
]);

const BY_NAME = new Map(OPTIONS.map((o) => [o.name, o]));

let flagValues: Record<string, unknown> = {};
let configValues: Record<string, unknown> = {};

/** Values from the command line (keyed by option name). Last call wins. */
export function setFlagOptions(values: Record<string, unknown>): void {
  flagValues = { ...values };
}

/** Load `options` from `<state dir>/link.json`. A missing or malformed file contributes nothing. */
export function loadConfigOptions(stateDir: string | undefined): Record<string, unknown> {
  if (!stateDir) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, "link.json"), "utf8"));
    const o = raw && typeof raw === "object" ? raw.options : null;
    configValues = o && typeof o === "object" && !Array.isArray(o) ? { ...o } : {};
  } catch {
    configValues = {};
  }
  return configValues;
}

function coerce(spec: OptionSpec, v: unknown): boolean | number | string | string[] | undefined {
  switch (spec.type) {
    case "bool": {
      if (typeof v === "boolean") return v;
      if (typeof v === "string" && /^(1|true|yes|on)$/i.test(v.trim())) return true;
      if (typeof v === "string" && /^(0|false|no|off)$/i.test(v.trim())) return false;
      return undefined;
    }
    case "int": {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      if (!Number.isSafeInteger(n)) return undefined;
      if (spec.min !== undefined && n < spec.min) return undefined;
      if (spec.max !== undefined && n > spec.max) return undefined;
      return n;
    }
    case "enum": {
      const s = typeof v === "string" ? v.trim().toLowerCase() : "";
      return spec.values?.includes(s) ? s : undefined;
    }
    case "list": {
      const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
      if (!items) return undefined;
      const out = items.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
      return items.every((x) => typeof x === "string") ? out : undefined;
    }
    case "string": {
      if (typeof v !== "string") return undefined;
      const s = v.trim();
      if (spec.name === "inboxDir" && s !== "" && !path.isAbsolute(s)) return undefined;
      return s;
    }
  }
}

export interface ResolvedOption {
  name: string;
  value: boolean | number | string | string[];
  source: OptionSource;
  env: string;
  flag?: string;
  /** Set when a higher-precedence source held a value this option rejected (it was skipped). */
  ignored?: string;
}

export function resolveOption(name: string, env: NodeJS.ProcessEnv = process.env): ResolvedOption {
  const spec = BY_NAME.get(name);
  if (!spec) throw new Error(`unknown option "${name}"`);
  const out = (value: boolean | number | string | string[], source: OptionSource, ignored?: string): ResolvedOption => ({
    name, value, source, env: spec.env, flag: spec.flag, ...(ignored ? { ignored } : {}),
  });
  let ignored: string | undefined;
  const tries: Array<[OptionSource, unknown]> = [
    ["flag", flagValues[name]],
    ["env", env[spec.env]],
    ["config", configValues[name]],
  ];
  for (const [source, raw] of tries) {
    if (raw === undefined || raw === "") continue;
    const v = coerce(spec, raw);
    if (v !== undefined) return out(v, source, ignored);
    ignored = `${source} value ${JSON.stringify(raw)} is not valid for ${name}`;
  }
  return out(spec.default, "default", ignored);
}

export function getOption<T extends boolean | number | string | string[]>(name: string): T {
  return resolveOption(name).value as T;
}

export function effectiveOptions(env: NodeJS.ProcessEnv = process.env): Array<ResolvedOption & { doc: string; default: boolean | number | string | string[] }> {
  return OPTIONS.map((s) => ({ ...resolveOption(s.name, env), doc: s.doc, default: s.default }));
}
