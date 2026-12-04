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
