import { generateReport, renderReport } from "../src/report/index.js";
import type { AggregatedResults } from "../src/types/index.js";

function makeResults(
  overrides: Partial<AggregatedResults> = {}
): AggregatedResults {
  return {
    conversations: [
      {
        session_id: "s1",
        total_episodes: 5,
        failure_episodes: 2,
        avg_outcome_quality: 3.2,
        total_retries: 8,
        health_score: 65,
      },
    ],
    evaluations: [],
    patterns: [
      {
        pattern_type: "vague_repair_prompt",
        description: "Used vague repair prompts in 3 episodes",
        frequency: 3,
        episode_ids: ["ep-1", "ep-2", "ep-3"],
        observation: {
          claim: "Developer habitually uses vague repair prompts",
          evidence: "3 episodes contained vague repairs",
          confidence: "medium",
          alternative_explanations: ["Frustration shortcutting"],
        },
      },
    ],
    session_health_scores: [
      {
        session_id: "s1",
        score: 65,
        frustration_signals: 1,
        zero_info_retries: 2,
        compaction_events: 0,
        avg_outcome_quality: 3.2,
      },
    ],
    aggregate_metrics: {
      total_sessions: 1,
      total_episodes: 5,
      avg_outcome_quality: 3.2,
      total_retries: 8,
      zero_info_retry_rate: 0.25,
      most_common_context_gaps: [],
      most_common_failure_modes: [
        { mode: "vague prompt", count: 3 },
      ],
    },
    ...overrides,
  };
}

describe("generateReport", () => {
  it("generates all 6 sections", () => {
    const report = generateReport(makeResults(), "full");
    expect(report.sections).toHaveLength(6);
    expect(report.mode).toBe("full");
  });

  it("includes executive summary first", () => {
    const report = generateReport(makeResults(), "full");
    expect(report.sections[0].title).toBe("Executive Summary");
  });
});

describe("renderReport", () => {
  it("renders markdown with header and sections", () => {
    const report = generateReport(makeResults(), "full");
    const md = renderReport(report);

    expect(md).toContain("# Retrospective Analysis Report");
    expect(md).toContain("## Executive Summary");
    expect(md).toContain("Sessions analyzed");
    expect(md).toContain("Mode: full");
  });

  it("includes zero-info retry rate", () => {
    const report = generateReport(makeResults(), "session");
    const md = renderReport(report);
    expect(md).toContain("25%");
  });
});
