import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import { runCapture } from "../capture/index.js";
import { extractDomMetaFromSnapshot, normalizeRawAXTree } from "../capture/axTree.js";
import { analyzeFocusCropPair } from "../capture/focusVisual.js";
import { diffTarget } from "../diff/index.js";
import type {
  FocusIndicatorMetrics,
  FocusStop,
  NormalizedAXNode,
  TargetCapture,
} from "../types.js";

function withTempStorybook(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "axdrift-s4b1-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return fn(tmp).finally(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

function makeSolidPng(
  width: number,
  height: number,
  rgb: [number, number, number],
  drawFn?: (png: PNG) => void,
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      png.data[idx] = rgb[0];
      png.data[idx + 1] = rgb[1];
      png.data[idx + 2] = rgb[2];
      png.data[idx + 3] = 255;
    }
  }
  if (drawFn) drawFn(png);
  return PNG.sync.write(png);
}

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

function makeNode(partial: Partial<NormalizedAXNode> = {}): NormalizedAXNode {
  return {
    id: "n0",
    role: "button",
    name: "Save",
    landmarkPath: ["main"],
    structuralPath: "main/button[0]",
    containerKey: "main",
    domSelectorHint: "button",
    isInteractive: true,
    isTextInput: false,
    isFocusable: true,
    ...partial,
  };
}

function makeTarget(partial: Partial<TargetCapture> = {}): TargetCapture {
  return {
    id: "story-s4b1",
    url: "http://127.0.0.1/story-s4b1",
    durationMs: 100,
    completeness: "complete",
    incompleteReasons: [],
    axNodes: [
      makeNode({
        id: "m0",
        role: "main",
        name: "",
        landmarkPath: [],
        structuralPath: "main[0]",
        domSelectorHint: "main",
        isInteractive: false,
        isFocusable: false,
      }),
    ],
    clickables: [],
    errors: [],
    ...partial,
    keyboard: {
      stops: [makeStop()],
      totalTabbableCount: 1,
      maxTabSteps: 120,
      traversalTruncated: false,
      unvisitedTabbableCount: 0,
      cycleDetected: false,
      cycleKind: "none",
      openDialogs: [],
      unreachableClickables: [],
      ...(partial.keyboard ?? {}),
    },
  };
}

test("layout table wrappers preserve interactive descendants without creating table semantics", () => {
  const button = { nodeId: "b", role: { value: "button" }, name: { value: "Save" } };
  const wrapped = normalizeRawAXTree([
    { nodeId: "t", role: { value: "LayoutTable" }, childIds: ["r"] },
    { nodeId: "r", role: { value: "LayoutTableRow" }, childIds: ["c"] },
    { nodeId: "c", role: { value: "LayoutTableCell" }, childIds: ["b"] },
    button,
  ]);
  assert.equal(wrapped.length, 1);
  assert.deepEqual(wrapped, normalizeRawAXTree([button]));
});

test("focus coverage respects slotted flex and boxless grid items, transparent hits and uncertain paint", async () => {
  const ids = ["grid", "slot", "clear", "invisible", "translucent", "solid"];
  await withTempStorybook({
    "index.json": JSON.stringify({ entries: Object.fromEntries(ids.map(id => [id, { id }])) }),
    "iframe.html": `<!doctype html><div id="storybook-root"><main><button style="z-index:10">Above</button></main>
      <div id="cover" style="position:fixed;inset:0;z-index:1;background:black"></div></div>
      <script>
        const id = new URLSearchParams(location.search).get("id");
        const main = document.querySelector("main");
        if (id === "grid" || id === "slot") {
          cover.style.pointerEvents = "none";
          main.innerHTML += '<button style="z-index:0">Below</button>';
          if (id === "grid") {
            main.style.display = "grid";
            main.innerHTML = '<div style="display:contents">' + main.innerHTML + '</div>';
          } else {
            main.style.display = "flex";
            main.attachShadow({mode:"open"}).innerHTML = "<slot></slot>";
          }
        }
        if (id === "clear") cover.style.background = "transparent";
        if (id === "invisible") cover.style.opacity = "0";
        if (id === "translucent") cover.style.background = "rgba(0,0,0,.2)";
      </script>`,
  }, async (dir) => {
    const cap = await runCapture({ storybook: dir });
    const story = (id: string) => cap.targets.find(t => t.id === id)!;
    for (const t of cap.targets) assert.equal(t.completeness, "complete", t.id);
    for (const id of ["grid", "slot"]) {
      assert.deepEqual(story(id).keyboard.stops.map(s => s.occlusion), ["none", "full"], id);
    }
    for (const id of ["clear", "invisible"]) assert.equal(story(id).keyboard.stops[0]?.occlusion, "none");
    for (const id of ["solid", "translucent"]) {
      const finding = diffTarget(story("clear"), story(id)).find(f => f.ruleId === "NEW_FOCUS_OBSCURED");
      assert.equal(finding?.severity, id === "solid" ? "blocking" : "inconclusive");
      assert.equal(diffTarget(story(id), story(id)).some(f => f.ruleId === "NEW_FOCUS_OBSCURED"), false);
    }
    const change = diffTarget(story("translucent"), story("solid")).find(f => f.ruleId === "NEW_FOCUS_OBSCURED");
    assert.equal(change?.severity, "inconclusive");
  });
});

test("native modal Tab wrap, actual background focus, swallowed Escape and escapable subcycles", async () => {
  const ids = ["native", "swallow", "leak", "escape"];
  await withTempStorybook({
    "index.json": JSON.stringify({ entries: Object.fromEntries(ids.map(id => [id, { id }])) }),
    "iframe.html": `<!doctype html><div id="storybook-root"><dialog id="dlg" aria-label="Confirm" aria-modal="true">
      <button id="one">One</button><button>Close</button></dialog><button>Outside</button></div>
      <script>
        const id = new URLSearchParams(location.search).get("id");
        if (id === "native" || id === "swallow") dlg.showModal();
        else dlg.show();
        if (id === "swallow") dlg.addEventListener("cancel", e => e.preventDefault());
        if (id === "escape") one.onkeydown = e => {
          if (e.key === "Tab") e.preventDefault();
          if (e.key === "Escape") dlg.close();
        };
      </script>`,
  }, async (dir) => {
    const cap = await runCapture({ storybook: dir });
    const story = (id: string) => cap.targets.find(t => t.id === id)!;
    for (const t of cap.targets) assert.equal(t.completeness, "complete", t.id);
    assert.equal(story("native").keyboard.openDialogs[0]?.tabContained, true);
    assert.equal(story("native").keyboard.openDialogs[0]?.escapeDismissedOrExited, true);
    assert.equal(story("swallow").keyboard.openDialogs[0]?.escapeDismissedOrExited, false);
    assert.equal(story("leak").keyboard.openDialogs[0]?.tabContained, false);
    assert.equal(story("escape").keyboard.cycleKind, "ambiguous");
    assert.equal(story("escape").keyboard.trapDetails?.escapedViaEscape, true);
    assert.ok(diffTarget(story("native"), story("swallow")).some(f => f.ruleId === "OPEN_DIALOG_ESCAPE_BROKEN" && f.severity === "blocking"));
    assert.ok(!diffTarget(story("native"), story("escape")).some(f => f.ruleId === "NEW_KEYBOARD_TRAP"));
  });
});

test("a modal cycle with a reachable dismissal control is uncertain, but an unreachable or disabled exit cannot excuse a trap", async () => {
  const ids = ["reachable", "unreachable", "disabled"];
  await withTempStorybook({
    "index.json": JSON.stringify({ entries: Object.fromEntries(ids.map(id => [id, { id }])) }),
    "iframe.html": `<!doctype html><div id="storybook-root">
      <div role="dialog" aria-modal="true" aria-label="Actions" id="box">
        <span tabindex="0"></span><button type="button" id="action">Dismiss</button><span tabindex="0"></span>
      </div></div><script>
        const mode = new URLSearchParams(location.search).get("id");
        const button = document.getElementById("action");
        const panel = document.getElementById("box");
        for (const sentinel of panel.querySelectorAll("span")) {
          sentinel.style.cssText = "position:fixed;width:1px;height:1px;top:0";
          sentinel.onfocus = () => button.focus();
        }
        if (mode === "reachable") button.onclick = () => panel.remove();
        if (mode === "disabled") button.setAttribute("aria-disabled", "true");
        if (mode === "unreachable") {
          button.textContent = "Review";
          const exit = document.createElement("button");
          exit.textContent = "Close";
          exit.onclick = () => panel.remove();
          panel.appendChild(exit);
        }
      </script>`,
  }, async storybook => {
    const cap = await runCapture({ storybook });
    const story = (id: string) => cap.targets.find(t => t.id === id)!;
    for (const t of cap.targets) {
      assert.equal(t.completeness, "complete", t.id);
      assert.equal(t.keyboard.openDialogs[0]?.escapeDismissedOrExited, false, t.id);
      assert.equal(t.keyboard.trapDetails?.escapedViaShiftTab, false, t.id);
      assert.equal(t.keyboard.trapDetails?.escapedViaEscape, false, t.id);
    }
    const reached = story("reachable");
    assert.equal(reached.keyboard.cycleKind, "ambiguous");
    assert.match(reached.keyboard.trapDetails!.reason, /dismissal/i);
    for (const id of ["unreachable", "disabled"]) {
      assert.equal(story(id).keyboard.cycleKind, "unintentional_trap", id);
      assert.ok(diffTarget(reached, story(id)).some(f => f.ruleId === "NEW_KEYBOARD_TRAP" && f.severity === "blocking"));
    }
    const baseline = structuredClone(reached);
    baseline.keyboard.cycleKind = "none";
    baseline.keyboard.openDialogs = [];
    const findings = diffTarget(baseline, reached);
    assert.ok(!findings.some(f => f.ruleId === "NEW_KEYBOARD_TRAP"));
    assert.ok(findings.some(f => f.ruleId === "OPEN_DIALOG_ESCAPE_BROKEN" && f.severity === "warning"));
    const cycle = findings.find(f => f.ruleId === "AMBIGUOUS_FOCUS_CYCLE");
    assert.equal(cycle?.severity, "info");
    assert.doesNotMatch(cycle.summary, /escaped via/i);
  });
});

test("Stage 4B.1 focusVisual: ambient overlay animation with styleChanged=true and 0 local px classifies as inconclusive, while static 0-px miss stays none", () => {
  const unfocused = makeSolidPng(80, 40, [255, 255, 255]);
  const focused = makeSolidPng(80, 40, [255, 255, 255]);

  const animatedZero = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["borderColor"],
    ambientChangedPixels: 500,
  });
  assert.equal(animatedZero.classification, "inconclusive");

  const staticZero = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["borderColor"],
    ambientChangedPixels: 0,
  });
  assert.equal(staticZero.classification, "none");
});

test("Stage 4B.1 Shadow DFS hit-testing & AccName winning source + nativeDisabled/ariaDisabled capture", async () => {
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s4b1--nested-underlay": {
            id: "s4b1--nested-underlay",
            title: "S4B1",
            name: "NestedUnderlay",
            type: "story",
          },
          "s4b1--genuine-covered": {
            id: "s4b1--genuine-covered",
            title: "S4B1",
            name: "GenuineCovered",
            type: "story",
          },
          "s4b1--landmark-disabled": {
            id: "s4b1--landmark-disabled",
            title: "S4B1",
            name: "LandmarkDisabled",
            type: "story",
          },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
        body { margin: 0; font-family: system-ui, sans-serif; background: #fff; color: #111; }
        button:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');

        if (id === 's4b1--nested-underlay') {
          // Simulates sp-dialog-wrapper.shadowRoot containing foreground sp-dialog + background sibling sp-underlay,
          // with the Close button living inside sp-dialog.shadowRoot.
          class InnerDialog extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open' });
              sr.innerHTML = '<style>:host { display: block; width: 320px; height: 200px; background: #fff; position: relative; padding: 16px; } button { width: 96px; height: 36px; }</style><button id="dlg-close">Close</button>';
            }
          }
          class DialogWrapper extends HTMLElement {
            constructor() {
              super();
              const sr = this.attachShadow({ mode: 'open' });
              sr.innerHTML = '<style>.scrim { position: fixed; inset: 0; background: rgba(0,0,0,0.4); z-index: 1; } .dlg-wrap { position: fixed; top: 80px; left: 80px; z-index: 2; }</style><div class="scrim"></div><div class="dlg-wrap"><inner-dialog></inner-dialog></div>';
            }
          }
          customElements.define('inner-dialog', InnerDialog);
          customElements.define('dialog-wrapper', DialogWrapper);
          root.innerHTML = '<main><dialog-wrapper></dialog-wrapper></main>';
        } else if (id === 's4b1--genuine-covered') {
          root.innerHTML = '<main><button id="covered-btn" style="margin: 24px; width: 120px; height: 36px;">Hidden Under Fixed Bar</button><div class="sticky-shield" style="position: fixed; inset: 0; background: rgba(255,255,255,0.6); z-index: 50;"></div></main>';
        } else if (id === 's4b1--landmark-disabled') {
          root.innerHTML = '<main><section aria-label="Information"><button id="aria-btn" aria-disabled="true">Retry</button><button id="native-btn" disabled>Submit</button></section></main>';
        }
      </script></body></html>`,
    },
    async (sbDir) => {
      const cap = await runCapture({
        storybook: sbDir,
        withAxe: false,
        enableStaticAssetCache: false,
      });

      const nested = cap.targets.find((t) => t.id === "s4b1--nested-underlay");
      assert.ok(nested);
      const closeStop = nested.keyboard.stops.find((s) => s.name === "Close");
      assert.ok(closeStop, "Close button inside nested Shadow DOM must be visited");
      assert.equal(
        closeStop.occlusion,
        "none",
        `Nested shadow button above background .scrim must report occlusion=none, got ${closeStop.occlusion} (${closeStop.occludingSelector ?? ""})`,
      );

      const covered = cap.targets.find((t) => t.id === "s4b1--genuine-covered");
      assert.ok(covered);
      const coveredStop = covered.keyboard.stops.find((s) => s.name === "Hidden Under Fixed Bar");
      assert.ok(coveredStop);
      assert.equal(coveredStop.occlusion, "full");
      assert.ok((coveredStop.occludingSelector ?? "").includes("sticky-shield"));

      const metaTarget = cap.targets.find((t) => t.id === "s4b1--landmark-disabled");
      assert.ok(metaTarget);
      const regionNode = metaTarget.axNodes.find((n) => n.role === "region");
      assert.ok(regionNode);
      assert.equal(regionNode.nameSource, "attribute");
      assert.equal(regionNode.labelledByPresent, undefined);

      const ariaBtn = metaTarget.axNodes.find((n) => n.name === "Retry");
      const nativeBtn = metaTarget.axNodes.find((n) => n.name === "Submit");
      assert.equal(ariaBtn?.ariaDisabled, true);
      assert.equal(ariaBtn?.nativeDisabled, undefined);
      assert.equal(nativeBtn?.nativeDisabled, true);
      assert.equal(nativeBtn?.ariaDisabled, undefined);
    },
  );
});

test("Stage 4B.1 LANDMARK_LABEL_CHANGED and DISABLED_FOCUSABILITY_CHANGED emit advisory warnings on regression only", () => {
  const mainNode = makeNode({
    id: "m0",
    role: "main",
    name: "",
    landmarkPath: [],
    structuralPath: "main[0]",
    domSelectorHint: "main",
    isInteractive: false,
    isFocusable: false,
  });

  // Landmark aria-labelledby ("Info") reverted to generic aria-label ("Information") -> warning
  const afterFix = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "r0",
        role: "region",
        name: "Info",
        nameSource: "relatedElement",
        labelledByPresent: true,
        landmarkPath: ["main"],
        structuralPath: "main/region[0]",
        domSelectorHint: "section",
        isInteractive: false,
        isFocusable: false,
      }),
    ],
  });
  const beforeFix = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "r0",
        role: "region",
        name: "Information",
        nameSource: "attribute",
        landmarkPath: ["main"],
        structuralPath: "main/region[0]",
        domSelectorHint: "section",
        isInteractive: false,
        isFocusable: false,
      }),
    ],
  });
  const unnamedLandmark = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "r0",
        role: "region",
        name: "",
        landmarkPath: ["main"],
        structuralPath: "main/region[0]",
        domSelectorHint: "section",
        isInteractive: false,
        isFocusable: false,
      }),
    ],
  });

  const improveFindings = diffTarget(beforeFix, afterFix);
  assert.equal(improveFindings.filter((f) => f.ruleId === "LANDMARK_LABEL_CHANGED").length, 0);

  const regressedFindings = diffTarget(afterFix, beforeFix);
  const lmWarn = regressedFindings.find((f) => f.ruleId === "LANDMARK_LABEL_CHANGED");
  assert.ok(lmWarn);
  assert.equal(lmWarn.severity, "warning");

  const strippedFindings = diffTarget(beforeFix, unnamedLandmark);
  assert.equal(strippedFindings.filter((f) => f.ruleId === "LANDMARK_LABEL_CHANGED").length, 1);

  // Disabled focusability regression: aria-disabled (focusable) -> native disabled (unfocusable) -> warning
  const ariaDisabledTarget = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "send",
        role: "button",
        name: "Submit AI prompt",
        disabled: true,
        ariaDisabled: true,
        isFocusable: true,
        structuralPath: "main/button[0]",
      }),
    ],
  });
  const nativeDisabledTarget = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "send",
        role: "button",
        name: "Send",
        disabled: true,
        nativeDisabled: true,
        isFocusable: false,
        structuralPath: "main/button[0]",
      }),
    ],
  });

  assert.equal(
    diffTarget(nativeDisabledTarget, ariaDisabledTarget).filter(
      (f) => f.ruleId === "DISABLED_FOCUSABILITY_CHANGED",
    ).length,
    0,
  );
  const disRegFindings = diffTarget(ariaDisabledTarget, nativeDisabledTarget);
  const disWarn = disRegFindings.find((f) => f.ruleId === "DISABLED_FOCUSABILITY_CHANGED");
  assert.ok(disWarn);
  assert.equal(disWarn.severity, "warning");
});

test("Stage 4B.1 alignment-aware duplicate-name deduplication suppresses parent container renames and uniform sibling renames", () => {
  const mainNode = makeNode({
    id: "m0",
    role: "main",
    name: "",
    landmarkPath: [],
    structuralPath: "main[0]",
    domSelectorHint: "main",
    isInteractive: false,
    isFocusable: false,
  });

  // Case 1: Parent containerKey changed while two already-identical "Button" controls stayed unchanged
  const parentBase = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "b1",
        name: "Button",
        landmarkPath: ["region:Information"],
        structuralPath: "region/button[0]",
        containerKey: 'section[name="Information"]',
      }),
      makeNode({
        id: "b2",
        name: "Button",
        landmarkPath: ["region:Information"],
        structuralPath: "region/button[1]",
        containerKey: 'section[name="Information"]',
      }),
    ],
  });
  const parentHead = makeTarget({
    axNodes: [
      mainNode,
      makeNode({
        id: "h1",
        name: "Button",
        landmarkPath: ["region:Info"],
        structuralPath: "region/button[0]",
        containerKey: "section@html[1]>body[1]>section[0]",
      }),
      makeNode({
        id: "h2",
        name: "Button",
        landmarkPath: ["region:Info"],
        structuralPath: "region/button[1]",
        containerKey: "section@html[1]>body[1]>section[0]",
      }),
    ],
  });
  assert.equal(
    diffTarget(parentBase, parentHead).filter((f) => f.ruleId === "DEGRADED_ACCESSIBLE_NAME").length,
    0,
  );

  // Case 2: Pre-existing 3 duplicate "Send" buttons uniformly renamed to "Submit AI prompt" -> 0 warnings
  const makeMultiSend = (label: string, prefix: string) =>
    makeTarget({
      axNodes: [
        mainNode,
        makeNode({
          id: `${prefix}1`,
          name: label,
          containerKey: "main",
          structuralPath: "main/button[0]",
          bounds: { x: 10, y: 20, width: 80, height: 32 },
        }),
        makeNode({
          id: `${prefix}2`,
          name: label,
          containerKey: "main",
          structuralPath: "main/button[1]",
          bounds: { x: 10, y: 80, width: 80, height: 32 },
        }),
        makeNode({
          id: `${prefix}3`,
          name: label,
          containerKey: "main",
          structuralPath: "main/button[2]",
          bounds: { x: 10, y: 140, width: 80, height: 32 },
        }),
      ],
    });
  assert.equal(
    diffTarget(makeMultiSend("Send", "b"), makeMultiSend("Submit AI prompt", "h")).filter(
      (f) => f.ruleId === "DEGRADED_ACCESSIBLE_NAME",
    ).length,
    0,
  );
});

test("Stage 4B.1 1-to-1 axe-core Shadow DOM selector-drift deduplication removes wrapper false positives without masking real second violations", () => {
  const base = makeTarget({
    axeViolations: [
      {
        ruleId: "aria-command-name",
        impact: "serious",
        description: "Ensure ARIA commands have accessible name",
        targetSignature: "sp-action-menu,#button",
        htmlSnippet:
          '<sp-action-button id="button" class="button" aria-controls="menu" aria-expanded="true"></sp-action-button>',
      },
    ],
  });

  // Same Shadow DOM inner violation under changed host selector "#groups,#button" -> 0 NEW_AXE_VIOLATION
  const headShifted = makeTarget({
    axeViolations: [
      {
        ruleId: "aria-command-name",
        impact: "serious",
        description: "Ensure ARIA commands have accessible name",
        targetSignature: "#groups,#button",
        htmlSnippet:
          '<sp-action-button id="button" class="button" aria-controls="menu" aria-expanded="true"></sp-action-button>',
      },
    ],
  });
  assert.equal(
    diffTarget(base, headShifted).filter((f) => f.ruleId === "NEW_AXE_VIOLATION").length,
    0,
  );

  // Adding a genuine SECOND violation with same rule must still report 1 NEW_AXE_VIOLATION
  const headWithSecond = makeTarget({
    axeViolations: [
      headShifted.axeViolations![0]!,
      {
        ruleId: "aria-command-name",
        impact: "serious",
        description: "Ensure ARIA commands have accessible name",
        targetSignature: "#secondary,#button",
        htmlSnippet:
          '<sp-action-button id="button" class="button" aria-controls="menu2" aria-expanded="true"></sp-action-button>',
      },
    ],
  });
  const secondFindings = diffTarget(base, headWithSecond).filter(
    (f) => f.ruleId === "NEW_AXE_VIOLATION",
  );
  assert.equal(secondFindings.length, 1);

  // Different ruleId on shifted selector must still report 1 NEW_AXE_VIOLATION
  const headDifferentRule = makeTarget({
    axeViolations: [
      {
        ruleId: "aria-valid-attr-value",
        impact: "serious",
        description: "Valid attr",
        targetSignature: "#groups,#button",
        htmlSnippet:
          '<sp-action-button id="button" class="button" aria-controls="menu" aria-expanded="true"></sp-action-button>',
      },
    ],
  });
  assert.equal(
    diffTarget(base, headDifferentRule).filter((f) => f.ruleId === "NEW_AXE_VIOLATION").length,
    1,
  );
});

test("axe semantic fingerprints tolerate a newly named shadow host but preserve distinct controls", () => {
  const violation = (host: string, leaf = "remove") => ({
    ruleId: "button-name", impact: "critical", description: "Buttons need names",
    targetSignature: `${host ? "#" + host : "cart-actions"},#${leaf}`,
    semanticTarget: JSON.stringify(["button", "", ["id", leaf], [host], ""]),
    htmlSnippet: `<button id="${leaf}"></button>`,
  });
  const changes = (before: string, ...after: ReturnType<typeof violation>[]) =>
    diffTarget(makeTarget({ axeViolations: [violation(before)] }), makeTarget({ axeViolations: after }))
      .filter(f => f.ruleId === "NEW_AXE_VIOLATION").length;
  assert.equal(changes("", violation("cart")), 0);
  assert.equal(changes("cart", violation("")), 0);
  assert.equal(changes("cart", violation("wishlist")), 1);
  assert.equal(changes("", violation("cart", "buy")), 1);
  assert.equal(changes("", violation("cart"), violation("wishlist")), 1);
  assert.equal(changes("", { ...violation("cart"), impact: "serious" }), 1);
});

test("Stage 4B.1 remediation: AccName winning source ignores invalid/empty aria-labelledby & <label for>, and enforces fieldset/disabled focusability", async () => {
  // 1A/1B unit checks via normalizeRawAXTree + extractDomMetaFromSnapshot
  const rawAccNodes = normalizeRawAXTree([
    {
      nodeId: "root",
      role: { value: "RootWebArea" },
      childIds: ["r-invalid-lb", "btn-label-for", "btn-disabled-tab0"],
    },
    {
      nodeId: "r-invalid-lb",
      role: { value: "region" },
      name: {
        value: "Fallback Region",
        sources: [
          {
            type: "relatedElement",
            attribute: "aria-labelledby",
            invalid: true,
            attributeValue: { value: "missing-id" },
          },
          {
            type: "attribute",
            attribute: "aria-label",
            value: { value: "Fallback Region" },
          },
        ],
      },
    },
    {
      nodeId: "btn-label-for",
      role: { value: "button" },
      name: {
        value: "Save via label",
        sources: [
          {
            type: "relatedElement",
            nativeSource: "label",
            value: { value: "Save via label" },
          },
        ],
      },
    },
    {
      nodeId: "btn-disabled-tab0",
      role: { value: "button" },
      backendDOMNodeId: 101,
      name: { value: "Blocked" },
      properties: [
        { name: "disabled", value: { value: true } },
        { name: "focusable", value: { value: true } },
      ],
    },
  ], new Map([[101, { tagName: "button", tabIndex: 0, nativeDisabled: true }]]));

  const regionNode = rawAccNodes.find((n) => n.id === "r-invalid-lb");
  assert.equal(regionNode?.nameSource, "attribute");
  assert.equal(regionNode?.labelledByPresent, undefined);

  const labelForBtn = rawAccNodes.find((n) => n.id === "btn-label-for");
  assert.equal(labelForBtn?.nameSource, "relatedElement");
  assert.equal(labelForBtn?.labelledByPresent, undefined, "<label for> must not set labelledByPresent");

  const disabledTab0Btn = rawAccNodes.find((n) => n.id === "btn-disabled-tab0");
  assert.equal(disabledTab0Btn?.nativeDisabled, true);
  assert.equal(disabledTab0Btn?.isFocusable, false, "native disabled must override tabindex=0 focusability");

  // 2C: <fieldset disabled> disables descendants outside its first <legend>, but keeps first <legend> controls enabled
  const fsMeta = extractDomMetaFromSnapshot({
    strings: ["fieldset", "disabled", "", "legend", "button", "input"],
    documents: [
      {
        nodes: {
          parentIndex: [-1, 0, 1, 0, 0],
          nodeName: [0, 3, 4, 3, 5],
          backendNodeId: [200, 201, 202, 203, 204],
          attributes: [[1, 2], [], [], [], []],
        },
      },
    ],
  });
  assert.equal(fsMeta.get(202)?.nativeDisabled, undefined, "control inside first <legend> stays enabled");
  assert.equal(fsMeta.get(204)?.nativeDisabled, true, "control inside <fieldset disabled> is natively disabled");

  // 2A: <button disabled aria-disabled="true"> in head must trigger DISABLED_FOCUSABILITY_CHANGED
  const baseAria = makeTarget({
    axNodes: [
      makeNode({ id: "m0", role: "main", name: "", landmarkPath: [], structuralPath: "main[0]", isInteractive: false, isFocusable: false }),
      makeNode({ id: "b1", role: "button", name: "Submit", disabled: true, ariaDisabled: true, isFocusable: true }),
    ],
  });
  const headBothDisabled = makeTarget({
    axNodes: [
      makeNode({ id: "m0", role: "main", name: "", landmarkPath: [], structuralPath: "main[0]", isInteractive: false, isFocusable: false }),
      makeNode({ id: "h1", role: "button", name: "Submit", disabled: true, nativeDisabled: true, ariaDisabled: true, isFocusable: false }),
    ],
  });
  assert.equal(
    diffTarget(baseAria, headBothDisabled).filter((f) => f.ruleId === "DISABLED_FOCUSABILITY_CHANGED").length,
    1,
  );
});

test("Stage 4B.1 remediation: axe-core Pass 2 preserves distinct instances, stable IDs, and unanchored moves", () => {
  // 3A: fixing #email while introducing new violation on #phone must still emit NEW_AXE_VIOLATION
  const baseEmail = makeTarget({
    axeViolations: [
      {
        ruleId: "label",
        impact: "critical",
        description: "Ensure input has label",
        targetSignature: "#email",
        htmlSnippet: '<input id="email" type="text">',
      },
    ],
  });
  const headPhone = makeTarget({
    axeViolations: [
      {
        ruleId: "label",
        impact: "critical",
        description: "Ensure input has label",
        targetSignature: "#phone",
        htmlSnippet: '<input id="phone" type="text">',
      },
    ],
  });
  assert.equal(
    diffTarget(baseEmail, headPhone).filter((f) => f.ruleId === "NEW_AXE_VIOLATION").length,
    1,
  );

  // 3B: distinct shadow host instances (#menu-1,#button vs #menu-2,#button) must NOT suppress NEW_AXE_VIOLATION
  const baseMenu1 = makeTarget({
    axeViolations: [
      {
        ruleId: "aria-command-name",
        impact: "serious",
        description: "Ensure ARIA commands have accessible name",
        targetSignature: "#menu-1,#button",
        htmlSnippet: '<sp-action-button id="button" class="button"></sp-action-button>',
      },
    ],
  });
  const headMenu2 = makeTarget({
    axeViolations: [
      {
        ruleId: "aria-command-name",
        impact: "serious",
        description: "Ensure ARIA commands have accessible name",
        targetSignature: "#menu-2,#button",
        htmlSnippet: '<sp-action-button id="button" class="button"></sp-action-button>',
      },
    ],
  });
  assert.equal(
    diffTarget(baseMenu1, headMenu2).filter((f) => f.ruleId === "NEW_AXE_VIOLATION").length,
    1,
  );

  // Wrapper refactor around an explicitly anchored light-DOM #submit-btn still deduplicates cleanly
  const baseWrapped = makeTarget({
    axeViolations: [
      {
        ruleId: "color-contrast",
        impact: "serious",
        description: "Contrast",
        targetSignature: "div.old-card > #submit-btn",
        htmlSnippet: '<button id="submit-btn">Save</button>',
      },
    ],
  });
  const headWrapped = makeTarget({
    axeViolations: [
      {
        ruleId: "color-contrast",
        impact: "serious",
        description: "Contrast",
        targetSignature: "section.new-card > #submit-btn",
        htmlSnippet: '<button id="submit-btn">Save</button>',
      },
    ],
  });
  assert.equal(
    diffTarget(baseWrapped, headWrapped).filter((f) => f.ruleId === "NEW_AXE_VIOLATION").length,
    0,
  );

  // Unanchored non-shadow move across sections must still emit NEW_AXE_VIOLATION
  const baseUnanchored = makeTarget({
    axeViolations: [
      {
        ruleId: "button-name",
        impact: "critical",
        description: "Button name",
        targetSignature: "header > button",
        htmlSnippet: "<button></button>",
      },
    ],
  });
  const headUnanchored = makeTarget({
    axeViolations: [
      {
        ruleId: "button-name",
        impact: "critical",
        description: "Button name",
        targetSignature: "footer > button",
        htmlSnippet: "<button></button>",
      },
    ],
  });
  assert.equal(
    diffTarget(baseUnanchored, headUnanchored).filter((f) => f.ruleId === "NEW_AXE_VIOLATION").length,
    1,
  );
});

test("Stage 4B.1 remediation: top-layer/stacking pointer-events:none occlusion, deep Shadow DOM (>8 roots), focus ambient non-perimeter styles, and 2->3 / pipe-delimited duplicates", async () => {
  // 5A/5C focusVisual checks
  const white = makeSolidPng(80, 40, [255, 255, 255]);
  const tinted = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 60; x++) {
        const idx = (y * 80 + x) * 4;
        png.data[idx] = 220;
        png.data[idx + 1] = 220;
        png.data[idx + 2] = 220;
      }
    }
  });
  // 5A: non-perimeter ambient animation mutating opacity/transform must remain inconclusive
  assert.equal(
    analyzeFocusCropPair(tinted, white, {
      isTextInput: false,
      elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
      styleChanged: true,
      changedProperties: ["opacity", "transform"],
      ambientChangedPixels: 45,
    }).classification,
    "inconclusive",
  );
  // 5C: small 1..9px ambient noise without perimeter style change stays inconclusive
  const smallNoise = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    for (let x = 20; x < 28; x++) {
      const idx = (20 * 80 + x) * 4;
      png.data[idx] = 10;
      png.data[idx + 1] = 10;
      png.data[idx + 2] = 10;
    }
  });
  assert.equal(
    analyzeFocusCropPair(smallNoise, white, {
      isTextInput: false,
      elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
      styleChanged: false,
      changedProperties: [],
      ambientChangedPixels: 6,
    }).classification,
    "inconclusive",
  );
  // 5C: low-contrast revealedOnFocus element yields "weak" rather than forced "strong"
  const faintRevealed = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 60; x++) {
        const idx = (y * 80 + x) * 4;
        png.data[idx] = 220;
        png.data[idx + 1] = 220;
        png.data[idx + 2] = 220;
      }
    }
  });
  assert.equal(
    analyzeFocusCropPair(faintRevealed, white, {
      isTextInput: false,
      elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
      styleChanged: true,
      changedProperties: ["clip"],
      revealedOnFocus: true,
    }).classification,
    "weak",
  );

  // 6A/6B/6C duplicate-name checks: 2 -> 3 collapse + "|" inside name
  const mainNode = makeNode({
    id: "m0",
    role: "main",
    name: "",
    landmarkPath: [],
    structuralPath: "main[0]",
    domSelectorHint: "main",
    isInteractive: false,
    isFocusable: false,
  });
  const baseTwoPlusOne = makeTarget({
    axNodes: [
      mainNode,
      makeNode({ id: "b1", name: "Edit | Row", containerKey: "main", structuralPath: "main/button[0]", bounds: { x: 10, y: 10, width: 80, height: 32 } }),
      makeNode({ id: "b2", name: "Edit | Row", containerKey: "main", structuralPath: "main/button[1]", bounds: { x: 10, y: 60, width: 80, height: 32 } }),
      makeNode({ id: "b3", name: "Delete | Row", containerKey: "main", structuralPath: "main/button[2]", bounds: { x: 10, y: 110, width: 80, height: 32 } }),
    ],
  });
  const headThreeDup = makeTarget({
    axNodes: [
      mainNode,
      makeNode({ id: "b1", name: "Edit | Row", containerKey: "main", structuralPath: "main/button[0]", bounds: { x: 10, y: 10, width: 80, height: 32 } }),
      makeNode({ id: "b2", name: "Edit | Row", containerKey: "main", structuralPath: "main/button[1]", bounds: { x: 10, y: 60, width: 80, height: 32 } }),
      makeNode({ id: "b3", name: "Edit | Row", containerKey: "main", structuralPath: "main/button[2]", bounds: { x: 10, y: 110, width: 80, height: 32 } }),
    ],
  });
  const collapseFindings = diffTarget(baseTwoPlusOne, headThreeDup).filter(
    (f) => f.ruleId === "DEGRADED_ACCESSIBLE_NAME",
  );
  assert.equal(collapseFindings.length, 1);
  assert.ok(collapseFindings[0]!.summary.includes("edit | row"), "Pipe inside name must not truncate summary");

  // 6C: duplicated sibling buttons withheld by alignAXNodes into ambiguousMatches must NOT trigger false DEGRADED_ACCESSIBLE_NAME
  const ambigBase = makeTarget({
    axNodes: [
      mainNode,
      makeNode({ id: "b1", name: "Remove", containerKey: "main", structuralPath: "main/button[0]", bounds: { x: 20, y: 20, width: 80, height: 32 } }),
      makeNode({ id: "b2", name: "Remove", containerKey: "main", structuralPath: "main/button[1]", bounds: { x: 120, y: 20, width: 80, height: 32 } }),
    ],
  });
  const ambigHead = makeTarget({
    axNodes: [
      mainNode,
      // Container renamed + positions slightly swapped causing near-tie ambiguity in alignAXNodes
      makeNode({ id: "h1", name: "Remove", containerKey: "section@main", structuralPath: "main/button[0]", bounds: { x: 118, y: 22, width: 80, height: 32 } }),
      makeNode({ id: "h2", name: "Remove", containerKey: "section@main", structuralPath: "main/button[1]", bounds: { x: 22, y: 22, width: 80, height: 32 } }),
    ],
  });
  assert.equal(
    diffTarget(ambigBase, ambigHead).filter((f) => f.ruleId === "DEGRADED_ACCESSIBLE_NAME").length,
    0,
  );

  // 4A/4B/4C browser DOM probe checks: watermark behind top-layer <dialog>, pointer-events:none target, depth-10 shadow DOM,
  // plus position:relative non-stacking wrapper around z-index:1000 dialog and high-z inside position:relative
  await withTempStorybook(
    {
      "index.json": JSON.stringify({
        v: 5,
        entries: {
          "s4b1--top-layer-watermark": { id: "s4b1--top-layer-watermark", title: "S4B1", name: "TopLayerWatermark", type: "story" },
          "s4b1--rel-wrapper-dialog": { id: "s4b1--rel-wrapper-dialog", title: "S4B1", name: "RelWrapperDialog", type: "story" },
          "s4b1--rel-wrapper-fg-overlay": { id: "s4b1--rel-wrapper-fg-overlay", title: "S4B1", name: "RelWrapperFgOverlay", type: "story" },
          "s4b1--pointer-none-btn": { id: "s4b1--pointer-none-btn", title: "S4B1", name: "PointerNoneBtn", type: "story" },
          "s4b1--deep-shadow-10": { id: "s4b1--deep-shadow-10", title: "S4B1", name: "DeepShadow10", type: "story" },
        },
      }),
      "iframe.html": `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><style>
        body { margin: 0; background: #fff; font-family: system-ui, sans-serif; }
        button:focus-visible { outline: 3px solid #1d4ed8; outline-offset: 2px; }
      </style></head><body><div id="storybook-root"></div><script>
        const id = new URLSearchParams(location.search).get('id');
        const root = document.getElementById('storybook-root');

        if (id === 's4b1--top-layer-watermark') {
          root.innerHTML = '<main><dialog id="top-dlg"><button id="dlg-ok">Confirm Top Layer</button></dialog><div class="wm" style="position: fixed; inset: 0; pointer-events: none; background: rgba(0,0,0,0.08); z-index: 9999;"></div></main>';
          document.getElementById('top-dlg').showModal();
        } else if (id === 's4b1--rel-wrapper-dialog') {
          root.innerHTML = '<main style="position: relative;"><div role="dialog" style="position: fixed; inset: 0; background: #fff; z-index: 1000;"><button id="rel-dlg-ok" style="margin: 24px; width: 140px; height: 36px;">Dialog Action</button></div></main><div class="bg-wm" style="position: fixed; inset: 0; pointer-events: none; background: rgba(0,0,0,0.08); z-index: 1;"></div>';
        } else if (id === 's4b1--rel-wrapper-fg-overlay') {
          root.innerHTML = '<main><button id="outside-btn" style="position: relative; z-index: 10; margin: 24px; width: 140px; height: 36px;">Behind Overlay</button><div style="position: relative;"><div class="fg-wm" style="position: fixed; inset: 0; pointer-events: none; background: rgba(0,0,0,0.4); z-index: 100;"></div></div></main>';
        } else if (id === 's4b1--pointer-none-btn') {
          root.innerHTML = '<main><button id="pass-btn" style="margin: 24px; width: 120px; height: 36px; pointer-events: none;">PassThrough</button></main>';
        } else if (id === 's4b1--deep-shadow-10') {
          const main = document.createElement('main');
          let hostParent = main;
          for (let d = 0; d < 10; d++) {
            const host = document.createElement('div');
            const sr = host.attachShadow({ mode: 'open' });
            hostParent.appendChild(host);
            if (d === 9) {
              const style = document.createElement('style');
              style.textContent = '.bg { position: fixed; inset: 0; background: rgba(0,0,0,0.2); z-index: 1; } button { position: relative; z-index: 2; width: 120px; height: 36px; }';
              const bg = document.createElement('div');
              bg.className = 'bg';
              const btn = document.createElement('button');
              btn.id = 'deep-btn';
              btn.textContent = 'Deep Shadow';
              sr.append(style, bg, btn);
            } else {
              const inner = document.createElement('div');
              sr.appendChild(inner);
              hostParent = inner;
            }
          }
          root.appendChild(main);
        }
      </script></body></html>`,
    },
    async (sbDir) => {
      const cap = await runCapture({ storybook: sbDir, withAxe: false, enableStaticAssetCache: false });

      const wmTarget = cap.targets.find((t) => t.id === "s4b1--top-layer-watermark");
      const wmStop = wmTarget?.keyboard.stops.find((s) => s.name === "Confirm Top Layer");
      assert.ok(wmStop);
      assert.equal(wmStop.occlusion, "none", "pointer-events:none overlay outside top-layer must not occlude :modal button");

      const relDlgTarget = cap.targets.find((t) => t.id === "s4b1--rel-wrapper-dialog");
      const relDlgStop = relDlgTarget?.keyboard.stops.find((s) => s.name === "Dialog Action");
      assert.ok(relDlgStop);
      assert.equal(relDlgStop.occlusion, "none", "position:relative wrapper must not mask child z-index:1000 dialog against lower z-index:1 overlay");

      const relFgTarget = cap.targets.find((t) => t.id === "s4b1--rel-wrapper-fg-overlay");
      const relFgStop = relFgTarget?.keyboard.stops.find((s) => s.name === "Behind Overlay");
      assert.ok(relFgStop);
      assert.equal(relFgStop.occlusion, "full", "position:relative wrapper around z-index:100 pointer-events:none overlay must still occlude z-index:10 button");

      const pnTarget = cap.targets.find((t) => t.id === "s4b1--pointer-none-btn");
      const pnStop = pnTarget?.keyboard.stops.find((s) => s.name === "PassThrough");
      assert.ok(pnStop);
      assert.equal(pnStop.occlusion, "none", "pointer-events:none button must not report background <main>/<body> as occluder");

      const deepTarget = cap.targets.find((t) => t.id === "s4b1--deep-shadow-10");
      const deepStop = deepTarget?.keyboard.stops.find((s) => s.name === "Deep Shadow");
      assert.ok(deepStop);
      assert.equal(deepStop.occlusion, "none", "10-level nested Shadow DOM button above .bg must report occlusion=none");
    },
  );
});
