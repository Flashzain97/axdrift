export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedAXNode {
  id: string;
  role: string;
  name: string;
  nameSource?: string;
  landmarkPath: string[];
  structuralPath: string;
  containerKey: string;
  testId?: string;
  stableId?: string;
  headingLevel?: number;
  liveRegion?: string;
  describedByText?: string;
  labelledByPresent?: boolean;
  disabled?: boolean;
  nativeDisabled?: boolean;
  ariaDisabled?: boolean;
  modal?: boolean;
  bounds?: Rect;
  domSelectorHint: string;
  tabIndex?: number;
  isInteractive: boolean;
  isTextInput: boolean;
  isFocusable: boolean;
  inCompositeWidget?: string;
}

export type FocusClassification =
  | "strong"
  | "weak"
  | "caret_only"
  | "none"
  | "inconclusive"
  | "unmeasured";

export interface FocusIndicatorMetrics {
  styleChanged: boolean;
  changedProperties: string[];
  cropWidth: number;
  cropHeight: number;
  totalPixels: number;
  changedPixels: number;
  perimeterChangedPixels: number;
  interiorChangedPixels: number;
  ambientChangedPixels?: number;
  maxContrastRatio: number;
  p75ContrastRatio: number;
  p90ContrastRatio: number;
  classification: FocusClassification;
  focusedPngBase64?: string;
  unfocusedPngBase64?: string;
}

export type OcclusionKind = "none" | "partial" | "full";
export type BackdropDismissalContext = "confirmed_sr_sentinel" | "uncertain_overlay_control";

export interface FocusStop {
  step: number;
  signature: string;
  role: string;
  name: string;
  tagName: string;
  testId?: string;
  stableId?: string;
  domSelectorHint: string;
  landmarkPath: string[];
  bounds?: Rect;
  isTextInput: boolean;
  inModal: boolean;
  outsideActiveModal?: boolean;
  inCompositeWidget?: string;
  focusMetrics: FocusIndicatorMetrics;
  occlusion: OcclusionKind;
  /** Hit-testing found coverage, but opacity or compositing is uncertain. */
  occlusionUncertain?: boolean;
  occludingSelector?: string;
  backdropDismissalContext?: BackdropDismissalContext;
}

export type CycleKind =
  | "none"
  | "normal_wrap"
  | "modal_containment"
  | "composite_widget"
  | "unintentional_trap"
  | "ambiguous";

export interface TrapDetails {
  cycleSignatures: string[];
  cycleStartStep: number;
  cycleLength: number;
  totalTabbableCount: number;
  escapedViaShiftTab: boolean;
  escapedViaEscape: boolean;
  reason: string;
}

export interface OpenDialogCheck {
  selectorHint: string;
  name: string;
  isModal: boolean;
  hasCloseButton: boolean;
  tabContained: boolean;
  escapeDismissedOrExited: boolean;
}

export interface ClickableElement {
  signature: string;
  tagName: string;
  role: string;
  name: string;
  testId?: string;
  stableId?: string;
  domSelectorHint: string;
  landmarkPath: string[];
  bounds?: Rect;
  reason: "native" | "aria_role" | "tabindex" | "onclick" | "cursor_pointer";
  inCompositeWidget?: string;
  outsideActiveModal?: boolean;
}

export interface ArrowNavigationCheck {
  role: "tablist" | "menu" | "listbox" | "radiogroup";
  widget: string;
  key: "ArrowRight" | "ArrowDown";
  itemCount: number;
  /** Zero-based member position. -1 denotes the group, null an unresolved focus. */
  from: number | null;
  to: number | null;
}

export interface KeyboardCapture {
  /** Absent from captures produced before arrow probing was introduced. */
  arrows?: ArrowNavigationCheck[];
  stops: FocusStop[];
  totalTabbableCount: number;
  maxTabSteps: number;
  traversalTruncated: boolean;
  unvisitedTabbableCount: number;
  cycleDetected: boolean;
  cycleKind: CycleKind;
  trapDetails?: TrapDetails;
  openDialogs: OpenDialogCheck[];
  unreachableClickables: ClickableElement[];
}

export interface AxeViolationFingerprint {
  ruleId: string;
  impact: string;
  description: string;
  targetSignature: string;
  /** Role, accessible name and stable scope. Raw selector remains available for legacy captures. */
  semanticTarget?: string;
  htmlSnippet: string;
}

export type CaptureCompleteness = "complete" | "incomplete";

export type TargetRenderStatus =
  | "rendered"
  | "rendered_no_semantic_ax"
  | "render_failed"
  | "incomplete";

export interface TargetRenderState {
  status: TargetRenderStatus;
  httpStatus?: number;
  rootPopulated: boolean;
  rawAxNodeCount: number;
  visibleTextLength: number;
  domElementCount: number;
}

export type DetectorTier = "reliable" | "advisory" | "experimental";
export type DiffProfile = "strict" | "tiered";

export interface TargetCapture {
  id: string;
  /** Repository-relative Storybook import path, when available. */
  sourcePath?: string;
  title?: string;
  url: string;
  durationMs: number;
  completeness: CaptureCompleteness;
  incompleteReasons: string[];
  renderState?: TargetRenderState;
  axNodes: NormalizedAXNode[];
  keyboard: KeyboardCapture;
  clickables: ClickableElement[];
  axeViolations?: AxeViolationFingerprint[];
  blockedRequests?: string[];
  pageErrors?: string[];
  errors: string[];
}

export interface StaticAssetCacheSummary {
  enabled: boolean;
  hits: number;
  revalidatedHits: number;
  misses: number;
  stores: number;
  bypasses: number;
  evictions: number;
  bytesSaved: number;
}

export interface CaptureArtifact {
  schemaVersion: "0.2";
  capturedAt: string;
  sourceType: "storybook" | "urls";
  cacheStats?: StaticAssetCacheSummary;
  targets: TargetCapture[];
}

export type FindingSeverity = "blocking" | "warning" | "inconclusive" | "info";

export type RuleId =
  | "NEW_UNNAMED_INTERACTIVE"
  | "NEW_UNREACHABLE_CLICKABLE"
  | "NEW_KEYBOARD_TRAP"
  | "AMBIGUOUS_FOCUS_CYCLE"
  | "OPEN_DIALOG_ESCAPE_BROKEN"
  | "ARROW_NAVIGATION_LOST"
  | "INCONCLUSIVE_ARROW_CHECK"
  | "FOCUS_INDICATOR_LOST"
  | "LOW_CONTRAST_FOCUS_INDICATOR"
  | "CARET_ONLY_FOCUS_INDICATOR"
  | "INCONCLUSIVE_FOCUS_CHECK"
  | "NEW_FOCUS_OBSCURED"
  | "NEW_FOCUS_PARTIAL_OBSCURED"
  | "LANDMARK_OR_HEADING_REGRESSION"
  | "LANDMARK_LABEL_CHANGED"
  | "DISABLED_FOCUSABILITY_CHANGED"
  | "NEW_AXE_VIOLATION"
  | "ROLE_DOWNGRADE"
  | "LABEL_OR_DESCRIPTION_LOST"
  | "DEGRADED_ACCESSIBLE_NAME"
  | "COPY_CHANGED"
  | "REMOVED_COMPONENT_SECTION"
  | "INCOMPLETE_CAPTURE"
  | "INCOMPLETE_TRAVERSAL"
  | "AMBIGUOUS_ALIGNMENT"
  | "TARGET_CAPTURE_ERROR";

export interface DiffFinding {
  ruleId: RuleId;
  severity: FindingSeverity;
  rawSeverity?: FindingSeverity;
  tier?: DetectorTier;
  targetId: string;
  summary: string;
  details: string;
  baseSnippet?: string;
  headSnippet?: string;
  focusCrops?: {
    baseFocused?: string;
    baseUnfocused?: string;
    headFocused?: string;
    headUnfocused?: string;
  };
}

export interface DiffSummary {
  profile?: DiffProfile;
  targetsCompared: number;
  targetsAdded: string[];
  targetsRemoved: string[];
  blockingCount: number;
  warningCount: number;
  inconclusiveCount: number;
  infoCount: number;
  incompleteTargetsCount: number;
  tierCounts?: {
    reliable: number;
    advisory: number;
    experimental: number;
  };
}

export interface DiffResult {
  schemaVersion: "0.2";
  comparedAt: string;
  summary: DiffSummary;
  findings: DiffFinding[];
}
