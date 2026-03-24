# Postmortem Analysis Tool for AI-Assisted Software Projects

Build a Claude Code skill + hooks system that analyzes developer-AI coding sessions,
identifies where workflows broke down, and produces actionable improvement reports.

## Goal

Analyze the full history of developer interactions with coding LLMs throughout a
project. Identify where the human-AI workflow broke down or delivered sub-par results.
Evaluate not just prompt quality, but whether the model had the right context at each
point in time, what was missing, and how the user could improve prompting, project
management, scoping, and communication.

## Architecture

Two-layer system: passive hooks for real-time data collection + on-demand skills for
deep analysis.

### Layer 1: Real-time hooks (passive data collection)

Claude Code hooks configured in settings.json collect structured metrics during every
session automatically:

- `UserPromptSubmit` hook: append prompt metadata JSONL line (no inline processing)
- `PostToolUse` hook: append tool call metadata JSONL line (no inline processing)
- `PostCompact` hook: append context pressure event JSONL line (no inline processing)
- `SessionEnd` hook: append session-end event with transcript_path (no auto-analysis)

All hooks are minimal: append one structured JSONL line per event, no detection or
analysis at hook time. All intelligence lives in the analysis pipeline.

Hook data stored in: `~/.claude/projects/{slug}/postmortem/{session-id}.jsonl`
(colocated with transcripts for single-directory discovery)

### Layer 2: On-demand skills (deep analysis)

Single skill with mode flag:

- `/postmortem` — Full project analysis across all conversations + hook data
- `/postmortem session` — Analyze current session only
- `/postmortem last` — Analyze most recent completed conversation

One SKILL.md file, one pipeline, mode parameter controls scope.

### Analysis pipeline

1. Read hook metrics + parse JSONL transcripts from `~/.claude/projects/{slug}/`
2. Two-pass episode segmentation (heuristic boundaries, then LLM refinement)
3. Per-conversation LLM-powered evaluation (checkpoint results to disk)
4. Counterfactual prompt testing + information gain analysis per episode
5. Cross-conversation aggregation
6. Structured report with actionable improvements

### Key architectural decisions

- **Implementation language**: TypeScript with `@anthropic-ai/sdk` (Claude API direct)
- Per-conversation analysis + aggregation (manages context window pressure)
- Two-pass episode segmentation (heuristic split → LLM refinement)
- Heuristic segmentation doubles as context overflow protection — pass 1 is local,
  pass 2 (LLM) operates on individual episodes, not full transcripts
- Process & checkpoint pattern (per-conversation granularity, written to disk)
- Checkpoint writes must have error handling (try/catch with user-facing error)
- All API calls must use exponential backoff retry logic
- Sequential processing with progress reporting (no parallel API calls)
- Report-only sanitization: API sees full conversation content (same trust boundary
  as CC itself), but the final .md report never quotes raw prompts/responses
- Single unified `EpisodeEvaluation` schema combining context gaps (category +
  dimension), observation schema (claim/evidence/confidence/alternatives), and
  per-episode output fields
- Section generator pipeline for reports: each report section is a standalone
  function that takes aggregated data and returns markdown
- Analysis is always on-demand (user-invoked via skill), never auto-triggered
- Mock API + structure assertions for tests; manual `calibration.json` for
  ground-truth validation

## Core idea

For any failed or slow episode in a coding workflow, reconstruct:

1. What the user was trying to achieve
2. What context the model needed to succeed
3. What context was actually available at that moment
4. What was missing, buried, stale, ambiguous, or contradictory
5. Whether failure came from prompt quality, repair quality, context management, project drift, or model limitations

## Context categories

Evaluate context across 4 categories:

- Conversation context: prior prompts, responses, decisions, constraints
- Project context: repo/files, architecture, implementation state, diffs
- Execution context: logs, errors, tests, runtime state
- Intent context: expected output, goals, non-goals, acceptance criteria

## Context quality dimensions

Context existing is not the same as context being useful. For each piece of context
relevant to an episode, evaluate it across 5 independent dimensions:

- **Existence**: the context existed somewhere i n the system (a file, a prior message,
  a log, a doc). If it didn't exist at all, the failure mode is a knowledge gap, not
  a retrieval problem.
- **Accessibility**: the context was retrievable by the model's available tools and
  conversation history. A fact buried in a file the model never read is not accessible.
  A decision made 200 messages ago that got compacted out is no longer accessible.
- **Salience**: the context was likely to be noticed and used, given the conversation
  state. Accessible context can still fail if it's buried among noise, contradicted
  by more recent statements, or not obviously relevant to the current task.
- **Reliability**: the context was current, accurate, and not contradicted by other
  available information. Stale docs, outdated CLAUDE.md instructions, or conflicting
  prior decisions all reduce reliability.
- **Actionability**: the context was specific enough to guide the next concrete step.
  "The auth system needs work" is not actionable. "The JWT validation in
  middleware/auth.ts:42 rejects tokens without the aud claim" is actionable.

A context gap at any dimension produces a different failure mode:

| Dimension     | Gap means                                    | Fix category           |
|---------------|----------------------------------------------|------------------------|
| Existence     | Knowledge was never created                  | Documentation / design |
| Accessibility | Knowledge exists but model can't reach it    | Context management     |
| Salience      | Knowledge is reachable but gets overlooked   | Prompting / structure  |
| Reliability   | Knowledge is stale or contradicted           | Maintenance / hygiene  |
| Actionability | Knowledge is too vague to act on             | Specificity / scoping  |

## Pattern detection

The system should detect patterns such as:

- Vague repair prompts like "this does not work"
- Missing expected vs actual behavior
- Missing file/component references
- Tasks that were too broad
- Context that existed earlier but was buried in long history
- Lack of acceptance criteria
- Repeated retries without adding useful information
- Escalating frustration (rapid-fire retries, increasingly terse prompts)

## Per-episode output

For each failure episode, produce:

- Inferred task
- Required context
- Available context
- Missing or unusable context
- Likely failure mode
- Concrete better follow-up prompt
- Workflow/project-management improvement suggestion

## Observation schema

Every observation or attribution must be structured as an evidence-backed claim, not
an assertion. This prevents the tool from producing confident-sounding but unfounded
diagnoses.

Required fields for each observation:

- **Claim**: the diagnosis or attribution (e.g. "Repair prompt was too vague")
- **Evidence**: observable data that supports the claim (e.g. prompt lacked
  expected/actual behavior, file reference, failing test output)
- **Confidence**: low / medium / high — how strongly the evidence supports
  this claim over alternatives
- **Alternative explanations**: other plausible causes for the same outcome
  (e.g. model ignored prior context; hidden runtime state issue; model
  capability limitation)

Example:

```
Claim: "Repair prompt was too vague"
Evidence: prompt lacked expected/actual behavior, file reference, failing test output
Confidence: medium
Alternative explanations: model ignored prior context; hidden runtime state issue
```

This schema applies to all outputs: per-episode failure attributions, pattern
detection results, frustration signals, and CLAUDE.md improvement suggestions.
The tool must never present a single explanation as definitive when the evidence
is compatible with multiple causes.

## Metrics

- Task outcome quality
- Number of retries
- Time to acceptable result
- Rework/revert rate
- Repair quality
- Context completeness
- Session health score (frustration detection)

## Report structure

The report optimizes for behavior change, not dashboard aesthetics. Every section
should answer: "What should the developer do differently starting tomorrow?"

1. **Recurring missing-context templates**: patterns of context that was repeatedly
   absent across episodes. Not individual gaps — recurring shapes of gaps. Example:
   "In 12 episodes, you referenced a component without stating which file it lives in.
   Template: always include the file path when naming a component."

2. **Repair-prompt rewrite patterns**: the developer's most common ineffective repair
   patterns paired with concrete rewrite templates. Not just "your prompt was vague" —
   show the pattern and the fix. Example: "You used 'this doesn't work' 8 times.
   Rewrite pattern: 'Expected [X], got [Y]. The relevant code is in [file:line].
   Error output: [paste].'"

3. **Repo documentation gaps**: specific additions to CLAUDE.md, README, or inline
   docs that would have prevented repeated context failures. Auto-generated from
   missing-context patterns where the context dimension gap was Existence or
   Accessibility.

4. **Task decomposition mistakes**: episodes where the task was too broad, too
   ambiguous, or bundled multiple concerns. Show the original task scope and a
   suggested decomposition. Example: "You asked for 'implement auth' in one prompt.
   Suggested decomposition: 1) add JWT middleware, 2) add login endpoint,
   3) add route protection, 4) add tests."

5. **Tool workflow anti-patterns**: ineffective patterns in how the developer used
   Claude Code's tools and features. Examples: not providing error output, not
   referencing files, not using acceptance criteria, retrying without adding
   information, ignoring context window pressure signals.

6. Executive summary (sessions analyzed, episodes identified, top 3 behavior changes
   with highest projected impact)

## Counterfactual prompt testing

For a subset of episodes (prioritizing high-retry and low-outcome episodes), generate:

- **Original repair prompt**: the actual prompt the developer used
- **Improved repair prompt**: a rewritten version that addresses the identified context
  gaps, using the observation schema's evidence
- **Structured explanation**: why the improved version is better, mapping each change
  to a specific context quality dimension gap or pattern detection finding

This creates direct training value — the developer sees their prompt, a better version,
and understands the specific reasoning behind each improvement. Not generic advice,
but episode-specific rewrites grounded in evidence.

## Information gain analysis across retries

Instead of just counting retries, measure whether each retry in a sequence added
meaningful information. For each retry, check whether it introduced:

- New error output (stack trace, log, screenshot)
- Narrower scope (reducing the problem space)
- File reference (pointing the model to relevant code)
- Explicit expected behavior (what success looks like)
- Attempted hypothesis (a theory about what's wrong)

A retry that adds none of these is a zero-information retry — the developer is hoping
for a different result without changing the input. This is one of the most diagnostic
metrics in human-AI repair loops. The report should surface:

- Per-episode retry information gain sequence (e.g. "retry 1: +error output,
  retry 2: zero-info, retry 3: zero-info, retry 4: +file reference → resolved")
- Aggregate zero-information retry rate across the project
- Correlation between information gain per retry and episode outcome quality

## Evaluator calibration set

Create a small hand-labeled benchmark of real episodes (from the developer's own
conversation history) with ground-truth annotations:

- True failure type (from the failure mode taxonomy)
- Required context (what the model actually needed)
- Context quality dimension breakdown (which dimensions were the gap)
- Likely better repair prompt

This benchmark serves two purposes:

1. **Validation**: run the tool's automated analysis against the hand-labeled set to
   measure agreement. Without this, the tool may produce plausible-sounding but
   incorrect diagnoses.
2. **Calibration**: tune the evaluation prompts and scoring rubric against known-good
   examples to improve accuracy over time.

The calibration set should start small (10-15 episodes) and grow as the developer
uses the tool. The tool should flag episodes where its confidence is low and suggest
them as candidates for hand-labeling.

## Scoring

Do not treat prompt quality as an isolated score. Evaluate prompt performance relative
to the task, available context, and final outcome.

## MVP scope

- JSONL parsing and episode segmentation
- LLM-powered per-episode evaluation
- Auto-generate CLAUDE.md improvement suggestions
- Frustration detection and session health scoring
- Full Claude Code hooks integration (4 hooks for real-time data collection)
- Counterfactual prompt testing (original vs improved with structured explanation)
- Information gain analysis across retries (zero-info retry detection)
- Evaluator calibration set (hand-labeled benchmark for validation)
- Structured markdown report output

## Deferred (Phase 2+)

- Git correlation (conversation → commit → revert tracking)
- Comparative session view (rank best/worst sessions, surface behavioral differences)
- Real-time mid-session coaching nudges (active intervention, not just detection)
- Team-level analytics
- Persistent postmortem history and trend tracking
