import {
  parseJsonl,
  parseTranscript,
  getMessageText,
  getToolCalls,
  hasToolError,
  parseHookEvents,
} from "../src/parser/index.js";

describe("parseJsonl", () => {
  it("parses valid JSONL lines", () => {
    const input = '{"a":1}\n{"b":2}\n{"c":3}';
    const result = parseJsonl<{ a?: number; b?: number; c?: number }>(input);
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ a: 1 });
  });

  it("skips malformed lines", () => {
    const input = '{"a":1}\nnot json\n{"b":2}';
    const result = parseJsonl(input);
    expect(result).toHaveLength(2);
  });

  it("handles empty input", () => {
    expect(parseJsonl("")).toHaveLength(0);
    expect(parseJsonl("\n\n")).toHaveLength(0);
  });
});

describe("parseTranscript", () => {
  it("parses human and assistant messages", () => {
    const input = [
      JSON.stringify({ role: "human", content: "Fix the bug" }),
      JSON.stringify({
        role: "assistant",
        content: [{ type: "text", text: "I'll fix it" }],
      }),
    ].join("\n");

    const messages = parseTranscript(input);
    expect(messages).toHaveLength(2);
    expect(messages[0].type).toBe("human");
    expect(messages[1].type).toBe("assistant");
  });

  it("normalizes user role to human", () => {
    const input = JSON.stringify({ role: "user", content: "Hello" });
    const messages = parseTranscript(input);
    expect(messages[0].type).toBe("human");
  });

  it("handles messages with nested message field", () => {
    const input = JSON.stringify({
      type: "assistant",
      message: { content: "nested content" },
    });
    const messages = parseTranscript(input);
    expect(messages).toHaveLength(1);
    expect(getMessageText(messages[0])).toBe("nested content");
  });
});

describe("getMessageText", () => {
  it("returns string content directly", () => {
    expect(getMessageText({ type: "human", content: "hello" })).toBe("hello");
  });

  it("extracts text from content blocks", () => {
    const msg = {
      type: "assistant" as const,
      content: [
        { type: "text" as const, text: "First part" },
        { type: "text" as const, text: "Second part" },
      ],
    };
    expect(getMessageText(msg)).toBe("First part\nSecond part");
  });

  it("formats tool use blocks", () => {
    const msg = {
      type: "assistant" as const,
      content: [{ type: "tool_use" as const, name: "Read", input: {} }],
    };
    expect(getMessageText(msg)).toBe("[Tool: Read]");
  });
});

describe("getToolCalls", () => {
  it("extracts tool names from content blocks", () => {
    const msg = {
      type: "assistant" as const,
      content: [
        { type: "tool_use" as const, name: "Read" },
        { type: "text" as const, text: "some text" },
        { type: "tool_use" as const, name: "Edit" },
      ],
    };
    expect(getToolCalls(msg)).toEqual(["Read", "Edit"]);
  });

  it("returns empty for string content", () => {
    expect(getToolCalls({ type: "human", content: "hello" })).toEqual([]);
  });
});

describe("hasToolError", () => {
  it("detects tool errors", () => {
    const msg = {
      type: "human" as const,
      content: [{ type: "tool_result" as const, is_error: true, content: "fail" }],
    };
    expect(hasToolError(msg)).toBe(true);
  });

  it("returns false when no errors", () => {
    const msg = {
      type: "human" as const,
      content: [
        { type: "tool_result" as const, is_error: false, content: "ok" },
      ],
    };
    expect(hasToolError(msg)).toBe(false);
  });
});

describe("parseHookEvents", () => {
  it("parses hook event JSONL", () => {
    const input = [
      JSON.stringify({
        type: "prompt_submit",
        session_id: "s1",
        timestamp: "2024-01-01T00:00:00Z",
        prompt_length: 10,
        prompt_preview: "hello",
        conversation_turn: 1,
      }),
      JSON.stringify({
        type: "tool_use",
        session_id: "s1",
        timestamp: "2024-01-01T00:00:01Z",
        tool_name: "Read",
        tool_input_length: 50,
        was_error: false,
      }),
    ].join("\n");

    const events = parseHookEvents(input);
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe("prompt_submit");
    expect(events[1].type).toBe("tool_use");
  });
});
