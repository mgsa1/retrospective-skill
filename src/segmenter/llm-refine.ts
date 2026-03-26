import type { Episode } from "../types/index.js";
import { getMessageText } from "../parser/index.js";
import { llmJsonCall } from "../llm/client.js";
import pLimit from "p-limit";

const REFINEMENT_SYSTEM_PROMPT = `You refine episode boundaries in developer-AI coding conversations. Given a heuristically segmented episode, determine if the boundaries are correct or should be adjusted.

Respond with JSON:
{
  "boundary_correct": true/false,
  "suggested_split_at": null or message index where to split,
  "suggested_merge_with_next": true/false,
  "refined_task": "string - refined description of the task",
  "confidence": "low|medium|high"
}

Guidelines:
- A single episode should represent one coherent task attempt (including retries).
- Split if the episode clearly contains two unrelated tasks.
- Merge if an episode is just a continuation of the previous one's task.
- Most episodes will have correct boundaries — don't over-split.`;

interface RefinementResult {
  boundary_correct: boolean;
  suggested_split_at: number | null;
  suggested_merge_with_next: boolean;
  refined_task: string;
  confidence: "low" | "medium" | "high";
}

/**
 * LLM-powered pass 2: refine episode boundaries.
 * Operates on individual episodes (not full transcripts) to manage context.
 * LLM calls run in parallel (max 5 concurrent), then merge/split logic is applied sequentially.
 */
export async function refineEpisodeBoundaries(
  episodes: Episode[],
  model: string
): Promise<Episode[]> {
  const limit = pLimit(5);

  // Phase 1: Run all LLM refinement calls in parallel
  const refinementResults = await Promise.all(
    episodes.map((episode, i) =>
      limit(async (): Promise<RefinementResult | null> => {
        const nextEpisode = i < episodes.length - 1 ? episodes[i + 1] : null;

        const episodeSummary = episode.messages
          .slice(0, 20)
          .map((m, j) => {
            const role = m.type.toUpperCase();
            const text = getMessageText(m).slice(0, 800);
            return `[${role} #${j}] ${text}`;
          })
          .join("\n");

        const nextSummary = nextEpisode
          ? nextEpisode.messages
              .slice(0, 5)
              .map((m) => `[${m.type.toUpperCase()}] ${getMessageText(m).slice(0, 500)}`)
              .join("\n")
          : "N/A";

        const userPrompt = `Episode: ${episode.id}
Inferred task: ${episode.inferred_task}
Messages: ${episode.messages.length}
Retries: ${episode.retry_count}

--- EPISODE MESSAGES ---
${episodeSummary}

--- NEXT EPISODE PREVIEW ---
${nextSummary}

Should this episode's boundaries be adjusted?`;

        try {
          return await llmJsonCall<RefinementResult>(
            REFINEMENT_SYSTEM_PROMPT,
            userPrompt,
            model,
            1024 // refinement responses are small JSON
          );
        } catch {
          return null;
        }
      })
    )
  );

  // Phase 2: Apply merge/split decisions sequentially (order-dependent)
  const refined: Episode[] = [];
  let skipNext = false;

  for (let i = 0; i < episodes.length; i++) {
    if (skipNext) {
      skipNext = false;
      continue;
    }

    const episode = episodes[i];
    const nextEpisode = i < episodes.length - 1 ? episodes[i + 1] : null;
    const result = refinementResults[i];

    if (!result) {
      refined.push(episode);
      continue;
    }

    if (result.suggested_merge_with_next && nextEpisode) {
      refined.push({
        ...episode,
        end_index: nextEpisode.end_index,
        messages: [...episode.messages, ...nextEpisode.messages],
        inferred_task: result.refined_task || episode.inferred_task,
        retry_count: episode.retry_count + nextEpisode.retry_count,
        has_errors: episode.has_errors || nextEpisode.has_errors,
        tool_calls: [
          ...new Set([...episode.tool_calls, ...nextEpisode.tool_calls]),
        ],
        heuristic_flags: [
          ...new Set([
            ...episode.heuristic_flags,
            ...nextEpisode.heuristic_flags,
          ]),
        ],
      });
      skipNext = true;
    } else if (
      result.suggested_split_at !== null &&
      result.suggested_split_at > 0 &&
      result.suggested_split_at < episode.messages.length
    ) {
      const splitAt = result.suggested_split_at;
      refined.push({
        ...episode,
        id: `${episode.id}a`,
        end_index: episode.start_index + splitAt - 1,
        messages: episode.messages.slice(0, splitAt),
        inferred_task: result.refined_task || episode.inferred_task,
      });
      refined.push({
        ...episode,
        id: `${episode.id}b`,
        start_index: episode.start_index + splitAt,
        messages: episode.messages.slice(splitAt),
        inferred_task: "Split from: " + episode.inferred_task,
      });
    } else {
      refined.push({
        ...episode,
        inferred_task: result.refined_task || episode.inferred_task,
      });
    }
  }

  return refined;
}
