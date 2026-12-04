#!/usr/bin/env bash
set -e
set -uo pipefail

# Turnkey setup script for omp-link across multiple machines
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -z "${HOME:-}" ]]; then
  echo "Error: \$HOME is not set, so there is nowhere to install to."
  exit 1
fi

# `ln -sfn SRC DST` reads as "replace DST with a link", and it does — unless DST already exists
# as a *real directory*. Then ln creates the link INSIDE it and exits 0, so setup prints "Setup
# complete" while the agent keeps loading the old directory: the install looks fine and every
# change made here does nothing. Refuse that case loudly instead, and name the fix.
link_into_place() {
  local src="$1" dst="$2" what="$3"
  if [[ -d "$dst" && ! -L "$dst" ]]; then
    echo ""
    echo "Error: $dst already exists as a real directory, not a symlink."
    echo "       It is probably an older copy-install of omp-link, an unpacked release, or a"
    echo "       plugin manager's own copy. Linking into it would leave that copy loaded and"
    echo "       this checkout ignored, with no visible error — so setup stops here."
    echo ""
    echo "       Check what is in it, then move it aside and re-run ./setup.sh:"
    echo "         mv \"$dst\" \"$dst.bak\""
    echo ""
    echo "       ($what would have been linked from $src)"
    exit 1
  fi
  if [[ -e "$dst" && ! -L "$dst" ]]; then
    echo "  ! replacing existing file $dst"
  fi
  ln -sfn "$src" "$dst"
}

echo "⚡ Setting up AgentLinx..."

# 1. Cleanup old versions and stale registrations
echo "🧹 Cleaning up legacy versions and stale configs..."

# Report — never kill — whatever holds 47900/47901. Setup has no way to prove a
# listener is an AgentLinx hub, and killing by port has taken down live agent
# sessions and unrelated dev servers. Use `agentlinx cleanup` for that: it proves
# ownership over /status first and asks before signalling anything.
if command -v lsof >/dev/null 2>&1; then
  PORT_HOLDERS="$(lsof -nP -iTCP:47900 -sTCP:LISTEN -t 2>/dev/null || true)"
  if [[ -n "$PORT_HOLDERS" ]]; then
    echo "  ! Port 47900 is already in use by PID(s): $(echo "$PORT_HOLDERS" | tr '\n' ' ')"
    echo "    Left running. Inspect with: agentlinx cleanup"
  fi
fi

# Remove legacy extension symlinks (pi-link) and plugin registrations to prevent duplicate loading
rm -rf "$HOME/.omp/agent/extensions/pi-link" 2>/dev/null || true
rm -rf "$HOME/.omp/extensions/pi-link" 2>/dev/null || true
rm -rf "$HOME/.pi/agent/extensions/pi-link" 2>/dev/null || true
rm -rf "$HOME/.pi/extensions/pi-link" 2>/dev/null || true
rm -rf "$HOME/.omp/plugins/node_modules/pi-link" 2>/dev/null || true
rm -rf "$HOME/.pi/plugins/node_modules/pi-link" 2>/dev/null || true

# Clean legacy pi-link from omp-plugins.lock.json
node -e '
const fs = require("fs");
const path = require("path");
const os = require("os");
for (const lockPath of [
  path.join(os.homedir(), ".omp", "plugins", "omp-plugins.lock.json"),
  path.join(os.homedir(), ".pi", "plugins", "omp-plugins.lock.json"),
]) {
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (lock.plugins && lock.plugins["pi-link"]) {
        delete lock.plugins["pi-link"];
        fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
        console.log(`  ✓ Removed legacy pi-link plugin registration from ${lockPath}`);
      }
    } catch {}
  }
}
' 2>/dev/null || true

# Cached hub addresses in link.json are user state, not install state: setup no
# longer edits them. `omp-link cleanup` previews a stale entry and only clears
# it with --apply.

# 2. Check Node.js (>= 22: matches package.json engines and built-in type stripping)
if ! command -v node >/dev/null 2>&1; then
  echo "Error: node is required. Please install Node.js (v22+) first."
  exit 1
fi

NODE_VERSION="$(node -p 'process.versions.node' 2>/dev/null || echo "0.0.0")"
NODE_MAJOR="${NODE_VERSION%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 22 )); then
  echo "Error: AgentLinx needs Node.js 22 or newer. Found $NODE_VERSION at $(command -v node)."
  echo "       Install a newer Node (nvm install 22, brew install node, or your distro package) and re-run ./setup.sh."
  exit 1
fi

# Parse setup flags (--skip-onboard / --no-onboard / -y)
SKIP_ONBOARD="${AGENTLINX_SKIP_ONBOARD:-0}"
for arg in "$@"; do
  case "$arg" in
    --skip-onboard|--no-onboard|-y|--yes) SKIP_ONBOARD=1 ;;
  esac
done

# 3. Install npm dependencies
echo "📦 Installing npm dependencies..."
cd "$REPO_DIR"
npm install --silent

# 4. Ensure CLI launchers are executable
chmod +x "$REPO_DIR/bin/omp-link.mjs" "$REPO_DIR/bin/pi-link.mjs" "$REPO_DIR/bin/agentlinx-mcp.mjs"
if [[ -f "$REPO_DIR/bin/omp-link-mcp.mjs" ]]; then
  chmod +x "$REPO_DIR/bin/omp-link-mcp.mjs"
fi

# 5. Link CLI binaries to ~/.local/bin
mkdir -p "$HOME/.local/bin"
link_into_place "$REPO_DIR/bin/omp-link.mjs" "$HOME/.local/bin/agentlinx" "the AgentLinx CLI"
link_into_place "$REPO_DIR/bin/agentlinx-mcp.mjs" "$HOME/.local/bin/agentlinx-mcp" "the AgentLinx MCP server"
link_into_place "$REPO_DIR/bin/omp-link.mjs" "$HOME/.local/bin/omp-link" "the legacy omp-link CLI alias"
link_into_place "$REPO_DIR/bin/omp-link.mjs" "$HOME/.local/bin/pi-link" "the legacy pi-link alias"
if [[ -f "$REPO_DIR/bin/omp-link-mcp.mjs" ]]; then
  link_into_place "$REPO_DIR/bin/omp-link-mcp.mjs" "$HOME/.local/bin/omp-link-mcp" "the legacy single-room MCP alias"
fi

# Ensure ~/.local/bin is in PATH
if [[ ":$PATH:" != *":$HOME/.local/bin:"* ]]; then
  export PATH="$HOME/.local/bin:$PATH"
  SHELL_RC=""
  if [[ -n "${ZSH_VERSION:-}" ]] || [[ "${SHELL:-}" == */zsh ]]; then
    SHELL_RC="$HOME/.zshrc"
  elif [[ -n "${BASH_VERSION:-}" ]] || [[ "${SHELL:-}" == */bash ]]; then
    SHELL_RC="$HOME/.bashrc"
  fi
  if [[ -n "$SHELL_RC" && -f "$SHELL_RC" ]]; then
    if ! grep -q 'export PATH="$HOME/.local/bin:$PATH"' "$SHELL_RC"; then
      echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$SHELL_RC"
    fi
  fi
fi

# 6. Link native Pi / OMP extension and cross-harness skills
mkdir -p "$HOME/.agentlinx"
mkdir -p "$HOME/.omp/agent/extensions" "$HOME/.omp/extensions"
mkdir -p "$HOME/.pi/agent/extensions" "$HOME/.pi/extensions"
mkdir -p "$HOME/.omp/agent/skills" "$HOME/.omp/skills"
mkdir -p "$HOME/.pi/agent/skills" "$HOME/.pi/skills"

# State roots hold device private keys, paired-device stores, and audit logs (owner-only).
chmod 700 "$HOME/.agentlinx" "$HOME/.omp" "$HOME/.pi" 2>/dev/null || true

link_into_place "$REPO_DIR" "$HOME/.omp/agent/extensions/omp-link" "the omp extension"
link_into_place "$REPO_DIR" "$HOME/.omp/extensions/omp-link" "the omp extension"
link_into_place "$REPO_DIR" "$HOME/.pi/agent/extensions/omp-link" "the pi extension"
link_into_place "$REPO_DIR" "$HOME/.pi/extensions/omp-link" "the pi extension"

# Link skills for omp/Pi, plus cross-harness agentlinx-coordination for Claude Code & Codex CLI
if [[ -d "$REPO_DIR/skills" ]]; then
  link_into_place "$REPO_DIR/skills" "$HOME/.omp/agent/skills/omp-link" "the omp coordination skills"
  link_into_place "$REPO_DIR/skills" "$HOME/.pi/agent/skills/omp-link" "the pi coordination skills"
fi
if [[ -d "$REPO_DIR/skills/agentlinx-coordination" ]]; then
  if [[ -d "$HOME/.codex" ]]; then
    mkdir -p "$HOME/.codex/skills"
    link_into_place "$REPO_DIR/skills/agentlinx-coordination" "$HOME/.codex/skills/agentlinx-coordination" "the Codex coordination skill"
  fi
  if [[ -d "$HOME/.claude" ]]; then
    mkdir -p "$HOME/.claude/skills"
    link_into_place "$REPO_DIR/skills/agentlinx-coordination" "$HOME/.claude/skills/agentlinx-coordination" "the Claude Code coordination skill"
  fi
fi

echo ""
echo "======================================================================="
echo "  ✓ AgentLinx installed (CLIs, Pi/omp native extension, skills)"
echo "======================================================================="
echo ""
echo "  Claude Code (native plugin — MCP + skill):"
echo "    claude --plugin-dir $REPO_DIR"
echo "  Claude Code / Codex (stdio MCP):"
echo "    claude mcp add agentlinx -- agentlinx-mcp --rooms"
echo "    codex mcp add agentlinx -- agentlinx-mcp --rooms"
echo "  Streamable HTTPS MCP (remote/HTTP hosts):"
echo "    agentlinx-mcp --https --rooms"
echo "  Pi / omp (native extension):"
echo "    omp  # then /link create <room> or /link join <host:port>"
echo ""

# 7. Optional, skippable interactive onboarding
if [[ "$SKIP_ONBOARD" != "1" && -t 0 ]]; then
  read -r -p "Run quick room onboarding now? [y/N] " REPLY || REPLY=""
  if [[ "$REPLY" =~ ^[Yy]$ ]]; then
    read -r -p "Room name [lab]: " ROOM_NAME || ROOM_NAME=""
    ROOM_NAME="${ROOM_NAME:-lab}"
    ROOM_DIR="$HOME/.agentlinx/rooms/$ROOM_NAME"
    mkdir -p "$ROOM_DIR"
    chmod 700 "$ROOM_DIR"
    "$HOME/.local/bin/agentlinx" rooms add "$ROOM_NAME" "$ROOM_DIR" || true
    echo ""
    echo "  Room directory ready: $ROOM_DIR"
    echo "  1) Host this room:"
    echo "       agentlinx serve --omp-dir $ROOM_DIR --room $ROOM_NAME --network loopback"
    echo "       # (use --network tailscale or --network lan for other machines)"
    echo "  2) Mint a one-time invite for another machine:"
    echo "       AGENTLINX_DIR=$ROOM_DIR agentlinx invite"
    echo "  3) Connect any MCP host:"
    echo "       agentlinx-mcp --rooms          # stdio"
    echo "       agentlinx-mcp --https --rooms  # Streamable HTTPS (TLS 1.3)"
    echo ""
  else
    echo "  Skipped onboarding. Run 'agentlinx help' or re-run ./setup.sh anytime."
  fi
fi
echo "======================================================================="
