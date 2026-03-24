#!/usr/bin/env bash
# Hook: PostCompact
# Appends context pressure event as a JSONL line.
# Receives hook payload on stdin as JSON.

set -euo pipefail

INPUT=$(cat)

SESSION_ID=$(echo "$INPUT" | jq -r '.session_id // "unknown"')
MESSAGES_BEFORE=$(echo "$INPUT" | jq -r '.messages_before // 0')
MESSAGES_AFTER=$(echo "$INPUT" | jq -r '.messages_after // 0')
SUMMARY_LENGTH=$(echo "$INPUT" | jq -r '.summary | length // 0')
TIMESTAMP=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

SLUG=$(echo "$INPUT" | jq -r '.project_slug // "default"')
OUTDIR="$HOME/.claude/projects/$SLUG/retrospective"
mkdir -p "$OUTDIR"
OUTFILE="$OUTDIR/$SESSION_ID.jsonl"

jq -n -c \
  --arg type "compact" \
  --arg session_id "$SESSION_ID" \
  --arg timestamp "$TIMESTAMP" \
  --argjson messages_before "$MESSAGES_BEFORE" \
  --argjson messages_after "$MESSAGES_AFTER" \
  --argjson summary_length "$SUMMARY_LENGTH" \
  '{type: $type, session_id: $session_id, timestamp: $timestamp, messages_before: $messages_before, messages_after: $messages_after, summary_length: $summary_length}' \
  >> "$OUTFILE"
