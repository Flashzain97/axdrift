import type { DetectorTier, DiffFinding, DiffProfile } from "../types.js";

/**
 * Classifies each emitted finding into an operational reliability tier grounded in
 * Phase 2.2 benchmark precision and real-world fragility analysis:
 * - `reliable`: high-confidence semantic/structural/trap/full-occlusion blockers + opt-in axe
 * - `advisory`: valuable accessibility signals sensitive to CSS transitions, animations,
 *   pointer heuristics, or incomplete captures
 * - `experimental`: pointer/keyboard reachability heuristics, focus pixel caret/contrast corner cases, and ambiguity telemetry still under calibration
 */
export function classifyDetectorTier(
  f: Pick<DiffFinding, "ruleId" | "severity" | "summary">,
): DetectorTier {
  switch (f.ruleId) {
    case "LABEL_OR_DESCRIPTION_LOST":
    case "NEW_UNNAMED_INTERACTIVE":
    case "ROLE_DOWNGRADE":
    case "NEW_KEYBOARD_TRAP":
    case "NEW_AXE_VIOLATION":
      return "reliable";
    case "NEW_FOCUS_OBSCURED":
    case "OPEN_DIALOG_ESCAPE_BROKEN":
      return f.severity === "blocking" ? "reliable" : "advisory";
    case "LANDMARK_OR_HEADING_REGRESSION":
      return /<main>/i.test(f.summary) ? "reliable" : "advisory";
    case "LANDMARK_LABEL_CHANGED":
    case "DISABLED_FOCUSABILITY_CHANGED":
    case "ARROW_NAVIGATION_LOST":
    case "FOCUS_INDICATOR_LOST":
    case "LOW_CONTRAST_FOCUS_INDICATOR":
    case "NEW_FOCUS_PARTIAL_OBSCURED":
    case "DEGRADED_ACCESSIBLE_NAME":
    case "COPY_CHANGED":
    case "REMOVED_COMPONENT_SECTION":
    case "INCOMPLETE_CAPTURE":
    case "INCOMPLETE_TRAVERSAL":
      return "advisory";
    case "NEW_UNREACHABLE_CLICKABLE":
    case "CARET_ONLY_FOCUS_INDICATOR":
    case "INCONCLUSIVE_FOCUS_CHECK":
    case "INCONCLUSIVE_ARROW_CHECK":
    case "AMBIGUOUS_FOCUS_CYCLE":
    case "AMBIGUOUS_ALIGNMENT":
    case "TARGET_CAPTURE_ERROR":
      return "experimental";
  }
}

/**
 * Attaches `tier` and `rawSeverity` metadata to every finding. Under `"strict"`,
 * raw blocking severities remain intact; under `"tiered"`, non-reliable detectors
 * are reclassified from `blocking` to `warning` while preserving `inconclusive`
 * status so incomplete or ambiguous checks never silently pass.
 */
export function applyDiffProfile(
  findings: DiffFinding[],
  profile: DiffProfile = "strict",
): DiffFinding[] {
  return findings.map((f) => {
    const rawSeverity = f.rawSeverity ?? f.severity;
    const tier = classifyDetectorTier({
      ruleId: f.ruleId,
      severity: rawSeverity,
      summary: f.summary,
    });
    const severity =
      profile === "tiered" && rawSeverity === "blocking" && tier !== "reliable"
        ? "warning"
        : rawSeverity;
    return {
      ...f,
      rawSeverity,
      tier,
      severity,
    };
  });
}
