import { segmentEpisodes } from "../src/segmenter/index.js";
import type { ParsedConversation, TranscriptMessage } from "../src/types/index.js";

function makeConversation(
  messages: TranscriptMessage[]
): ParsedConversation {
  return {
    session_id: "test-session",
    transcript_path: "/test/path",
    messages,
    hook_events: [],
  };
}

function human(content: string): TranscriptMessage {
  return { type: "human", content };
}

function assistant(content: string): TranscriptMessage {
  return { type: "assistant", content };
}

describe("segmentEpisodes", () => {
  it("creates a single episode for a simple conversation", () => {
    const conv = makeConversation([
      human("Fix the bug in auth.ts"),
      assistant("I'll fix it"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes).toHaveLength(1);
    expect(episodes[0].retry_count).toBe(0);
  });

  it("detects retries within an episode", () => {
    const conv = makeConversation([
      human("Fix the bug"),
      assistant("Done"),
      human("That doesn't work"),
      assistant("Let me try again"),
      human("Still broken"),
      assistant("Fixed now"),
    ]);
    const episodes = segmentEpisodes(conv);
    // Should be one episode with retries
    expect(episodes).toHaveLength(1);
    expect(episodes[0].retry_count).toBe(2);
  });

  it("splits on transition phrases", () => {
    const conv = makeConversation([
      human("Fix the bug"),
      assistant("Done"),
      human("Now let's add a new feature"),
      assistant("Sure"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes).toHaveLength(2);
  });

  it("detects vague_repair flag", () => {
    const conv = makeConversation([
      human("Fix the auth"),
      assistant("Done"),
      human("this doesn't work"),
      assistant("Let me try again"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes[0].heuristic_flags).toContain("vague_repair");
  });

  it("detects frustration signals", () => {
    const conv = makeConversation([
      human("Fix the bug"),
      assistant("Done"),
      human("Why won't this work!! Ugh"),
      assistant("Sorry"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes[0].heuristic_flags).toContain("frustration_signal");
  });

  it("detects broad_task flag", () => {
    const conv = makeConversation([
      human("Implement the entire authentication system"),
      assistant("I'll start"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes[0].heuristic_flags).toContain("broad_task");
  });

  it("handles empty conversation", () => {
    const conv = makeConversation([]);
    const episodes = segmentEpisodes(conv);
    expect(episodes).toHaveLength(0);
  });

  it("detects zero_info_retry flag", () => {
    const conv = makeConversation([
      human("Fix the bug"),
      assistant("Done"),
      human("no"),
      assistant("OK trying again"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes[0].heuristic_flags).toContain("zero_info_retry");
  });

  it("infers task from first human message", () => {
    const conv = makeConversation([
      human("Add dark mode toggle to settings page"),
      assistant("I'll add that"),
    ]);
    const episodes = segmentEpisodes(conv);
    expect(episodes[0].inferred_task).toBe(
      "Add dark mode toggle to settings page"
    );
  });
});
