import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";

export const SENSITIVE_PATTERNS = [
  /^\.env([._-].*)?$/i,
  /\.env$/i,
  /^\.envrc$/i,
  /deploy[_-]?key/i,
  /\.ppk$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /\.p8$/i,
  /\.gpg$/i,
  /\.asc$/i,
  /service[-_]?account.*\.json$/i,
  /\.htpasswd$/i,
  /^\.pgpass$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /id_ecdsa/i,
  /id_dsa/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /\.pkcs12$/i,
  /^\.git([\\/].*)?$/i,
  /[\\/]\.git([\\/].*)?$/i,
  /^\.ssh([\\/].*)?$/i,
  /[\\/]\.ssh([\\/].*)?$/i,
  /credentials/i,
  /secrets?(\.json|\.ya?ml)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /known_hosts/i,
  /authorized_keys/i,
  /\.aws([\\/].*)?$/i,
  /kubeconfig/i,
  /\.kube([\\/].*)?$/i,
  /\.tfvars(\.json)?$/i,
  /\.sops/i,
  // Shell and REPL histories (.bash_history, .zsh_history, .python_history, .zhistory, fish_history):
  // typed passwords and tokens end up there.
  /(^|[\\/])\.[\w-]*history$/i,
  /(^|[\\/])fish_history$/i,
  // Token caches (`token`, `.token`, `api_token`, Google's quickstart `token.json`) and private keys
  // saved without an extension. Plural `tokens.json` (design tokens) and `token.ts` are not matched.
  /(^|[._-])token(\.(txt|json))?$/i,
  /private[_-]?key/i,
];

/**
 * A workspace root that would hand a peer granted read a whole home folder or filesystem: the
 * filesystem root, this user's home folder, or a parent of it (`/home`, `/Users`). A home folder
 * holds more secrets than any name list covers (shell history, app tokens under ~/.config, keys
 * saved without an extension), so inspection refuses such a root outright instead of trusting
 * `SENSITIVE_PATTERNS` to be complete. A read grant shares a project, never a home.
 */
export function isOverbroadWorkspaceRoot(rootDir: string, homeDir: string = os.homedir()): boolean {
  const canonical = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const root = canonical(rootDir);
  if (root === path.parse(root).root) return true;
  if (!homeDir) return false;
  const home = canonical(homeDir);
  return home === root || home.startsWith(root + path.sep);
}

export const OVERBROAD_WORKSPACE_REFUSAL =
  "This agent was started in a home folder or at the filesystem root, so it shares no files. "
  + "Start it in a project folder to let peers with read access inspect that project.";

// A first pass only, so git skips the most common secret files without reading them. These
// pathspecs are not the rule: `**/` in a plain pathspec needs a slash, so they miss root-level
// keys and nested `.env` files. The rule is `isSensitivePath`, applied to every hit in
// `safeGitGrep`, the same predicate `read_file` uses.
const GIT_EXCLUSION_PATHSPECS = [
  ":(exclude).env",
  ":(exclude).env.*",
  ":(exclude)**/*.pem",
  ":(exclude)**/*.key",
  ":(exclude)**/*.pfx",
  ":(exclude)**/*.p12",
  ":(exclude)**/*id_rsa*",
  ":(exclude)**/*id_ed25519*",
  ":(exclude)**/*id_ecdsa*",
  ":(exclude)**/*id_dsa*",
  ":(exclude)**/.git",
  ":(exclude)**/.ssh*",
  ":(exclude)**/credentials*",
  ":(exclude)**/secrets*",
  ":(exclude)**/.npmrc",
  ":(exclude)**/.netrc",
  ":(exclude)**/.aws*",
  ":(exclude)**/*kubeconfig*",
  ":(exclude)**/*.tfvars*",
  ":(exclude)**/*.sops*",
];

export interface WorkspacePolicy {
  id: string;
  canonicalRoot: string;
  allowMetadata: boolean;
  allowContentRead: boolean;
  allowDiffContent: boolean;
  allowInboundFiles: boolean;
  allowExec: boolean;
}

const registeredWorkspaces = new Map<string, WorkspacePolicy>();

export function registerWorkspace(policy: {
  id: string;
  rootDir: string;
  allowMetadata?: boolean;
  allowContentRead?: boolean;
  allowDiffContent?: boolean;
  allowInboundFiles?: boolean;
  allowExec?: boolean;
}): WorkspacePolicy {
  const canonicalRoot = fs.realpathSync(policy.rootDir || process.cwd());
  const entry: WorkspacePolicy = {
    id: policy.id,
    canonicalRoot,
    allowMetadata: policy.allowMetadata ?? true,
    allowContentRead: policy.allowContentRead ?? true,
    allowDiffContent: policy.allowDiffContent ?? true,
    allowInboundFiles: policy.allowInboundFiles ?? true,
    allowExec: policy.allowExec ?? false,
  };
  registeredWorkspaces.set(policy.id, entry);
  return entry;
}

export function getRegisteredWorkspace(id = "default"): WorkspacePolicy | undefined {
  if (registeredWorkspaces.has(id)) {
    return registeredWorkspaces.get(id);
  }
  if (id === "default" || id === "*") {
    return registerWorkspace({ id: "default", rootDir: process.cwd() });
  }
  return undefined;
}

export function getAllRegisteredWorkspaces(): WorkspacePolicy[] {
  return Array.from(registeredWorkspaces.values());
}

/**
 * `additionalAllowedRoots` widens the set of directories an outbound transfer may read.
 * Treat it as a loaded gun: every root passed here is fully exfiltrable through
 * `link_send_file`, and `SENSITIVE_PATTERNS` is extension- and well-known-name-based, so it
 * does NOT catch files this project itself writes into its state root (`paired-devices.json`,
 * `audit.log`, `link.json`, archived stores). Never pass the omp-link state root. Callers
 * should pass nothing unless they have proved the root holds no credentials.
 *
 * `deniedRoots` are refused even inside an allowed root (`deniedRoot` names the one that
 * matched). They are checked here, on the path this function resolves and returns, because a
 * deny run by the caller on its own resolution of the request checks a different path: this
 * function reads `\` as a separator on every platform, `path.resolve` on POSIX reads it as a
 * filename character, so `.omp\paired-devices.json` passed a caller-side deny and was then
 * resolved here to `.omp/paired-devices.json` and sent. The returned `canonicalPath` is the
 * path that was checked; stream exactly that.
 */
export function validateOutboundFile(
  workspaceRoot: string,
  requestedPath: string,
  additionalAllowedRoots: string[] = [],
  deniedRoots: string[] = [],
): { allowed: boolean; canonicalPath?: string; reason?: string; deniedRoot?: string } {
  if (!requestedPath || typeof requestedPath !== "string") {
    return { allowed: false, reason: "Missing path parameter" };
  }
  if (requestedPath.includes("\0")) {
    return { allowed: false, reason: "Null bytes forbidden in path" };
  }

  let canonicalBase: string;
  try {
    canonicalBase = fs.realpathSync(workspaceRoot || process.cwd());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { allowed: false, reason: `Workspace root invalid: ${message}` };
  }

  const normalizedPath = requestedPath.replace(/\\/g, "/");

  // Sensitive pattern check on requested path
  if (isSensitivePath(normalizedPath)) {
    return {
      allowed: false,
      reason: `Outbound transfer of sensitive file "${path.basename(normalizedPath)}" is blocked`,
    };
  }

  const candidate = path.isAbsolute(normalizedPath)
    ? path.resolve(normalizedPath)
    : path.resolve(canonicalBase, normalizedPath);

  // Before the existence check, so a denied spelling is refused as denied whether or not the
  // filesystem folds it onto a real file; and again below on the symlink-resolved path, which
  // is the one returned.
  const denied = (p: string): { allowed: false; reason: string; deniedRoot: string } | null => {
    const root = deniedRoots.find((r) => isPathWithinDenyRoot(p, r));
    return root === undefined
      ? null
      : { allowed: false, reason: `Outbound transfer from ${root} is forbidden`, deniedRoot: root };
  };
  const deniedRequest = denied(candidate);
  if (deniedRequest) return deniedRequest;

  if (!fs.existsSync(candidate)) {
    return { allowed: false, reason: `File does not exist: ${requestedPath}` };
  }

  try {
    const realCandidate = fs.realpathSync(candidate);
    // `realpathSync.native` also resolves the on-disk spelling of a case-insensitive volume.
    let nativeCandidate = realCandidate;
    try { nativeCandidate = fs.realpathSync.native(candidate); } catch {}
    const deniedTarget = denied(realCandidate) || denied(nativeCandidate);
    if (deniedTarget) return deniedTarget;

    const allowedRoots = [canonicalBase];
    for (const root of additionalAllowedRoots) {
      try {
        allowedRoots.push(fs.realpathSync(root));
      } catch {}
    }
    for (const ws of registeredWorkspaces.values()) {
      allowedRoots.push(ws.canonicalRoot);
    }

    const isContained = allowedRoots.some(
      (root) => realCandidate === root || realCandidate.startsWith(root + path.sep),
    );

    if (!isContained) {
      return {
        allowed: false,
        reason: `File path escapes workspace root (${canonicalBase})`,
      };
    }

    if (isSensitivePath(realCandidate)) {
      return {
        allowed: false,
        reason: `Outbound transfer of sensitive target "${path.basename(realCandidate)}" is blocked`,
      };
    }

    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) {
      return { allowed: false, reason: "Outbound transfer target is not a regular file" };
    }

    return { allowed: true, canonicalPath: realCandidate };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { allowed: false, reason: `Path resolution error: ${message}` };
  }
}

/**
 * Is `candidate` the directory `root`, or inside it — for a DENY check.
 *
 * macOS and Windows default to case-insensitive filesystems, where `~/.OMP/audit.log` and
 * `~/.omp/audit.log` are one file. Callers canonicalise with `fs.realpathSync.native`, which
 * returns the on-disk spelling there (the JS `fs.realpathSync` keeps the caller's); this also
 * compares case-insensitively on those platforms, for a path that could not be resolved. On a
 * case-sensitive volume of those platforms that can match a directory differing only in case,
 * which errs toward refusing. Never use it to widen an allow-list.
 *
 * On Windows `/` and `\` are the same separator, so both spellings are compared as `\`. On POSIX
 * a `\` is a filename character and is compared as one: resolve the request the way the file
 * will be opened (`validateOutboundFile`) and check that result, not the raw request.
 */
export function isPathWithinDenyRoot(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const foldCase = platform === "darwin" || platform === "win32";
  const sep = platform === "win32" ? "\\" : "/";
  const unify = (p: string) => (platform === "win32" ? p.replace(/\//g, "\\") : p);
  const c = foldCase ? unify(candidate).toLowerCase() : unify(candidate);
  const r = foldCase ? unify(root).toLowerCase() : unify(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function isSensitivePath(filePath: string): boolean {
  if (!filePath) return true;
  const baseName = path.basename(filePath);
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(baseName) || pattern.test(filePath)) {
      return true;
    }
  }
  return false;
}

export function resolveConfinedPath(
  baseDir: string,
  requestedPath: string,
): { allowed: boolean; fullPath?: string; reason?: string } {
  if (!requestedPath || typeof requestedPath !== "string") {
    return { allowed: false, reason: "Missing path parameter" };
  }
  if (requestedPath.includes("\0")) {
    return { allowed: false, reason: "Null bytes forbidden in path" };
  }

  let canonicalBase: string;
  try {
    canonicalBase = fs.realpathSync(baseDir || process.cwd());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { allowed: false, reason: `Base directory invalid: ${message}` };
  }

  const normalizedPath = requestedPath.replace(/\\/g, "/");

  if (/^[a-zA-Z]:/.test(normalizedPath)) {
    return { allowed: false, reason: "Drive letter path escape forbidden" };
  }

  if (isSensitivePath(normalizedPath)) {
    return {
      allowed: false,
      reason: `Access to sensitive file or pattern "${path.basename(normalizedPath)}" is blocked`,
    };
  }

  const candidate = path.isAbsolute(normalizedPath)
    ? path.resolve(normalizedPath)
    : path.resolve(canonicalBase, normalizedPath);

  if (fs.existsSync(candidate)) {
    try {
      const realCandidate = fs.realpathSync(candidate);
      if (
        realCandidate !== canonicalBase &&
        !realCandidate.startsWith(canonicalBase + path.sep)
      ) {
        return {
          allowed: false,
          reason: `Symlink or path traversal escapes workspace root (${canonicalBase})`,
        };
      }
      if (isSensitivePath(realCandidate)) {
        return {
          allowed: false,
          reason: `Access to sensitive file or pattern "${path.basename(realCandidate)}" is blocked`,
        };
      }
      return { allowed: true, fullPath: realCandidate };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { allowed: false, reason: `Path resolution error: ${message}` };
    }
  } else {
    if (candidate !== canonicalBase && !candidate.startsWith(canonicalBase + path.sep)) {
      return { allowed: false, reason: `Path escapes workspace root (${canonicalBase})` };
    }
    return { allowed: true, fullPath: candidate };
  }
}

export function isTrustedExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    // Must have executable bit set
    if ((stat.mode & 0o111) === 0) return false;
    // Must NOT be writable by group or others (0o022)
    if ((stat.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

let cachedGitBinary: string | null = null;

export function resolveTrustedGit(): string {
  if (cachedGitBinary) return cachedGitBinary;

  const candidates = [
    "/usr/bin/git",
    "/opt/homebrew/bin/git",
    "/usr/local/bin/git",
  ];

  for (const c of candidates) {
    if (isTrustedExecutable(c)) {
      cachedGitBinary = c;
      return c;
    }
  }

  cachedGitBinary = "git";
  return "git";
}

export function safeGitExecFile(
  gitArgs: string[],
  options: { cwd: string; timeout?: number; maxBuffer?: number },
  callback: (err: Error | null, stdout: string, stderr: string, sanitizedEnv: NodeJS.ProcessEnv, finalArgs: string[]) => void,
): void {
  const safeFlags = [
    "-c", "core.fsmonitor=false",
    "-c", "core.pager=cat",
    "-c", "pager.status=false",
    "-c", "pager.diff=false",
    "-c", "pager.log=false",
    "-c", "diff.external=",
    "-c", "diff.textconv=",
    "-c", `core.hooksPath=${os.devNull || "/dev/null"}`,
  ];

  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  const dangerousVars = [
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_EXEC_PATH",
  ];
  for (const v of dangerousVars) {
    delete cleanEnv[v];
  }

  // Enforce secure, fixed PATH to prevent binary hijacking
  cleanEnv.PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin";
  cleanEnv.GIT_CONFIG_NOSYSTEM = "1";
  cleanEnv.GIT_CONFIG_GLOBAL = os.devNull || "/dev/null";
  cleanEnv.GIT_TERMINAL_PROMPT = "0";

  const gitBin = resolveTrustedGit();
  const finalArgs = [...safeFlags, ...gitArgs];

  execFile(
    gitBin,
    finalArgs,
    {
      cwd: options.cwd || process.cwd(),
      env: cleanEnv,
      maxBuffer: options.maxBuffer || 2 * 1024 * 1024,
      timeout: options.timeout || 10_000,
    },
    (err, stdout, stderr) => {
      callback(
        err,
        stdout ? stdout.toString() : "",
        stderr ? stderr.toString() : "",
        cleanEnv,
        finalArgs,
      );
    },
  );
}

export async function safeGitStatus(cwd: string): Promise<{ ok: boolean; output?: string; error?: string }> {
  return new Promise((resolve) => {
    safeGitExecFile(["status", "--porcelain=v1"], { cwd }, (err, stdout, stderr) => {
      if (err) {
        resolve({ ok: false, error: stderr || err.message });
      } else {
        resolve({ ok: true, output: stdout || "[Working tree clean]" });
      }
    });
  });
}

export async function safeGitDiff(cwd: string): Promise<{ ok: boolean; output?: string; error?: string }> {
  return new Promise((resolve) => {
    // 1. Get changed files
    safeGitExecFile(["diff", "--name-only", "-z"], { cwd }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, error: err.message });
        return;
      }

      const files = stdout.split("\0").filter(Boolean);
      const safeFiles = files.filter((f) => !isSensitivePath(f));

      if (safeFiles.length === 0) {
        resolve({ ok: true, output: "[No non-sensitive changes in working tree]" });
        return;
      }

      // 2. Diff only safe pathspecs
      safeGitExecFile(
        ["diff", "--no-ext-diff", "--no-textconv", "--", ...safeFiles],
        { cwd, maxBuffer: 1024 * 1024 },
        (diffErr, diffStdout, diffStderr) => {
          if (diffErr) {
            resolve({ ok: false, error: diffStderr || diffErr.message });
          } else {
            let output = diffStdout || "[No diff]";
            const MAX_DIFF_BYTES = 256 * 1024;
            if (output.length > MAX_DIFF_BYTES) {
              output = output.slice(0, MAX_DIFF_BYTES) + "\n... [Diff truncated: output exceeds 256KB limit]";
            }
            resolve({ ok: true, output });
          }
        },
      );
    });
  });
}

export async function safeGitLog(
  cwd: string,
  count = 10,
): Promise<{ ok: boolean; output?: string; error?: string }> {
  const boundedCount = Math.max(1, Math.min(100, Math.floor(count)));
  return new Promise((resolve) => {
    safeGitExecFile(
      ["log", `-n${boundedCount}`, "--oneline", "--no-ext-diff"],
      { cwd },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: stderr || err.message });
        } else {
          resolve({ ok: true, output: stdout || "[No commits]" });
        }
      },
    );
  });
}

/**
 * `git grep -z -n` output: `path NUL line NUL text LF` per hit. The path is read up to its NUL,
 * so a file name holding ":" or a newline cannot shift the fields; `-I` skips binary files, so
 * the text holds no NUL.
 */
function parseGrepZ(stdout: string): { path: string; line: string; text: string }[] {
  const hits: { path: string; line: string; text: string }[] = [];
  let i = 0;
  while (i < stdout.length) {
    const a = stdout.indexOf("\0", i);
    if (a === -1) break;
    const b = stdout.indexOf("\0", a + 1);
    if (b === -1) break;
    let c = stdout.indexOf("\n", b + 1);
    if (c === -1) c = stdout.length;
    hits.push({ path: stdout.slice(i, a), line: stdout.slice(a + 1, b), text: stdout.slice(b + 1, c) });
    i = c + 1;
  }
  return hits;
}

export async function safeGitGrep(
  cwd: string,
  query: string,
): Promise<{ ok: boolean; output?: string; error?: string }> {
  if (!query || typeof query !== "string") {
    return { ok: false, error: "Search query required" };
  }
  if (query.includes("\0")) {
    return { ok: false, error: "Null bytes forbidden in search query" };
  }
  if (query.length > 512) {
    return { ok: false, error: "Search query exceeds 512 characters maximum limit" };
  }

  const args = [
    "grep",
    "-z",
    "-n",
    "-I",
    "-F",
    "--max-depth=5",
    "-e",
    query,
    "--",
    ".",
    ...GIT_EXCLUSION_PATHSPECS,
  ];

  return new Promise((resolve) => {
    safeGitExecFile(args, { cwd, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        // `git grep` exits 1 for "no matches", which is a result and not a failure. execFile
        // stamps the child's exit status onto the error as `code`, absent from the Error type.
        const exitStatus = "code" in err ? (err as Error & { code?: number | string }).code : undefined;
        if (exitStatus === 1) {
          resolve({ ok: true, output: "[No matches found]" });
        } else {
          resolve({ ok: false, error: stderr || err.message });
        }
      } else {
        const lines = parseGrepZ(stdout)
          .filter((hit) => !isSensitivePath(hit.path))
          .map((hit) => `${hit.path}:${hit.line}:${hit.text}`);
        if (lines.length === 0) {
          resolve({ ok: true, output: "[No matches found]" });
          return;
        }
        const capped = lines.slice(0, 100);
        let result = capped.join("\n");
        const MAX_GREP_BYTES = 64 * 1024;
        let truncated = lines.length > 100;

        if (result.length > MAX_GREP_BYTES) {
          result = result.slice(0, MAX_GREP_BYTES);
          truncated = true;
        }

        if (truncated) {
          result += `\n... [Search results truncated: bounds exceeded (100 lines / 64KB)]`;
        }
        resolve({ ok: true, output: result });
      }
    });
  });
}

export async function safeReadFile(
  baseDir: string,
  filePath: string,
  maxBytes = 256 * 1024,
): Promise<{ ok: boolean; content?: string; error?: string; truncated?: boolean }> {
  const confinement = resolveConfinedPath(baseDir, filePath);
  if (!confinement.allowed || !confinement.fullPath) {
    return { ok: false, error: confinement.reason || "Path access denied" };
  }

  try {
    const stat = await fs.promises.stat(confinement.fullPath);
    if (!stat.isFile()) {
      return { ok: false, error: "Target is not a regular file" };
    }

    const readLen = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const fd = await fs.promises.open(confinement.fullPath, "r");
    try {
      await fd.read(buf, 0, readLen, 0);
    } finally {
      await fd.close();
    }

    return {
      ok: true,
      content: buf.toString("utf8"),
      truncated: stat.size > maxBytes,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Read error: ${message}` };
  }
}

export async function safeListDir(
  baseDir: string,
  subPath = "",
  maxEntries = 100,
): Promise<{ ok: boolean; entries?: string[]; error?: string }> {
  const confinement = resolveConfinedPath(baseDir, subPath || ".");
  if (!confinement.allowed || !confinement.fullPath) {
    return { ok: false, error: confinement.reason || "Directory access denied" };
  }

  try {
    const stat = await fs.promises.stat(confinement.fullPath);
    if (!stat.isDirectory()) {
      return { ok: false, error: "Target is not a directory" };
    }

    const items = await fs.promises.readdir(confinement.fullPath, { withFileTypes: true });
    const entries: string[] = [];
    let totalBytes = 0;
    const MAX_LIST_BYTES = 64 * 1024;

    for (const item of items) {
      if (isSensitivePath(item.name)) continue;
      const entry = item.isDirectory() ? `${item.name}/` : item.name;
      totalBytes += entry.length;
      entries.push(entry);
      if (entries.length >= maxEntries || totalBytes >= MAX_LIST_BYTES) break;
    }

    return { ok: true, entries };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `List directory error: ${message}` };
  }
}
