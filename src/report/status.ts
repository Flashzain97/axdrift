import type { DiffResult } from "../types.js";

export function noUsableComparison({ summary, findings }: DiffResult): boolean {
  return summary.targetsCompared === 0 ||
    findings.filter(f => f.ruleId === "INCOMPLETE_CAPTURE").length === summary.targetsCompared;
}

export function reportStatus(result: DiffResult, failOnReliable = false): string {
  const { summary } = result;
  if (!summary.targetsCompared) return "INCOMPLETE — No matching target IDs. Check both inputs and filters.";
  if (noUsableComparison(result)) return "INCOMPLETE / INCONCLUSIVE — No usable comparisons. Review the capture errors.";
  const partial = summary.targetsAdded.length > 0 || summary.targetsRemoved.length > 0;
  const uncertain = summary.inconclusiveCount > 0 || summary.incompleteTargetsCount > 0;
  if (summary.blockingCount > 0) {
    const gated = summary.profile !== "tiered" || failOnReliable;
    return (gated ? "FAIL" : "REVIEW") + " — Blocking findings" +
      (partial || uncertain ? " with incomplete coverage" : "");
  }
  if (uncertain) return "INCOMPLETE / INCONCLUSIVE — Manual Review Required";
  if (partial) return "REVIEW — Some targets have no matching ID";
  if (summary.warningCount) return "REVIEW — Warnings need attention";
  return "PASS — No regressions detected in the compared targets";
}
