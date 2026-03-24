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

When this skill is invoked, run the retrospective analysis pipeline:

1. Determine the project slug and directories:
   - Project dir: `~/.claude/projects/{slug}/` where slug is the cwd with `/` replaced by `-`
   - Output dir: `~/.claude/projects/{slug}/retrospective/reports/`

2. Capture the current working directory, then run the pipeline:
   ```bash
   PROJECT_DIR="$(pwd)" && cd /Users/mgsa/Code/post-mortem-evals && node dist/index.js {mode} --project-dir "$PROJECT_DIR" {session_id?}
   ```
   Where `{mode}` is one of: `full`, `session`, `last`
   And `{session_id}` is optional (only for `session` mode)

   The `--project-dir` flag tells the tool which project to analyze. It must be
   captured BEFORE the `cd` so it reflects the user's actual working directory.

3. If the project hasn't been built yet, build first:
   ```bash
   cd /Users/mgsa/Code/post-mortem-evals && npm run build
   ```

4. After the pipeline completes, read and present the report from the output directory.

5. If calibration candidates are suggested, mention them to the user and explain
   they can improve accuracy by hand-labeling those episodes in `calibration.json`.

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
