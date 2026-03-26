# retrospective-skill

A Claude Code skill that analyzes your AI-assisted coding sessions, identifies where workflows broke down, and produces actionable improvement reports.

## Why

When you work with an AI coding assistant across many sessions, patterns emerge that are invisible in the moment: you retry without adding information, skip file references, leave intent ambiguous, or let context decay. This tool reconstructs those patterns from your conversation transcripts and tells you exactly what to change.

It evaluates every episode of your coding sessions across five context quality dimensions — existence, accessibility, salience, reliability, and actionability — then maps failures to concrete fixes: better prompts, missing documentation, task decomposition, and workflow changes.

## How it works

**Two layers:**

1. **Passive hooks** collect structured metrics during every Claude Code session (prompt metadata, tool calls, context compaction events, session boundaries) as JSONL
2. **On-demand analysis** runs a multi-step pipeline over your transcripts and hook data using the Claude API

**Analysis pipeline:**

1. Parse JSONL transcripts and hook data
2. Heuristic episode segmentation (topic shifts, time gaps, slash commands)
3. Optional LLM boundary refinement (`--refine`)
4. Per-episode LLM evaluation (context gaps, failure modes, observations)
5. Git history correlation (commit-to-episode matching)
6. Cross-episode aggregation and pattern detection
7. Report generation (markdown + interactive HTML)

## Setup

```bash
git clone https://github.com/mgsa1/retrospective-skill.git ~/retrospective-skill
cd ~/retrospective-skill
./install.sh
```

That's it. The install script:

1. Installs dependencies and builds the TypeScript pipeline
2. Configures SKILL.md paths to point to your clone
3. Symlinks the skill into `~/.claude/skills/retrospective/` (auto-discovered by Claude Code)
4. Adds data collection hooks to `~/.claude/settings.json` (merges with existing config)

Requires Node.js 18+ and an `ANTHROPIC_API_KEY` environment variable.

### What the hooks do

Four hooks collect structured metrics during every Claude Code session:

| Hook | Collects |
|------|----------|
| `UserPromptSubmit` | Prompt length, preview, turn number |
| `PostToolUse` | Tool name, input size, error status, duration |
| `PostCompact` | Context compaction events (messages before/after) |
| `SessionEnd` | Session boundaries, transcript path, total turns |

Hook data enriches the analysis but is optional — the tool still works using transcript data alone.

## Usage

From any project with Claude Code conversation history:

```
/retrospective          # Full analysis across all sessions
/retrospective session  # Current session only
/retrospective last     # Most recent completed session
```

Or run directly:

```bash
node dist/index.js full --project-dir /path/to/your/project
node dist/index.js session --project-dir /path/to/your/project
node dist/index.js last --project-dir /path/to/your/project
```

### Flags

| Flag | Description |
|------|-------------|
| `--refine` | Enable LLM-powered episode boundary refinement (more accurate, costs ~$1-2 extra) |
| `--sample 0.5` | Evaluate only a fraction of clean episodes (flagged episodes always evaluated) |
| `--no-cache` | Force re-evaluation, ignoring cached checkpoints |

## Example

Running `/retrospective session` on [esurf](https://github.com/mgsa1/esurf) (a wave simulation game built entirely with Claude Code across 22 sessions):

```
Sessions analyzed: 22
Episodes identified: 81 (65 skill invocations excluded)
Average outcome quality: 2.37/5
Zero-information retry rate: 57%
Commits correlated: 57 across 56 episodes
```

**Top 3 findings:**

1. **57% zero-information retries** — 54 retries across 32 episodes added no new error output, file references, or expected behavior. The biggest single waste of tokens and time.

2. **Recurring existence gaps in intent context** — In 28 episodes, the model lacked any statement of what the user actually wanted. Prompts like tool results or slash commands with no surrounding intent.

3. **Missing file references** — 27 repair episodes referenced components without file paths, forcing the model to search instead of act.

**Sample repair-prompt rewrite from the report:**

> *Original:* `[tool result]` (pasting a design doc with no instruction)
>
> *Improved:* "Implement the Retrowave Wave Surfer game based on the attached design document. This is a complete rewrite — ignore the existing trochoidal wave implementation. Start with the core wave generation module using expr-eval. Focus on getting basic wave rendering working first, then we'll add gameplay mechanics."
>
> *Why it's better:* Adds actionability (explicit instruction to implement), salience (clarifies this replaces existing code), and scoping (defines starting point and sequence).

The report also generated specific CLAUDE.md additions, task decomposition suggestions, and tool workflow anti-patterns — all derived from evidence in the actual transcripts, not generic advice.

## Report sections

1. **Executive Summary** — sessions analyzed, episodes identified, top 3 behavior changes with highest projected impact
2. **Recurring Missing-Context Templates** — patterns of repeatedly absent context, mapped to the five quality dimensions
3. **Repair-Prompt Rewrite Patterns** — your actual ineffective prompts paired with concrete rewrites and structured explanations
4. **Repo Documentation Gaps** — specific CLAUDE.md/README additions that would have prevented repeated context failures
5. **Task Decomposition Mistakes** — overly broad tasks with suggested decompositions
6. **Tool Workflow Anti-Patterns** — zero-information retries, missing file references, and other ineffective patterns

Reports are generated as both markdown and interactive HTML (with expandable episode transcripts).

## Architecture

```
src/
├── index.ts              # Pipeline orchestration and CLI
├── types/                # Shared type definitions
├── parser/               # JSONL transcript parsing
├── segmenter/            # Episode segmentation + LLM refinement
├── evaluator/            # Per-episode LLM evaluation (single + batch)
├── analysis/
│   ├── aggregator.ts     # Cross-episode pattern detection
│   ├── information-gain.ts  # Retry information gain analysis
│   ├── counterfactual.ts    # Prompt rewrite generation
│   ├── git-correlation.ts   # Commit ↔ episode matching
│   └── hook-awareness.ts    # Hook coverage assessment
├── calibration/          # Hand-labeled benchmark validation
├── report/               # Markdown + HTML report generation
├── llm/                  # Claude API client with retry logic
└── hooks/                # Shell hooks for real-time data collection
```

## License

MIT
