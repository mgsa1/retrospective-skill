#!/usr/bin/env bash
# Hook: SessionEnd
# Appends session-end event with transcript path as a JSONL line.
# Receives hook payload on stdin as JSON.

set -euo pipefail

INPUT=$(cat)

SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // "unknown"')
TRANSCRIPT_PATH=$(echo "$INPUT" | jq -r '.transcript_path // ""')
TOTAL_TURNS=$(echo "$INPUT" | jq -r '.total_turns // 0')
DURATION_MS=$(echo "$INPUT" | jq -r '.duration_ms // 0')
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

SLUG=$(echo "$INPUT" | jq -r '.project_slug // "default"')
OUTDIR="$HOME/.claude/projects/$SLUG/retrospective"
mkdir -p "$OUTDIR"
OUTFILE="$OUTDIR/$SESSION_ID.jsonl"

jq -n -c \
  --arg type "session_end" \
  --arg session_id "$SESSION_ID" \
  --arg timestamp "$TIMESTAMP" \
  --arg transcript_path "$TRANSCRIPT_PATH" \
  --argjson total_turns "$TOTAL_TURNS" \
  --argjson duration_ms "$DURATION_MS" \
  '{type: $type, session_id: $session_id, timestamp: $timestamp, transcript_path: $transcript_path, total_turns: $total_turns, duration_ms: $duration_ms}' \
  >> "$OUTFILE"
