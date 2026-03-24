import { aggregateResults } from "../src/analysis/aggregator.js";
import type { Episode, EpisodeEvaluation } from "../src/types/index.js";

function makeEvaluation(
  overrides: Partial<EpisodeEvaluation> = {}
): EpisodeEvaluation {
  return {
    episode_id: "ep-1",
    conversation_id: "session-1",
    inferred_task: "Test task",
    required_context: [],
    available_context: [],
    missing_context: [],
    likely_failure_mode: "vague prompt",
    better_prompt: "Better version",
    workflow_suggestion: "Add error output",
    context_gaps: [],
    observations: [],
    outcome_quality: 3,
    retry_count: 1,
    repair_quality: 3,
    context_completeness: 0.5,
    information_gain_sequence: [],
    zero_info_retry_count: 0,
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: "ep-1",
    conversation_id: "session-1",
    start_index: 0,
    end_index: 5,
    messages: [],
    inferred_task: "Test task",
    retry_count: 1,
    has_errors: false,
    tool_calls: [],
    heuristic_flags: [],
    ...overrides,
  };
}

describe("aggregateResults", () => {
  it("computes conversation summaries", () => {
    const evaluations = [
      makeEvaluation({ episode_id: "ep-1", outcome_quality: 4 }),
      makeEvaluation({ episode_id: "ep-2", outcome_quality: 2 }),
    ];
    const episodes = [
      makeEpisode({ id: "ep-1" }),
      makeEpisode({ id: "ep-2" }),
    ];

    const result = aggregateResults(episodes, evaluations);
    expect(result.conversations).toHaveLength(1);
    expect(result.conversations[0].avg_outcome_quality).toBe(3);
    expect(result.conversations[0].failure_episodes).toBe(1);
  });

  it("detects zero-info retry pattern", () => {
    const evaluations = [
      makeEvaluation({
        episode_id: "ep-1",
        zero_info_retry_count: 2,
      }),
      makeEvaluation({
        episode_id: "ep-2",
        zero_info_retry_count: 3,
      }),
    ];
    const episodes = [
      makeEpisode({ id: "ep-1" }),
      makeEpisode({ id: "ep-2" }),
    ];

    const result = aggregateResults(episodes, evaluations);
    const zeroInfoPattern = result.patterns.find(
      (p) => p.pattern_type === "zero_information_retries"
    );
    expect(zeroInfoPattern).toBeDefined();
    expect(zeroInfoPattern!.frequency).toBe(5);
  });

  it("computes aggregate metrics", () => {
    const evaluations = [
      makeEvaluation({
        episode_id: "ep-1",
        retry_count: 3,
        zero_info_retry_count: 1,
      }),
      makeEvaluation({
        episode_id: "ep-2",
        conversation_id: "session-2",
        retry_count: 2,
        zero_info_retry_count: 1,
      }),
    ];
    const episodes = [
      makeEpisode({ id: "ep-1" }),
      makeEpisode({ id: "ep-2", conversation_id: "session-2" }),
    ];

    const result = aggregateResults(episodes, evaluations);
    expect(result.aggregate_metrics.total_sessions).toBe(2);
    expect(result.aggregate_metrics.total_episodes).toBe(2);
    expect(result.aggregate_metrics.total_retries).toBe(5);
    expect(result.aggregate_metrics.zero_info_retry_rate).toBe(0.4);
  });

  it("handles empty input", () => {
    const result = aggregateResults([], []);
    expect(result.conversations).toHaveLength(0);
    expect(result.aggregate_metrics.total_episodes).toBe(0);
  });
});
