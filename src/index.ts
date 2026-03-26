#!/usr/bin/env node

import { writeFile, mkdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type {
  AnalysisMode,
  Episode,
  EpisodeEvaluation,
  HookEvent,
  PipelineConfig,
} from "./types/index.js";
import {
  discoverConversations,
  loadConversation,
  loadProjectContext,
} from "./parser/index.js";
import { segmentEpisodes } from "./segmenter/index.js";
import { refineEpisodeBoundaries } from "./segmenter/llm-refine.js";
import {
  evaluateEpisode,
  evaluateEpisodeBatch,
  BATCH_MAX_MESSAGES,
  BATCH_SIZE,
} from "./evaluator/index.js";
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

  // Step 3: Episode refinement (LLM pass — opt-in via --refine)
  const devEpisodesForRefinement = allEpisodes.filter(
    (ep) => !ep.heuristic_flags.includes("skill_invocation")
  );
  const skillEpisodesKept = allEpisodes.filter(
    (ep) => ep.heuristic_flags.includes("skill_invocation")
  );
  if (config.refine) {
    await updateStatus("refining", `Refining ${devEpisodesForRefinement.length} episode boundaries (LLM)...`);
    console.log("Step 3/8: Refining episode boundaries (LLM)...");
    const refinedDev = await refineEpisodeBoundaries(devEpisodesForRefinement, config.model);
    allEpisodes = [...refinedDev, ...skillEpisodesKept];
    console.log(`  Refined to ${refinedDev.length} dev episode(s)\n`);
  } else {
    console.log("Step 3/8: Skipping LLM refinement (use --refine to enable)\n");
    allEpisodes = [...devEpisodesForRefinement, ...skillEpisodesKept];
  }

  // Step 4: Per-episode evaluation
  console.log("Step 4/8: Evaluating episodes...");
  const limit = pLimit(5);
  const counterfactualBudget = config.max_counterfactual_episodes;

  // Only evaluate dev episodes
  let episodesToEvaluate = allEpisodes.filter(
    (ep) => !ep.heuristic_flags.includes("skill_invocation")
  );

  // Sampling: evaluate all flagged episodes + a sample of clean ones
  if (config.sample_rate < 1) {
    const flagged = episodesToEvaluate.filter((ep) => ep.heuristic_flags.length > 0);
    const clean = episodesToEvaluate.filter((ep) => ep.heuristic_flags.length === 0);
    const sampleCount = Math.max(1, Math.round(clean.length * config.sample_rate));
    // Deterministic shuffle via sort on id hash
    const sampled = [...clean]
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, sampleCount);
    episodesToEvaluate = [...flagged, ...sampled];
    console.log(
      `  Sampling: ${flagged.length} flagged + ${sampled.length}/${clean.length} clean episodes (--sample ${config.sample_rate})`
    );
  }

  // Checkpoint reuse: load existing evaluations, skip re-evaluation
  const cachedEvaluations: EpisodeEvaluation[] = [];
  if (config.reuse_checkpoints) {
    const toEvaluateFiltered: Episode[] = [];
    for (const episode of episodesToEvaluate) {
      const cached = await loadCheckpoint(config.output_dir, episode.id);
      if (cached) {
        cachedEvaluations.push(cached);
      } else {
        toEvaluateFiltered.push(episode);
      }
    }
    if (cachedEvaluations.length > 0) {
      console.log(
        `  Reusing ${cachedEvaluations.length} cached checkpoint(s) (use --no-cache to force re-evaluation)`
      );
    }
    episodesToEvaluate = toEvaluateFiltered;
  }

  // Pre-select which episodes get counterfactuals (prioritize high-retry/error episodes)
  const counterfactualEpisodeIds = new Set(
    episodesToEvaluate
      .filter((ep) => ep.retry_count >= 1 || ep.has_errors)
      .slice(0, counterfactualBudget)
      .map((ep) => ep.id)
  );

  // Partition into batched (small) and individual (large) episodes
  const smallEpisodes = episodesToEvaluate.filter(
    (ep) => ep.messages.length <= BATCH_MAX_MESSAGES && !counterfactualEpisodeIds.has(ep.id)
  );
  const largeEpisodes = episodesToEvaluate.filter(
    (ep) => ep.messages.length > BATCH_MAX_MESSAGES || counterfactualEpisodeIds.has(ep.id)
  );

  // Build batches of small episodes
  const batches: Episode[][] = [];
  for (let i = 0; i < smallEpisodes.length; i += BATCH_SIZE) {
    batches.push(smallEpisodes.slice(i, i + BATCH_SIZE));
  }

  const totalJobs = batches.length + largeEpisodes.length;
  const totalEpisodes = episodesToEvaluate.length;
  if (batches.length > 0) {
    console.log(
      `  ${smallEpisodes.length} small episodes batched into ${batches.length} API call(s), ${largeEpisodes.length} individual call(s)`
    );
  }

  // Build hook events lookup
  const hookEventsMap = new Map<string, HookEvent[]>();
  for (const conv of conversations) {
    hookEventsMap.set(conv.session_id, conv.hook_events);
  }

  let completed = 0;
  const newEvaluations: EpisodeEvaluation[] = [];

  // Evaluate batches
  const batchResults = await Promise.all(
    batches.map((batch) =>
      limit(async (): Promise<EpisodeEvaluation[]> => {
        try {
          const results = await evaluateEpisodeBatch(batch, config.model, {
            projectContext,
            hookEvents: hookEventsMap,
          });
          for (const evaluation of results) {
            await checkpointEvaluation(config.output_dir, evaluation);
          }
          completed++;
          await updateStatus("evaluating", `${completed}/${totalJobs} jobs (${newEvaluations.length + results.length + cachedEvaluations.length}/${totalEpisodes + cachedEvaluations.length} episodes)`);
          console.log(
            `  [batch ${completed}/${totalJobs}] ${batch.map((e) => e.id).join(", ")}`
          );
          return results;
        } catch (err) {
          completed++;
          console.error(`  ⚠ [batch] Failed: ${err}`);
          return [];
        }
      })
    )
  );
  for (const results of batchResults) {
    newEvaluations.push(...results);
  }

  // Evaluate large episodes individually
  const individualResults = await Promise.all(
    largeEpisodes.map((episode) =>
      limit(async (): Promise<EpisodeEvaluation | null> => {
        const hookEvents = hookEventsMap.get(episode.conversation_id) ?? [];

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
          await updateStatus("evaluating", `${completed}/${totalJobs} jobs`);
          console.log(
            `  [${completed}/${totalJobs}] ${episode.id}: ${episode.inferred_task.slice(0, 60)}`
          );

          return evaluation;
        } catch (err) {
          completed++;
          await updateStatus("evaluating", `${completed}/${totalJobs} jobs`);
          console.error(`  ⚠ [${completed}/${totalJobs}] Failed to evaluate ${episode.id}: ${err}`);
          return null;
        }
      })
    )
  );
  for (const result of individualResults) {
    if (result) newEvaluations.push(result);
  }

  const evaluations = [...cachedEvaluations, ...newEvaluations];
  const apiCalls = totalJobs;
  console.log(
    `  ${evaluations.length} total evaluations (${newEvaluations.length} new via ${apiCalls} API call(s), ${cachedEvaluations.length} cached)\n`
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

async function loadCheckpoint(
  outputDir: string,
  episodeId: string
): Promise<EpisodeEvaluation | null> {
  try {
    const filePath = join(outputDir, "checkpoints", `${episodeId}.json`);
    const content = await readFile(filePath, "utf-8");
    return JSON.parse(content) as EpisodeEvaluation;
  } catch {
    return null;
  }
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

// Parse flags
function hasFlag(name: string): boolean {
  return args.includes(`--${name}`);
}
function getFlagValue(name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
}

const projectDirIdx = args.indexOf("--project-dir");
let targetDir: string;
let sessionId: string | undefined;

const flagNames = new Set(["project-dir", "refine", "sample", "no-cache"]);

if (projectDirIdx !== -1 && args[projectDirIdx + 1]) {
  targetDir = args[projectDirIdx + 1];
  sessionId = args.find((a, i) => {
    if (i === 0) return false; // mode
    if (a.startsWith("--")) return false;
    // skip values of known flags
    const prev = args[i - 1];
    if (prev && prev.startsWith("--") && flagNames.has(prev.slice(2))) return false;
    return true;
  });
} else {
  targetDir = process.cwd();
  sessionId = args[1];
}

const sampleRate = getFlagValue("sample");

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
  refine: hasFlag("refine"),
  sample_rate: sampleRate ? parseFloat(sampleRate) : 1,
  reuse_checkpoints: !hasFlag("no-cache"),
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
