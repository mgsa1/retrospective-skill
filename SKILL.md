---
name: retrospective
description: Analyze developer-AI coding sessions, identify workflow breakdowns, and produce actionable improvement reports. Modes: full (all sessions), session (current), last (most recent).
user-invocable: true
---

# Retrospective Analysis

Analyze conversations between the developer and AI coding assistants to identify
where workflows broke down and produce actionable improvement reports.

## Usage

- `/retrospective` — Full analysis across all conversations for this project
- `/retrospective session` — Analyze the current session only
- `/retrospective last` — Analyze the most recent completed conversation

## Instructions

When this skill is invoked, run the retrospective analysis pipeline as a **background
process** and poll for completion. The pipeline can run for several minutes on large
projects — never run it as a blocking Bash call.

### Step 1: Determine paths

```
PROJECT_DIR = the current working directory (capture BEFORE any cd)
SLUG = PROJECT_DIR with / replaced by -
OUTPUT_DIR = ~/.claude/projects/{SLUG}/retrospective/reports/
STATUS_FILE = {OUTPUT_DIR}/pipeline.status.json
PID_FILE = {OUTPUT_DIR}/pipeline.pid
REPORT_FILE = {OUTPUT_DIR}/retrospective-report.md
```

### Step 2: Check for existing run

Read the PID file at `{OUTPUT_DIR}/pipeline.pid`. If it exists:
1. Check if the process is still alive: `kill -0 {pid} 2>/dev/null`
2. If alive: tell the user a pipeline is already running and show current status
   from `pipeline.status.json`. Do NOT start another.
3. If dead: the PID file is stale. Continue to step 3.

Also check `pipeline.status.json` — if state is `"complete"` and the user hasn't
explicitly asked to re-run, ask if they want to view the existing report or re-analyze.

### Step 3: Build if needed

```bash
cd /Users/mgsa/Code/post-mortem-evals && npm run build
```

### Step 4: Launch pipeline in background

Run this command using **`run_in_background: true`** on the Bash tool:

```bash
cd /Users/mgsa/Code/post-mortem-evals && node dist/index.js {mode} --project-dir "{PROJECT_DIR}" 2>&1
```

Where `{mode}` is one of: `full`, `session`, `last`.

Tell the user the pipeline has started and you'll monitor progress.

### Step 5: Poll for completion

Read `{STATUS_FILE}` every 30 seconds to check progress. Report status updates to
the user as they change (e.g. "Refining 45 episodes...", "Evaluating 12/45 episodes...").

The status file contains:
```json
{
  "state": "running|complete|failed|interrupted",
  "step": "loading|segmenting|refining|evaluating|aggregating|reporting|done",
  "progress": "human-readable progress string",
  "pid": 12345,
  "report_path": "/path/to/report.md"
}
```

Stop polling when `state` is `complete`, `failed`, or `interrupted`.

### Step 6: Present results

- **If complete**: Read and present the report from `{REPORT_FILE}`.
- **If failed**: Show the error from the status file. Check if checkpoints exist in
  `{OUTPUT_DIR}/checkpoints/` — if so, tell the user partial results were saved.
- **If interrupted**: Tell the user the pipeline was interrupted. Checkpoints for
  completed episodes are preserved in `{OUTPUT_DIR}/checkpoints/`.

### Step 7: Calibration

If calibration candidates are suggested in the output, mention them to the user and
explain they can improve accuracy by hand-labeling those episodes in `calibration.json`.

## Report Sections

The report contains 6 sections optimized for behavior change:

1. **Executive Summary** — sessions analyzed, episodes identified, top 3 behavior changes
2. **Recurring Missing-Context Templates** — patterns of repeatedly absent context
3. **Repair-Prompt Rewrite Patterns** — ineffective repair patterns with concrete rewrites
4. **Repo Documentation Gaps** — suggested CLAUDE.md/README additions
5. **Task Decomposition Mistakes** — overly broad tasks with suggested decompositions
6. **Tool Workflow Anti-Patterns** — ineffective tool usage patterns

## Environment Requirements

- `ANTHROPIC_API_KEY` must be set (for LLM-powered evaluation)
- Node.js 18+
- The tool must be built before first use (`npm run build` in the project dir)
