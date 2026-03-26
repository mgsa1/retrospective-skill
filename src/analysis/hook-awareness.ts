import type {
  HookCoverage,
  HookCoverageInfo,
  ParsedConversation,
} from "../types/index.js";

/**
 * Determine hook coverage level across conversations.
 *
 * - "full": hooks were present from the first session (retrospective setup before project)
 * - "partial": hooks appeared partway through (setup during project)
 * - "absent": no hook data at all (setup after project)
 */
export function assessHookCoverage(
  conversations: ParsedConversation[]
): HookCoverageInfo {
  if (conversations.length === 0) {
    return {
      coverage: "absent",
      sessions_with_hooks: 0,
      sessions_without_hooks: 0,
      description: "No conversations to analyze.",
    };
  }

  // Sort by start time
  const sorted = [...conversations].sort((a, b) => {
    const ta = a.start_time ? new Date(a.start_time).getTime() : 0;
    const tb = b.start_time ? new Date(b.start_time).getTime() : 0;
    return ta - tb;
  });

  const withHooks = sorted.filter((c) => c.hook_events.length > 0);
  const withoutHooks = sorted.filter((c) => c.hook_events.length === 0);

  if (withHooks.length === 0) {
    return {
      coverage: "absent",
      sessions_with_hooks: 0,
      sessions_without_hooks: withoutHooks.length,
      first_session_timestamp: sorted[0]?.start_time,
      description:
        "No hook data available. Analysis relies on transcript parsing only. " +
        "Execution context (tool call timing, error rates, context compaction) cannot be assessed. " +
        "Set up hooks before starting a project for full coverage.",
    };
  }

  const firstSession = sorted[0];
  const firstHookedSession = withHooks[0];

  // Check if hooks were present from the very first session
  const firstSessionHasHooks = firstSession.hook_events.length > 0;

  let coverage: HookCoverage;
  let description: string;

  if (firstSessionHasHooks && withoutHooks.length === 0) {
    coverage = "full";
    description =
      "Hooks were active from the first session. All analysis dimensions are available.";
  } else if (withHooks.length > 0) {
    coverage = "partial";
    const pct = Math.round((withHooks.length / sorted.length) * 100);
    description =
      `Hooks cover ${withHooks.length}/${sorted.length} sessions (${pct}%). ` +
      `Sessions before ${firstHookedSession.start_time ?? "hook setup"} lack execution context. ` +
      "Execution context analysis is limited to sessions with hook data.";
  } else {
    coverage = "absent";
    description =
      "No hook data available. Analysis relies on transcript parsing only.";
  }

  return {
    coverage,
    sessions_with_hooks: withHooks.length,
    sessions_without_hooks: withoutHooks.length,
    first_hook_timestamp: firstHookedSession?.start_time,
    first_session_timestamp: firstSession?.start_time,
    description,
  };
}

/**
 * Get analysis capability notes based on hook coverage.
 * Used to annotate sections of the report with confidence caveats.
 */
export function getAnalysisCapabilities(coverage: HookCoverage): {
  can_assess_tool_timing: boolean;
  can_assess_context_pressure: boolean;
  can_assess_prompt_patterns: boolean;
  execution_context_confidence: "high" | "medium" | "low";
  caveat: string;
} {
  switch (coverage) {
    case "full":
      return {
        can_assess_tool_timing: true,
        can_assess_context_pressure: true,
        can_assess_prompt_patterns: true,
        execution_context_confidence: "high",
        caveat: "",
      };
    case "partial":
      return {
        can_assess_tool_timing: true,
        can_assess_context_pressure: true,
        can_assess_prompt_patterns: true,
        execution_context_confidence: "medium",
        caveat:
          "Some sessions lack hook data. Execution context metrics are based on partial data.",
      };
    case "absent":
      return {
        can_assess_tool_timing: false,
        can_assess_context_pressure: false,
        can_assess_prompt_patterns: false,
        execution_context_confidence: "low",
        caveat:
          "No hook data available. Execution context is inferred from transcripts only. " +
          "Tool timing, error rates, and context compaction data are unavailable.",
      };
  }
}
