import type {
  Episode,
  HeuristicFlag,
  ParsedConversation,
  TranscriptMessage,
} from "../types/index.js";
import { getMessageText, getToolCalls, hasToolError } from "../parser/index.js";

/**
 * Heuristic episode segmenter (Pass 1).
 *
 * Segments a conversation into episodes based on observable signals:
 * - Topic shifts (new task initiation patterns)
 * - Long gaps between messages
 * - Explicit task boundaries ("now let's", "next", "moving on")
 * - Tool error → retry sequences
 */
export function segmentEpisodes(
  conversation: ParsedConversation
): Episode[] {
  const messages = conversation.messages;
  if (messages.length === 0) return [];

  const boundaries = detectBoundaries(messages);
  const segments = splitAtBoundaries(messages, boundaries);

  return segments.map((segment, i) => {
    const humanMessages = segment.messages.filter((m) => m.type === "human");
    const retryCount = Math.max(0, humanMessages.length - 1);
    const toolCalls = segment.messages.flatMap(getToolCalls);
    const hasErrors = segment.messages.some(hasToolError);
    const flags = detectFlags(segment.messages, retryCount);

    // Tag skill invocations
    if (humanMessages.length > 0 && isSkillInvocation(getMessageText(humanMessages[0]))) {
      flags.push("skill_invocation");
    }

    return {
      id: `${conversation.session_id}-ep${i}`,
      conversation_id: conversation.session_id,
      transcript_path: conversation.transcript_path,
      start_index: segment.startIndex,
      end_index: segment.endIndex,
      messages: segment.messages,
      inferred_task: inferTask(humanMessages),
      retry_count: retryCount,
      has_errors: hasErrors,
      tool_calls: [...new Set(toolCalls)],
      heuristic_flags: [...new Set(flags)],
    };
  });
}

interface Segment {
  startIndex: number;
  endIndex: number;
  messages: TranscriptMessage[];
}

/**
 * Detect episode boundary indices in the message array.
 * Returns indices where a new episode starts.
 */
function detectBoundaries(messages: TranscriptMessage[]): number[] {
  const boundaries: number[] = [0]; // First message is always a boundary

  for (let i = 1; i < messages.length; i++) {
    const msg = messages[i];
    const prevMsg = messages[i - 1];

    // Only human messages can start new episodes
    if (msg.type !== "human") continue;

    const text = getMessageText(msg).toLowerCase();
    const prevText = getMessageText(prevMsg).toLowerCase();

    // Explicit transition phrases
    if (hasTransitionPhrase(text)) {
      boundaries.push(i);
      continue;
    }

    // Time gap (>2 min suggests context switch, >5 min is definitive)
    if (msg.timestamp && prevMsg.timestamp) {
      const gap =
        new Date(msg.timestamp).getTime() -
        new Date(prevMsg.timestamp).getTime();
      if (gap > 2 * 60 * 1000) {
        boundaries.push(i);
        continue;
      }
    }

    // Slash command invocation is always a new episode
    if (/^\/\w+/.test(text.trim()) || text.includes("<command-name>")) {
      boundaries.push(i);
      continue;
    }

    // Long assistant-only sequence followed by a human message
    // (indicates the AI was working autonomously and user is re-engaging)
    const assistantRunLength = countPrecedingAssistantMessages(messages, i);
    if (assistantRunLength >= 5) {
      boundaries.push(i);
      continue;
    }

    // Previous assistant message completed successfully and new human message
    // introduces a new topic
    if (prevMsg.type === "assistant" && looksLikeNewTask(text, prevText)) {
      boundaries.push(i);
      continue;
    }
  }

  return boundaries;
}

/**
 * Count consecutive assistant messages immediately preceding index i.
 */
function countPrecedingAssistantMessages(
  messages: TranscriptMessage[],
  i: number
): number {
  let count = 0;
  for (let j = i - 1; j >= 0; j--) {
    if (messages[j].type === "assistant") count++;
    else break;
  }
  return count;
}

/**
 * Split messages into segments at the given boundary indices.
 */
function splitAtBoundaries(
  messages: TranscriptMessage[],
  boundaries: number[]
): Segment[] {
  const segments: Segment[] = [];

  for (let i = 0; i < boundaries.length; i++) {
    const start = boundaries[i];
    const end = i < boundaries.length - 1 ? boundaries[i + 1] : messages.length;

    segments.push({
      startIndex: start,
      endIndex: end - 1,
      messages: messages.slice(start, end),
    });
  }

  return segments;
}

const TRANSITION_PHRASES = [
  "now let's",
  "next,",
  "next step",
  "moving on",
  "let's move to",
  "now I want",
  "now I need",
  "different topic",
  "new task",
  "switching to",
  "can you also",
  "one more thing",
  "another thing",
  "separately,",
  "unrelated,",
  "on a different note",
];

function hasTransitionPhrase(text: string): boolean {
  return TRANSITION_PHRASES.some((phrase) => text.includes(phrase));
}

/**
 * Heuristic: does this message look like a new task rather than a retry/follow-up?
 */
function looksLikeNewTask(text: string, _prevText: string): boolean {
  // Retry/follow-up indicators (should NOT be a new episode) — check first
  const retryPatterns = [
    /^(that|this|it)\s+(didn't|doesn't|isn't|won't|still)/i,
    /^(no|nope|wrong|incorrect|not what)/i,
    /^(try again|retry|redo)/i,
    /^(actually|wait|hmm)/i,
    /still (broken|failing|not working)/i,
    /same (error|issue|problem|bug)/i,
    /^(yes|yeah|yep|ok|okay|sure|go ahead|looks good|lgtm|perfect|great)/i,
  ];

  if (retryPatterns.some((p) => p.test(text))) return false;

  // New task indicators
  const newTaskPatterns = [
    /^(create|build|implement|add|write|set up|configure|install|deploy)/i,
    /^(how do I|how can I|what is|can you|please|I need|I want)/i,
    /^(refactor|rename|move|delete|remove|update|change|modify|fix)\s/i,
    /^(show me|tell me|explain|describe|list|find|search|look at)/i,
    /^(run|test|check|verify|validate|lint|format)/i,
    /^(let's|let me|we need|we should|time to|ready to)/i,
  ];

  if (newTaskPatterns.some((p) => p.test(text))) return true;

  // Long messages (> 150 chars) that start fresh are likely new tasks
  if (text.length > 150) return true;

  return false;
}

/**
 * Infer the task from the first human message(s) in an episode.
 */
function inferTask(humanMessages: TranscriptMessage[]): string {
  if (humanMessages.length === 0) return "Unknown task";
  let firstPrompt = getMessageText(humanMessages[0]);

  // Strip command XML tags that wrap slash commands
  const rawText = firstPrompt;
  firstPrompt = firstPrompt
    .replace(/<command-message>[\s\S]*?<\/command-message>\s*/g, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>\s*/g, "")
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>\s*/g, "")
    .replace(/<ide_selection[\s\S]*?<\/ide_selection>\s*/g, "")
    .trim();

  // If the prompt was purely a slash command, note it
  if (!firstPrompt || firstPrompt.length < 5) {
    const cmdMatch = rawText.match(/<command-name>\/?(\S+)<\/command-name>/);
    if (cmdMatch) return `Slash command: /${cmdMatch[1]}`;
    // Try first few human messages for context
    for (let i = 1; i < Math.min(humanMessages.length, 3); i++) {
      const text = cleanUserText(getMessageText(humanMessages[i]));
      if (text.length > 10) {
        firstPrompt = text;
        break;
      }
    }
  }

  if (!firstPrompt || firstPrompt.length < 5) return "Unknown task";

  // Strip common prefixes that aren't the actual task
  firstPrompt = firstPrompt
    .replace(/^User has answered your questions:\s*"?/i, "")
    .replace(/^The user doesn't want to proceed.*$/i, "User rejected tool use")
    .replace(/^\d+→/gm, "") // line number prefixes from file content
    .trim();

  // If it starts with file content (---\n or # heading), skip to actual text
  if (/^(---|#\s)/.test(firstPrompt)) {
    // Try subsequent human messages
    for (let i = 1; i < Math.min(humanMessages.length, 3); i++) {
      const text = cleanUserText(getMessageText(humanMessages[i]));
      if (text.length > 10 && !/^(---|#\s|\d+→)/.test(text)) {
        firstPrompt = text;
        break;
      }
    }
  }

  // Truncate to first meaningful sentence or 200 chars
  const firstSentence = firstPrompt.split(/[.!?\n]/)[0].trim();
  return firstSentence.length > 200
    ? firstSentence.slice(0, 200) + "..."
    : firstSentence || "Unknown task";
}

/**
 * Clean user text by stripping system/IDE wrapper tags.
 */
function cleanUserText(text: string): string {
  return text
    .replace(/<command-message>[\s\S]*?<\/command-message>\s*/g, "")
    .replace(/<command-name>[\s\S]*?<\/command-name>\s*/g, "")
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>\s*/g, "")
    .replace(/<ide_selection[\s\S]*?<\/ide_selection>\s*/g, "")
    .replace(/^User has answered your questions:\s*"?/i, "")
    .replace(/^\d+→/gm, "")
    .trim();
}

/**
 * Detect heuristic flags for an episode.
 */
function detectFlags(
  messages: TranscriptMessage[],
  retryCount: number
): HeuristicFlag[] {
  const flags: HeuristicFlag[] = [];
  const humanMessages = messages.filter((m) => m.type === "human");

  // Rapid retry: multiple retries
  if (retryCount >= 3) flags.push("rapid_retry");

  // Check each human message for patterns
  for (const msg of humanMessages) {
    const text = getMessageText(msg).toLowerCase();

    // Vague repair prompts
    if (isVagueRepair(text)) flags.push("vague_repair");

    // No file reference in a repair context
    if (retryCount > 0 && !hasFileReference(text)) flags.push("no_file_reference");

    // Frustration signals
    if (hasFrustrationSignal(text)) flags.push("frustration_signal");
  }

  // Broad task detection
  const firstText = humanMessages[0]
    ? getMessageText(humanMessages[0]).toLowerCase()
    : "";
  if (isBroadTask(firstText)) flags.push("broad_task");

  // No error output provided in retries
  if (retryCount > 0) {
    const retryMessages = humanMessages.slice(1);
    const anyHasError = retryMessages.some((m) => {
      const t = getMessageText(m);
      return hasErrorOutput(t);
    });
    if (!anyHasError) flags.push("no_error_output");
  }

  // Zero-info retry detection
  if (retryCount > 0) {
    const zeroInfoRetries = humanMessages.slice(1).filter((m) => {
      const t = getMessageText(m);
      return isZeroInfoRetry(t);
    });
    if (zeroInfoRetries.length > 0) flags.push("zero_info_retry");
  }

  // Deduplicate
  return [...new Set(flags)];
}

function isVagueRepair(text: string): boolean {
  const vaguePatterns = [
    /^(this|that|it)\s+(doesn't|does not|isn't|is not)\s+work/i,
    /^(doesn't|does not|still not)\s+work/i,
    /^(wrong|broken|failed|error|bug)$/i,
    /^(try|do it)\s+again/i,
    /^(nope|no|nah)$/i,
    /^fix (it|this|that)$/i,
  ];
  return vaguePatterns.some((p) => p.test(text.trim()));
}

function hasFileReference(text: string): boolean {
  // Check for file paths or common file extensions
  return /\.(ts|js|tsx|jsx|py|rb|go|rs|java|css|html|json|yaml|yml|md|sh|sql|toml)\b/i.test(
    text
  ) || /\/[a-zA-Z][\w-]*\//i.test(text);
}

function hasFrustrationSignal(text: string): boolean {
  const frustrationPatterns = [
    /(!{2,})/,
    /(\?{2,})/,
    /\b(ugh|argh|sigh|ffs|wtf|omg)\b/i,
    /\b(terrible|horrible|awful|useless|garbage|trash)\b/i,
    /\b(why (won't|can't|doesn't|isn't))\b/i,
    /\b(stop|quit|enough|done with)\b/i,
  ];
  return frustrationPatterns.some((p) => p.test(text));
}

function isBroadTask(text: string): boolean {
  const broadPatterns = [
    /\b(implement|build|create|set up)\s+(the\s+)?(entire|whole|full|complete)\b/i,
    /\b(implement|build|create)\s+(auth|authentication|authorization)\b/i,
    /\b(refactor|rewrite)\s+(the\s+)?(entire|whole|full)\b/i,
  ];
  // Also broad if very short directive on a large topic
  return broadPatterns.some((p) => p.test(text));
}

function hasErrorOutput(text: string): boolean {
  return (
    /error|exception|traceback|stack\s*trace|failed|fatal|panic/i.test(text) ||
    /at\s+\S+:\d+/i.test(text) || // stack trace line
    /Error:/.test(text) ||
    /```[\s\S]*error/i.test(text) // code block with error
  );
}

/**
 * Detect if a message is a skill/slash-command invocation.
 * These are tool usage episodes, not development workflow episodes.
 */
function isSkillInvocation(text: string): boolean {
  // Slash command at start of message
  if (/^\/\w+/.test(text.trim())) return true;
  // XML-wrapped command name tag
  if (text.includes("<command-name>")) return true;
  // Common skill invocation patterns
  if (/<command-message>/.test(text)) return true;
  return false;
}

function isZeroInfoRetry(text: string): boolean {
  const trimmed = text.trim();
  // Very short messages with no new information
  if (trimmed.length < 30 && !hasErrorOutput(trimmed) && !hasFileReference(trimmed)) {
    return true;
  }
  return isVagueRepair(trimmed);
}
