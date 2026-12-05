# AgentLinx

Read `HANDOFF.md` (project status, architecture, debugging, backlog) and `AGENTS.md` (the 32
invariants you must not break) before changing code. `SECURITY.md` outranks both on security.

- Before every commit: `npm run ci`, and `npm run smoke` if you touched the CLI, the MCP servers
  or `src/multi/`.
- No build step, linter, formatter or new test framework for the CLI, the runtime or the tests.
  Use real TLS nodes in tests, never mocks.
- The one exception is the web UI: `web/` is its own workspace with its own build
  (`npm run build:web`), and its output `ui-dist/` is committed and shipped. If you change
  anything under `web/`, rebuild and commit `ui-dist/` in the same commit. Design tokens live in
  `web/src/styles/tokens.css` (plain CSS, shared with the public homepage): change the look there.
- Nothing may write to stdout in an MCP process except JSON-RPC frames.
