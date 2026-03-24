#!/usr/bin/env bash
# Hook: PostToolUse
# Appends tool call metadata as a JSONL line.
# Receives hook payload on stdin as JSON.

set -euo pipefail

INPUT=$(cat)

SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // "unknown"')
TOOL_NAME=$(echo "$INPUT" | jq -r '.tool_name // "unknown"')
TOOL_INPUT_LENGTH=$(echo "$INPUT" | jq -r '.tool_input | length // 0')
WAS_ERROR=$(echo "$INPUT" | jq -r '.was_error // false')
DURATION_MS=$(echo "$INPUT" | jq -r '.duration_ms // null')
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

SLUG=$(echo "$INPUT" | jq -r '.project_slug // "default"')
OUTDIR="$HOME/.claude/projects/$SLUG/retrospective"
mkdir -p "$OUTDIR"
OUTFILE="$OUTDIR/$SESSION_ID.jsonl"

jq -n -c \
  --arg type "tool_use" \
  --arg session_id "$SESSION_ID" \
  --arg timestamp "$TIMESTAMP" \
  --arg tool_name "$TOOL_NAME" \
  --argjson tool_input_length "$TOOL_INPUT_LENGTH" \
  --argjson was_error "$WAS_ERROR" \
  --argjson duration_ms "$DURATION_MS" \
  '{type: $type, session_id: $session_id, timestamp: $timestamp, tool_name: $tool_name, tool_input_length: $tool_input_length, was_error: $was_error, duration_ms: $duration_ms}' \
  >> "$OUTFILE"
