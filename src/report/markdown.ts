import type { DiffResult } from "../types.js";
import { noUsableComparison, reportStatus } from "./status.js";

const SEVERITY_BADGE: Record<string, string> = {
  blocking: "BLOCKING",
  warning: "WARNING",
  inconclusive: "INCONCLUSIVE",
  info: "INFO",
};

function escapeMarkdownText(value: string): string {
  return value
    .replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;")
    .replace(/`/g, "&#96;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;");
}

function escapeInlineCode(value: string): string {
  return `<code>${escapeMarkdownText(value)}</code>`;
}

export interface ReportRenderOptions {
  failOnReliable?: boolean;
}

export function renderMarkdownReport(
  result: DiffResult,
  options: ReportRenderOptions = {},
): string {
  const { summary, findings } = result;
  const status = reportStatus(result, options.failOnReliable);

  const lines: string[] = [];
  const profileLabel = summary.profile ?? "strict";
  const gateModeLabel =
    noUsableComparison(result) ? "evaluation error (exit 2)" : profileLabel === "strict"
      ? "strict (fail on blocking)"
      : options.failOnReliable
        ? "CI gate (--fail-on-reliable: fail on reliable blockers)"
        : "advisory-first (exits 0 on findings)";

  lines.push(`## axdrift Accessibility Regression Report — ${status}`);
  lines.push("");
  lines.push(
    `- **Profile:** \`${escapeMarkdownText(profileLabel)}\` | **Gate mode:** ${escapeMarkdownText(gateModeLabel)} | **Targets compared:** ${summary.targetsCompared} | **Blocking:** ${summary.blockingCount} | **Warnings:** ${summary.warningCount} | **Inconclusive:** ${summary.inconclusiveCount} | **Incomplete targets:** ${summary.incompleteTargetsCount} | **Info:** ${summary.infoCount}`,
  );
  if (summary.tierCounts) {
    lines.push(
      `- **Detector tiers:** reliable=${summary.tierCounts.reliable}, advisory=${summary.tierCounts.advisory}, experimental=${summary.tierCounts.experimental}`,
    );
  }
  if (summary.targetsAdded.length > 0) {
    lines.push(`- **Added targets (no base pair):** ${summary.targetsAdded.map(escapeMarkdownText).join(", ")}`);
  }
  if (summary.targetsRemoved.length > 0) {
    lines.push(`- **Removed targets:** ${summary.targetsRemoved.map(escapeMarkdownText).join(", ")}`);
  }
  lines.push("");

  if (findings.length === 0) {
    if (noUsableComparison(result) || summary.incompleteTargetsCount > 0) {
      lines.push("Evaluation incomplete or inconclusive — manual accessibility review required.");
    } else {
      lines.push("No findings for matching targets.");
    }
  } else {
    lines.push("| Severity | Target | Rule | Summary |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const f of findings) {
      const safeRule = escapeMarkdownText(f.ruleId);
      const tierNote = f.tier ? `[${escapeMarkdownText(f.tier)}] ` : "";
      const rawNote =
        f.rawSeverity && f.rawSeverity !== f.severity
          ? ` (raw: ${escapeMarkdownText(f.rawSeverity)})`
          : "";
      const safeSummary = `${tierNote}${escapeMarkdownText(f.summary)}${rawNote}`;
      const badge = escapeMarkdownText(SEVERITY_BADGE[f.severity] ?? f.severity);
      lines.push(`| ${badge} | ${escapeInlineCode(f.targetId)} | \`${safeRule}\` | ${safeSummary} |`);
    }
  }

  lines.push("");
  lines.push(
    "> Visual focus checks use pixel-contrast regression heuristics. Unchanged defects may remain. Review with a keyboard and assistive technology before drawing conclusions about WCAG conformance.",
  );
  return lines.join("\n");
}
