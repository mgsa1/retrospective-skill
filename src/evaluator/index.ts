import type {
  Episode,
  EpisodeEvaluation,
  HookEvent,
  ProjectContext,
} from "../types/index.js";
import { getMessageText } from "../parser/index.js";
import { llmJsonCall } from "../llm/client.js";
import { analyzeInformationGain } from "../analysis/information-gain.js";
import { generateCounterfactual } from "../analysis/counterfactual.js";

const EVALUATION_SYSTEM_PROMPT = `You are an expert at analyzing human-AI coding interactions. You evaluate episodes from developer conversations with AI coding assistants, identifying where workflows broke down.

You must respond with a JSON object matching this exact schema:

{
  "inferred_task": "string - what the user was trying to accomplish (be specific, reference files/features)",
  "required_context": ["string[] - context the model needed to succeed"],
  "available_context": ["string[] - context that was actually present in the conversation"],
  "missing_context": ["string[] - context that was missing, buried, stale, or ambiguous"],
  "likely_failure_mode": "string - primary reason for failure/suboptimal outcome. Be specific to THIS episode, not generic.",
  "better_prompt": "string - a concrete better prompt the user could have written. Must be specific to this episode with real file names, function names, and error details from the conversation.",
  "workflow_suggestion": "string - workflow or project management improvement specific to this episode",
  "context_gaps": [
    {
      "category": "conversation|project|execution|intent",
      "dimension": "existence|accessibility|salience|reliability|actionability",
      "description": "string - what specifically was missing and why it matters for this task",
      "impact": "low|medium|high"
    }
  ],
  "observations": [
    {
      "claim": "string - the diagnosis (must reference specific messages or content)",
      "evidence": "string - observable data: quote specific message fragments, tool outputs, or patterns",
      "confidence": "low|medium|high",
      "alternative_explanations": ["string[] - other plausible causes"]
    }
  ],
  "outcome_quality": 1-5,
  "repair_quality": 1-5,
  "context_completeness": 0.0-1.0
}

Guidelines:
- Every observation must cite specific evidence from the conversation. Quote fragments when possible.
- Consider multiple explanations for each failure. Model limitations are always an alternative.
- Rate outcome_quality: 1=complete failure/no output, 2=wrong result or premature termination, 3=partial success with significant issues, 4=success with minor issues, 5=clean success
- Rate repair_quality: 1=no useful repair attempts, 2=vague/unhelpful, 3=adequate, 4=good diagnostic approach, 5=excellent systematic debugging
- context_completeness: 0=no relevant context, 1=all needed context was present and usable
- Be specific: reference actual file names, function names, error messages from the conversation
- The better_prompt must be realistic — something the developer could actually type
- If the AI worked autonomously without user input, note this as a workflow issue
- Sessions where the AI explores/plans without user engagement are a distinct failure mode`;

/**
 * Evaluate a single episode using LLM analysis.
 */
export async function evaluateEpisode(
  episode: Episode,
  model: string,
  options: {
    generateCounterfactuals?: boolean;
    projectContext?: ProjectContext;
    hookEvents?: HookEvent[];
  } = {}
): Promise<EpisodeEvaluation> {
  const {
    generateCounterfactuals = false,
    projectContext,
    hookEvents,
  } = options;

  // Build the episode content for the LLM
  const episodeContent = formatEpisodeForLLM(episode);
  const metadata = buildMetadataSection(episode, hookEvents);
  const projectSection = buildProjectContextSection(projectContext);

  const userPrompt = `Analyze this episode from a developer-AI coding session:

Episode ID: ${episode.id}
Heuristic flags detected: ${episode.heuristic_flags.join(", ") || "none"}
Retry count: ${episode.retry_count}
Has errors: ${episode.has_errors}
Tools used: ${episode.tool_calls.join(", ") || "none"}
Message count: ${episode.messages.length} (${episode.messages.filter((m) => m.type === "human").length} human, ${episode.messages.filter((m) => m.type === "assistant").length} assistant)
${metadata}
${projectSection}
--- CONVERSATION ---
${episodeContent}
--- END CONVERSATION ---

Evaluate this episode and provide your analysis as JSON. Be specific — reference actual content from the conversation, not generic patterns.`;

  const llmResult = await llmJsonCall<{
    inferred_task: string;
    required_context: string[];
    available_context: string[];
    missing_context: string[];
    likely_failure_mode: string;
    better_prompt: string;
    workflow_suggestion: string;
    context_gaps: EpisodeEvaluation["context_gaps"];
    observations: EpisodeEvaluation["observations"];
    outcome_quality: number;
    repair_quality: number;
    context_completeness: number;
  }>(EVALUATION_SYSTEM_PROMPT, userPrompt, model);

  // Analyze information gain from retries
  const infoGain = analyzeInformationGain(episode);

  // Build evaluation result
  const evaluation: EpisodeEvaluation = {
    episode_id: episode.id,
    conversation_id: episode.conversation_id,
    inferred_task: llmResult.inferred_task,
    required_context: llmResult.required_context,
    available_context: llmResult.available_context,
    missing_context: llmResult.missing_context,
    likely_failure_mode: llmResult.likely_failure_mode,
    better_prompt: llmResult.better_prompt,
    workflow_suggestion: llmResult.workflow_suggestion,
    context_gaps: llmResult.context_gaps,
    observations: llmResult.observations,
    outcome_quality: clamp(llmResult.outcome_quality, 1, 5),
    retry_count: episode.retry_count,
    repair_quality: clamp(llmResult.repair_quality, 1, 5),
    context_completeness: clamp(llmResult.context_completeness, 0, 1),
    information_gain_sequence: infoGain.sequence,
    zero_info_retry_count: infoGain.zeroInfoCount,
  };

  // Generate counterfactual if requested and episode had issues
  if (generateCounterfactuals && evaluation.outcome_quality <= 3) {
    evaluation.counterfactual = await generateCounterfactual(
      episode,
      evaluation,
      model
    );
  }

  return evaluation;
}

/**
 * Format episode messages for LLM consumption.
 * Uses higher truncation limits to preserve context.
 */
function formatEpisodeForLLM(episode: Episode): string {
  return episode.messages
    .map((msg, i) => {
      const role = msg.type.toUpperCase();
      const text = getMessageText(msg);
      // Use 8000 char limit per message (up from 2000)
      const truncated =
        text.length > 8000 ? text.slice(0, 8000) + "\n[... truncated]" : text;
      return `[${role} #${episode.start_index + i}] ${truncated}`;
    })
    .join("\n\n");
}

/**
 * Build metadata section from episode messages and hook events.
 */
function buildMetadataSection(
  episode: Episode,
  hookEvents?: HookEvent[]
): string {
  const lines: string[] = [];

  // Extract working directory and git branch from first human message
  const firstHuman = episode.messages.find((m) => m.type === "human");
  if (firstHuman?.cwd) lines.push(`Working directory: ${firstHuman.cwd}`);
  if (firstHuman?.gitBranch) lines.push(`Git branch: ${firstHuman.gitBranch}`);

  // Compute time span
  const timestamps = episode.messages
    .map((m) => m.timestamp)
    .filter(Boolean) as string[];
  if (timestamps.length >= 2) {
    const start = new Date(timestamps[0]);
    const end = new Date(timestamps[timestamps.length - 1]);
    const durationMin = Math.round(
      (end.getTime() - start.getTime()) / 60000
    );
    lines.push(`Duration: ~${durationMin} min`);
  }

  // Summarize hook events if available
  if (hookEvents && hookEvents.length > 0) {
    const toolEvents = hookEvents.filter(
      (e) => e.type === "tool_use"
    ) as Array<HookEvent & { tool_name: string; duration_ms?: number; was_error: boolean }>;
    const compactEvents = hookEvents.filter((e) => e.type === "compact");
    const promptEvents = hookEvents.filter((e) => e.type === "prompt_submit");

    if (toolEvents.length > 0) {
      const errorCount = toolEvents.filter((e) => e.was_error).length;
      const avgDuration =
        toolEvents.reduce((s, e) => s + (e.duration_ms || 0), 0) /
        toolEvents.length;
      lines.push(
        `Hook data — Tool calls: ${toolEvents.length}, errors: ${errorCount}, avg duration: ${Math.round(avgDuration)}ms`
      );
    }
    if (compactEvents.length > 0) {
      lines.push(
        `Context compactions: ${compactEvents.length} (context window pressure detected)`
      );
    }
    if (promptEvents.length > 0) {
      lines.push(`Prompt submissions tracked: ${promptEvents.length}`);
    }
  }

  return lines.length > 0 ? "\n" + lines.join("\n") + "\n" : "";
}

/**
 * Build project context section for the evaluator prompt.
 */
function buildProjectContextSection(
  projectContext?: ProjectContext
): string {
  if (!projectContext) return "";

  const sections: string[] = [];

  if (projectContext.claude_md) {
    sections.push(`--- PROJECT CLAUDE.MD ---
${projectContext.claude_md}
--- END CLAUDE.MD ---`);
  }

  if (projectContext.file_tree) {
    sections.push(`--- PROJECT FILE TREE ---
${projectContext.file_tree}
--- END FILE TREE ---`);
  }

  if (projectContext.recent_git_log) {
    sections.push(`--- RECENT GIT LOG ---
${projectContext.recent_git_log}
--- END GIT LOG ---`);
  }

  return sections.length > 0 ? "\n" + sections.join("\n\n") + "\n" : "";
}

/**
 * Evaluate multiple small episodes in a single API call.
 * Reduces per-call overhead by amortizing system prompt + project context.
 * Only suitable for episodes with ≤5 messages each.
 */
export async function evaluateEpisodeBatch(
  episodes: Episode[],
  model: string,
  options: {
    projectContext?: ProjectContext;
    hookEvents?: Map<string, HookEvent[]>;
  } = {}
): Promise<EpisodeEvaluation[]> {
  const { projectContext, hookEvents } = options;

  const projectSection = buildProjectContextSection(projectContext);

  // Build combined prompt for all episodes in the batch
  const episodeBlocks = episodes.map((episode) => {
    const content = formatEpisodeForLLM(episode);
    const hooks = hookEvents?.get(episode.conversation_id) ?? [];
    const metadata = buildMetadataSection(episode, hooks);

    return `=== EPISODE: ${episode.id} ===
Heuristic flags: ${episode.heuristic_flags.join(", ") || "none"}
Retry count: ${episode.retry_count}
Has errors: ${episode.has_errors}
Tools used: ${episode.tool_calls.join(", ") || "none"}
Messages: ${episode.messages.length}
${metadata}
--- CONVERSATION ---
${content}
--- END CONVERSATION ---`;
  }).join("\n\n");

  const batchSystemPrompt = EVALUATION_SYSTEM_PROMPT + `

IMPORTANT: You are evaluating ${episodes.length} episodes in a single batch.
Respond with a JSON array containing one evaluation object per episode, in the same order.
Each object must match the schema above. Wrap the array in a top-level object: {"evaluations": [...]}`;

  const userPrompt = `Analyze these ${episodes.length} episodes from developer-AI coding sessions.
${projectSection}
${episodeBlocks}

Evaluate each episode and provide your analysis as JSON: {"evaluations": [<one object per episode>]}`;

  const batchResult = await llmJsonCall<{
    evaluations: Array<{
      inferred_task: string;
      required_context: string[];
      available_context: string[];
      missing_context: string[];
      likely_failure_mode: string;
      better_prompt: string;
      workflow_suggestion: string;
      context_gaps: EpisodeEvaluation["context_gaps"];
      observations: EpisodeEvaluation["observations"];
      outcome_quality: number;
      repair_quality: number;
      context_completeness: number;
    }>;
  }>(batchSystemPrompt, userPrompt, model, 4096 * episodes.length);

  // Map results back to episodes
  return episodes.map((episode, i) => {
    const result = batchResult.evaluations[i];
    const infoGain = analyzeInformationGain(episode);

    if (!result) {
      // Fallback for missing results in batch
      return {
        episode_id: episode.id,
        conversation_id: episode.conversation_id,
        inferred_task: episode.inferred_task,
        required_context: [],
        available_context: [],
        missing_context: [],
        likely_failure_mode: "Batch evaluation failed to return result for this episode",
        better_prompt: "",
        workflow_suggestion: "",
        context_gaps: [],
        observations: [],
        outcome_quality: 3,
        retry_count: episode.retry_count,
        repair_quality: 3,
        context_completeness: 0.5,
        information_gain_sequence: infoGain.sequence,
        zero_info_retry_count: infoGain.zeroInfoCount,
      };
    }

    return {
      episode_id: episode.id,
      conversation_id: episode.conversation_id,
      inferred_task: result.inferred_task,
      required_context: result.required_context,
      available_context: result.available_context,
      missing_context: result.missing_context,
      likely_failure_mode: result.likely_failure_mode,
      better_prompt: result.better_prompt,
      workflow_suggestion: result.workflow_suggestion,
      context_gaps: result.context_gaps,
      observations: result.observations,
      outcome_quality: clamp(result.outcome_quality, 1, 5),
      retry_count: episode.retry_count,
      repair_quality: clamp(result.repair_quality, 1, 5),
      context_completeness: clamp(result.context_completeness, 0, 1),
      information_gain_sequence: infoGain.sequence,
      zero_info_retry_count: infoGain.zeroInfoCount,
    };
  });
}

/** Maximum messages per episode for batching eligibility */
export const BATCH_MAX_MESSAGES = 5;

/** Maximum episodes per batch */
export const BATCH_SIZE = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
