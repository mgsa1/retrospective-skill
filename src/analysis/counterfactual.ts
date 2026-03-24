import type {
  Episode,
  EpisodeEvaluation,
  CounterfactualResult,
} from "../types/index.js";
import { getMessageText } from "../parser/index.js";
import { llmJsonCall } from "../llm/client.js";

const COUNTERFACTUAL_SYSTEM_PROMPT = `You are an expert at improving developer prompts for AI coding assistants. Given a failed or suboptimal episode, you rewrite the repair prompt to address identified context gaps.

You must respond with a JSON object matching this schema:

{
  "original_prompt": "string - the original repair prompt (verbatim excerpt)",
  "improved_prompt": "string - your improved version",
  "explanation": [
    {
      "change": "string - what you changed",
      "dimension_addressed": "existence|accessibility|salience|reliability|actionability",
      "reasoning": "string - why this change addresses the specific context gap"
    }
  ]
}

Guidelines:
- The improved prompt should be realistic — something a developer would actually write.
- Each change must map to a specific context quality dimension gap.
- Don't add information the developer couldn't have known. Use what was available.
- Be specific: include file paths, function names, error messages where appropriate.
- Keep the improved prompt concise. Longer isn't better — more precise is better.`;

/**
 * Generate a counterfactual improved prompt for a failed episode.
 */
export async function generateCounterfactual(
  episode: Episode,
  evaluation: EpisodeEvaluation,
  model: string
): Promise<CounterfactualResult> {
  const humanMessages = episode.messages.filter((m) => m.type === "human");

  // Find the most problematic repair prompt (or last retry)
  const targetPrompt =
    humanMessages.length > 1
      ? getMessageText(humanMessages[humanMessages.length - 1])
      : getMessageText(humanMessages[0]);

  const contextGapsSummary = evaluation.context_gaps
    .map(
      (g) =>
        `- [${g.category}/${g.dimension}] ${g.description} (impact: ${g.impact})`
    )
    .join("\n");

  const observationsSummary = evaluation.observations
    .map(
      (o) =>
        `- ${o.claim} (confidence: ${o.confidence})\n  Evidence: ${o.evidence}`
    )
    .join("\n");

  const userPrompt = `Rewrite the following repair prompt to address the identified context gaps.

EPISODE TASK: ${evaluation.inferred_task}
FAILURE MODE: ${evaluation.likely_failure_mode}

CONTEXT GAPS:
${contextGapsSummary}

OBSERVATIONS:
${observationsSummary}

ORIGINAL PROMPT:
${targetPrompt.slice(0, 1000)}

AVAILABLE CONTEXT THAT WAS NOT USED:
${evaluation.available_context.join("\n")}

MISSING CONTEXT:
${evaluation.missing_context.join("\n")}

Generate the counterfactual as JSON.`;

  return llmJsonCall<CounterfactualResult>(
    COUNTERFACTUAL_SYSTEM_PROMPT,
    userPrompt,
    model
  );
}
