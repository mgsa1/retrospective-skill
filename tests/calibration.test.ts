import {
  validateAgainstGroundTruth,
  suggestCalibrationCandidates,
} from "../src/calibration/index.js";
import type {
  CalibrationSet,
  EpisodeEvaluation,
} from "../src/types/index.js";

function makeEvaluation(
  overrides: Partial<EpisodeEvaluation> = {}
): EpisodeEvaluation {
  return {
    episode_id: "ep-1",
    conversation_id: "session-1",
    inferred_task: "Test task",
    required_context: ["auth middleware code"],
    available_context: ["some context"],
    missing_context: ["JWT config"],
    likely_failure_mode: "missing context",
    better_prompt: "Better version",
    workflow_suggestion: "Add error output",
    context_gaps: [
      {
        category: "project",
        dimension: "existence",
        description: "JWT config not documented",
        impact: "high",
      },
    ],
    observations: [
      {
        claim: "Missing context",
        evidence: "No JWT config available",
        confidence: "medium",
        alternative_explanations: ["Model limitation"],
      },
    ],
    outcome_quality: 2,
    retry_count: 3,
    repair_quality: 2,
    context_completeness: 0.3,
    information_gain_sequence: [],
    zero_info_retry_count: 1,
    ...overrides,
  };
}

describe("validateAgainstGroundTruth", () => {
  it("computes agreement scores", () => {
    const calibrationSet: CalibrationSet = {
      entries: [
        {
          episode_id: "ep-1",
          ground_truth: {
            failure_type: "missing context",
            required_context: ["auth middleware code", "JWT config"],
            context_gaps: [
              {
                category: "project",
                dimension: "existence",
                description: "JWT config",
                impact: "high",
              },
            ],
            better_prompt: "Include JWT config path",
          },
        },
      ],
      last_validated: "",
      overall_agreement: 0,
    };

    const evaluations = [makeEvaluation()];
    const result = validateAgainstGroundTruth(calibrationSet, evaluations);

    expect(result.entries[0].agreement_score).toBeGreaterThan(0);
    expect(result.entries[0].automated_result).toBeDefined();
    expect(result.overall_agreement).toBeGreaterThan(0);
  });
});

describe("suggestCalibrationCandidates", () => {
  it("suggests low-confidence episodes", () => {
    const evaluations = [
      makeEvaluation({
        episode_id: "ep-1",
        observations: [
          {
            claim: "test",
            evidence: "test",
            confidence: "low",
            alternative_explanations: [],
          },
        ],
      }),
      makeEvaluation({
        episode_id: "ep-2",
        observations: [
          {
            claim: "test",
            evidence: "test",
            confidence: "high",
            alternative_explanations: [],
          },
        ],
        outcome_quality: 4,
      }),
    ];

    const candidates = suggestCalibrationCandidates(evaluations, new Set());
    expect(candidates).toHaveLength(1);
    expect(candidates[0].episode_id).toBe("ep-1");
  });

  it("excludes already-labeled episodes", () => {
    const evaluations = [
      makeEvaluation({
        episode_id: "ep-1",
        observations: [
          {
            claim: "test",
            evidence: "test",
            confidence: "low",
            alternative_explanations: [],
          },
        ],
      }),
    ];

    const candidates = suggestCalibrationCandidates(
      evaluations,
      new Set(["ep-1"])
    );
    expect(candidates).toHaveLength(0);
  });
});
