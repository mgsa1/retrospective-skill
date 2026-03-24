import { readFile, writeFile } from "node:fs/promises";
import type {
  CalibrationSet,
  CalibrationEntry,
  EpisodeEvaluation,
} from "../types/index.js";

/**
 * Load the calibration set from disk.
 */
export async function loadCalibrationSet(
  path: string
): Promise<CalibrationSet> {
  try {
    const content = await readFile(path, "utf-8");
    return JSON.parse(content) as CalibrationSet;
  } catch {
    return {
      entries: [],
      last_validated: new Date().toISOString(),
      overall_agreement: 0,
    };
  }
}

/**
 * Save the calibration set to disk.
 */
export async function saveCalibrationSet(
  path: string,
  calibrationSet: CalibrationSet
): Promise<void> {
  try {
    await writeFile(path, JSON.stringify(calibrationSet, null, 2), "utf-8");
  } catch (err) {
    console.error(`Failed to save calibration set: ${err}`);
  }
}

/**
 * Validate automated results against ground truth.
 * Returns the updated calibration set with agreement scores.
 */
export function validateAgainstGroundTruth(
  calibrationSet: CalibrationSet,
  evaluations: EpisodeEvaluation[]
): CalibrationSet {
  const evalMap = new Map(evaluations.map((e) => [e.episode_id, e]));

  for (const entry of calibrationSet.entries) {
    const automated = evalMap.get(entry.episode_id);
    if (!automated) continue;

    entry.automated_result = automated;
    entry.agreement_score = computeAgreement(entry, automated);
  }

  calibrationSet.last_validated = new Date().toISOString();
  calibrationSet.overall_agreement = computeOverallAgreement(
    calibrationSet.entries
  );

  return calibrationSet;
}

/**
 * Suggest episodes that are candidates for hand-labeling.
 * Prioritizes low-confidence evaluations.
 */
export function suggestCalibrationCandidates(
  evaluations: EpisodeEvaluation[],
  existingIds: Set<string>,
  maxSuggestions: number = 5
): EpisodeEvaluation[] {
  return evaluations
    .filter((e) => !existingIds.has(e.episode_id))
    .filter((e) => {
      // Prioritize episodes with low-confidence observations
      const lowConfidence = e.observations.filter(
        (o) => o.confidence === "low"
      );
      return lowConfidence.length > 0 || e.outcome_quality <= 2;
    })
    .sort((a, b) => {
      // Sort by: most low-confidence observations first
      const aLow = a.observations.filter((o) => o.confidence === "low").length;
      const bLow = b.observations.filter((o) => o.confidence === "low").length;
      return bLow - aLow;
    })
    .slice(0, maxSuggestions);
}

/**
 * Compute agreement between ground truth and automated result.
 */
function computeAgreement(
  entry: CalibrationEntry,
  automated: EpisodeEvaluation
): number {
  let score = 0;
  let maxScore = 0;

  // Failure type match
  maxScore += 1;
  if (
    automated.likely_failure_mode
      .toLowerCase()
      .includes(entry.ground_truth.failure_type.toLowerCase()) ||
    entry.ground_truth.failure_type
      .toLowerCase()
      .includes(automated.likely_failure_mode.toLowerCase())
  ) {
    score += 1;
  }

  // Required context overlap
  maxScore += 1;
  const reqOverlap = computeSetOverlap(
    new Set(entry.ground_truth.required_context.map((s) => s.toLowerCase())),
    new Set(automated.required_context.map((s) => s.toLowerCase()))
  );
  score += reqOverlap;

  // Context gap dimension match
  maxScore += 1;
  const truthDims = new Set(
    entry.ground_truth.context_gaps.map(
      (g) => `${g.category}/${g.dimension}`
    )
  );
  const autoDims = new Set(
    automated.context_gaps.map((g) => `${g.category}/${g.dimension}`)
  );
  score += computeSetOverlap(truthDims, autoDims);

  return maxScore > 0 ? Math.round((score / maxScore) * 100) / 100 : 0;
}

function computeSetOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  const intersection = new Set([...a].filter((x) => b.has(x)));
  const union = new Set([...a, ...b]);
  return union.size > 0 ? intersection.size / union.size : 0;
}

function computeOverallAgreement(entries: CalibrationEntry[]): number {
  const scored = entries.filter((e) => e.agreement_score !== undefined);
  if (scored.length === 0) return 0;
  const total = scored.reduce((sum, e) => sum + (e.agreement_score ?? 0), 0);
  return Math.round((total / scored.length) * 100) / 100;
}
