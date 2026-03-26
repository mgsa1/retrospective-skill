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
import { generateReport, renderReport } from "./report/index.js";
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
  console.log("Step 1/6: Loading conversations...");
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

  // Step 2: Episode segmentation (heuristic pass)
  await updateStatus("segmenting", `Segmenting ${conversations.length} conversation(s)...`);
  console.log("Step 2/6: Segmenting episodes (heuristic)...");
  let allEpisodes: Episode[] = [];
  for (const conv of conversations) {
    const episodes = segmentEpisodes(conv);
    allEpisodes.push(...episodes);
  }
  console.log(`  Identified ${allEpisodes.length} episode(s)\n`);

  // Step 3: Episode refinement (LLM pass)
  await updateStatus("refining", `Refining ${allEpisodes.length} episode boundaries (LLM)...`);
  console.log("Step 3/6: Refining episode boundaries (LLM)...");
  allEpisodes = await refineEpisodeBoundaries(allEpisodes, config.model);
  console.log(`  Refined to ${allEpisodes.length} episode(s)\n`);

  // Step 4: Per-episode evaluation (parallel, max 5 concurrent)
  console.log("Step 4/6: Evaluating episodes...");
  const limit = pLimit(5);
  const counterfactualBudget = config.max_counterfactual_episodes;

  // Pre-select which episodes get counterfactuals (prioritize high-retry/error episodes)
  const counterfactualEpisodeIds = new Set(
    allEpisodes
      .filter((ep) => ep.retry_count >= 1 || ep.has_errors)
      .slice(0, counterfactualBudget)
      .map((ep) => ep.id)
  );

  let completed = 0;
  const evaluationResults = await Promise.all(
    allEpisodes.map((episode, i) =>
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
          await updateStatus("evaluating", `${completed}/${allEpisodes.length} episodes`);
          console.log(
            `  [${completed}/${allEpisodes.length}] ${episode.id}: ${episode.inferred_task.slice(0, 60)}`
          );

          return evaluation;
        } catch (err) {
          completed++;
          await updateStatus("evaluating", `${completed}/${allEpisodes.length} episodes`);
          console.error(`  ⚠ [${completed}/${allEpisodes.length}] Failed to evaluate ${episode.id}: ${err}`);
          return null;
        }
      })
    )
  );

  const evaluations = evaluationResults.filter(
    (e): e is EpisodeEvaluation => e !== null
  );
  console.log(
    `  Evaluated ${evaluations.length}/${allEpisodes.length} episodes\n`
  );

  // Step 5: Aggregation
  await updateStatus("aggregating", "Cross-episode pattern detection...");
  console.log("Step 5/6: Aggregating results...");
  const aggregated = aggregateResults(allEpisodes, evaluations);
  console.log(
    `  ${aggregated.patterns.length} pattern(s) detected\n`
  );

  // Step 6: Report generation
  await updateStatus("reporting", "Generating final report...");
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
