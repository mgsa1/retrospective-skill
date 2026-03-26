import Anthropic from "@anthropic-ai/sdk";

let client: Anthropic | null = null;

export function getClient(): Anthropic {
  if (!client) {
    client = new Anthropic();
  }
  return client;
}

/**
 * Call the Claude API with exponential backoff retry logic.
 */
export async function callWithRetry<T>(
  fn: () => Promise<T>,
  opts: { maxRetries?: number; baseDelayMs?: number } = {}
): Promise<T> {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelay = opts.baseDelayMs ?? 1000;

  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err as Error;

      // Don't retry on non-retryable errors
      if (isNonRetryable(err)) throw err;

      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt) + Math.random() * 500;
        await sleep(delay);
      }
    }
  }

  throw lastError;
}

function isNonRetryable(err: unknown): boolean {
  if (err instanceof Anthropic.AuthenticationError) return true;
  if (err instanceof Anthropic.PermissionDeniedError) return true;
  if (err instanceof Anthropic.NotFoundError) return true;
  if (err instanceof Anthropic.BadRequestError) return true;
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Make a structured LLM call that returns JSON.
 * Uses prompt caching for system prompts to reduce latency and cost.
 */
export async function llmJsonCall<T>(
  systemPrompt: string,
  userPrompt: string,
  model: string,
  maxTokens: number = 4096
): Promise<T> {
  const anthropic = getClient();

  const response = await callWithRetry(() =>
    anthropic.messages.create({
      model,
      max_tokens: maxTokens,
      system: [
        {
          type: "text",
          text: systemPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: userPrompt }],
    })
  );

  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    throw new Error("No text response from LLM");
  }

  // Extract JSON from response (may be wrapped in ```json blocks)
  const jsonStr = extractJson(textBlock.text);
  return JSON.parse(jsonStr) as T;
}

/**
 * Make a plain text LLM call.
 * Uses prompt caching for system prompts to reduce latency and cost.
 */
export async function llmTextCall(
  systemPrompt: string,
  userPrompt: string,
  model: string,
  maxTokens: number = 4096
): Promise<string> {
  const anthropic = getClient();

  const response = await callWithRetry(() =>
    anthropic.messages.create({
      model,
      max_tokens: maxTokens,
      system: [
        {
          type: "text",
          text: systemPrompt,
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: userPrompt }],
    })
  );

  const textBlock = response.content.find((b) => b.type === "text");
  if (!textBlock || textBlock.type !== "text") {
    throw new Error("No text response from LLM");
  }

  return textBlock.text;
}

function extractJson(text: string): string {
  // Try to extract from ```json blocks
  const jsonBlockMatch = text.match(/```json\s*([\s\S]*?)```/);
  if (jsonBlockMatch) return jsonBlockMatch[1].trim();

  // Try to extract from ``` blocks
  const codeBlockMatch = text.match(/```\s*([\s\S]*?)```/);
  if (codeBlockMatch) return codeBlockMatch[1].trim();

  // Try to find raw JSON (object or array)
  const jsonMatch = text.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
  if (jsonMatch) return jsonMatch[1].trim();

  return text.trim();
}
