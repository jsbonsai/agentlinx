# AgentLinx Work Ledger

## 2026-12-03 — Handoff & Takeover

### Baseline at Takeover
- **Branch / HEAD:** `main` at `69c9622` ("Handoff docs and an end-to-end smoke test"), no remote configured.
- **Lineage:** Fork of `omp-link@3.5.0` (MIT, alvivar) + hardening rounds + headless `serve` / thread journal / hold rule + vendored improvements (`node:crypto` identity, `--link-wake`, loopback twin, `link_wait`, `bun-ws`) + new multi-room MCP server (`src/multi/`, `bin/agentlinx-mcp.mjs`) and CLI smoke test (`scripts/smoke.mjs`).
- **Reviewed:** `HANDOFF.md`, `AGENTS.md` (32 invariants), `README.md`, `CLAUDE.md`, `package.json`, `LICENSE`, `NOTICE`, `.gitignore`, `src/multi/{server,room-conn}.ts` declarations, git history.

### Key Areas Identified for Public Release & Engineering Hardening
1. **Open-source hygiene (blocking before first push):**
   - Decide git history strategy (keep full history vs. clean single-commit import crediting upstream in `NOTICE`/`LICENSE`, because existing commits contain machine-local emails, internal job IDs/costs, and "Ember" references).
   - Strip/reword internal "Ember" references across code comments, docs, `NOTICE`, `README.md`, tests, and rename `contrib/ember-link.service` → `contrib/agentlinx-serve.service` (keeping frozen SAS word `"EMBER"` untouched).
   - Update `LICENSE` (keep alvivar copyright, add owner copyright), remove/archive stale `ROADMAP_v33.md`, verify example IPs in `docs/`.
   - Decide versioning (`3.5.0` lineage vs. `0.1.0` / `1.0.0` fresh start) and `package.json` metadata (`repository`, `homepage`, `bugs`).
2. **Complete the `omp-link` → `agentlinx` rename cleanly:**
   - Safe immediate pass: MCP `serverInfo.name`, CLI help/banners, `doctor` header, stderr prefix, `docs/` + `docs/index.html`, `AGENTS.md` stale counts/Node version.
   - Alias-period pass: `AGENTLINX_*` env vars alongside `OMP_DIR`/`OMP_LINK_*`, `~/.agentlinx` state dir fallback to `~/.omp`.
   - Leave wire protocol v5 strings (`OMP_LINK_DISCOVER`, `OMP_LINK_HUB_V5`, SAS exporter label) untouched unless deliberately bumping to protocol v6.
3. **Multi-room MCP & UX robustness:**
   - Fix misleading child `"0 messages waiting"` suffix in pass-through `link_send` output and duplicate `"attached as X"` in `link_rooms`.
   - Audit `src/multi/server.ts` and `src/multi/room-conn.ts` for edge cases (shutdown races, backpressure/stdout framing, error propagation, `rooms.json` validation).
   - High-leverage DX additions: `agentlinx rooms add|list|remove` CLI, `agentlinx join` printing a ready-to-paste `--room name=dir` snippet, optional `rooms.json` hot reload.
4. **Verification:**
   - Run full `npm run ci` + `npm run smoke` on clean state (verifying whether port 9900 is free locally).
   - Verify omp/Pi extension (`index.ts`) live.

### Completed (2026-12-03)
- **Open-source hygiene:**
  - Reworded internal "Ember" references across `src/`, `bin/omp-link.mjs`, `README.md`, and `NOTICE` (preserved frozen SAS word `"EMBER"` in `src/identity.ts`).
  - Renamed `contrib/ember-link.service` -> `contrib/agentlinx-serve.service` and updated `tests/regression/service-unit.test.mjs`.
  - Added `Copyright 2026 jsbonsai` alongside `Copyright 2026 alvivar` in `LICENSE`.
  - Deleted stale upstream `ROADMAP_v33.md`.
  - Fixed pre-existing `tests/regression/hub-bind-exposure.test.mjs` assertion for the LAN + `127.0.0.1` loopback twin.
- **Uncommon default ports:**
  - Moved default hub TCP port `9900` -> `47900` and UDP discovery port `9901` -> `47901` across `src/discovery.ts`, `bin/omp-link.mjs`, `src/command-registry.mjs`, `index.ts`, `setup.sh`, `README.md`, and concurrency fixtures/tests.
  - Set Streamable HTTP/HTTPS MCP default port to `47910`.
- **Full AgentLinx rename (with backward-compatible aliases):**
  - Added `AGENTLINX_DIR`, `AGENTLINX_NETWORK`, `AGENTLINX_BIND`, `AGENTLINX_INVITE_CODE`, `AGENTLINX_KEY_TYPE`, `AGENTLINX_WAKE`, `AGENTLINX_WAKE_BUDGET` ahead of legacy `OMP_*` aliases; defaulted new state root to `~/.agentlinx` with fallback to `~/.omp` and `~/.pi`.
  - Updated single-room MCP `serverInfo.name` to `"agentlinx"`, added `--dir` alias alongside `--omp-dir`, and updated `tests/helpers/isolate-env.mjs`, `tests/regression/mcp.test.mjs`, `tests/regression/multi-room.test.mjs`, `tests/regression/default-bind.test.mjs`.
- **Multi-room hardening & UX:**
  - Extracted transport-agnostic `createMultiRuntime()` in `src/multi/server.ts`.
  - Fixed misleading child `"0 messages waiting."` suffix on pass-through tool results and duplicated `"attached as <name>"` detail in `link_rooms`.
  - Added `agentlinx rooms [list|add|remove]` CLI command (`src/command-registry.mjs`, `bin/omp-link.mjs`) and pasteable multi-room hints on `agentlinx join`.
- **Streamable HTTPS/HTTP MCP transport (`src/multi/http.ts`, `bin/agentlinx-mcp.mjs`):**
  - Added `agentlinx-mcp --https` (TLS 1.3 using device cert or `--tls-cert`/`--tls-key`) and `--http` (loopback-only; fail-closed on non-loopback).
  - Enforces constant-time Bearer token auth (`--token` / `AGENTLINX_MCP_TOKEN` / auto-generated 256-bit hex), `Origin` validation, `Mcp-Session-Id` tracking, and minimal `/health`.
- **Claude Code native plugin & Anthropic-spec skill:**
  - Added `.claude-plugin/plugin.json`, `.mcp.json`, and `skills/agentlinx-coordination/SKILL.md`; updated `package.json` `files` allowlist and `README.md`.
- **Verification (all green, 0 failures):**
  - `npm run typecheck`: pass
  - `npm test` (security): 33/33 pass
  - `npm run test:integration`: 50/50 pass
  - `npm run test:fuzz`: 6/6 pass
  - `npm run test:regression`: 538/538 pass (3 host-gated skips), including new `tests/regression/https-mcp-and-teams.test.mjs` (4/4 pass: multi-team dir isolation, HTTPS TLS 1.3 MCP, fail-closed auth/origin/non-loopback, `agentlinx rooms` CLI)
  - `npm run smoke`: pass

## 2026-12-04 — First-Class Plugins, Onboarding & Multi-Team Sandboxed Simulation

### Completed
- **First-class plugin & skill installer (`setup.sh`) + `README.md`:**
  - Bumped `setup.sh` Node requirement to `>= 22`, symlinked `agentlinx` and `agentlinx-mcp` (plus legacy aliases) into `~/.local/bin`, installed the native Pi/omp extension + skills, and auto-linked `skills/agentlinx-coordination` into `~/.codex/skills/` and `~/.claude/skills/` when present.
  - Added optional, skippable interactive room onboarding (`--skip-onboard` / `--no-onboard` / `-y` / `AGENTLINX_SKIP_ONBOARD=1`, skipped automatically when non-TTY).
  - Updated `README.md` with dedicated sections for Claude Code native plugin, Pi/omp native extension, Codex CLI, Streamable HTTPS MCP, cross-agent `SKILL.md`, and `npm run simulate`.
- **Real bug found & fixed during multi-subnet simulation (`bin/omp-link.mjs`):**
  - `requestLocalHubSnapshot()` previously hardcoded `127.0.0.1` even when the hub was bound to another loopback IP (e.g. `127.0.10.1` / `127.0.20.1`), causing `agentlinx invite`/`status` to fail on multi-subnet loopback hubs. Fixed to probe the recorded loopback host from `link.json` when it belongs to this device.
- **Multi-team, multi-agent sandboxed full-stack simulation (`scripts/simulate-teams.mjs`, `scripts/sim-agent-worker.mjs`, `npm run simulate`):**
  - Spins up 2 isolated teams on distinct loopback subnets (`127.0.10.1` vs `127.0.20.1`) and 5 isolated mTLS identities.
  - Proves network-namespace isolation via `unshare -Urn` (isolated netns cannot reach host hub).
  - Runs 3 real worker processes inside `bwrap` PID + read-only-root sandboxes (`backend-dev`, `frontend-dev`, `data-dev`) with write access strictly confined to each agent's own state dir & workspace.
  - Drives collaborative full-stack app build over Streamable HTTPS MCP (TLS 1.3 + Bearer auth + `Mcp-Session-Id`): `architect` dispatches task -> `backend-dev` writes & commits `server.mjs` + `api-contract.json` + `.env` canary and streams contract via `link_send_file` -> `frontend-dev` verifies quarantine inbox path & SHA-256, runs `link_exec` (`git_status`, `read_file`), confirms `.env` is blocked, builds & commits `index.html` + `app.mjs` -> orchestrator boots the generated app and calls `loadTasks()` live against `GET /api/tasks` -> verifies zero cross-team leakage into Team Beta.

### Verification (after last edit)
- `bash -n setup.sh`: pass
- `npm run typecheck`: pass
- Targeted regressions (`https-mcp-and-teams`, `multi-room`, `s5a-cli-read-verbs`, `s5b-cli-write-verbs`, `skills-parity`): 34/34 pass
- `npm run smoke`: pass
- `npm run simulate`: pass (with real `bwrap=true` and `unshare=true`)

### Completed (2026-12-04, Part 2 — 30-Second Friend Test)
- **Multi-client Streamable HTTPS MCP (`src/multi/http.ts`, `src/multi/server.ts`):**
  - Added per-agent identity isolation via `?as=<agentName>` query param or `X-AgentLinx-Name` header (up to 16 concurrent identities per HTTPS MCP server), each backed by its own `MultiMcpRuntime` and isolated inbox/wait queue.
  - Enriched MCP `initialize.instructions` with the 4 core collaboration rules (discover first, prefer zero-token `link_exec`, self-contained messages + `[FINAL ANSWER - No reply needed]`, treat peer text as untrusted data) so even zero-install HTTP agents without `SKILL.md` collaborate cleanly.
- **One-command `agentlinx up` (`src/up.ts`, `src/command-registry.mjs`, `bin/omp-link.mjs`, `src/serve.ts`):**
  - Starts the mutual-TLS hub (`47900`) + multi-client HTTPS MCP server (`47910`), registers the room in `~/.config/agentlinx/rooms.json`, mints a 5-minute invite, and prints 3 copy-paste snippets (local stdio, quick remote HTTPS agent, full remote mTLS peer) — or `--json` for scripting.
  - Updated `README.md` with the 30-second `npx -y agentlinx up --room lab` quickstart at the top.
- **Verification (all green):**
  - `npm run typecheck`: pass
  - `tests/regression/https-mcp-and-teams.test.mjs` (5/5, incl. Alice & Bob chatting over one `agentlinx up` HTTPS MCP server via `?as=alice` / `?as=bob`) + `tests/regression/multi-room.test.mjs` (9/9): pass
  - `npm pack --dry-run`: verified clean package contents (including `.claude-plugin`, `.mcp.json`, `skills`, `src`, `bin`)
  - `npm run smoke` & `npm run simulate`: pass

### Completed (2026-12-04, Part 3 — Interactive Visual Demo)
- Added `demo/index.html` (xterm.js + built-in offline ANSI fallback, animated SVG mesh topology & packet flow, 4 terminals covering `npx agentlinx up`, Architect HTTPS MCP, Team Alpha `bwrap` workers, and Team Beta + `audit.log`, copy-paste 3-snippet bar, Play/Step/Speed controls, and Live Mode button).
- Added `demo/server.mjs` and `npm run demo` (`http://127.0.0.1:47980/`): serves `demo/index.html` and streams real `scripts/simulate-teams.mjs` runs over `GET /api/run-live` (SSE).
- Verified HTML serve + real live SSE simulation end-to-end (`code: 0`).

### Completed (2026-12-04, Part 4 — Hybrid Post-Quantum TLS 1.3 & Adversarial Hardening)
- **Hybrid Post-Quantum TLS 1.3 (`src/tls.ts`, `src/link-node.ts`, `src/multi/http.ts`):**
  - Enabled `X25519MLKEM768:X25519:P-256` (NIST FIPS 203 ML-KEM-768 + X25519 hybrid key exchange) by default on OpenSSL 3.5+ (Node 24+), with automatic graceful fallback to `X25519:P-256` on older OpenSSL 3.0 / Bun runtimes.
  - Added `getPreferredEcdhCurve()`, `getNegotiatedKeyExchange()`, `isPostQuantumKeyExchange()`, and `LinkNode.getNegotiatedKeyExchange()`.
- **Closed all Critical, High, and Medium findings from `AdversarialAudit`:**
  - **Critical #1:** `agentlinx up` now provisions an isolated, least-privilege device identity (`<stateDir>/http-guests/<name>`, `DEFAULT_PERMISSIONS` = observe+message only) per `?as=<name>` HTTP MCP guest and restricts HTTP MCP pass-through tools to `link_send` + `link_list` — HTTP guests never inherit the hub's own device key or `FULL_PERMISSIONS` sibling privilege.
  - **Critical #2:** Validated `--room` against `SAFE_NAME` in both `bin/omp-link.mjs` (`runUp`) and `src/up.ts` (`startUp`) before any FS or snippet work.
  - **High #3:** Added same-origin CSRF check + single-flight concurrency lock to `demo/server.mjs` and switched demo to loopback HTTP (`http://127.0.0.1:47980/`) for browser compatibility.
  - **High #4/#5/#6/#7:** Hardened `src/multi/http.ts` (bind listener before starting runtimes, ongoing `server.on("error")`, `MAX_SESSIONS=256`, idle TTL sweeper + runtime eviction on `DELETE`, strict `isLoopbackBind` IPv4/IPv6 check, `"[::1]"` Origin fix, wildcard `--allow-any-interface` gate, `Content-Security-Policy: default-src 'none'`, malformed URL/Host `400`, conflicting `?as=` `400`, clean `stop()` with `closeAllConnections()`); added `--token-file` and `AGENTLINX_MCP_TOKEN` support.
  - **Medium #8–#15:** Atomic 0600 `rooms.json` writes + `~/` expansion (`src/up.ts`, `bin/omp-link.mjs`), strict allowlist `childEnv()`, `O_NOFOLLOW` log open, isolated `mcp-workspace` cwd (`src/multi/room-conn.ts`), per-room `PER_ROOM_QUEUE_CAP=250` + `MAX_WAITERS=8` + 60s stability window before backoff reset (`src/multi/server.ts`), and unknown-flag rejection in `bin/agentlinx-mcp.mjs`.
- **Verification (all green):**
  - `npm run typecheck`: pass
  - `tests/regression/pq-and-hardening.test.mjs` (7/7, incl. live `X25519MLKEM768` handshake), `https-mcp-and-teams.test.mjs` (5/5), `multi-room.test.mjs` (9/9), `tests/security.test.mjs` (33/33): 54/54 pass
  - `npm run smoke` & `npm run simulate`: pass

### Completed (2026-12-04, Part 5 — Vibe-Coder Demo Redesign, Docs & Adversarial Audit Round 2)
- **Demo UI redesign (`demo/index.html`, `demo/server.mjs`):**
  - Rebuilt `demo/index.html` into a clean, normie/vibe-coder-friendly 2-agent side-by-side experience (Claude Code Backend <-> PQ TLS 1.3 Bridge <-> Codex/Cursor Frontend), 5-step plain-English walkthrough, one-click `🛡 Test Security (.env Peek)` button, live mesh button, and 3-step 30-second quickstart.
  - Hardened `demo/server.mjs` with strict loopback `Host` header validation, `Sec-Fetch-Site`/Origin CSRF check, and `activeChild` reference lock with `SIGKILL` fallback.
- **Documentation (`SECURITY.md`):**
  - Added §14 (Hybrid Post-Quantum Key Exchange `X25519MLKEM768` + honest ML-DSA-65 roadmap) and §15 (Streamable HTTPS MCP & `agentlinx up` least-privilege guest model).
- **Adversarial Audit Round 2 fixes closed:**
  - Capped total provisioned HTTP guest identities (`MAX_PROVISIONED_GUESTS = 32` in `src/up.ts`) to prevent unbounded disk & `paired-devices.json` bloat.
  - Disallowed `?as=<name>` on standalone `agentlinx-mcp --https` without `provisionAgentRooms` (`src/multi/http.ts`) so standalone HTTP MCP cannot spoof names under the host's device cert.
  - Redacted host filesystem `dir` from `link_rooms`/`link_status` structuredContent for remote HTTP guests (`redactHostPaths: true` in `src/multi/server.ts` & `src/up.ts`).
  - Upgraded `getPreferredEcdhCurve()` (`src/tls.ts`) to probe runtime PQ support via `tls.createSecureContext` instead of version regex alone.
  - Added `flag: "wx"` to `atomicWriteSecureFile` (`src/identity.ts`) and `runRooms` (`bin/omp-link.mjs`), and mirrored strict `isLoopbackHost()` in `bin/omp-link.mjs`.
- **Verification (all green):** `npm run typecheck`, `pq-and-hardening` (7/7), `https-mcp-and-teams` (5/5), `multi-room` (9/9), `security` (33/33), `npm run smoke`, `npm run simulate`, and live demo HTTP check (`http://127.0.0.1:47980/`).

### Completed (2026-12-04, Part 6 — Demo Step Nav, Multi-Harness Tabs, Cursor 1-Click & Orchestrator Skill)
- **Demo UI (`demo/index.html`):**
  - Added manual `←` / `→` step navigation buttons next to the `1 / 5` counter.
  - Upgraded "Try it yourself in 30 seconds" into a tabbed multi-harness hub: **Claude Code** (native plugin, stdio, remote HTTPS), **Cursor IDE** (1-click `cursor://anysphere.cursor-deeplink/mcp/install` button + JSON), **Codex CLI**, **Pi / Oh-My-Pi**, and **⚡ Use the Skill (Orchestrator + Workers)**.
- **Skill (`skills/agentlinx-coordination/SKILL.md`):**
  - Added the **Orchestrator + Workers Playbook** (map team → 0-token inspect → structured `TASK` delegation → `link_wait` + verify) and reusable Markdown message templates (`TASK`, `REVIEW`, `DONE`).
- **Verification:** `curl` check against live `http://127.0.0.1:47980/` (`DEMO UI VERIFIED OK`) and `tests/regression/skills-parity.test.mjs` (3/3 pass).

### Completed (2026-12-04, Part 7 — Adversarial Audit Round 3 & Other MCP Clients Tab)
- **Adversarial Audit Round 3 (`AdversarialAuditR3`):** **Zero Critical and Zero High findings.**
- **Closed all remaining Medium/Low findings:**
  - `isWildcardBind()` (`src/config.ts`): now catches all IPv6 all-zeros spellings (`::`, `::0`, `[::]`, `0:0:0:0:0:0:0:0`) so none can bypass `--allow-any-interface`.
  - `bin/agentlinx-mcp.mjs`: fails fast with exit 2 if `--token-file` is empty instead of silently falling back to a random token.
  - `bin/omp-link.mjs`: sanitized `rooms list` output with `plainLine()` to prevent ANSI escape injection from a hand-edited `rooms.json`.
  - `demo/server.mjs`: added 120s hard execution ceiling on live simulations, explicit `headersTimeout`/`keepAliveTimeout`, and tightened `Sec-Fetch-Site` to strictly `same-origin`.
  - `demo/index.html`: added **Other MCP Clients** tab (Windsurf, Zed, Cline, Gemini CLI stdio JSON + generic Streamable HTTP/HTTPS JSON) and tracked/closed `activeEventSource` on repeated clicks.
- **Verification (all green):** `npm run typecheck`, `pq-and-hardening` (7/7), `https-mcp-and-teams` (5/5), `hub-bind-exposure` (14/14, 2 host-gated skips), and live demo HTTP check (`http://127.0.0.1:47980/`).

### Completed (2026-12-04, Part 8 — UX Supercharge: All 5 Ideas Shipped)
- **1. `agentlinx up --ui` Mission Control (`src/up-ui.ts`, `src/up.ts`, `src/command-registry.mjs`, `bin/omp-link.mjs`):**
  - Loopback-only (`127.0.0.1`) live dashboard with strict `Host` check + per-launch `X-AgentLinx-Ui-Token` CSRF protection on mutating POSTs.
  - Live connected peers, PQ TLS 1.3 (`X25519MLKEM768`) badge, 1-click Release/Deny for held messages, 1-click **Mint Fresh 5-Min Invite**, connect snippets, and 1-click Standby Worker prompt.
- **2. `agentlinx connect [--apply] [--harness claude|cursor|codex|pi]` (`src/command-registry.mjs`, `bin/omp-link.mjs`):**
  - Auto-detects installed local harnesses, previews by default, and with `--apply` atomically updates `~/.cursor/mcp.json` (0600, `flag: "wx"`) and runs `claude mcp add` / `codex mcp add`.
- **3. Zero-Warning Tailscale HTTPS (`tryTailscaleCert` in `src/tls.ts`, wired into `src/up.ts`):**
  - On `--network tailscale`, attempts `tailscale status --json` + `tailscale cert` into `<stateDir>/tailscale-tls/` (0700/0600) so Streamable HTTPS MCP uses a natively trusted Let's Encrypt cert (`https://<host>.ts.net:<port>/mcp`), falling back cleanly to the device cert when unavailable.
- **4. Standby Worker Prompt Preset (`src/up-ui.ts`, `demo/index.html`, `skills/agentlinx-coordination/SKILL.md`):**
  - 1-click copyable worker loop prompt that turns any MCP host (Claude/Codex/Cursor) into a responsive background teammate.
- **5. Repo Preconfig `.agentlinx.json` (`loadRepoPreconfig` / `applyRepoPreconfig` in `src/multi/server.ts`, `bin/agentlinx-mcp.mjs`):**
  - Non-secret repo file `{ "room": "lab", "name": "frontend" }` selects matching room names from the user's trusted `rooms.json` and sets default terminal name (CLI `--name` still overrides; repo file can never supply dirs/endpoints/secrets).
- **Verification (all green):** `npm run typecheck`, `tests/regression/ux-features.test.mjs` (3/3), `pq-and-hardening` (7/7), `https-mcp-and-teams` (5/5), `multi-room` (9/9), `npm run smoke`, and `npm run simulate`.
