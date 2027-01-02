export { runCapture, validateTargetUrl, buildAllowedHosts } from "./capture/index.js";
export { diffCaptures, diffTarget } from "./diff/index.js";
export { alignAXNodes } from "./diff/align.js";
export { applyDiffProfile, classifyDetectorTier } from "./diff/tiers.js";
export { renderMarkdownReport } from "./report/markdown.js";
export { renderHtmlReport } from "./report/html.js";
export { renderSarifReport, type SarifOptions, type SarifSource } from "./report/sarif.js";
export { startStaticServer, discoverStorybookTargets } from "./server.js";
export type {
  ArrowNavigationCheck,
  AxeViolationFingerprint,
  BackdropDismissalContext,
  CaptureArtifact,
  CaptureCompleteness,
  ClickableElement,
  CycleKind,
  DetectorTier,
  DiffFinding,
  DiffProfile,
  DiffResult,
  DiffSummary,
  FindingSeverity,
  FocusClassification,
  FocusIndicatorMetrics,
  FocusStop,
  KeyboardCapture,
  NormalizedAXNode,
  OcclusionKind,
  OpenDialogCheck,
  Rect,
  RuleId,
  StaticAssetCacheSummary,
  TargetCapture,
  TargetRenderState,
  TargetRenderStatus,
  TrapDetails,
} from "./types.js";
