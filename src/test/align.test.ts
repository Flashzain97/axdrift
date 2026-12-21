import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRawAXTree, isVolatileId } from "../capture/axTree.js";
import { alignAXNodes } from "../diff/align.js";
import type { ClickableElement, NormalizedAXNode } from "../types.js";

function makeNode(partial: Partial<NormalizedAXNode>): NormalizedAXNode {
  return {
    id: partial.id ?? "1",
    role: partial.role ?? "button",
    name: partial.name ?? "Save",
    landmarkPath: partial.landmarkPath ?? ["main"],
    structuralPath: partial.structuralPath ?? "main/button[0]",
    containerKey: partial.containerKey ?? "main",
    domSelectorHint: partial.domSelectorHint ?? "button",
    isInteractive: partial.isInteractive ?? true,
    isTextInput: partial.isTextInput ?? false,
    isFocusable: partial.isFocusable ?? true,
    ...partial,
  };
}

test("isVolatileId detects generated React/Radix/UUID ids and preserves semantic ids", () => {
  assert.equal(isVolatileId(":r1a:"), true);
  assert.equal(isVolatileId("radix-:r4:"), true);
  assert.equal(isVolatileId("a1b2c3d4-1234-5678"), true);
  assert.equal(isVolatileId("save-profile-btn"), false);
});

test("normalizeRawAXTree collapses generic wrappers cleanly", () => {
  const nodes = normalizeRawAXTree([
    { nodeId: "0", role: { value: "RootWebArea" }, childIds: ["1"] },
    { nodeId: "1", role: { value: "main" }, childIds: ["2"] },
    { nodeId: "2", role: { value: "generic" }, childIds: ["3"] },
    { nodeId: "3", role: { value: "generic" }, childIds: ["4"] },
    {
      nodeId: "4",
      role: { value: "button" },
      name: { value: "Save" },
      properties: [{ name: "focusable", value: { value: true } }],
    },
  ]);

  assert.equal(nodes.length, 2);
  const btn = nodes.find((n) => n.role === "button");
  assert.ok(btn);
  assert.deepEqual(btn.landmarkPath, ["main"]);
  assert.equal(btn.structuralPath, "main/button[0]");
});

test("alignAXNodes matches copy-edited buttons across wrapper refactor", () => {
  const base = [
    makeNode({
      id: "b1",
      role: "button",
      name: "Save",
      bounds: { x: 20, y: 40, width: 80, height: 32 },
    }),
  ];
  const head = [
    makeNode({
      id: "h1",
      role: "button",
      name: "Save Changes",
      bounds: { x: 22, y: 42, width: 110, height: 32 },
    }),
  ];

  const res = alignAXNodes(base, head, []);
  assert.equal(res.matchedPairs.length, 1);
  assert.equal(res.roleDowngrades.length, 0);
  assert.equal(res.unmatchedBase.length, 0);
});

test("alignAXNodes detects interactive button downgraded to clickable div", () => {
  const base = [
    makeNode({
      id: "b1",
      role: "button",
      name: "Checkout",
      bounds: { x: 20, y: 100, width: 100, height: 36 },
    }),
  ];
  const headClickables: ClickableElement[] = [
    {
      signature: "div.btn-fake",
      tagName: "div",
      role: "generic",
      name: "Checkout",
      domSelectorHint: "div.btn-fake",
      landmarkPath: ["main"],
      bounds: { x: 20, y: 100, width: 100, height: 36 },
      reason: "onclick",
    },
  ];

  const res = alignAXNodes(base, [], headClickables);
  assert.equal(res.matchedPairs.length, 0);
  assert.equal(res.roleDowngrades.length, 1);
  assert.equal(res.roleDowngrades[0].headClickable.tagName, "div");
});

test("alignAXNodes rejects Tier 2 match when stableIds conflict", () => {
  const base = [
    makeNode({
      id: "b1",
      role: "button",
      name: "Delete Account",
      stableId: "delete-account",
      structuralPath: "main/button[0]",
      bounds: { x: 20, y: 40, width: 120, height: 32 },
    }),
  ];
  const head = [
    makeNode({
      id: "h1",
      role: "button",
      name: "Export CSV",
      stableId: "export-csv",
      structuralPath: "main/button[0]",
      bounds: { x: 20, y: 40, width: 120, height: 32 },
    }),
  ];

  const res = alignAXNodes(base, head, []);
  assert.equal(res.matchedPairs.length, 0);
  assert.equal(res.unmatchedBase.length, 1);
  assert.equal(res.unmatchedHead.length, 1);
});

test("alignAXNodes emits ambiguousMatches on near-tie without forcing wrong match", () => {
  const base = [
    makeNode({
      id: "b1",
      role: "button",
      name: "Old Action",
      structuralPath: "main/div/button[0]",
      bounds: { x: 20, y: 40, width: 100, height: 32 },
    }),
  ];
  const head = [
    makeNode({
      id: "h1",
      role: "button",
      name: "Alpha Action",
      structuralPath: "main/section/button[0]",
      bounds: { x: 25, y: 40, width: 100, height: 32 },
    }),
    makeNode({
      id: "h2",
      role: "button",
      name: "Beta Action",
      structuralPath: "main/section/button[1]",
      bounds: { x: 30, y: 45, width: 100, height: 32 },
    }),
  ];

  const res = alignAXNodes(base, head, []);
  assert.equal(res.matchedPairs.length, 0);
  assert.equal(res.ambiguousMatches.length, 1);
  assert.equal(res.ambiguousMatches[0].candidates.length, 2);
});


test("alignAXNodes rejects Tier 3 role downgrade when names clearly differ", () => {
  const base = [
    makeNode({
      id: "b1",
      role: "button",
      name: "Delete Account",
      bounds: { x: 20, y: 100, width: 100, height: 36 },
    }),
  ];
  const headClickables: ClickableElement[] = [
    {
      signature: "div.promo-card",
      tagName: "div",
      role: "generic",
      name: "Upgrade Banner",
      domSelectorHint: "div.promo-card",
      landmarkPath: ["main"],
      bounds: { x: 25, y: 105, width: 100, height: 36 },
      reason: "cursor_pointer",
    },
  ];

  const res = alignAXNodes(base, [], headClickables);
  assert.equal(res.roleDowngrades.length, 0);
});

test("isVolatileId preserves 4-digit semantic IDs while alignAXNodes detects presentation downgrade", () => {
  assert.equal(isVolatileId("year-2024"), false);
  assert.equal(isVolatileId("port-8080"), false);

  const base = [
    makeNode({
      id: "b1",
      role: "button",
      name: "Submit Order",
      bounds: { x: 20, y: 100, width: 110, height: 36 },
    }),
  ];
  const headClickables: ClickableElement[] = [
    {
      signature: "div|Submit Order|||html[0]>body[1]>main[0]>div[0]",
      tagName: "div",
      role: "presentation",
      name: "Submit Order",
      domSelectorHint: "div.btn",
      landmarkPath: ["main"],
      bounds: { x: 20, y: 100, width: 110, height: 36 },
      reason: "onclick",
    },
  ];
  const res = alignAXNodes(base, [], headClickables);
  assert.equal(res.roleDowngrades.length, 1);
});

test("Hungarian assignment prevents shifted sibling from stealing downgraded sibling in nav or tablist", () => {
  const base = [
    makeNode({
      id: "b0",
      role: "link",
      name: "Features",
      landmarkPath: ["navigation"],
      structuralPath: "navigation/link[0]",
      bounds: { x: 10, y: 10, width: 70, height: 24 },
    }),
    makeNode({
      id: "b1",
      role: "link",
      name: "Pricing",
      landmarkPath: ["navigation"],
      structuralPath: "navigation/link[1]",
      bounds: { x: 90, y: 10, width: 70, height: 24 },
    }),
    makeNode({
      id: "b2",
      role: "link",
      name: "Docs",
      landmarkPath: ["navigation"],
      structuralPath: "navigation/link[2]",
      bounds: { x: 170, y: 10, width: 70, height: 24 },
    }),
  ];
  const head = [
    makeNode({
      id: "h0",
      role: "link",
      name: "Features",
      landmarkPath: ["navigation"],
      structuralPath: "navigation/link[0]",
      bounds: { x: 10, y: 10, width: 70, height: 24 },
    }),
    makeNode({
      id: "h2",
      role: "link",
      name: "Docs",
      landmarkPath: ["navigation"],
      structuralPath: "navigation/link[1]",
      bounds: { x: 110, y: 10, width: 70, height: 24 },
    }),
  ];
  const headClickables: ClickableElement[] = [
    {
      signature: "span|Pricing|||navigation>span[0]",
      tagName: "span",
      role: "generic",
      name: "Pricing",
      domSelectorHint: "span.fake-link",
      landmarkPath: ["navigation"],
      bounds: { x: 90, y: 10, width: 70, height: 24 },
      reason: "onclick",
    },
  ];

  const res = alignAXNodes(base, head, headClickables);
  assert.equal(res.matchedPairs.length, 2);
  assert.equal(res.matchedPairs.find((p) => p.base.id === "b2")?.head.id, "h2");
  assert.equal(res.roleDowngrades.length, 1);
  assert.equal(res.roleDowngrades[0]!.base.name, "Pricing");
});

test("Asymmetric stableId and cross-container heading guards block false match across deleted section", () => {
  const base = [
    makeNode({
      id: "bh1",
      role: "heading",
      name: "Beta Telemetry",
      stableId: "beta-h",
      containerKey: "article@main[0]>article[0]",
      structuralPath: "main/heading[0]",
      bounds: { x: 20, y: 40, width: 160, height: 28 },
      isInteractive: false,
      isFocusable: false,
    }),
  ];
  const head = [
    makeNode({
      id: "hh1",
      role: "heading",
      name: "v4.2 Changelog",
      containerKey: "section@main[0]>section[0]",
      structuralPath: "main/heading[0]",
      bounds: { x: 20, y: 42, width: 160, height: 28 },
      isInteractive: false,
      isFocusable: false,
    }),
  ];

  const res = alignAXNodes(base, head, []);
  assert.equal(res.matchedPairs.length, 0);
});

test("alignAXNodes detects symmetric renamed swap ambiguity, renamed identical-label matching, and cross-landmark label refinement", () => {
  // 1. Symmetric swapped identical-label buttons with renamed IDs -> ambiguousMatches
  const baseSwap = [
    makeNode({
      id: "bs1",
      role: "button",
      name: "Pane Control",
      stableId: "slot-alpha",
      structuralPath: "main/section/button[0]",
      bounds: { x: 20, y: 40, width: 100, height: 32 },
    }),
    makeNode({
      id: "bs2",
      role: "button",
      name: "Pane Control",
      stableId: "slot-beta",
      structuralPath: "main/section/button[1]",
      bounds: { x: 140, y: 40, width: 100, height: 32 },
    }),
  ];
  const headSwap = [
    makeNode({
      id: "hs1",
      role: "button",
      name: "Pane Control",
      stableId: "node-k1",
      structuralPath: "main/section/button[0]",
      bounds: { x: 140, y: 40, width: 100, height: 32 },
    }),
    makeNode({
      id: "hs2",
      role: "button",
      name: "Pane Control",
      stableId: "node-k2",
      structuralPath: "main/section/button[1]",
      bounds: { x: 20, y: 40, width: 100, height: 32 },
    }),
  ];
  const swapRes = alignAXNodes(baseSwap, headSwap, []);
  assert.ok(swapRes.ambiguousMatches.length >= 1, "Swapped symmetric renamed buttons should emit ambiguousMatches");

  // 2. Single input renamed ID without other ambiguous partners still aligns when bounds/role/path agree
  const baseRename = [
    makeNode({
      id: "bi1",
      role: "textbox",
      name: "Billing Email",
      stableId: "billing-email",
      structuralPath: "main/form/textbox[0]",
      bounds: { x: 20, y: 40, width: 200, height: 32 },
    }),
  ];
  const headRename = [
    makeNode({
      id: "hi1",
      role: "textbox",
      name: "Billing Email",
      stableId: "contact-email",
      structuralPath: "main/form/textbox[0]",
      bounds: { x: 20, y: 40, width: 200, height: 32 },
    }),
  ];
  const renameRes = alignAXNodes(baseRename, headRename, []);
  assert.equal(renameRes.matchedPairs.length, 1);

  // 3. Landmark aria-label refinement aligns surviving navigation links via Tier 2.5 skeleton
  const baseNav = [
    makeNode({
      id: "bn1",
      role: "link",
      name: "Pricing",
      landmarkPath: ["navigation:Nav"],
      structuralPath: "navigation/link[0]",
      bounds: { x: 20, y: 12, width: 70, height: 24 },
    }),
  ];
  const headNav = [
    makeNode({
      id: "hn1",
      role: "link",
      name: "Pricing",
      landmarkPath: ["navigation:Primary Navigation"],
      structuralPath: "navigation/link[0]",
      bounds: { x: 20, y: 12, width: 70, height: 24 },
    }),
  ];
  const navRes = alignAXNodes(baseNav, headNav, []);
  assert.equal(navRes.matchedPairs.length, 1);
  assert.equal(navRes.unmatchedBase.length, 0);
});

test("Middle-card deletion shifting an un-ID'd identical-name sibling aligns cleanly without firm-match ambiguity collision", () => {
  const base = [
    makeNode({
      id: "ba1",
      role: "button",
      name: "Configure",
      landmarkPath: ["main"],
      structuralPath: "main/article[0]/button[0]",
      bounds: { x: 24, y: 140, width: 96, height: 34 },
    }),
    makeNode({
      id: "ba2",
      role: "button",
      name: "Open",
      landmarkPath: ["main"],
      structuralPath: "main/article[1]/button[0]",
      bounds: { x: 24, y: 260, width: 80, height: 34 },
    }),
    makeNode({
      id: "ba3",
      role: "button",
      name: "Configure",
      landmarkPath: ["main"],
      structuralPath: "main/article[2]/button[0]",
      bounds: { x: 24, y: 380, width: 96, height: 34 },
    }),
  ];
  const head = [
    makeNode({
      id: "ha1",
      role: "button",
      name: "Configure",
      landmarkPath: ["main"],
      structuralPath: "main/article[0]/button[0]",
      bounds: { x: 24, y: 140, width: 96, height: 34 },
    }),
    makeNode({
      id: "ha3",
      role: "button",
      name: "Configure",
      landmarkPath: ["main"],
      structuralPath: "main/article[1]/button[0]",
      bounds: { x: 24, y: 260, width: 96, height: 34 },
    }),
  ];

  const res = alignAXNodes(base, head, []);
  assert.equal(res.ambiguousMatches.length, 0, "Shifted identical sibling must not collide with firm stationary match");
  assert.equal(res.matchedPairs.length, 2);
  assert.equal(res.matchedPairs.find((p) => p.base.id === "ba3")?.head.id, "ha3");
  assert.deepEqual(
    res.unmatchedBase.map((n) => n.id),
    ["ba2"],
  );
});
