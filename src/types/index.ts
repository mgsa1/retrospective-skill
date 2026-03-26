// ============================================================
// Hook event types (JSONL lines written by hooks)
// ============================================================

export interface BaseHookEvent {
  type: string;
  session_id: string;
  timestamp: string; // ISO 8601
}

export interface PromptSubmitEvent extends BaseHookEvent {
  type: "prompt_submit";
  prompt_length: number;
  prompt_preview: string; // first 200 chars
  conversation_turn: number;
}

export interface ToolUseEvent extends BaseHookEvent {
  type: "tool_use";
  tool_name: string;
  tool_input_length: number;
  was_error: boolean;
  duration_ms?: number;
}

export interface CompactEvent extends BaseHookEvent {
  type: "compact";
  messages_before: number;
  messages_after: number;
  summary_length: number;
}

export interface SessionEndEvent extends BaseHookEvent {
  type: "session_end";
  transcript_path: string;
  total_turns: number;
  duration_ms: number;
}

export type HookEvent =
  | PromptSubmitEvent
  | ToolUseEvent
  | CompactEvent
  | SessionEndEvent;

// ============================================================
// Transcript types (Claude Code JSONL transcript format)
// ============================================================

export interface TranscriptMessage {
  type: "human" | "assistant" | "system";
  content: string | TranscriptContentBlock[];
  timestamp?: string;
  uuid?: string;
  cwd?: string;
  gitBranch?: string;
  isSidechain?: boolean;
}

export interface TranscriptContentBlock {
  type: "text" | "tool_use" | "tool_result";
  text?: string;
  name?: string;
  input?: unknown;
  content?: string | TranscriptContentBlock[];
  is_error?: boolean;
  id?: string;
  tool_use_id?: string;
}

export interface ParsedConversation {
  session_id: string;
  transcript_path: string;
  messages: TranscriptMessage[];
  hook_events: HookEvent[];
  start_time?: string;
  end_time?: string;
}

// ============================================================
// Episode types
// ============================================================

export interface Episode {
  id: string;
  conversation_id: string;
  transcript_path: string; // absolute path to source JSONL
  start_index: number; // message index in conversation
  end_index: number;
  messages: TranscriptMessage[];
  inferred_task: string;
  retry_count: number;
  has_errors: boolean;
  tool_calls: string[];
  duration_estimate_ms?: number;
  heuristic_flags: HeuristicFlag[];
}

export type HeuristicFlag =
  | "rapid_retry"
  | "vague_repair"
  | "no_file_reference"
  | "no_error_output"
  | "broad_task"
  | "frustration_signal"
  | "context_pressure"
  | "zero_info_retry"
  | "skill_invocation";

// ============================================================
// Context quality types
// ============================================================

export type ContextCategory =
  | "conversation"
  | "project"
  | "execution"
  | "intent";

export type ContextDimension =
  | "existence"
  | "accessibility"
  | "salience"
  | "reliability"
  | "actionability";

export interface ContextGap {
  category: ContextCategory;
  dimension: ContextDimension;
  description: string;
  impact: "low" | "medium" | "high";
}

// ============================================================
// Observation schema
// ============================================================

export interface Observation {
  claim: string;
  evidence: string;
  confidence: "low" | "medium" | "high";
  alternative_explanations: string[];
}

// ============================================================
// Episode evaluation (unified schema)
// ============================================================

export interface EpisodeEvaluation {
  episode_id: string;
  conversation_id: string;

  // Per-episode output
  inferred_task: string;
  required_context: string[];
  available_context: string[];
  missing_context: string[];
  likely_failure_mode: string;
  better_prompt: string;
  workflow_suggestion: string;

  // Context gaps
  context_gaps: ContextGap[];

  // Observations
  observations: Observation[];

  // Metrics
  outcome_quality: number; // 1-5
  retry_count: number;
  repair_quality: number; // 1-5
  context_completeness: number; // 0-1

  // Information gain
  information_gain_sequence: InformationGainEntry[];
  zero_info_retry_count: number;

  // Counterfactual
  counterfactual?: CounterfactualResult;
}

// ============================================================
// Information gain types
// ============================================================

export type InformationGainType =
  | "new_error_output"
  | "narrower_scope"
  | "file_reference"
  | "expected_behavior"
  | "hypothesis"
  | "zero_info";

export interface InformationGainEntry {
  retry_index: number;
  gains: InformationGainType[];
  prompt_preview: string;
}

// ============================================================
// Counterfactual prompt testing
// ============================================================

export interface CounterfactualResult {
  original_prompt: string;
  improved_prompt: string;
  explanation: CounterfactualExplanation[];
}

export interface CounterfactualExplanation {
  change: string;
  dimension_addressed: ContextDimension;
  reasoning: string;
}

// ============================================================
// Aggregated analysis results
// ============================================================

export interface AggregatedResults {
  conversations: ConversationSummary[];
  evaluations: EpisodeEvaluation[];
  patterns: DetectedPattern[];
  session_health_scores: SessionHealthScore[];
  aggregate_metrics: AggregateMetrics;
  hook_coverage: HookCoverageInfo;
  git_correlation?: GitCorrelationSummary;
  skill_episodes_excluded: number;
}

export interface ConversationSummary {
  session_id: string;
  total_episodes: number;
  failure_episodes: number;
  avg_outcome_quality: number;
  total_retries: number;
  health_score: number;
}

export interface DetectedPattern {
  pattern_type: string;
  description: string;
  frequency: number;
  episode_ids: string[];
  observation: Observation;
}

export interface SessionHealthScore {
  session_id: string;
  score: number; // 0-100
  frustration_signals: number;
  zero_info_retries: number;
  compaction_events: number;
  avg_outcome_quality: number;
}

export interface AggregateMetrics {
  total_sessions: number;
  total_episodes: number;
  avg_outcome_quality: number;
  total_retries: number;
  zero_info_retry_rate: number;
  most_common_context_gaps: Array<{
    category: ContextCategory;
    dimension: ContextDimension;
    count: number;
  }>;
  most_common_failure_modes: Array<{
    mode: string;
    count: number;
  }>;
}

// ============================================================
// Calibration set
// ============================================================

export interface CalibrationEntry {
  episode_id: string;
  ground_truth: {
    failure_type: string;
    required_context: string[];
    context_gaps: ContextGap[];
    better_prompt: string;
  };
  automated_result?: EpisodeEvaluation;
  agreement_score?: number;
}

export interface CalibrationSet {
  entries: CalibrationEntry[];
  last_validated: string;
  overall_agreement: number;
}

// ============================================================
// Report types
// ============================================================

export interface ReportSection {
  title: string;
  content: string;
}

export interface RetrospectiveReport {
  generated_at: string;
  mode: "full" | "session" | "last";
  sections: ReportSection[];
}

// ============================================================
// Hook awareness
// ============================================================

export type HookCoverage = "full" | "partial" | "absent";

export interface HookCoverageInfo {
  coverage: HookCoverage;
  sessions_with_hooks: number;
  sessions_without_hooks: number;
  first_hook_timestamp?: string;
  first_session_timestamp?: string;
  description: string; // human-readable explanation
}

// ============================================================
// Git correlation
// ============================================================

export interface GitCommitInfo {
  hash: string;
  short_hash: string;
  message: string;
  timestamp: string;
  files_changed: string[];
}

export interface GitCorrelation {
  episode_id: string;
  commits_during: GitCommitInfo[]; // commits made during the episode's time window
  commits_after: GitCommitInfo[]; // commits shortly after the episode ended
  was_reverted: boolean; // any of the correlated commits later reverted
  revert_commit?: GitCommitInfo;
}

export interface GitCorrelationSummary {
  total_commits_correlated: number;
  episodes_with_commits: number;
  episodes_with_reverts: number;
  revert_rate: number; // reverted episodes / episodes with commits
  correlations: GitCorrelation[];
}

// ============================================================
// Pipeline config
// ============================================================

export type AnalysisMode = "full" | "session" | "last";

export interface PipelineConfig {
  mode: AnalysisMode;
  project_slug: string;
  project_dir: string;
  output_dir: string;
  target_dir: string; // actual project directory on disk
  session_id?: string; // for "session" mode
  max_counterfactual_episodes: number;
  model: string;
  refine: boolean; // LLM boundary refinement (opt-in, saves ~$1.80)
  sample_rate: number; // 0-1, fraction of clean episodes to evaluate (1 = all)
  reuse_checkpoints: boolean; // skip episodes with existing checkpoint files
}

/**
 * Project context loaded once and passed to evaluators.
 */
export interface ProjectContext {
  claude_md?: string; // CLAUDE.md content if it exists
  file_tree?: string; // summarized file tree
  recent_git_log?: string; // recent git log summary
}
