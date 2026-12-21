import test from "node:test";
import assert from "node:assert/strict";
import { diffCaptures, diffTarget } from "../diff/index.js";
import { renderMarkdownReport } from "../report/markdown.js";
import type {
  CaptureArtifact,
  FocusIndicatorMetrics,
  FocusStop,
  NormalizedAXNode,
  TargetCapture,
} from "../types.js";

function strongFocus(): FocusIndicatorMetrics {
  return {
    styleChanged: true,
    changedProperties: ["outlineColor"],
    cropWidth: 80,
    cropHeight: 40,
    totalPixels: 3200,
    changedPixels: 180,
    perimeterChangedPixels: 180,
    interiorChangedPixels: 0,
    maxContrastRatio: 8.5,
    p75ContrastRatio: 7.2,
    p90ContrastRatio: 7.2,
    classification: "strong",
  };
}

function makeStop(partial: Partial<FocusStop> = {}): FocusStop {
  return {
    step: 0,
    signature: "button#save",
    role: "button",
    name: "Save",
    tagName: "button",
    stableId: "save",
    domSelectorHint: "button#save",
    landmarkPath: ["main"],
    bounds: { x: 20, y: 20, width: 80, height: 32 },
    isTextInput: false,
    inModal: false,
    focusMetrics: strongFocus(),
    occlusion: "none",
    ...partial,
  };
}

function makeTarget(partial: Partial<TargetCapture> = {}): TargetCapture {
  const defaultMain: NormalizedAXNode = {
    id: "m0",
    role: "main",
    name: "",
    landmarkPath: [],
    structuralPath: "main[0]",
    containerKey: "main",
    domSelectorHint: "main",
    isInteractive: false,
    isTextInput: false,
    isFocusable: false,
  };
  const defaultBtn: NormalizedAXNode = {
    id: "b0",
    role: "button",
    name: "Save",
    landmarkPath: ["main"],
    structuralPath: "main/button[0]",
    containerKey: "main",
    stableId: "save",
    domSelectorHint: "button#save",
    bounds: { x: 20, y: 20, width: 80, height: 32 },
    isInteractive: true,
    isTextInput: false,
    isFocusable: true,
  };

  const defaultKeyboard = {
    stops: [makeStop()],
    totalTabbableCount: 1,
    maxTabSteps: 120,
    traversalTruncated: false,
    unvisitedTabbableCount: 0,
    cycleDetected: false,
    cycleKind: "none" as const,
    openDialogs: [],
    unreachableClickables: [],
  };

  return {
    id: "story-a",
    url: "http://127.0.0.1/story-a",
    durationMs: 120,
    completeness: "complete",
    incompleteReasons: [],
    axNodes: [defaultMain, defaultBtn],
    clickables: [],
    errors: [],
    ...partial,
    keyboard: {
      ...defaultKeyboard,
      ...(partial.keyboard ?? {}),
    },
  };
}

test("harmless copy edit produces only info COPY_CHANGED and zero blocking findings", () => {
  const base = makeTarget();
  const head = makeTarget();
  head.axNodes[1] = { ...head.axNodes[1], name: "Save Changes" };
  head.keyboard.stops[0] = makeStop({ name: "Save Changes" });

  const findings = diffTarget(base, head);
  assert.equal(findings.filter((f) => f.severity === "blocking").length, 0);
  assert.equal(findings.filter((f) => f.ruleId === "COPY_CHANGED").length, 1);
});

test("an incomplete keyboard baseline cannot establish a new trap or unseen focus regression", () => {
  const base = makeTarget();
  const head = makeTarget();
  head.keyboard.cycleKind = "unintentional_trap";
  head.keyboard.stops.push(makeStop({
    signature: "second", stableId: "second", domSelectorHint: "#second", name: "Second",
    bounds: { x: 500, y: 200, width: 50, height: 30 }, occlusion: "full",
  }));
  assert.deepEqual(diffTarget(base, head).map(f => f.ruleId), ["NEW_KEYBOARD_TRAP", "NEW_FOCUS_OBSCURED"]);
  base.keyboard.traversalTruncated = true;
  base.completeness = "incomplete";
  base.incompleteReasons = ["traversal_truncated"];
  assert.deepEqual(diffTarget(base, head).map(f => f.ruleId), ["INCOMPLETE_TRAVERSAL"]);
  const second = head.keyboard.stops[1]!;
  second.bounds = { x: 20, y: 60, width: 50, height: 30 };
  assert.deepEqual(diffTarget(base, head).map(f => f.ruleId), ["INCOMPLETE_TRAVERSAL"]);
  second.name = "Save";
  assert.deepEqual(diffTarget(base, head).map(f => f.ruleId), ["INCOMPLETE_TRAVERSAL"]);
  second.stableId = "save";
  assert.deepEqual(diffTarget(base, head).map(f => f.ruleId), ["INCOMPLETE_TRAVERSAL"]);
  head.keyboard.stops[0]!.occlusion = "full";
  assert.deepEqual(diffTarget(base, head).map(f => f.ruleId), ["INCOMPLETE_TRAVERSAL", "NEW_FOCUS_OBSCURED"]);
});

test("description loss is reported without assuming an authoring mechanism", () => {
  const base = makeTarget();
  base.axNodes[1]!.describedByText = "Saves the draft";
  const head = structuredClone(base);
  assert.deepEqual(diffTarget(base, head), []);
  delete head.axNodes[1]!.describedByText;
  const [loss] = diffTarget(base, head);
  assert.equal(loss?.ruleId, "LABEL_OR_DESCRIPTION_LOST");
  assert.match(loss.summary, /accessible description/);
  assert.doesNotMatch(JSON.stringify(loss), /aria-describedby/);
});

test("distinct sibling names collapsed to identical name emits warning DEGRADED_ACCESSIBLE_NAME", () => {
  const base = makeTarget({
    axNodes: [
      {
        id: "m",
        role: "main",
        name: "",
        landmarkPath: [],
        structuralPath: "main[0]",
        containerKey: "main",
        domSelectorHint: "main",
        isInteractive: false,
        isTextInput: false,
        isFocusable: false,
      },
      {
        id: "b1",
        role: "button",
        name: "Edit Billing",
        landmarkPath: ["main"],
        structuralPath: "main/button[0]",
        containerKey: "toolbar#1",
        stableId: "edit-billing",
        domSelectorHint: "button#edit-billing",
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
      {
        id: "b2",
        role: "button",
        name: "Edit Shipping",
        landmarkPath: ["main"],
        structuralPath: "main/button[1]",
        containerKey: "toolbar#1",
        stableId: "edit-shipping",
        domSelectorHint: "button#edit-shipping",
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
    ],
  });

  const head = makeTarget({
    axNodes: [
      base.axNodes[0],
      { ...base.axNodes[1], name: "Edit" },
      { ...base.axNodes[2], name: "Edit" },
    ],
  });

  const findings = diffTarget(base, head);
  assert.equal(findings.filter((f) => f.severity === "blocking").length, 0);
  assert.ok(
    findings.some(
      (f) => f.ruleId === "DEGRADED_ACCESSIBLE_NAME" && f.severity === "warning"
    )
  );
});

test("separate cards each having Edit button do NOT false-warn when a 3rd card is added", () => {
  const mkCardBtn = (id: string, card: string): NormalizedAXNode => ({
    id,
    role: "button",
    name: "Edit",
    landmarkPath: ["main"],
    structuralPath: `main/article/${id}`,
    containerKey: `article#${card}`,
    stableId: `edit-${card}`,
    domSelectorHint: `button#edit-${card}`,
    isInteractive: true,
    isTextInput: false,
    isFocusable: true,
  });

  const base = makeTarget({
    axNodes: [makeTarget().axNodes[0], mkCardBtn("b1", "c1"), mkCardBtn("b2", "c2")],
  });
  const head = makeTarget({
    axNodes: [
      makeTarget().axNodes[0],
      mkCardBtn("b1", "c1"),
      mkCardBtn("b2", "c2"),
      mkCardBtn("b3", "c3"),
    ],
  });

  const findings = diffTarget(base, head);
  assert.equal(findings.filter((f) => f.severity !== "info").length, 0);
});

test("pre-existing legacy debt in base is suppressed when unchanged in head", () => {
  const weakStop = makeStop({
    focusMetrics: { ...strongFocus(), classification: "none", changedPixels: 0, styleChanged: false },
  });
  const base = makeTarget({ keyboard: { ...makeTarget().keyboard, stops: [weakStop] } });
  const head = makeTarget({ keyboard: { ...makeTarget().keyboard, stops: [weakStop] } });

  const findings = diffTarget(base, head);
  assert.equal(findings.length, 0);
});

test("valid modal containment does not emit trap, while unintentional trap blocks", () => {
  const base = makeTarget();
  const modalHead = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      stops: [makeStop({ inModal: true })],
      cycleDetected: true,
      cycleKind: "modal_containment",
      openDialogs: [
        {
          selectorHint: "dialog",
          name: "Confirm",
          isModal: true,
          hasCloseButton: true,
          tabContained: true,
          escapeDismissedOrExited: true,
        },
      ],
    },
  });
  assert.equal(
    diffTarget(base, modalHead).filter((f) => f.ruleId === "NEW_KEYBOARD_TRAP").length,
    0
  );

  const trapHead = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      totalTabbableCount: 3,
      cycleDetected: true,
      cycleKind: "unintentional_trap",
      trapDetails: {
        cycleSignatures: ["button#save"],
        cycleStartStep: 0,
        cycleLength: 1,
        totalTabbableCount: 3,
        escapedViaShiftTab: false,
        escapedViaEscape: false,
        reason: "Trapped",
      },
    },
  });
  assert.equal(
    diffTarget(base, trapHead).filter((f) => f.ruleId === "NEW_KEYBOARD_TRAP").length,
    1
  );
});

test("new disabled button named Submit produces 0 warnings and 0 blocking findings", () => {
  const base = makeTarget();
  const head = makeTarget({
    axNodes: [
      ...base.axNodes,
      {
        id: "b1",
        role: "button",
        name: "Submit",
        landmarkPath: ["main"],
        structuralPath: "main/button[1]",
        containerKey: "main",
        stableId: "submit-btn",
        domSelectorHint: "button#submit-btn",
        disabled: true,
        isInteractive: true,
        isTextInput: false,
        isFocusable: false,
      },
    ],
  });

  const findings = diffTarget(base, head);
  assert.equal(findings.filter((f) => f.severity !== "info").length, 0);
});

test("fully obscured stop emits NEW_FOCUS_OBSCURED without duplicate FOCUS_INDICATOR_LOST", () => {
  const base = makeTarget();
  const head = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      stops: [
        makeStop({
          occlusion: "full",
          occludingSelector: "header.sticky",
          focusMetrics: {
            styleChanged: true,
            changedProperties: ["outlineColor"],
            cropWidth: 80,
            cropHeight: 40,
            totalPixels: 3200,
            changedPixels: 0,
            perimeterChangedPixels: 0,
            interiorChangedPixels: 0,
            maxContrastRatio: 1,
            p75ContrastRatio: 1,
            p90ContrastRatio: 1,
            classification: "none",
          },
        }),
      ],
    },
  });

  const findings = diffTarget(base, head);
  assert.deepEqual(
    findings.map((f) => f.ruleId),
    ["NEW_FOCUS_OBSCURED"]
  );
});

test("incomplete capture returns inconclusive INCOMPLETE_CAPTURE and counts incompleteTargetsCount", () => {
  const base: CaptureArtifact = {
    schemaVersion: "0.2",
    capturedAt: new Date().toISOString(),
    sourceType: "storybook",
    targets: [makeTarget()],
  };
  const head: CaptureArtifact = {
    schemaVersion: "0.2",
    capturedAt: new Date().toISOString(),
    sourceType: "storybook",
    targets: [
      makeTarget({
        completeness: "incomplete",
        incompleteReasons: ["still_aria_busy"],
        axNodes: [],
      }),
    ],
  };

  const res = diffCaptures(base, head);
  assert.equal(res.summary.blockingCount, 0);
  assert.equal(res.summary.inconclusiveCount, 1);
  assert.equal(res.summary.incompleteTargetsCount, 1);
  assert.equal(res.findings[0].ruleId, "INCOMPLETE_CAPTURE");
});

test("removed unlabelled section with status region is informational, whereas dropped live region in surviving section blocks", () => {
  const sectionKey = "section@html[0]>body[1]>main[0]>section[0]";
  const baseWithSection = makeTarget({
    axNodes: [
      ...makeTarget().axNodes,
      {
        id: "c1",
        role: "button",
        name: "Card Action",
        landmarkPath: ["main"],
        structuralPath: "main/button[1]",
        containerKey: sectionKey,
        domSelectorHint: "button",
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
      {
        id: "s1",
        role: "status",
        name: "Saved",
        liveRegion: "polite",
        landmarkPath: ["main"],
        structuralPath: "main/status[0]",
        containerKey: sectionKey,
        domSelectorHint: "span",
        isInteractive: false,
        isTextInput: false,
        isFocusable: false,
      },
    ],
  });

  // Entire section cleanly removed -> 0 blocking findings
  const headRemovedAll = makeTarget();
  const cleanFindings = diffTarget(baseWithSection, headRemovedAll);
  assert.equal(cleanFindings.filter((f) => f.severity === "blocking").length, 0);

  // Card Action stays inside sectionKey while status liveRegion was stripped -> blocking
  const headSurvivingSection = makeTarget({
    axNodes: baseWithSection.axNodes.filter((n) => n.id !== "s1"),
  });
  const regFindings = diffTarget(baseWithSection, headSurvivingSection);
  assert.equal(
    regFindings.filter((f) => f.severity === "blocking" && f.ruleId === "LANDMARK_OR_HEADING_REGRESSION").length,
    1,
  );
});

test("new open modal dialog failing tab containment emits blocking OPEN_DIALOG_ESCAPE_BROKEN", () => {
  const base = makeTarget();
  const head = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      openDialogs: [
        {
          selectorHint: "dialog#alert",
          name: "Alert",
          isModal: true,
          hasCloseButton: true,
          tabContained: false,
          escapeDismissedOrExited: true,
        },
      ],
    },
  });
  const findings = diffTarget(base, head);
  assert.equal(
    findings.filter((f) => f.severity === "blocking" && f.ruleId === "OPEN_DIALOG_ESCAPE_BROKEN").length,
    1,
  );
});

test("positional section@ ordinal shift does not false-block removed card, while modal backdrop suppresses outside NEW_FOCUS_OBSCURED", () => {
  const basePosSection = "section@main[0]>section[1]";
  const headShiftedSameKey = "section@main[0]>section[1]";
  const base = makeTarget({
    axNodes: [
      ...makeTarget().axNodes,
      {
        id: "del-h",
        role: "heading",
        name: "Release Notice",
        headingLevel: 2,
        landmarkPath: ["main"],
        structuralPath: "main/heading[0]",
        containerKey: basePosSection,
        domSelectorHint: "h2",
        isInteractive: false,
        isTextInput: false,
        isFocusable: false,
      },
      {
        id: "del-status",
        role: "status",
        name: "Archived",
        liveRegion: "polite",
        landmarkPath: ["main"],
        structuralPath: "main/status[0]",
        containerKey: basePosSection,
        domSelectorHint: "div",
        isInteractive: false,
        isTextInput: false,
        isFocusable: false,
      },
    ],
  });
  const head = makeTarget({
    axNodes: [
      ...makeTarget().axNodes,
      {
        id: "surv-btn",
        role: "button",
        name: "Keep Going",
        landmarkPath: ["main"],
        structuralPath: "main/button[1]",
        containerKey: headShiftedSameKey,
        domSelectorHint: "button",
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
    ],
  });
  const shiftedFindings = diffTarget(base, head);
  assert.equal(
    shiftedFindings.filter((f) => f.severity === "blocking").length,
    0,
  );

  // Background control outside active modal should not trigger NEW_FOCUS_OBSCURED
  const baseNoModal = makeTarget();
  const headWithModal = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      stops: [
        makeStop({
          inModal: false,
          outsideActiveModal: true,
          occlusion: "full",
          occludingSelector: "div.modal-backdrop",
        }),
      ],
      openDialogs: [
        {
          selectorHint: "dialog#prefs",
          name: "Preferences",
          isModal: true,
          hasCloseButton: true,
          tabContained: true,
          escapeDismissedOrExited: false,
        },
      ],
    },
  });
  const modalFindings = diffTarget(baseNoModal, headWithModal);
  assert.equal(modalFindings.filter((f) => f.ruleId === "NEW_FOCUS_OBSCURED").length, 0);
  assert.equal(modalFindings.filter((f) => f.ruleId === "OPEN_DIALOG_ESCAPE_BROKEN").length, 1);

  // Truncated traversal suppresses unvisited NEW_UNREACHABLE_CLICKABLE while keeping INCOMPLETE_TRAVERSAL and visited-stop warnings
  const headTruncated = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      traversalTruncated: true,
      unvisitedTabbableCount: 25,
      unreachableClickables: [
        {
          signature: "button#past-cap",
          tagName: "button",
          role: "button",
          name: "Far Footer Save",
          domSelectorHint: "button#past-cap",
          landmarkPath: ["main"],
          reason: "native",
        },
      ],
      stops: [
        makeStop({
          focusMetrics: {
            styleChanged: true,
            changedProperties: ["outlineColor"],
            cropWidth: 80,
            cropHeight: 40,
            totalPixels: 3200,
            changedPixels: 100,
            perimeterChangedPixels: 100,
            interiorChangedPixels: 0,
            maxContrastRatio: 2.0,
            p75ContrastRatio: 1.8,
            p90ContrastRatio: 1.9,
            classification: "weak",
          },
        }),
      ],
    },
  });
  const truncFindings = diffTarget(baseNoModal, headTruncated);
  assert.deepEqual(
    truncFindings.map((f) => f.ruleId),
    ["INCOMPLETE_TRAVERSAL", "LOW_CONTRAST_FOCUS_INDICATOR"],
  );
});

test("Ambiguous cycles are info, ambiguous alignment is inconclusive and tiered mode downgrades advisory blockers", () => {
  const base = makeTarget();
  const headPartialCycle = makeTarget({
    keyboard: {
      ...makeTarget().keyboard,
      cycleDetected: true,
      cycleKind: "ambiguous",
      unreachableClickables: [
        {
          signature: "button#after-cycle",
          tagName: "button",
          role: "button",
          name: "Done",
          domSelectorHint: "button#after-cycle",
          landmarkPath: ["main"],
          reason: "native",
        },
      ],
    },
  });
  const cycleFindings = diffTarget(base, headPartialCycle);
  assert.equal(cycleFindings.some((f) => f.ruleId === "NEW_UNREACHABLE_CLICKABLE"), false);
  const ambCycle = cycleFindings.find((f) => f.ruleId === "AMBIGUOUS_FOCUS_CYCLE");
  assert.equal(ambCycle?.severity, "info");

  // Swapped identical symmetric buttons with renamed IDs trigger inconclusive AMBIGUOUS_ALIGNMENT
  const baseSwap = makeTarget({
    axNodes: [
      {
        id: "bs1",
        role: "button",
        name: "Pane Control",
        stableId: "slot-alpha",
        landmarkPath: ["main"],
        structuralPath: "main/section/button[0]",
        containerKey: "section#panes",
        domSelectorHint: "button#slot-alpha",
        bounds: { x: 20, y: 20, width: 100, height: 32 },
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
      {
        id: "bs2",
        role: "button",
        name: "Pane Control",
        stableId: "slot-beta",
        landmarkPath: ["main"],
        structuralPath: "main/section/button[1]",
        containerKey: "section#panes",
        domSelectorHint: "button#slot-beta",
        bounds: { x: 140, y: 20, width: 100, height: 32 },
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
    ],
  });
  const headSwap = makeTarget({
    axNodes: [
      {
        id: "hs1",
        role: "button",
        name: "Pane Control",
        stableId: "node-k1",
        landmarkPath: ["main"],
        structuralPath: "main/section/button[0]",
        containerKey: "section#panes",
        domSelectorHint: "button#node-k1",
        bounds: { x: 140, y: 20, width: 100, height: 32 },
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
      {
        id: "hs2",
        role: "button",
        name: "Pane Control",
        stableId: "node-k2",
        landmarkPath: ["main"],
        structuralPath: "main/section/button[1]",
        containerKey: "section#panes",
        domSelectorHint: "button#node-k2",
        bounds: { x: 20, y: 20, width: 100, height: 32 },
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
    ],
  });
  const swapFindings = diffTarget(baseSwap, headSwap);
  assert.ok(swapFindings.some((f) => f.ruleId === "AMBIGUOUS_ALIGNMENT" && f.severity === "inconclusive"));

  // Strict vs tiered profile: advisory FOCUS_INDICATOR_LOST reclassifies to warning under tiered
  // while reliable NEW_UNNAMED_INTERACTIVE stays blocking and Markdown incomplete omits "PASS".
  const baseArtifact = { schemaVersion: "0.2" as const, capturedAt: "", sourceType: "urls" as const, targets: [base] };
  const headMixed = makeTarget({
    axNodes: [
      ...base.axNodes,
      {
        id: "new-unnamed",
        role: "button",
        name: "",
        landmarkPath: ["main"],
        structuralPath: "main/button[1]",
        containerKey: "main",
        domSelectorHint: "button#blank",
        isInteractive: true,
        isTextInput: false,
        isFocusable: true,
      },
    ],
    keyboard: {
      ...base.keyboard,
      stops: [
        makeStop({
          focusMetrics: {
            styleChanged: false,
            changedProperties: [],
            cropWidth: 80,
            cropHeight: 40,
            totalPixels: 3200,
            changedPixels: 0,
            perimeterChangedPixels: 0,
            interiorChangedPixels: 0,
            maxContrastRatio: 1,
            p75ContrastRatio: 1,
            p90ContrastRatio: 1,
            classification: "none",
          },
        }),
      ],
    },
  });
  const headArtifact = { schemaVersion: "0.2" as const, capturedAt: "", sourceType: "urls" as const, targets: [headMixed] };
  const strictDiff = diffCaptures(baseArtifact, headArtifact, { profile: "strict" });
  const tieredDiff = diffCaptures(baseArtifact, headArtifact, { profile: "tiered" });
  assert.equal(strictDiff.summary.blockingCount, 2);
  assert.equal(tieredDiff.summary.blockingCount, 1);
  assert.equal(tieredDiff.summary.warningCount, 1);
  assert.equal(tieredDiff.findings.find((f) => f.ruleId === "FOCUS_INDICATOR_LOST")?.rawSeverity, "blocking");

  const incHeadArtifact = {
    schemaVersion: "0.2" as const,
    capturedAt: "",
    sourceType: "urls" as const,
    targets: [makeTarget({ completeness: "incomplete", incompleteReasons: ["hydration_timeout"] })],
  };
  const incDiff = diffCaptures(baseArtifact, incHeadArtifact);
  const incMd = renderMarkdownReport(incDiff);
  assert.ok(!incMd.includes("— PASS"));
  assert.ok(incMd.includes("INCOMPLETE / INCONCLUSIVE"));

  // Stage 4B Step 1.4: NEW_UNREACHABLE_CLICKABLE stays in experimental tier
  const headUnreach = makeTarget({
    keyboard: {
      ...base.keyboard,
      unreachableClickables: [
        {
          signature: "div#fake",
          tagName: "div",
          role: "generic",
          name: "Fake",
          domSelectorHint: "div#fake",
          landmarkPath: ["main"],
          bounds: { x: 10, y: 10, width: 60, height: 24 },
          reason: "cursor_pointer",
        },
      ],
    },
  });
  const unreachHead = { schemaVersion: "0.2" as const, capturedAt: "", sourceType: "urls" as const, targets: [headUnreach] };
  const unreachStrict = diffCaptures(baseArtifact, unreachHead, { profile: "strict" });
  const unreachTiered = diffCaptures(baseArtifact, unreachHead, { profile: "tiered" });
  const uStrict = unreachStrict.findings.find((f) => f.ruleId === "NEW_UNREACHABLE_CLICKABLE");
  const uTiered = unreachTiered.findings.find((f) => f.ruleId === "NEW_UNREACHABLE_CLICKABLE");
  assert.equal(uStrict?.tier, "experimental");
  assert.equal(uStrict?.severity, "blocking");
  assert.equal(uTiered?.tier, "experimental");
  assert.equal(uTiered?.severity, "warning");
  assert.equal(unreachTiered.summary.blockingCount, 0);
});
