import type { Episode, EpisodeEvaluation } from "../types/index.js";
import { getMessageText } from "../parser/index.js";
import { llmJsonCall } from "../llm/client.js";
import { analyzeInformationGain } from "../analysis/information-gain.js";
import { generateCounterfactual } from "../analysis/counterfactual.js";

const EVALUATION_SYSTEM_PROMPT = `You are an expert at analyzing human-AI coding interactions. You evaluate episodes from developer conversations with AI coding assistants, identifying where workflows broke down.

You must respond with a JSON object matching this exact schema:

{
  "inferred_task": "string - what the user was trying to accomplish",
  "required_context": ["string[] - context the model needed to succeed"],
  "available_context": ["string[] - context that was actually present"],
  "missing_context": ["string[] - context that was missing, buried, stale, or ambiguous"],
  "likely_failure_mode": "string - primary reason for failure/suboptimal outcome",
  "better_prompt": "string - a concrete better prompt the user could have written",
  "workflow_suggestion": "string - workflow or project management improvement",
  "context_gaps": [
    {
      "category": "conversation|project|execution|intent",
      "dimension": "existence|accessibility|salience|reliability|actionability",
      "description": "string - what was missing and why it matters",
      "impact": "low|medium|high"
    }
  ],
  "observations": [
    {
      "claim": "string - the diagnosis",
      "evidence": "string - observable data supporting the claim",
      "confidence": "low|medium|high",
      "alternative_explanations": ["string[] - other plausible causes"]
    }
  ],
  "outcome_quality": 1-5,
  "repair_quality": 1-5,
  "context_completeness": 0.0-1.0
}

Guidelines:
- Every observation must be evidence-backed. Never assert without evidence.
- Consider multiple explanations for each failure. Model limitations are always an alternative.
- Rate outcome_quality: 1=complete failure, 2=wrong result, 3=partial success, 4=success with issues, 5=clean success
- Rate repair_quality: 1=no useful repair attempts, 2=vague/unhelpful, 3=adequate, 4=good, 5=excellent diagnostic approach
- context_completeness: 0=no relevant context, 1=all needed context was present and usable
- Be specific about which context gaps contributed to the failure mode.
- The better_prompt should be concrete and episode-specific, not generic advice.`;

/**
 * Evaluate a single episode using LLM analysis.
 */
export async function evaluateEpisode(
  episode: Episode,
  model: string,
  generateCounterfactuals: boolean = false
): Promise<EpisodeEvaluation> {
  // Build the episode content for the LLM
  const episodeContent = formatEpisodeForLLM(episode);

  const userPrompt = `Analyze this episode from a developer-AI coding session:

Episode ID: ${episode.id}
Heuristic flags detected: ${episode.heuristic_flags.join(", ") || "none"}
Retry count: ${episode.retry_count}
Has errors: ${episode.has_errors}
Tools used: ${episode.tool_calls.join(", ") || "none"}

--- CONVERSATION ---
${episodeContent}
--- END CONVERSATION ---

Evaluate this episode and provide your analysis as JSON.`;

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
 * Sanitizes content but keeps enough for analysis.
 */
function formatEpisodeForLLM(episode: Episode): string {
  return episode.messages
    .map((msg, i) => {
      const role = msg.type.toUpperCase();
      const text = getMessageText(msg);
      // Truncate very long messages to avoid context overflow
      const truncated =
        text.length > 2000 ? text.slice(0, 2000) + "\n[... truncated]" : text;
      return `[${role} #${episode.start_index + i}] ${truncated}`;
    })
    .join("\n\n");
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
