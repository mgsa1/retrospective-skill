import { readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, basename } from "node:path";
import type {
  HookEvent,
  ParsedConversation,
  ProjectContext,
  TranscriptMessage,
  TranscriptContentBlock,
} from "../types/index.js";

const execFileAsync = promisify(execFile);

/**
 * Parse a JSONL file into an array of parsed JSON objects.
 * Skips malformed lines silently.
 */
export function parseJsonl<T>(content: string): T[] {
  return content
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as T;
      } catch {
        return null;
      }
    })
    .filter((item): item is T => item !== null);
}

/**
 * Parse a Claude Code transcript JSONL file into TranscriptMessages.
 * Claude Code transcripts have one JSON object per line, each representing
 * a message in the conversation.
 */
export function parseTranscript(content: string): TranscriptMessage[] {
  const lines = parseJsonl<Record<string, unknown>>(content);
  const messages: TranscriptMessage[] = [];

  for (const line of lines) {
    const msg = normalizeMessage(line);
    if (msg) messages.push(msg);
  }

  return messages;
}

/**
 * Normalize a raw transcript line into a TranscriptMessage.
 */
function normalizeMessage(
  raw: Record<string, unknown>
): TranscriptMessage | null {
  const role = raw.role as string | undefined;
  const type = raw.type as string | undefined;

  // Determine message type
  let msgType: "human" | "assistant" | "system";
  // Claude Code transcripts use type="user" at top level, role="user" inside message
  if (role === "human" || role === "user" || type === "human" || type === "user") {
    msgType = "human";
  } else if (role === "assistant" || type === "assistant") {
    msgType = "assistant";
  } else if (role === "system" || type === "system") {
    msgType = "system";
  } else {
    return null;
  }

  // Normalize content
  let content: string | TranscriptContentBlock[];
  if (typeof raw.content === "string") {
    content = raw.content;
  } else if (Array.isArray(raw.content)) {
    content = raw.content as TranscriptContentBlock[];
  } else if (raw.message && typeof raw.message === "object") {
    const msg = raw.message as Record<string, unknown>;
    if (typeof msg.content === "string") {
      content = msg.content;
    } else if (Array.isArray(msg.content)) {
      content = msg.content as TranscriptContentBlock[];
    } else {
      content = JSON.stringify(raw);
    }
  } else {
    content = JSON.stringify(raw);
  }

  return {
    type: msgType,
    content,
    timestamp: (raw.timestamp as string) || undefined,
    uuid: (raw.uuid as string) || undefined,
    cwd: (raw.cwd as string) || undefined,
    gitBranch: (raw.gitBranch as string) || undefined,
    isSidechain: (raw.isSidechain as boolean) || undefined,
  };
}

/**
 * Extract plain text from a message's content.
 */
export function getMessageText(msg: TranscriptMessage): string {
  if (typeof msg.content === "string") return msg.content;

  return msg.content
    .map((block) => {
      if (block.type === "text" && block.text) return block.text;
      if (block.type === "tool_use" && block.name)
        return `[Tool: ${block.name}]`;
      if (block.type === "tool_result") {
        if (typeof block.content === "string") return block.content;
        return "[tool result]";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Extract tool calls from an assistant message.
 */
export function getToolCalls(msg: TranscriptMessage): string[] {
  if (typeof msg.content === "string") return [];
  return msg.content
    .filter((block) => block.type === "tool_use" && block.name)
    .map((block) => block.name!);
}

/**
 * Check if a tool result was an error.
 */
export function hasToolError(msg: TranscriptMessage): boolean {
  if (typeof msg.content === "string") return false;
  return msg.content.some(
    (block) => block.type === "tool_result" && block.is_error === true
  );
}

/**
 * Parse hook event JSONL files from the retrospective directory.
 */
export function parseHookEvents(content: string): HookEvent[] {
  return parseJsonl<HookEvent>(content);
}

/**
 * Discover and load all conversations from a project's Claude directory.
 */
export async function discoverConversations(
  projectDir: string
): Promise<ParsedConversation[]> {
  const conversations: ParsedConversation[] = [];

  // Look for transcript files in the project directory
  // Claude Code stores transcripts in ~/.claude/projects/{slug}/
  const files = await safeReaddir(projectDir);

  for (const file of files) {
    if (!file.endsWith(".jsonl")) continue;
    if (file === "retrospective") continue;

    const filePath = join(projectDir, file);
    const content = await safeReadFile(filePath);
    if (!content) continue;

    const sessionId = basename(file, ".jsonl");
    const messages = parseTranscript(content);
    if (messages.length === 0) continue;

    // Try to load corresponding hook events
    const hookFile = join(projectDir, "retrospective", `${sessionId}.jsonl`);
    const hookContent = await safeReadFile(hookFile);
    const hookEvents = hookContent ? parseHookEvents(hookContent) : [];

    conversations.push({
      session_id: sessionId,
      transcript_path: filePath,
      messages,
      hook_events: hookEvents,
      start_time: messages[0]?.timestamp,
      end_time: messages[messages.length - 1]?.timestamp,
    });
  }

  return conversations;
}

/**
 * Load a single conversation by session ID or transcript path.
 */
export async function loadConversation(
  projectDir: string,
  sessionIdOrPath: string
): Promise<ParsedConversation | null> {
  let filePath: string;
  let sessionId: string;

  if (sessionIdOrPath.includes("/")) {
    filePath = sessionIdOrPath;
    sessionId = basename(sessionIdOrPath, ".jsonl");
  } else {
    sessionId = sessionIdOrPath;
    filePath = join(projectDir, `${sessionId}.jsonl`);
  }

  const content = await safeReadFile(filePath);
  if (!content) return null;

  const messages = parseTranscript(content);
  if (messages.length === 0) return null;

  const hookFile = join(projectDir, "retrospective", `${sessionId}.jsonl`);
  const hookContent = await safeReadFile(hookFile);
  const hookEvents = hookContent ? parseHookEvents(hookContent) : [];

  return {
    session_id: sessionId,
    transcript_path: filePath,
    messages,
    hook_events: hookEvents,
    start_time: messages[0]?.timestamp,
    end_time: messages[messages.length - 1]?.timestamp,
  };
}

async function safeReadFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Load project context from the target project directory.
 * This gives the evaluator access to CLAUDE.md, file tree, and git history.
 */
export async function loadProjectContext(
  targetDir: string
): Promise<ProjectContext> {
  const context: ProjectContext = {};

  // Load CLAUDE.md
  const claudeMd = await safeReadFile(join(targetDir, "CLAUDE.md"));
  if (claudeMd) {
    // Truncate if very large
    context.claude_md = claudeMd.length > 5000 ? claudeMd.slice(0, 5000) + "\n[... truncated]" : claudeMd;
  }

  // Get file tree (top 2 levels, ignore common noise)
  try {
    const { stdout } = await execFileAsync("find", [
      targetDir, "-maxdepth", "3", "-type", "f",
      "-not", "-path", "*/node_modules/*",
      "-not", "-path", "*/.git/*",
      "-not", "-path", "*/dist/*",
      "-not", "-path", "*/.next/*",
    ], { timeout: 5000 });
    const files = stdout.split("\n").filter(Boolean);
    // Summarize: show directory structure, cap at 100 entries
    const relative = files
      .map((f) => f.replace(targetDir + "/", ""))
      .slice(0, 100);
    context.file_tree = relative.join("\n");
    if (files.length > 100) {
      context.file_tree += `\n... and ${files.length - 100} more files`;
    }
  } catch {
    // find not available or timed out
  }

  // Get recent git log
  try {
    const { stdout } = await execFileAsync("git", [
      "-C", targetDir, "log", "--oneline", "-20",
    ], { timeout: 5000 });
    context.recent_git_log = stdout.trim();
  } catch {
    // not a git repo or git not available
  }

  return context;
}
