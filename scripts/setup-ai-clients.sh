#!/usr/bin/env bash
set -euo pipefail

REPO_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENDPOINT="${PIXEL_MEDIA_MCP_URL:-${1:-}}"

if [ -z "$ENDPOINT" ]; then
  echo "Usage: PIXEL_MEDIA_MCP_URL=https://<your-mcp>.vercel.app/api/mcp $0" >&2
  exit 1
fi

# Read MCP API key from Apple Keychain (preferred) or .env.local fallback.
# NEVER print the value and NEVER pass it as a CLI argument.
MCP_TOKEN="$(security find-generic-password -s ai-keys -a PIXEL_MEDIA_MCP_API_KEY -w 2>/dev/null || true)"
if [ -z "$MCP_TOKEN" ]; then
  MCP_TOKEN="$(security find-generic-password -s ai-keys -a MCP_API_KEY -w 2>/dev/null || true)"
fi
if [ -z "$MCP_TOKEN" ]; then
  MCP_TOKEN="$(security find-generic-password -s ai-keys -a MEDIA_LIBRARY_MCP_API_KEY -w 2>/dev/null || true)"
fi
if [ -z "$MCP_TOKEN" ] && [ -f "$REPO_PATH/.env.local" ]; then
  MCP_TOKEN="$(grep -E '^(MCP_API_KEY|PIXEL_MEDIA_MCP_API_KEY|MEDIA_LIBRARY_MCP_API_KEY)=' "$REPO_PATH/.env.local" | head -n 1 | cut -d '=' -f 2- | sed -E 's/^["'\'']|["'\'']$//g' || true)"
fi

if [ -z "$MCP_TOKEN" ]; then
  echo "Error: MCP API key not found in Apple Keychain (service 'ai-keys') or .env.local." >&2
  exit 1
fi

export MCP_TOKEN
export ENDPOINT

node -e '
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const token = process.env.MCP_TOKEN;
const endpoint = process.env.ENDPOINT;
if (!token || !endpoint) throw new Error("Missing env vars");

function writeJsonAtomic(filePath, obj, mode) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
}

// 1. Antigravity (~/.gemini/config/mcp_config.json)
const geminiDir = path.join(os.homedir(), ".gemini", "config");
const geminiCfg = path.join(geminiDir, "mcp_config.json");
if (fs.existsSync(geminiDir)) {
  let existing = { mcpServers: {} };
  let mode = 0o600;
  if (fs.existsSync(geminiCfg)) {
    const bak = `${geminiCfg}.bak-pixel-media`;
    if (!fs.existsSync(bak)) fs.copyFileSync(geminiCfg, bak);
    mode = fs.statSync(geminiCfg).mode & 0o777;
    existing = JSON.parse(fs.readFileSync(geminiCfg, "utf8"));
  }
  existing.mcpServers = existing.mcpServers || {};
  existing.mcpServers["pixel-media"] = {
    serverUrl: endpoint,
    headers: { Authorization: `Bearer ${token}` },
  };
  writeJsonAtomic(geminiCfg, existing, mode);
  console.log(`Updated Antigravity MCP config: ${geminiCfg} (servers: ${Object.keys(existing.mcpServers).join(", ")})`);
} else {
  console.log("Skipped Antigravity (~/.gemini/config not found).");
}

// 2. Claude Code (~/.claude.json)
const claudeCfg = path.join(os.homedir(), ".claude.json");
{
  let existing = { mcpServers: {} };
  let mode = 0o600;
  if (fs.existsSync(claudeCfg)) {
    const bak = `${claudeCfg}.bak-pixel-media`;
    if (!fs.existsSync(bak)) fs.copyFileSync(claudeCfg, bak);
    mode = fs.statSync(claudeCfg).mode & 0o777;
    existing = JSON.parse(fs.readFileSync(claudeCfg, "utf8"));
  }
  existing.mcpServers = existing.mcpServers || {};
  existing.mcpServers["pixel-media"] = {
    type: "http",
    url: endpoint,
    headers: { Authorization: `Bearer ${token}` },
  };
  writeJsonAtomic(claudeCfg, existing, mode);
  console.log(`Updated Claude Code MCP config: ${claudeCfg} (servers: ${Object.keys(existing.mcpServers).join(", ")})`);
}
'

unset MCP_TOKEN

# 3. Link global skills to single canonical source inside this repo
CANONICAL_SKILL="$REPO_PATH/.agents/skills/pixel-media-library"
AGENTS_SKILL_DIR="$HOME/.agents/skills"
AGENTS_LINK="$AGENTS_SKILL_DIR/pixel-media-library"

mkdir -p "$AGENTS_SKILL_DIR"
if [ ! -e "$AGENTS_LINK" ] || [ -L "$AGENTS_LINK" ]; then
  ln -sfn "$CANONICAL_SKILL" "$AGENTS_LINK"
  echo "Linked $AGENTS_LINK -> $CANONICAL_SKILL"
fi

CLAUDE_SKILLS_DIR="$HOME/.claude/skills"
CLAUDE_LINK="$CLAUDE_SKILLS_DIR/pixel-media-library"
if [ -d "$CLAUDE_SKILLS_DIR" ]; then
  ln -sfn "../../.agents/skills/pixel-media-library" "$CLAUDE_LINK"
  echo "Linked $CLAUDE_LINK -> ../../.agents/skills/pixel-media-library"
fi

echo "Done. Endpoint: $ENDPOINT"
