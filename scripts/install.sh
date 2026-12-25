#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

echo "=== Alice Installer (@wehub/alice) ==="

# 1. Verify Node.js >= 22
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 22+ is required. Install via Homebrew (\`brew install node@22\`) or nvm (\`nvm install 22\`)." >&2
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Detected Node.js $(node -v), but Alice requires Node.js >= 22." >&2
  exit 1
fi

# 2. Install dependencies & build (supports pnpm or npm)
if command -v pnpm >/dev/null 2>&1; then
  echo "Installing dependencies with pnpm..."
  pnpm install
  pnpm build
else
  echo "pnpm not found; installing dependencies with npm..."
  npm install
  npm run build
fi

# 3. Link `alice` CLI onto ~/.local/bin
chmod +x "$REPO_DIR/bin/alice.js"
mkdir -p "$HOME/.local/bin"
ln -sf "$REPO_DIR/bin/alice.js" "$HOME/.local/bin/alice"
echo "Linked CLI: $HOME/.local/bin/alice -> $REPO_DIR/bin/alice.js"

# Check if ~/.local/bin is already on PATH
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *)
    SHELL_RC="$HOME/.zshrc"
    if [ "${SHELL:-}" = "/bin/bash" ]; then SHELL_RC="$HOME/.bashrc"; fi
    echo ""
    echo "NOTE: $HOME/.local/bin is not on your PATH yet."
    echo "Add it once by running:"
    echo "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> \"$SHELL_RC\" && source \"$SHELL_RC\""
    export PATH="$HOME/.local/bin:$PATH"
    ;;
esac

# 4. Install SKILL.md + playbooks/ into Claude Code, Codex, Cursor, Gemini, Agents, WorkBuddy
"$HOME/.local/bin/alice" install-skill --target all

# 5. Best-effort install of standalone `cua-driver` Rust CLI / MCP binary alongside the bundled @trycua/cua-driver SDK
SKIP_CUA_CLI=0
NO_SETUP=0
for arg in "$@"; do
  case "$arg" in
    --no-cua-cli) SKIP_CUA_CLI=1 ;;
    --no-setup) NO_SETUP=1 ;;
  esac
done

if [ "$SKIP_CUA_CLI" -eq 0 ]; then
  if command -v cua-driver >/dev/null 2>&1 || [ -x "$HOME/.local/bin/cua-driver" ]; then
    echo "Standalone cua-driver CLI already present (bundled @trycua/cua-driver SDK is also ready)."
  else
    echo "Installing standalone cua-driver CLI (optional MCP/daemon companion to bundled @trycua/cua-driver SDK)..."
    if ! curl -fsSL https://cua.ai/driver/install.sh | bash -s -- --no-connect --no-test --no-modify-path; then
      echo "Note: standalone cua-driver CLI download skipped (offline or unavailable). Bundled \`alice cua\` Rust SDK still works out-of-the-box."
    else
      # Honor Alice's strict local-only privacy promise: disable standalone CLI telemetry by default
      "$HOME/.local/bin/cua-driver" telemetry disable >/dev/null 2>&1 || true
    fi
  fi
fi

echo ""
echo "✓ Alice CLI, bundled CUA Driver SDK, and skills installed."
if [ "$NO_SETUP" -eq 1 ]; then
  echo "Next: run \`alice setup\` to configure your profile, Bob rail, and tools."
  exit 0
fi

if [ -t 0 ]; then
  echo "Launching interactive onboarding wizard (\`alice setup\`)..."
  exec "$HOME/.local/bin/alice" setup
else
  echo "Next: run \`alice setup\` in an interactive terminal to configure your profile and credentials."
fi
