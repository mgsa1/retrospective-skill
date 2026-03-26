import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  Episode,
  GitCommitInfo,
  GitCorrelation,
  GitCorrelationSummary,
} from "../types/index.js";

const execFileAsync = promisify(execFile);

/**
 * Correlate episodes with git commits by timestamp overlap.
 *
 * For each episode with timestamps, find commits that occurred:
 * - During the episode (between first and last message)
 * - Shortly after the episode ended (within 5 minutes)
 *
 * Then check if any of those commits were later reverted.
 */
export async function correlateGitHistory(
  episodes: Episode[],
  targetDir: string
): Promise<GitCorrelationSummary> {
  const allCommits = await loadGitLog(targetDir);
  if (allCommits.length === 0) {
    return {
      total_commits_correlated: 0,
      episodes_with_commits: 0,
      episodes_with_reverts: 0,
      revert_rate: 0,
      correlations: [],
    };
  }

  // Build revert index: commit hash -> revert commit
  const revertIndex = buildRevertIndex(allCommits);

  const correlations: GitCorrelation[] = [];

  for (const episode of episodes) {
    // Skip skill invocations
    if (episode.heuristic_flags.includes("skill_invocation")) continue;

    const timeRange = getEpisodeTimeRange(episode);
    if (!timeRange) continue;

    const { start, end } = timeRange;
    const afterWindow = new Date(end.getTime() + 5 * 60 * 1000); // 5 min after

    const commitsDuring = allCommits.filter((c) => {
      const t = new Date(c.timestamp).getTime();
      return t >= start.getTime() && t <= end.getTime();
    });

    const commitsAfter = allCommits.filter((c) => {
      const t = new Date(c.timestamp).getTime();
      return t > end.getTime() && t <= afterWindow.getTime();
    });

    const allCorrelated = [...commitsDuring, ...commitsAfter];
    if (allCorrelated.length === 0) continue;

    // Check for reverts
    let wasReverted = false;
    let revertCommit: GitCommitInfo | undefined;
    for (const commit of allCorrelated) {
      const revert = revertIndex.get(commit.hash);
      if (revert) {
        wasReverted = true;
        revertCommit = revert;
        break;
      }
    }

    correlations.push({
      episode_id: episode.id,
      commits_during: commitsDuring,
      commits_after: commitsAfter,
      was_reverted: wasReverted,
      revert_commit: revertCommit,
    });
  }

  const episodesWithCommits = correlations.length;
  const episodesWithReverts = correlations.filter((c) => c.was_reverted).length;

  return {
    total_commits_correlated: correlations.reduce(
      (sum, c) => sum + c.commits_during.length + c.commits_after.length,
      0
    ),
    episodes_with_commits: episodesWithCommits,
    episodes_with_reverts: episodesWithReverts,
    revert_rate:
      episodesWithCommits > 0 ? episodesWithReverts / episodesWithCommits : 0,
    correlations,
  };
}

/**
 * Load full git log with file change info.
 * Uses --name-only to get changed files per commit.
 */
async function loadGitLog(targetDir: string): Promise<GitCommitInfo[]> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [
        "-C",
        targetDir,
        "log",
        "--format=COMMIT_START%n%H%n%h%n%s%n%aI%n",
        "--name-only",
        "-200", // last 200 commits should cover most project histories
      ],
      { timeout: 10000 }
    );

    const commits: GitCommitInfo[] = [];
    const blocks = stdout.split("COMMIT_START\n").filter(Boolean);

    for (const block of blocks) {
      const lines = block.split("\n").filter(Boolean);
      if (lines.length < 4) continue;

      const [hash, short_hash, message, timestamp, ...files] = lines;
      commits.push({
        hash,
        short_hash,
        message,
        timestamp,
        files_changed: files.filter((f) => f.trim().length > 0),
      });
    }

    return commits;
  } catch {
    return [];
  }
}

/**
 * Build an index of commit hash -> revert commit.
 * Detects reverts by commit message patterns:
 *   - "Revert \"<original message>\""
 *   - "revert <hash>"
 */
function buildRevertIndex(
  commits: GitCommitInfo[]
): Map<string, GitCommitInfo> {
  const index = new Map<string, GitCommitInfo>();
  const messageToHash = new Map<string, string>();

  // Build message -> hash lookup
  for (const commit of commits) {
    messageToHash.set(commit.message, commit.hash);
  }

  for (const commit of commits) {
    const msg = commit.message;

    // Pattern: Revert "original message"
    const revertMatch = msg.match(/^Revert "(.+)"$/);
    if (revertMatch) {
      const originalMsg = revertMatch[1];
      const originalHash = messageToHash.get(originalMsg);
      if (originalHash) {
        index.set(originalHash, commit);
      }
    }

    // Pattern: revert <short hash>
    const hashRevertMatch = msg.match(/\brevert\b.*\b([0-9a-f]{7,40})\b/i);
    if (hashRevertMatch) {
      const targetHash = hashRevertMatch[1];
      // Find commit by prefix match
      for (const c of commits) {
        if (c.hash.startsWith(targetHash) || c.short_hash === targetHash) {
          index.set(c.hash, commit);
          break;
        }
      }
    }
  }

  return index;
}

function getEpisodeTimeRange(
  episode: Episode
): { start: Date; end: Date } | null {
  const timestamps = episode.messages
    .map((m) => m.timestamp)
    .filter(Boolean) as string[];

  if (timestamps.length < 1) return null;

  const times = timestamps.map((t) => new Date(t).getTime()).filter((t) => !isNaN(t));
  if (times.length === 0) return null;

  return {
    start: new Date(Math.min(...times)),
    end: new Date(Math.max(...times)),
  };
}
