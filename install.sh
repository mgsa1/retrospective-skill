#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SKILLS_DIR="$HOME/.claude/skills/retrospective"
SETTINGS_FILE="$HOME/.claude/settings.json"

echo "Installing retrospective-skill from $SCRIPT_DIR"
echo

# Step 1: Install dependencies and build
echo "1/4 Installing dependencies..."
cd "$SCRIPT_DIR"
npm install --silent
echo "     Building..."
npm run build --silent
echo "     Done."
echo

# Step 2: Rewrite hardcoded paths in SKILL.md
echo "2/4 Configuring SKILL.md paths..."
sed -i.bak \
  "s|cd /Users/mgsa/Code/post-mortem-evals|cd $SCRIPT_DIR|g" \
  "$SCRIPT_DIR/SKILL.md"
rm -f "$SCRIPT_DIR/SKILL.md.bak"
echo "     Done."
echo

# Step 3: Install skill via symlink
echo "3/4 Installing skill to $SKILLS_DIR..."
mkdir -p "$SKILLS_DIR"
ln -sf "$SCRIPT_DIR/SKILL.md" "$SKILLS_DIR/SKILL.md"
echo "     Done."
echo

# Step 4: Add hooks to settings.json
echo "4/4 Configuring hooks in $SETTINGS_FILE..."

HOOKS='{
  "UserPromptSubmit": [
    { "type": "command", "command": "bash '"$SCRIPT_DIR"'/src/hooks/prompt-submit.sh" }
  ],
  "PostToolUse": [
    { "type": "command", "command": "bash '"$SCRIPT_DIR"'/src/hooks/tool-use.sh" }
  ],
  "PostCompact": [
    { "type": "command", "command": "bash '"$SCRIPT_DIR"'/src/hooks/compact.sh" }
  ],
  "SessionEnd": [
    { "type": "command", "command": "bash '"$SCRIPT_DIR"'/src/hooks/session-end.sh" }
  ]
}'

if [ ! -f "$SETTINGS_FILE" ]; then
  echo "{}" > "$SETTINGS_FILE"
fi

# Merge hooks into existing settings, preserving other config.
# If hooks already exist, the retrospective hooks are appended to each event's array.
MERGED=$(node -e "
const fs = require('fs');
const settings = JSON.parse(fs.readFileSync('$SETTINGS_FILE', 'utf8'));
const newHooks = JSON.parse(process.argv[1]);

if (!settings.hooks) settings.hooks = {};

for (const [event, entries] of Object.entries(newHooks)) {
  if (!settings.hooks[event]) {
    settings.hooks[event] = entries;
  } else {
    // Avoid duplicates by checking command strings
    const existing = new Set(settings.hooks[event].map(h => h.command));
    for (const entry of entries) {
      if (!existing.has(entry.command)) {
        settings.hooks[event].push(entry);
      }
    }
  }
}

console.log(JSON.stringify(settings, null, 2));
" "$HOOKS")

echo "$MERGED" > "$SETTINGS_FILE"
echo "     Done."
echo

echo "Installation complete."
echo
echo "  /retrospective is now available in Claude Code."
echo
echo "  Hooks are collecting session data automatically."
echo "  Run /retrospective in any project to analyze your coding sessions."
echo
echo "  Requirements:"
echo "    - ANTHROPIC_API_KEY must be set in your environment"
echo "    - Node.js 18+"
