# AgentLinx

Read `HANDOFF.md` (project status, architecture, debugging, backlog) and `AGENTS.md` (the 32
invariants you must not break) before changing code. `SECURITY.md` outranks both on security.

- Before every commit: `npm run ci`, and `npm run smoke` if you touched the CLI, the MCP servers
  or `src/multi/`.
- No build step, linter, formatter or new test framework. Use real TLS nodes in tests, never mocks.
- Nothing may write to stdout in an MCP process except JSON-RPC frames.
