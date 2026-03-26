import type {
  AggregatedResults,
  RetrospectiveReport,
  ReportSection,
} from "../types/index.js";
import {
  generateExecutiveSummary,
  generateMissingContextTemplates,
  generateRepairRewritePatterns,
  generateDocGaps,
  generateDecompositionMistakes,
  generateToolAntiPatterns,
  generateMethodology,
  generateGitCorrelation,
} from "./sections.js";

/**
 * Generate the full retrospective report from aggregated results.
 */
export function generateReport(
  results: AggregatedResults,
  mode: "full" | "session" | "last"
): RetrospectiveReport {
  const sections: ReportSection[] = [
    generateExecutiveSummary(results),
    generateMethodology(results),
    generateMissingContextTemplates(results),
    generateRepairRewritePatterns(results),
    generateDocGaps(results),
    generateDecompositionMistakes(results),
    generateToolAntiPatterns(results),
    generateGitCorrelation(results),
  ];

  return {
    generated_at: new Date().toISOString(),
    mode,
    sections,
  };
}

/**
 * Render a RetrospectiveReport to markdown string.
 */
export function renderReport(report: RetrospectiveReport): string {
  const lines: string[] = [];

  lines.push("# Retrospective Analysis Report");
  lines.push("");
  lines.push(
    `*Generated: ${new Date(report.generated_at).toLocaleDateString()} | Mode: ${report.mode}*`
  );
  lines.push("");

  for (const section of report.sections) {
    lines.push(`## ${section.title}`);
    lines.push("");
    lines.push(section.content);
    lines.push("");
  }

  return lines.join("\n");
}
