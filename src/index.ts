#!/usr/bin/env node

import { writeFile, mkdir, readFile, unlink } from "node:fs/promises";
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
import { assessHookCoverage } from "./analysis/hook-awareness.js";
import { correlateGitHistory } from "./analysis/git-correlation.js";
import { generateReport, renderReport } from "./report/index.js";
import { renderHtmlReport } from "./report/html.js";
import {
  loadCalibrationSet,
  saveCalibrationSet,
  validateAgainstGroundTruth,
  suggestCalibrationCandidates,
} from "./calibration/index.js";
import pLimit from "p-limit";

// --- Process lifecycle management ---

interface PipelineStatus {
  state: "running" | "complete" | "failed" | "interrupted";
  step: string;
  progress?: string;
  pid: number;
  started_at: string;
  updated_at: string;
  error?: string;
  report_path?: string;
}

function statusPath(outputDir: string): string {
  return join(outputDir, "pipeline.status.json");
}

function pidPath(outputDir: string): string {
  return join(outputDir, "pipeline.pid");
}

async function writeStatus(outputDir: string, status: PipelineStatus): Promise<void> {
  try {
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      statusPath(outputDir),
      JSON.stringify({ ...status, updated_at: new Date().toISOString() }, null, 2),
      "utf-8"
    );
  } catch {
    // Status file is best-effort — don't crash the pipeline
  }
}

async function writePidFile(outputDir: string): Promise<void> {
  await mkdir(outputDir, { recursive: true });
  await writeFile(pidPath(outputDir), String(process.pid), "utf-8");
}

async function cleanPidFile(outputDir: string): Promise<void> {
  try {
    await unlink(pidPath(outputDir));
  } catch {
    // Already gone — fine
  }
}

/**
 * Check if another pipeline instance is already running.
 * Returns the PID if alive, null otherwise (cleans stale PID file).
 */
async function checkExistingProcess(outputDir: string): Promise<number | null> {
  try {
    const content = await readFile(pidPath(outputDir), "utf-8");
    const pid = parseInt(content.trim(), 10);
    if (isNaN(pid)) return null;

    // Check if process is alive
    try {
      process.kill(pid, 0); // signal 0 = existence check, doesn't kill
      return pid;
    } catch {
      // Process is dead — clean up stale PID file
      await cleanPidFile(outputDir);
      return null;
    }
  } catch {
    return null; // No PID file
  }
}

/**
 * Install signal handlers for clean shutdown.
 * On SIGTERM/SIGINT, writes interrupted status and exits.
 */
function installSignalHandlers(outputDir: string): void {
  const handler = async (signal: string) => {
    console.log(`\n⚠ Received ${signal}, shutting down gracefully...`);
    await writeStatus(outputDir, {
      state: "interrupted",
      step: "shutdown",
      progress: `Interrupted by ${signal}. Checkpoints preserved.`,
      pid: process.pid,
      started_at: "",
      updated_at: new Date().toISOString(),
    });
    await cleanPidFile(outputDir);
    process.exit(130);
  };

  process.on("SIGTERM", () => handler("SIGTERM"));
  process.on("SIGINT", () => handler("SIGINT"));
}

/**
 * Main retrospective analysis pipeline.
 */
export async function runPipeline(config: PipelineConfig): Promise<string> {
  const startTime = Date.now();
  const startedAt = new Date().toISOString();

  const updateStatus = (step: string, progress?: string) =>
    writeStatus(config.output_dir, {
      state: "running",
      step,
      progress,
      pid: process.pid,
      started_at: startedAt,
      updated_at: "",
    });

  console.log(`\n🔍 Retrospective Analysis — mode: ${config.mode}`);
  console.log(`   Project: ${config.project_slug}`);
  console.log(`   Directory: ${config.project_dir}\n`);

  // Step 1: Discover and load conversations
  await updateStatus("loading", "Discovering conversations...");
  console.log("Step 1/8: Loading conversations...");
  const conversations = await loadConversations(config);

  if (conversations.length === 0) {
    await writeStatus(config.output_dir, {
      state: "complete",
      step: "done",
      progress: "No conversations found",
      pid: process.pid,
      started_at: startedAt,
      updated_at: "",
    });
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

  // Step 1c: Assess hook coverage
  const hookCoverage = assessHookCoverage(conversations);
  console.log(`  Hook coverage: ${hookCoverage.coverage} (${hookCoverage.sessions_with_hooks}/${conversations.length} sessions with hooks)`);
  if (hookCoverage.coverage !== "full") {
    console.log(`  ⚠ ${hookCoverage.description}`);
  }
  console.log("");

  // Step 2: Episode segmentation (heuristic pass)
  await updateStatus("segmenting", `Segmenting ${conversations.length} conversation(s)...`);
  console.log("Step 2/8: Segmenting episodes (heuristic)...");
  let allEpisodes: Episode[] = [];
  for (const conv of conversations) {
    const episodes = segmentEpisodes(conv);
    allEpisodes.push(...episodes);
  }
  const skillEpisodeCount = allEpisodes.filter(
    (ep) => ep.heuristic_flags.includes("skill_invocation")
  ).length;
  console.log(`  Identified ${allEpisodes.length} episode(s) (${skillEpisodeCount} skill invocations will be excluded from analysis)\n`);

  // Step 3: Episode refinement (LLM pass — dev episodes only)
  const devEpisodesForRefinement = allEpisodes.filter(
    (ep) => !ep.heuristic_flags.includes("skill_invocation")
  );
  const skillEpisodesKept = allEpisodes.filter(
    (ep) => ep.heuristic_flags.includes("skill_invocation")
  );
  await updateStatus("refining", `Refining ${devEpisodesForRefinement.length} episode boundaries (LLM)...`);
  console.log("Step 3/8: Refining episode boundaries (LLM)...");
  const refinedDev = await refineEpisodeBoundaries(devEpisodesForRefinement, config.model);
  allEpisodes = [...refinedDev, ...skillEpisodesKept];
  console.log(`  Refined to ${refinedDev.length} dev episode(s)\n`);

  // Step 4: Per-episode evaluation (parallel, max 5 concurrent — dev episodes only)
  console.log("Step 4/8: Evaluating episodes...");
  const limit = pLimit(5);
  const counterfactualBudget = config.max_counterfactual_episodes;

  // Only evaluate dev episodes
  const episodesToEvaluate = allEpisodes.filter(
    (ep) => !ep.heuristic_flags.includes("skill_invocation")
  );

  // Pre-select which episodes get counterfactuals (prioritize high-retry/error episodes)
  const counterfactualEpisodeIds = new Set(
    episodesToEvaluate
      .filter((ep) => ep.retry_count >= 1 || ep.has_errors)
      .slice(0, counterfactualBudget)
      .map((ep) => ep.id)
  );

  let completed = 0;
  const evaluationResults = await Promise.all(
    episodesToEvaluate.map((episode) =>
      limit(async (): Promise<EpisodeEvaluation | null> => {
        const conv = conversations.find(
          (c) => c.session_id === episode.conversation_id
        );
        const hookEvents = conv?.hook_events ?? [];

        try {
          const evaluation = await evaluateEpisode(
            episode,
            config.model,
            {
              generateCounterfactuals: counterfactualEpisodeIds.has(episode.id),
              projectContext,
              hookEvents,
            }
          );

          await checkpointEvaluation(config.output_dir, evaluation);

          completed++;
          await updateStatus("evaluating", `${completed}/${episodesToEvaluate.length} episodes`);
          console.log(
            `  [${completed}/${episodesToEvaluate.length}] ${episode.id}: ${episode.inferred_task.slice(0, 60)}`
          );

          return evaluation;
        } catch (err) {
          completed++;
          await updateStatus("evaluating", `${completed}/${episodesToEvaluate.length} episodes`);
          console.error(`  ⚠ [${completed}/${episodesToEvaluate.length}] Failed to evaluate ${episode.id}: ${err}`);
          return null;
        }
      })
    )
  );

  const evaluations = evaluationResults.filter(
    (e): e is EpisodeEvaluation => e !== null
  );
  console.log(
    `  Evaluated ${evaluations.length}/${episodesToEvaluate.length} episodes\n`
  );

  // Step 5: Git correlation
  await updateStatus("git-correlation", "Correlating episodes with git history...");
  console.log("Step 5/8: Correlating with git history...");
  const gitCorrelation = await correlateGitHistory(allEpisodes, config.target_dir);
  console.log(
    `  ${gitCorrelation.total_commits_correlated} commit(s) correlated across ${gitCorrelation.episodes_with_commits} episode(s)`
  );
  if (gitCorrelation.episodes_with_reverts > 0) {
    console.log(
      `  ⚠ ${gitCorrelation.episodes_with_reverts} episode(s) had commits that were later reverted`
    );
  }
  console.log("");

  // Step 6: Aggregation
  await updateStatus("aggregating", "Cross-episode pattern detection...");
  console.log("Step 6/8: Aggregating results...");
  const aggregated = aggregateResults(allEpisodes, evaluations, hookCoverage, gitCorrelation);
  console.log(
    `  ${aggregated.patterns.length} pattern(s) detected`
  );
  if (aggregated.skill_episodes_excluded > 0) {
    console.log(
      `  ${aggregated.skill_episodes_excluded} skill invocation episode(s) excluded from analysis`
    );
  }
  console.log("");

  // Step 7: Report generation
  await updateStatus("reporting", "Generating final report...");
  console.log("Step 7/8: Generating report...");
  const report = generateReport(aggregated, config.mode);
  const reportMd = renderReport(report);

  // Save markdown report
  const reportPath = join(config.output_dir, "retrospective-report.md");
  await safeWrite(reportPath, reportMd);
  console.log(`  Markdown report: ${reportPath}`);

  // Step 8: HTML report with clickable episode extracts
  await updateStatus("html-report", "Generating interactive HTML report...");
  console.log("Step 8/8: Generating HTML report...");
  const reportHtml = renderHtmlReport(report, aggregated, allEpisodes);
  const htmlPath = join(config.output_dir, "retrospective-report.html");
  await safeWrite(htmlPath, reportHtml);
  console.log(`  HTML report: ${htmlPath}\n`);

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

  // Write final complete status
  await writeStatus(config.output_dir, {
    state: "complete",
    step: "done",
    progress: `${evaluations.length} episodes evaluated in ${elapsed}s`,
    pid: process.pid,
    started_at: startedAt,
    updated_at: "",
    report_path: reportPath,
  });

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

async function main() {
  // Check for already-running pipeline
  const existingPid = await checkExistingProcess(outputDir);
  if (existingPid) {
    console.error(`⚠ Pipeline already running (PID ${existingPid}). Kill it first or wait for completion.`);
    console.error(`  To force: kill ${existingPid}`);
    process.exit(1);
  }

  // Write PID file and install signal handlers
  await writePidFile(outputDir);
  installSignalHandlers(outputDir);

  try {
    await runPipeline(config);
  } catch (err) {
    await writeStatus(outputDir, {
      state: "failed",
      step: "error",
      progress: String(err),
      error: String(err),
      pid: process.pid,
      started_at: new Date().toISOString(),
      updated_at: "",
    });
    console.error("Pipeline failed:", err);
    process.exit(1);
  } finally {
    await cleanPidFile(outputDir);
  }
}

main();
