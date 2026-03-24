#!/usr/bin/env bash
# Hook: UserPromptSubmit
# Appends prompt metadata as a JSONL line.
# Receives hook payload on stdin as JSON.

set -euo pipefail

INPUT=$(cat)

SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // "unknown"')
PROMPT=$(echo "$INPUT" | jq -r '.prompt // ""')
PROMPT_LENGTH=${#PROMPT}
PROMPT_PREVIEW=$(echo "$PROMPT" | head -c 200 | jq -Rs '.')
TURN=$(echo "$INPUT" | jq -r '.conversation_turn // 0')
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

# Determine output directory
SLUG=$(echo "$INPUT" | jq -r '.project_slug // "default"')
OUTDIR="$HOME/.claude/projects/$SLUG/retrospective"
mkdir -p "$OUTDIR"
OUTFILE="$OUTDIR/$SESSION_ID.jsonl"

# Append JSONL line
jq -n -c \
  --arg type "prompt_submit" \
  --arg session_id "$SESSION_ID" \
  --arg timestamp "$TIMESTAMP" \
  --argjson prompt_length "$PROMPT_LENGTH" \
  --argjson prompt_preview "$PROMPT_PREVIEW" \
  --argjson conversation_turn "${TURN:-0}" \
  '{type: $type, session_id: $session_id, timestamp: $timestamp, prompt_length: $prompt_length, prompt_preview: $prompt_preview, conversation_turn: $conversation_turn}' \
  >> "$OUTFILE"
