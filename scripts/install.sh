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

# 4. Install SKILL.md + playbooks/ into Claude Code, Codex, Cursor, Gemini, Agents
"$HOME/.local/bin/alice" install-skill --target all

echo ""
echo "✓ Alice CLI and skills installed."
if [ "${1:-}" = "--no-setup" ]; then
  echo "Next: run \`alice setup\` to configure your profile, Bob rail, and tools."
  exit 0
fi

if [ -t 0 ]; then
  echo "Launching interactive onboarding wizard (\`alice setup\`)..."
  exec "$HOME/.local/bin/alice" setup
else
  echo "Next: run \`alice setup\` in an interactive terminal to configure your profile and credentials."
fi
