import type {
  Episode,
  InformationGainEntry,
  InformationGainType,
} from "../types/index.js";
import { getMessageText } from "../parser/index.js";

interface InformationGainResult {
  sequence: InformationGainEntry[];
  zeroInfoCount: number;
}

/**
 * Analyze information gain across retries in an episode.
 * For each retry (human messages after the first), determine what
 * new information was introduced.
 */
export function analyzeInformationGain(episode: Episode): InformationGainResult {
  const humanMessages = episode.messages.filter((m) => m.type === "human");

  if (humanMessages.length <= 1) {
    return { sequence: [], zeroInfoCount: 0 };
  }

  const sequence: InformationGainEntry[] = [];
  let zeroInfoCount = 0;

  // Skip the first human message (initial prompt, not a retry)
  for (let i = 1; i < humanMessages.length; i++) {
    const text = getMessageText(humanMessages[i]);
    const gains = classifyGains(text);

    if (gains.length === 0) {
      gains.push("zero_info");
      zeroInfoCount++;
    }

    sequence.push({
      retry_index: i,
      gains,
      prompt_preview: text.slice(0, 100),
    });
  }

  return { sequence, zeroInfoCount };
}

/**
 * Classify what types of new information a retry prompt provides.
 */
function classifyGains(text: string): InformationGainType[] {
  const gains: InformationGainType[] = [];
  const lower = text.toLowerCase();

  // New error output
  if (hasNewErrorOutput(text)) {
    gains.push("new_error_output");
  }

  // Narrower scope
  if (hasNarrowerScope(lower)) {
    gains.push("narrower_scope");
  }

  // File reference
  if (hasFileReference(text)) {
    gains.push("file_reference");
  }

  // Expected behavior
  if (hasExpectedBehavior(lower)) {
    gains.push("expected_behavior");
  }

  // Hypothesis
  if (hasHypothesis(lower)) {
    gains.push("hypothesis");
  }

  return gains;
}

function hasNewErrorOutput(text: string): boolean {
  return (
    /error|exception|traceback|stack\s*trace|failed|fatal|panic/i.test(text) ||
    /at\s+\S+:\d+/i.test(text) ||
    /Error:/.test(text) ||
    /```[\s\S]*?(error|exception|failed)/i.test(text) ||
    /exit\s+code\s+\d/i.test(text) ||
    /ENOENT|EACCES|EPERM|ETIMEDOUT/i.test(text)
  );
}

function hasNarrowerScope(text: string): boolean {
  return (
    /\b(specifically|only|just|particular|exact|narrow|focus on|isolat)/i.test(text) ||
    /\b(the issue is|the problem is|the bug is|it's the|it's in)\b/i.test(text) ||
    /\b(not the .+, (but|it's) the)\b/i.test(text)
  );
}

function hasFileReference(text: string): boolean {
  return (
    /\.(ts|js|tsx|jsx|py|rb|go|rs|java|css|html|json|yaml|yml|md|sh|sql|toml)\b/i.test(text) ||
    /\/[a-zA-Z][\w-]*\//i.test(text) ||
    /line\s+\d+/i.test(text) ||
    /:\d+:\d+/i.test(text)
  );
}

function hasExpectedBehavior(text: string): boolean {
  return (
    /\b(should|expect|expected|supposed to|want it to|need it to)\b/i.test(text) ||
    /\b(instead of|rather than|but I get|but it)\b/i.test(text) ||
    /\b(correct behavior|right behavior|what I want)\b/i.test(text)
  );
}

function hasHypothesis(text: string): boolean {
  return (
    /\b(I think|maybe|perhaps|could be|might be|possibly|suspect)\b/i.test(text) ||
    /\b(looks like|seems like|appears to be|theory|hypothesis)\b/i.test(text) ||
    /\b(because|due to|caused by|related to)\b/i.test(text) ||
    /\?$/.test(text.trim()) // ends with a question
  );
}
