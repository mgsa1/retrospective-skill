import type {
  AggregatedResults,
  AggregateMetrics,
  ConversationSummary,
  ContextCategory,
  ContextDimension,
  DetectedPattern,
  Episode,
  EpisodeEvaluation,
  GitCorrelationSummary,
  HookCoverageInfo,
  Observation,
  SessionHealthScore,
} from "../types/index.js";

/**
 * Aggregate evaluations across episodes into cross-conversation results.
 * Skill invocation episodes are excluded from the main analysis.
 */
export function aggregateResults(
  episodes: Episode[],
  evaluations: EpisodeEvaluation[],
  hookCoverage: HookCoverageInfo,
  gitCorrelation?: GitCorrelationSummary
): AggregatedResults {
  // Partition: exclude skill invocation episodes from main analysis
  const skillEpisodeIds = new Set(
    episodes
      .filter((ep) => ep.heuristic_flags.includes("skill_invocation"))
      .map((ep) => ep.id)
  );
  const devEpisodes = episodes.filter((ep) => !skillEpisodeIds.has(ep.id));
  const devEvaluations = evaluations.filter((e) => !skillEpisodeIds.has(e.episode_id));
  const skillEpisodesExcluded = skillEpisodeIds.size;

  const evalMap = new Map(devEvaluations.map((e) => [e.episode_id, e]));

  // Group by conversation (dev episodes only)
  const byConversation = new Map<string, EpisodeEvaluation[]>();
  for (const evaluation of devEvaluations) {
    const list = byConversation.get(evaluation.conversation_id) ?? [];
    list.push(evaluation);
    byConversation.set(evaluation.conversation_id, list);
  }

  const conversations: ConversationSummary[] = [];
  const healthScores: SessionHealthScore[] = [];

  for (const [sessionId, evals] of byConversation) {
    const avgQuality =
      evals.reduce((sum, e) => sum + e.outcome_quality, 0) / evals.length;
    const totalRetries = evals.reduce((sum, e) => sum + e.retry_count, 0);
    const failureEpisodes = evals.filter((e) => e.outcome_quality <= 3).length;
    const frustrationSignals = devEpisodes
      .filter((ep) => ep.conversation_id === sessionId)
      .reduce(
        (sum, ep) =>
          sum + (ep.heuristic_flags.includes("frustration_signal") ? 1 : 0),
        0
      );
    const zeroInfoRetries = evals.reduce(
      (sum, e) => sum + e.zero_info_retry_count,
      0
    );
    const compactionEvents = devEpisodes
      .filter((ep) => ep.conversation_id === sessionId)
      .reduce(
        (sum, ep) =>
          sum + (ep.heuristic_flags.includes("context_pressure") ? 1 : 0),
        0
      );

    const healthScore = computeHealthScore(
      avgQuality,
      frustrationSignals,
      zeroInfoRetries,
      evals.length
    );

    conversations.push({
      session_id: sessionId,
      total_episodes: evals.length,
      failure_episodes: failureEpisodes,
      avg_outcome_quality: Math.round(avgQuality * 100) / 100,
      total_retries: totalRetries,
      health_score: healthScore,
    });

    healthScores.push({
      session_id: sessionId,
      score: healthScore,
      frustration_signals: frustrationSignals,
      zero_info_retries: zeroInfoRetries,
      compaction_events: compactionEvents,
      avg_outcome_quality: Math.round(avgQuality * 100) / 100,
    });
  }

  const patterns = detectPatterns(devEvaluations, devEpisodes);
  const aggregateMetrics = computeAggregateMetrics(devEvaluations);

  return {
    conversations,
    evaluations: devEvaluations,
    patterns,
    session_health_scores: healthScores,
    aggregate_metrics: aggregateMetrics,
    hook_coverage: hookCoverage,
    git_correlation: gitCorrelation,
    skill_episodes_excluded: skillEpisodesExcluded,
  };
}

function computeHealthScore(
  avgQuality: number,
  frustrationSignals: number,
  zeroInfoRetries: number,
  totalEpisodes: number
): number {
  // Base score from average quality (0-50)
  let score = (avgQuality / 5) * 50;

  // Penalty for frustration signals (-5 each, max -25)
  score -= Math.min(frustrationSignals * 5, 25);

  // Penalty for zero-info retries (-3 each, max -25)
  score -= Math.min(zeroInfoRetries * 3, 25);

  // Normalize to 0-100
  return Math.max(0, Math.min(100, Math.round(score * 2)));
}

function detectPatterns(
  evaluations: EpisodeEvaluation[],
  episodes: Episode[]
): DetectedPattern[] {
  const patterns: DetectedPattern[] = [];
  const episodeMap = new Map(episodes.map((e) => [e.id, e]));

  // Pattern: Vague repair prompts
  const vagueRepairs = evaluations.filter((e) => {
    const ep = episodeMap.get(e.episode_id);
    return ep?.heuristic_flags.includes("vague_repair");
  });
  if (vagueRepairs.length >= 2) {
    patterns.push({
      pattern_type: "vague_repair_prompt",
      description: `Used vague repair prompts like "this doesn't work" in ${vagueRepairs.length} episodes without providing error output, expected behavior, or file references.`,
      frequency: vagueRepairs.length,
      episode_ids: vagueRepairs.map((e) => e.episode_id),
      observation: {
        claim: "Developer habitually uses vague repair prompts",
        evidence: `${vagueRepairs.length} episodes contained repair prompts without diagnostic information`,
        confidence: vagueRepairs.length >= 4 ? "high" : "medium",
        alternative_explanations: [
          "Developer may be frustrated and shortcutting",
          "Issue may have been visually obvious and hard to describe",
        ],
      },
    });
  }

  // Pattern: Missing file references
  const noFileRef = evaluations.filter((e) => {
    const ep = episodeMap.get(e.episode_id);
    return ep?.heuristic_flags.includes("no_file_reference");
  });
  if (noFileRef.length >= 2) {
    patterns.push({
      pattern_type: "missing_file_references",
      description: `Referenced components without file paths in ${noFileRef.length} repair episodes, forcing the model to search.`,
      frequency: noFileRef.length,
      episode_ids: noFileRef.map((e) => e.episode_id),
      observation: {
        claim: "Developer doesn't include file paths when reporting issues",
        evidence: `${noFileRef.length} repair episodes lacked file references`,
        confidence: noFileRef.length >= 4 ? "high" : "medium",
        alternative_explanations: [
          "File path may not have been relevant",
          "Developer may not know which file contains the issue",
        ],
      },
    });
  }

  // Pattern: Zero-info retries
  const zeroInfoEpisodes = evaluations.filter(
    (e) => e.zero_info_retry_count > 0
  );
  if (zeroInfoEpisodes.length >= 2) {
    const totalZeroInfo = zeroInfoEpisodes.reduce(
      (sum, e) => sum + e.zero_info_retry_count,
      0
    );
    patterns.push({
      pattern_type: "zero_information_retries",
      description: `${totalZeroInfo} zero-information retries across ${zeroInfoEpisodes.length} episodes — retrying without adding new error output, file references, or expected behavior.`,
      frequency: totalZeroInfo,
      episode_ids: zeroInfoEpisodes.map((e) => e.episode_id),
      observation: {
        claim: "Developer retries without adding diagnostic information",
        evidence: `${totalZeroInfo} retries added no new error output, scope narrowing, file references, expected behavior, or hypotheses`,
        confidence: "high",
        alternative_explanations: [
          "Model may have been close and a simple retry was reasonable",
          "New information may have been implicit in the conversation context",
        ],
      },
    });
  }

  // Pattern: Broad tasks
  const broadTasks = evaluations.filter((e) => {
    const ep = episodeMap.get(e.episode_id);
    return ep?.heuristic_flags.includes("broad_task");
  });
  if (broadTasks.length >= 2) {
    patterns.push({
      pattern_type: "overly_broad_tasks",
      description: `${broadTasks.length} episodes started with tasks that were too broad, bundling multiple concerns into a single prompt.`,
      frequency: broadTasks.length,
      episode_ids: broadTasks.map((e) => e.episode_id),
      observation: {
        claim: "Developer bundles multiple concerns into single prompts",
        evidence: `${broadTasks.length} initial prompts were flagged as overly broad`,
        confidence: "medium",
        alternative_explanations: [
          "Task may have been inherently coupled",
          "Decomposition may not have been obvious without domain knowledge",
        ],
      },
    });
  }

  // Pattern: Recurring context gaps by dimension
  const gapCounts = new Map<string, { count: number; ids: string[] }>();
  for (const evaluation of evaluations) {
    for (const gap of evaluation.context_gaps) {
      const key = `${gap.category}/${gap.dimension}`;
      const existing = gapCounts.get(key) ?? { count: 0, ids: [] };
      existing.count++;
      existing.ids.push(evaluation.episode_id);
      gapCounts.set(key, existing);
    }
  }

  for (const [key, { count, ids }] of gapCounts) {
    if (count >= 3) {
      const [category, dimension] = key.split("/");
      patterns.push({
        pattern_type: `recurring_${dimension}_gap`,
        description: `${dimension} gaps in ${category} context appeared in ${count} episodes.`,
        frequency: count,
        episode_ids: ids,
        observation: {
          claim: `Recurring ${dimension} gaps in ${category} context`,
          evidence: `${count} episodes had ${category}/${dimension} context gaps`,
          confidence: count >= 5 ? "high" : "medium",
          alternative_explanations: [
            "This context dimension may be inherently hard to provide for this project",
            "The gap pattern may reflect tooling limitations rather than user behavior",
          ],
        },
      });
    }
  }

  return patterns;
}

function computeAggregateMetrics(
  evaluations: EpisodeEvaluation[]
): AggregateMetrics {
  const totalEpisodes = evaluations.length;
  if (totalEpisodes === 0) {
    return {
      total_sessions: 0,
      total_episodes: 0,
      avg_outcome_quality: 0,
      total_retries: 0,
      zero_info_retry_rate: 0,
      most_common_context_gaps: [],
      most_common_failure_modes: [],
    };
  }

  const sessions = new Set(evaluations.map((e) => e.conversation_id));
  const avgQuality =
    evaluations.reduce((sum, e) => sum + e.outcome_quality, 0) / totalEpisodes;
  const totalRetries = evaluations.reduce((sum, e) => sum + e.retry_count, 0);
  const totalZeroInfo = evaluations.reduce(
    (sum, e) => sum + e.zero_info_retry_count,
    0
  );

  // Count context gaps
  const gapCounts = new Map<
    string,
    { category: ContextCategory; dimension: ContextDimension; count: number }
  >();
  for (const evaluation of evaluations) {
    for (const gap of evaluation.context_gaps) {
      const key = `${gap.category}/${gap.dimension}`;
      const existing = gapCounts.get(key) ?? {
        category: gap.category,
        dimension: gap.dimension,
        count: 0,
      };
      existing.count++;
      gapCounts.set(key, existing);
    }
  }

  // Count failure modes
  const failureModes = new Map<string, number>();
  for (const evaluation of evaluations) {
    const mode = evaluation.likely_failure_mode;
    failureModes.set(mode, (failureModes.get(mode) ?? 0) + 1);
  }

  return {
    total_sessions: sessions.size,
    total_episodes: totalEpisodes,
    avg_outcome_quality: Math.round(avgQuality * 100) / 100,
    total_retries: totalRetries,
    zero_info_retry_rate:
      totalRetries > 0
        ? Math.round((totalZeroInfo / totalRetries) * 100) / 100
        : 0,
    most_common_context_gaps: [...gapCounts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 5),
    most_common_failure_modes: [...failureModes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([mode, count]) => ({ mode, count })),
  };
}
