import { analyzeInformationGain } from "../src/analysis/information-gain.js";
import type { Episode, TranscriptMessage } from "../src/types/index.js";

function makeEpisode(humanTexts: string[]): Episode {
  const messages: TranscriptMessage[] = [];
  for (const text of humanTexts) {
    messages.push({ type: "human", content: text });
    messages.push({ type: "assistant", content: "Response" });
  }
  return {
    id: "test-ep",
    conversation_id: "test-session",
    start_index: 0,
    end_index: messages.length - 1,
    messages,
    inferred_task: "Test task",
    retry_count: humanTexts.length - 1,
    has_errors: false,
    tool_calls: [],
    heuristic_flags: [],
  };
}

describe("analyzeInformationGain", () => {
  it("returns empty for single-prompt episodes", () => {
    const result = analyzeInformationGain(makeEpisode(["Do the thing"]));
    expect(result.sequence).toHaveLength(0);
    expect(result.zeroInfoCount).toBe(0);
  });

  it("detects new error output", () => {
    const result = analyzeInformationGain(
      makeEpisode([
        "Fix the bug",
        "Getting Error: Cannot read property 'x' of undefined at app.ts:42",
      ])
    );
    expect(result.sequence[0].gains).toContain("new_error_output");
  });

  it("detects file reference", () => {
    const result = analyzeInformationGain(
      makeEpisode(["Fix the bug", "The issue is in src/auth.ts"])
    );
    expect(result.sequence[0].gains).toContain("file_reference");
  });

  it("detects expected behavior", () => {
    const result = analyzeInformationGain(
      makeEpisode([
        "Fix the bug",
        "It should return a 200 status instead of 500",
      ])
    );
    expect(result.sequence[0].gains).toContain("expected_behavior");
  });

  it("detects hypothesis", () => {
    const result = analyzeInformationGain(
      makeEpisode([
        "Fix the bug",
        "I think the issue is because the middleware runs before auth",
      ])
    );
    expect(result.sequence[0].gains).toContain("hypothesis");
  });

  it("detects zero-info retries", () => {
    const result = analyzeInformationGain(
      makeEpisode(["Fix the bug", "no", "try again"])
    );
    expect(result.zeroInfoCount).toBe(2);
    expect(result.sequence[0].gains).toContain("zero_info");
    expect(result.sequence[1].gains).toContain("zero_info");
  });

  it("detects narrower scope", () => {
    const result = analyzeInformationGain(
      makeEpisode([
        "Fix the authentication",
        "Specifically the issue is in the JWT validation step",
      ])
    );
    expect(result.sequence[0].gains).toContain("narrower_scope");
  });
});
