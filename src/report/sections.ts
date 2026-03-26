import type { AggregatedResults, ReportSection } from "../types/index.js";
import { getAnalysisCapabilities } from "../analysis/hook-awareness.js";

/**
 * Section 6 (placed first): Executive summary with top behavior changes.
 */
export function generateExecutiveSummary(
  results: AggregatedResults
): ReportSection {
  const { aggregate_metrics: metrics, patterns, session_health_scores } = results;
  const avgHealth =
    session_health_scores.length > 0
      ? Math.round(
          session_health_scores.reduce((s, h) => s + h.score, 0) /
            session_health_scores.length
        )
      : 0;

  const topPatterns = patterns
    .sort((a, b) => b.frequency - a.frequency)
    .slice(0, 3);

  const behaviorChanges = topPatterns
    .map((p, i) => `${i + 1}. **${p.pattern_type.replace(/_/g, " ")}** — ${p.description}`)
    .join("\n");

  const skillNote = results.skill_episodes_excluded > 0
    ? `\n**Skill episodes excluded:** ${results.skill_episodes_excluded} (slash commands filtered from analysis)`
    : "";

  const gitNote = results.git_correlation
    ? `\n**Commits correlated:** ${results.git_correlation.total_commits_correlated} across ${results.git_correlation.episodes_with_commits} episodes` +
      (results.git_correlation.episodes_with_reverts > 0
        ? ` (${results.git_correlation.episodes_with_reverts} reverted)`
        : "")
    : "";

  const content = `**Sessions analyzed:** ${metrics.total_sessions}
**Episodes identified:** ${metrics.total_episodes}${skillNote}
**Average outcome quality:** ${metrics.avg_outcome_quality}/5
**Average session health:** ${avgHealth}/100
**Zero-information retry rate:** ${Math.round(metrics.zero_info_retry_rate * 100)}%${gitNote}

### Top 3 Behavior Changes (Highest Projected Impact)

${behaviorChanges || "No significant patterns detected."}`;

  return { title: "Executive Summary", content };
}

/**
 * Section 1: Recurring missing-context templates.
 */
export function generateMissingContextTemplates(
  results: AggregatedResults
): ReportSection {
  const { aggregate_metrics: metrics, evaluations } = results;

  const gapGroups = new Map<string, { description: string; count: number; examples: string[] }>();

  for (const evaluation of evaluations) {
    for (const gap of evaluation.context_gaps) {
      const key = `${gap.category}/${gap.dimension}`;
      const existing = gapGroups.get(key) ?? {
        description: "",
        count: 0,
        examples: [],
      };
      existing.count++;
      existing.description = gap.description;
      if (existing.examples.length < 3) {
        existing.examples.push(
          `Episode ${evaluation.episode_id}: ${gap.description}`
        );
      }
      gapGroups.set(key, existing);
    }
  }

  const sorted = [...gapGroups.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 10);

  if (sorted.length === 0) {
    return {
      title: "Recurring Missing-Context Templates",
      content: "No recurring context gaps detected.",
    };
  }

  const items = sorted
    .map(([key, { count, examples }]) => {
      const [category, dimension] = key.split("/");
      return `### ${dimension} gap in ${category} context (${count} episodes)

${examples.map((e) => `- ${e}`).join("\n")}

**Template:** When working on ${category} tasks, always include ${dimension === "existence" ? "relevant documentation" : dimension === "accessibility" ? "file paths and context references" : dimension === "salience" ? "explicit connections to the current task" : dimension === "reliability" ? "current state verification" : "specific next steps with file:line references"}.`;
    })
    .join("\n\n");

  return { title: "Recurring Missing-Context Templates", content: items };
}

/**
 * Section 2: Repair-prompt rewrite patterns.
 */
export function generateRepairRewritePatterns(
  results: AggregatedResults
): ReportSection {
  const { evaluations } = results;

  // Find episodes with counterfactuals
  const withCounterfactuals = evaluations.filter((e) => e.counterfactual);

  // Find vague repair patterns
  const vagueRepairs = evaluations.filter(
    (e) => e.repair_quality <= 2 && e.retry_count > 0
  );

  if (withCounterfactuals.length === 0 && vagueRepairs.length === 0) {
    return {
      title: "Repair-Prompt Rewrite Patterns",
      content: "No problematic repair patterns detected.",
    };
  }

  const lines: string[] = [];

  if (vagueRepairs.length > 0) {
    lines.push(
      `**${vagueRepairs.length} episodes** had low-quality repair prompts (rated ≤2/5).`
    );
    lines.push("");
    lines.push("**Rewrite pattern:** Instead of vague prompts like \"this doesn't work\", use:");
    lines.push("");
    lines.push("```");
    lines.push("Expected [specific behavior], got [actual behavior].");
    lines.push("The relevant code is in [file:line].");
    lines.push("Error output: [paste error]");
    lines.push("```");
    lines.push("");
  }

  if (withCounterfactuals.length > 0) {
    lines.push("### Episode-Specific Rewrites");
    lines.push("");

    for (const evaluation of withCounterfactuals.slice(0, 5)) {
      const cf = evaluation.counterfactual!;
      lines.push(`**Episode ${evaluation.episode_id}** — ${evaluation.inferred_task}`);
      lines.push("");
      lines.push("Original prompt approach:");
      lines.push(`> ${sanitizeForReport(cf.original_prompt.slice(0, 200))}`);
      lines.push("");
      lines.push("Improved prompt:");
      lines.push(`> ${sanitizeForReport(cf.improved_prompt.slice(0, 300))}`);
      lines.push("");
      lines.push("Changes made:");
      for (const exp of cf.explanation) {
        lines.push(
          `- **${exp.dimension_addressed}**: ${sanitizeForReport(exp.change)}`
        );
      }
      lines.push("");
    }
  }

  return { title: "Repair-Prompt Rewrite Patterns", content: lines.join("\n") };
}

/**
 * Section 3: Repo documentation gaps.
 */
export function generateDocGaps(results: AggregatedResults): ReportSection {
  const { evaluations } = results;

  // Find context gaps where dimension is existence or accessibility
  const docGaps = evaluations.flatMap((e) =>
    e.context_gaps
      .filter(
        (g) => g.dimension === "existence" || g.dimension === "accessibility"
      )
      .map((g) => ({
        episode_id: e.episode_id,
        task: e.inferred_task,
        gap: g,
      }))
  );

  if (docGaps.length === 0) {
    return {
      title: "Repo Documentation Gaps",
      content:
        "No documentation gaps detected. All needed context existed and was accessible.",
    };
  }

  // Group by description similarity
  const suggestions = new Map<string, string[]>();
  for (const { gap } of docGaps) {
    const key =
      gap.dimension === "existence"
        ? "Add to documentation"
        : "Make accessible in CLAUDE.md";
    const list = suggestions.get(key) ?? [];
    list.push(gap.description);
    suggestions.set(key, list);
  }

  const lines: string[] = [];
  lines.push(
    `Found **${docGaps.length}** documentation gaps across analyzed episodes.`
  );
  lines.push("");
  lines.push("### Suggested CLAUDE.md Additions");
  lines.push("");

  const existenceGaps = docGaps.filter((g) => g.gap.dimension === "existence");
  if (existenceGaps.length > 0) {
    lines.push("**Knowledge that was never documented:**");
    const unique = [
      ...new Set(existenceGaps.map((g) => sanitizeForReport(g.gap.description))),
    ].slice(0, 10);
    for (const desc of unique) {
      lines.push(`- ${desc}`);
    }
    lines.push("");
  }

  const accessGaps = docGaps.filter(
    (g) => g.gap.dimension === "accessibility"
  );
  if (accessGaps.length > 0) {
    lines.push("**Knowledge that exists but the model couldn't reach:**");
    const unique = [
      ...new Set(accessGaps.map((g) => sanitizeForReport(g.gap.description))),
    ].slice(0, 10);
    for (const desc of unique) {
      lines.push(`- ${desc}`);
    }
    lines.push("");
  }

  return { title: "Repo Documentation Gaps", content: lines.join("\n") };
}

/**
 * Section 4: Task decomposition mistakes.
 */
export function generateDecompositionMistakes(
  results: AggregatedResults
): ReportSection {
  const { evaluations } = results;

  const broadEpisodes = evaluations.filter(
    (e) =>
      e.observations.some(
        (o) =>
          o.claim.toLowerCase().includes("broad") ||
          o.claim.toLowerCase().includes("decompos")
      ) || e.context_gaps.some((g) => g.description.toLowerCase().includes("broad"))
  );

  if (broadEpisodes.length === 0) {
    return {
      title: "Task Decomposition Mistakes",
      content: "No task decomposition issues detected.",
    };
  }

  const lines: string[] = [];
  lines.push(
    `**${broadEpisodes.length} episodes** had tasks that were too broad or bundled multiple concerns.`
  );
  lines.push("");

  for (const ep of broadEpisodes.slice(0, 5)) {
    lines.push(`### Episode ${ep.episode_id}`);
    lines.push(`**Original task:** ${sanitizeForReport(ep.inferred_task)}`);
    lines.push(`**Suggestion:** ${sanitizeForReport(ep.workflow_suggestion)}`);
    lines.push("");
  }

  return { title: "Task Decomposition Mistakes", content: lines.join("\n") };
}

/**
 * Section 5: Tool workflow anti-patterns.
 */
export function generateToolAntiPatterns(
  results: AggregatedResults
): ReportSection {
  const { patterns, aggregate_metrics: metrics } = results;

  const antiPatterns = patterns.filter(
    (p) =>
      p.pattern_type === "zero_information_retries" ||
      p.pattern_type === "vague_repair_prompt" ||
      p.pattern_type === "missing_file_references"
  );

  if (antiPatterns.length === 0 && metrics.zero_info_retry_rate === 0) {
    return {
      title: "Tool Workflow Anti-Patterns",
      content: "No significant tool workflow anti-patterns detected.",
    };
  }

  const lines: string[] = [];

  if (metrics.zero_info_retry_rate > 0) {
    lines.push(
      `### Zero-Information Retries (${Math.round(metrics.zero_info_retry_rate * 100)}% of all retries)`
    );
    lines.push("");
    lines.push(
      "Retrying without adding new information is the single most wasteful pattern in human-AI coding. Each retry should add at least one of:"
    );
    lines.push("- New error output (stack trace, log)");
    lines.push("- Narrower scope (isolating the problem)");
    lines.push("- File reference (pointing to relevant code)");
    lines.push("- Expected behavior (what success looks like)");
    lines.push("- Hypothesis (a theory about what's wrong)");
    lines.push("");
  }

  for (const pattern of antiPatterns) {
    lines.push(
      `### ${pattern.pattern_type.replace(/_/g, " ")} (${pattern.frequency} occurrences)`
    );
    lines.push("");
    lines.push(pattern.description);
    lines.push("");
    lines.push(`*Confidence: ${pattern.observation.confidence}*`);
    if (pattern.observation.alternative_explanations.length > 0) {
      lines.push(
        `*Alternative explanations: ${pattern.observation.alternative_explanations.join("; ")}*`
      );
    }
    lines.push("");
  }

  return { title: "Tool Workflow Anti-Patterns", content: lines.join("\n") };
}

/**
 * Section 7: Methodology and data availability.
 */
export function generateMethodology(
  results: AggregatedResults
): ReportSection {
  const { hook_coverage } = results;
  const capabilities = getAnalysisCapabilities(hook_coverage.coverage);

  const lines: string[] = [];

  lines.push(`### Data Sources`);
  lines.push("");
  lines.push(`- **Transcripts:** JSONL conversation transcripts parsed for episode segmentation and evaluation`);
  lines.push(`- **Hook data:** ${hook_coverage.coverage === "absent" ? "Not available" : hook_coverage.coverage === "full" ? "Full coverage" : "Partial coverage"} — ${hook_coverage.description}`);
  lines.push(`- **Git history:** ${results.git_correlation ? `${results.git_correlation.total_commits_correlated} commits correlated` : "Not available"}`);
  lines.push("");

  if (hook_coverage.coverage !== "full") {
    lines.push(`### Analysis Limitations`);
    lines.push("");
    lines.push(capabilities.caveat);
    lines.push("");

    if (hook_coverage.coverage === "absent") {
      lines.push("**Impact on findings:**");
      lines.push("- Execution context gaps (tool timing, error rates) are inferred from transcript content, not observed");
      lines.push("- Context compaction events are detected heuristically, not from actual compaction hook data");
      lines.push("- Confidence in execution context findings should be treated as **low**");
      lines.push("");
    }
  }

  if (results.skill_episodes_excluded > 0) {
    lines.push(`### Filtering`);
    lines.push("");
    lines.push(
      `${results.skill_episodes_excluded} episode(s) were identified as skill/slash-command invocations ` +
      `and excluded from the development workflow analysis. These represent tool usage patterns ` +
      `(e.g., /plan-eng-review, /gstack-upgrade) that are distinct from coding workflow quality.`
    );
    lines.push("");
  }

  lines.push("### Pipeline");
  lines.push("");
  lines.push("1. Transcript parsing and conversation discovery");
  lines.push("2. Heuristic episode segmentation (topic shifts, time gaps, slash commands)");
  lines.push("3. LLM-powered boundary refinement (merge/split decisions)");
  lines.push("4. Per-episode LLM evaluation (context gaps, failure modes, observations)");
  lines.push("5. Git history correlation (commit ↔ episode time window matching)");
  lines.push("6. Cross-episode aggregation and pattern detection");
  lines.push("7. Report generation");

  return { title: "Methodology", content: lines.join("\n") };
}

/**
 * Section 8: Git correlation findings.
 */
export function generateGitCorrelation(
  results: AggregatedResults
): ReportSection {
  const git = results.git_correlation;

  if (!git || git.correlations.length === 0) {
    return {
      title: "Git Correlation",
      content: "No git commits could be correlated with analyzed episodes. " +
        "This may mean the project had no commits during the analyzed sessions, " +
        "or episode timestamps could not be matched to commit timestamps.",
    };
  }

  const lines: string[] = [];

  lines.push(
    `**${git.total_commits_correlated}** commits correlated across ` +
    `**${git.episodes_with_commits}** episodes.`
  );
  lines.push("");

  if (git.episodes_with_reverts > 0) {
    const revertPct = Math.round(git.revert_rate * 100);
    lines.push(
      `### Reverted Work (${git.episodes_with_reverts} episodes, ${revertPct}% revert rate)`
    );
    lines.push("");
    lines.push(
      "These episodes produced commits that were later reverted — " +
      "a strong signal of workflow breakdown:"
    );
    lines.push("");

    const reverted = git.correlations.filter((c) => c.was_reverted);
    for (const corr of reverted.slice(0, 10)) {
      const commitMsgs = [...corr.commits_during, ...corr.commits_after]
        .map((c) => `\`${c.short_hash}\` ${sanitizeForReport(c.message)}`)
        .join(", ");
      lines.push(`- **Episode ${corr.episode_id}**: ${commitMsgs}`);
      if (corr.revert_commit) {
        lines.push(
          `  - Reverted by: \`${corr.revert_commit.short_hash}\` ${sanitizeForReport(corr.revert_commit.message)}`
        );
      }
    }
    lines.push("");
  }

  // Show episodes with most commits (high-activity episodes)
  const byCommitCount = [...git.correlations]
    .map((c) => ({
      ...c,
      totalCommits: c.commits_during.length + c.commits_after.length,
    }))
    .sort((a, b) => b.totalCommits - a.totalCommits);

  if (byCommitCount.length > 0) {
    lines.push("### High-Activity Episodes");
    lines.push("");

    for (const corr of byCommitCount.slice(0, 5)) {
      const durStr = corr.commits_during.length > 0
        ? `${corr.commits_during.length} during`
        : "";
      const afterStr = corr.commits_after.length > 0
        ? `${corr.commits_after.length} after`
        : "";
      const parts = [durStr, afterStr].filter(Boolean).join(", ");
      const files = new Set(
        [...corr.commits_during, ...corr.commits_after].flatMap(
          (c) => c.files_changed
        )
      );
      lines.push(
        `- **Episode ${corr.episode_id}**: ${corr.totalCommits} commits (${parts}) touching ${files.size} files`
      );
    }
    lines.push("");
  }

  return { title: "Git Correlation", content: lines.join("\n") };
}

/**
 * Sanitize text for report output — no raw prompts/responses.
 * Replaces specific content with generic descriptions.
 */
function sanitizeForReport(text: string): string {
  // Remove potential code blocks
  let sanitized = text.replace(/```[\s\S]*?```/g, "[code block]");
  // Remove potential file contents
  sanitized = sanitized.replace(
    /\n{2,}[\s\S]{500,}/g,
    "\n[long content omitted]"
  );
  // Truncate
  if (sanitized.length > 500) {
    sanitized = sanitized.slice(0, 500) + "...";
  }
  return sanitized;
}
