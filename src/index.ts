#!/usr/bin/env node

import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type {
  AnalysisMode,
  Episode,
  EpisodeEvaluation,
  PipelineConfig,
} from "./types/index.js";
import {
  discoverConversations,
  loadConversation,
  loadProjectContext,
} from "./parser/index.js";
import { segmentEpisodes } from "./segmenter/index.js";
import { refineEpisodeBoundaries } from "./segmenter/llm-refine.js";
import { evaluateEpisode } from "./evaluator/index.js";
import { aggregateResults } from "./analysis/aggregator.js";
import { generateReport, renderReport } from "./report/index.js";
import {
  loadCalibrationSet,
  saveCalibrationSet,
  validateAgainstGroundTruth,
  suggestCalibrationCandidates,
} from "./calibration/index.js";

/**
 * Main retrospective analysis pipeline.
 */
export async function runPipeline(config: PipelineConfig): Promise<string> {
  const startTime = Date.now();

  console.log(`\n🔍 Retrospective Analysis — mode: ${config.mode}`);
  console.log(`   Project: ${config.project_slug}`);
  console.log(`   Directory: ${config.project_dir}\n`);

  // Step 1: Discover and load conversations
  console.log("Step 1/6: Loading conversations...");
  const conversations = await loadConversations(config);

  if (conversations.length === 0) {
    return "No conversations found to analyze.";
  }
  console.log(`  Found ${conversations.length} conversation(s)\n`);

  // Step 1b: Load project context
  console.log("  Loading project context...");
  const projectContext = await loadProjectContext(config.target_dir);
  if (projectContext.claude_md) console.log("  Found CLAUDE.md");
  if (projectContext.file_tree) console.log("  Loaded file tree");
  if (projectContext.recent_git_log) console.log("  Loaded git log");
  console.log("");

  // Step 2: Episode segmentation (heuristic pass)
  console.log("Step 2/6: Segmenting episodes (heuristic)...");
  let allEpisodes: Episode[] = [];
  for (const conv of conversations) {
    const episodes = segmentEpisodes(conv);
    allEpisodes.push(...episodes);
  }
  console.log(`  Identified ${allEpisodes.length} episode(s)\n`);

  // Step 3: Episode refinement (LLM pass)
  console.log("Step 3/6: Refining episode boundaries (LLM)...");
  allEpisodes = await refineEpisodeBoundaries(allEpisodes, config.model);
  console.log(`  Refined to ${allEpisodes.length} episode(s)\n`);

  // Step 4: Per-episode evaluation
  console.log("Step 4/6: Evaluating episodes...");
  const evaluations: EpisodeEvaluation[] = [];
  const counterfactualBudget = config.max_counterfactual_episodes;
  let counterfactualsGenerated = 0;

  for (let i = 0; i < allEpisodes.length; i++) {
    const episode = allEpisodes[i];
    console.log(
      `  [${i + 1}/${allEpisodes.length}] ${episode.id}: ${episode.inferred_task.slice(0, 60)}`
    );

    const shouldCounterfactual =
      counterfactualsGenerated < counterfactualBudget &&
      (episode.retry_count >= 1 || episode.has_errors);

    // Find hook events for this episode's conversation
    const conv = conversations.find(
      (c) => c.session_id === episode.conversation_id
    );
    const hookEvents = conv?.hook_events ?? [];

    try {
      const evaluation = await evaluateEpisode(
        episode,
        config.model,
        {
          generateCounterfactuals: shouldCounterfactual,
          projectContext,
          hookEvents,
        }
      );
      evaluations.push(evaluation);

      if (evaluation.counterfactual) counterfactualsGenerated++;

      // Checkpoint: save evaluation to disk
      await checkpointEvaluation(config.output_dir, evaluation);
    } catch (err) {
      console.error(`  ⚠ Failed to evaluate ${episode.id}: ${err}`);
    }
  }
  console.log(
    `  Evaluated ${evaluations.length}/${allEpisodes.length} episodes\n`
  );

  // Step 5: Aggregation
  console.log("Step 5/6: Aggregating results...");
  const aggregated = aggregateResults(allEpisodes, evaluations);
  console.log(
    `  ${aggregated.patterns.length} pattern(s) detected\n`
  );

  // Step 6: Report generation
  console.log("Step 6/6: Generating report...");
  const report = generateReport(aggregated, config.mode);
  const reportMd = renderReport(report);

  // Save report
  const reportPath = join(config.output_dir, "retrospective-report.md");
  await safeWrite(reportPath, reportMd);
  console.log(`  Report saved to: ${reportPath}\n`);

  // Save aggregated data
  const dataPath = join(config.output_dir, "retrospective-data.json");
  await safeWrite(dataPath, JSON.stringify(aggregated, null, 2));

  // Calibration: validate and suggest
  const calibrationPath = join(config.output_dir, "calibration.json");
  const calibrationSet = await loadCalibrationSet(calibrationPath);
  if (calibrationSet.entries.length > 0) {
    const validated = validateAgainstGroundTruth(calibrationSet, evaluations);
    await saveCalibrationSet(calibrationPath, validated);
    console.log(
      `  Calibration: ${validated.overall_agreement * 100}% agreement with ground truth`
    );
  }

  const candidates = suggestCalibrationCandidates(
    evaluations,
    new Set(calibrationSet.entries.map((e) => e.episode_id))
  );
  if (candidates.length > 0) {
    console.log(
      `  ${candidates.length} episode(s) suggested for hand-labeling calibration`
    );
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n✅ Analysis complete in ${elapsed}s`);

  return reportMd;
}

async function loadConversations(config: PipelineConfig) {
  if (config.mode === "session" && config.session_id) {
    const conv = await loadConversation(
      config.project_dir,
      config.session_id
    );
    return conv ? [conv] : [];
  }

  if (config.mode === "last") {
    const all = await discoverConversations(config.project_dir);
    // Sort by end time or file order, take last
    return all.length > 0 ? [all[all.length - 1]] : [];
  }

  // Full mode: all conversations
  return discoverConversations(config.project_dir);
}

async function checkpointEvaluation(
  outputDir: string,
  evaluation: EpisodeEvaluation
): Promise<void> {
  try {
    const checkpointDir = join(outputDir, "checkpoints");
    await mkdir(checkpointDir, { recursive: true });
    const filePath = join(checkpointDir, `${evaluation.episode_id}.json`);
    await writeFile(filePath, JSON.stringify(evaluation, null, 2), "utf-8");
  } catch (err) {
    console.error(
      `  ⚠ Failed to checkpoint ${evaluation.episode_id}: ${err}`
    );
  }
}

async function safeWrite(path: string, content: string): Promise<void> {
  try {
    const dir = join(path, "..");
    await mkdir(dir, { recursive: true });
    await writeFile(path, content, "utf-8");
  } catch (err) {
    console.error(`Failed to write ${path}: ${err}`);
  }
}

// CLI entry point
const args = process.argv.slice(2);
const mode = (args[0] as AnalysisMode) || "full";

// Parse --project-dir flag
const projectDirIdx = args.indexOf("--project-dir");
let targetDir: string;
let sessionId: string | undefined;

if (projectDirIdx !== -1 && args[projectDirIdx + 1]) {
  targetDir = args[projectDirIdx + 1];
  // Session ID is any remaining arg that isn't the flag or its value
  sessionId = args.find((a, i) => i !== 0 && i !== projectDirIdx && i !== projectDirIdx + 1);
} else {
  targetDir = process.cwd();
  sessionId = args[1];
}

// Determine project slug from target directory
const slug = targetDir.replace(/\//g, "-");
const projectDir = join(homedir(), ".claude", "projects", slug);
const outputDir = join(projectDir, "retrospective", "reports");

const config: PipelineConfig = {
  mode,
  project_slug: slug,
  project_dir: projectDir,
  target_dir: targetDir,
  output_dir: outputDir,
  session_id: sessionId,
  max_counterfactual_episodes: 10,
  model: "claude-sonnet-4-20250514",
};

runPipeline(config).catch((err) => {
  console.error("Pipeline failed:", err);
  process.exit(1);
});
