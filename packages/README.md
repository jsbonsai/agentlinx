# packages/

- `_reserve/agentlinx`, `_reserve/agentlinx-mcp`: empty `0.0.1` placeholders, published once to
  hold the two npm names before anything public mentions them. They contain no code.

      npm login
      npm publish packages/_reserve/agentlinx --access public
      npm publish packages/_reserve/agentlinx-mcp --access public

- `agentlinx-mcp`: the real alias package for the first release (it depends on the matching
  `agentlinx` version and runs its MCP launcher). Publish it together with the real `agentlinx`.
