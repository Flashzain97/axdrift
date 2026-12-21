import test from "node:test";
import assert from "node:assert/strict";
import { PNG } from "pngjs";
import { analyzeFocusCropPair, contrastRatio } from "../capture/focusVisual.js";

function makeSolidPng(
  width: number,
  height: number,
  bg: [number, number, number],
  drawFn?: (png: PNG) => void
): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      png.data[idx] = bg[0];
      png.data[idx + 1] = bg[1];
      png.data[idx + 2] = bg[2];
      png.data[idx + 3] = 255;
    }
  }
  if (drawFn) drawFn(png);
  return PNG.sync.write(png);
}

function setPixel(png: PNG, x: number, y: number, rgb: [number, number, number]): void {
  const idx = (y * png.width + x) * 4;
  png.data[idx] = rgb[0];
  png.data[idx + 1] = rgb[1];
  png.data[idx + 2] = rgb[2];
  png.data[idx + 3] = 255;
}

test("contrastRatio computes accurate WCAG 2.1 ratio", () => {
  const bw = contrastRatio(0, 0, 0, 255, 255, 255);
  assert.ok(Math.abs(bw - 21) < 0.01);
  const same = contrastRatio(120, 120, 120, 120, 120, 120);
  assert.equal(same, 1);
});

test("the 3:1 boundary uses unrounded contrast on a substantial perimeter ring", () => {
  const resting = makeSolidPng(80, 40, [255, 255, 255]);
  for (const gray of [148, 149, 200]) {
    const focused = makeSolidPng(80, 40, [255, 255, 255], (png) => {
      for (let x = 6; x <= 73; x++) {
        for (const y of [6, 7, 32, 33]) setPixel(png, x, y, [gray, gray, gray]);
      }
    });
    const result = analyzeFocusCropPair(focused, resting, {
      isTextInput: false, styleChanged: true, changedProperties: ["outlineColor"],
      elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    });
    assert.equal(result.classification, gray === 148 ? "strong" : "weak");
    if (gray === 149) assert.ok(result.p75ContrastRatio > 2.995 && result.p75ContrastRatio < 3);
  }
});

test("analyzeFocusCropPair classifies high-contrast perimeter ring as strong", () => {
  const unfocused = makeSolidPng(80, 40, [255, 255, 255]);
  const focused = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    // Draw 2px dark blue ring around padding box (x: 6..73, y: 6..33)
    for (let x = 6; x <= 73; x++) {
      for (const y of [6, 7, 32, 33]) setPixel(png, x, y, [0, 60, 180]);
    }
    for (let y = 6; y <= 33; y++) {
      for (const x of [6, 7, 72, 73]) setPixel(png, x, y, [0, 60, 180]);
    }
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["outlineStyle", "outlineColor"],
  });

  assert.equal(res.classification, "strong");
  assert.ok(res.p90ContrastRatio >= 3.0);
  assert.ok(res.perimeterChangedPixels > 100);
});

test("analyzeFocusCropPair classifies faint 1.4:1 ring as weak", () => {
  const unfocused = makeSolidPng(80, 40, [255, 255, 255]);
  const focused = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    // Light gray #d6d6d6 vs #ffffff (~1.45:1 contrast)
    for (let x = 6; x <= 73; x++) {
      for (const y of [6, 7, 32, 33]) setPixel(png, x, y, [214, 214, 214]);
    }
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["outlineColor"],
  });

  assert.equal(res.classification, "weak");
  assert.ok(res.p90ContrastRatio < 3.0);
});

test("analyzeFocusCropPair classifies interior-only caret on text input as caret_only", () => {
  const unfocused = makeSolidPng(120, 40, [255, 255, 255]);
  const focused = makeSolidPng(120, 40, [255, 255, 255], (png) => {
    // Draw a 2x16 black text caret strictly inside the input interior
    for (let y = 12; y < 28; y++) {
      setPixel(png, 18, y, [0, 0, 0]);
      setPixel(png, 19, y, [0, 0, 0]);
    }
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: true,
    elementBoxWithinCrop: { x: 8, y: 8, width: 104, height: 24 },
    styleChanged: false,
    changedProperties: [],
  });

  assert.equal(res.classification, "caret_only");
  assert.equal(res.perimeterChangedPixels, 0);
  assert.equal(res.interiorChangedPixels, 32);
});

test("analyzeFocusCropPair classifies identical pixels as none", () => {
  const unfocused = makeSolidPng(60, 32, [240, 240, 240]);
  const focused = makeSolidPng(60, 32, [240, 240, 240]);

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 44, height: 16 },
    styleChanged: false,
    changedProperties: [],
  });

  assert.equal(res.classification, "none");
  assert.equal(res.changedPixels, 0);
});

test("analyzeFocusCropPair still classifies caret_only when non-ring styleChanged is true", () => {
  const unfocused = makeSolidPng(120, 40, [255, 255, 255]);
  const focused = makeSolidPng(120, 40, [255, 255, 255], (png) => {
    for (let y = 12; y < 28; y++) {
      setPixel(png, 20, y, [0, 0, 0]);
      setPixel(png, 21, y, [0, 0, 0]);
    }
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: true,
    elementBoxWithinCrop: { x: 8, y: 8, width: 104, height: 24 },
    styleChanged: true,
    changedProperties: ["color"],
  });

  assert.equal(res.classification, "caret_only");
});

test("analyzeFocusCropPair does not classify mostly-faint ring with 15% dark edge as strong", () => {
  const unfocused = makeSolidPng(80, 40, [255, 255, 255]);
  const focused = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    // 85% faint low-contrast border (~1.45:1)
    for (let x = 6; x <= 73; x++) {
      for (const y of [6, 7, 32, 33]) setPixel(png, x, y, [214, 214, 214]);
    }
    // Only small top-left corner pixels dark
    for (let x = 6; x <= 18; x++) {
      setPixel(png, x, 6, [0, 0, 0]);
    }
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["outlineColor"],
  });

  assert.notEqual(res.classification, "strong");
});

import { countAmbientChangedPixels, cropPngBuffer } from "../capture/focusVisual.js";

test("cropPngBuffer extracts exact dimensions and countAmbientChangedPixels detects animated region", () => {
  const frameA = makeSolidPng(100, 80, [255, 255, 255]);
  const frameB = makeSolidPng(100, 80, [255, 255, 255], (png) => {
    for (let y = 10; y < 20; y++) {
      for (let x = 10; x < 20; x++) {
        setPixel(png, x, y, [0, 0, 0]);
      }
    }
  });

  const cropped = PNG.sync.read(cropPngBuffer(frameB, { x: 8, y: 8, width: 20, height: 20 }));
  assert.equal(cropped.width, 20);
  assert.equal(cropped.height, 20);
  assert.equal(countAmbientChangedPixels(frameA, frameB, { x: 8, y: 8, width: 20, height: 20 }), 100);
});

test("analyzeFocusCropPair classifies animated background without CSS focus style change as inconclusive", () => {
  const unfocused = makeSolidPng(80, 40, [255, 255, 255]);
  const focused = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    for (let x = 6; x <= 30; x++) setPixel(png, x, 6, [50, 50, 50]);
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: false,
    changedProperties: [],
    ambientChangedPixels: 25,
  });

  assert.equal(res.classification, "inconclusive");
});

test("analyzeFocusCropPair classifies focus-revealed element as strong", () => {
  const unfocused = makeSolidPng(80, 40, [255, 255, 255]);
  const focused = makeSolidPng(80, 40, [255, 255, 255], (png) => {
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 60; x++) setPixel(png, x, y, [17, 24, 39]);
    }
  });

  const res = analyzeFocusCropPair(focused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["clip"],
    revealedOnFocus: true,
  });

  assert.equal(res.classification, "strong");
});

test("analyzeFocusCropPair credits adjacent outer-surface contrast when focus swaps existing border color, while keeping faint border swaps weak", () => {
  // Card box is 8..71 x 8..31 inside 80x40 white (#ffffff) crop.
  // Resting border (top edge y=8,9) is #94a3b8; focused swaps border to #1d4ed8 (6.70:1 vs #ffffff, 2.61:1 vs #94a3b8).
  const drawBorder = (png: PNG, rgb: [number, number, number]) => {
    for (let x = 8; x < 72; x++) {
      for (const y of [8, 9, 30, 31]) setPixel(png, x, y, rgb);
    }
    for (let y = 8; y < 32; y++) {
      for (const x of [8, 9, 70, 71]) setPixel(png, x, y, rgb);
    }
  };

  const unfocused = makeSolidPng(80, 40, [255, 255, 255], (png) => drawBorder(png, [148, 163, 184]));
  const strongFocused = makeSolidPng(80, 40, [255, 255, 255], (png) => drawBorder(png, [29, 78, 216]));
  const weakFocused = makeSolidPng(80, 40, [255, 255, 255], (png) => drawBorder(png, [214, 214, 214]));

  const strongRes = analyzeFocusCropPair(strongFocused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["ancestor:borderColor"],
  });
  assert.equal(strongRes.classification, "strong");
  assert.ok(strongRes.p75ContrastRatio >= 3.0);

  const weakRes = analyzeFocusCropPair(weakFocused, unfocused, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["ancestor:borderColor"],
  });
  assert.equal(weakRes.classification, "weak");

  // Dark resting border (#000000) degrading to faint focus border (#cbd5e1) on white (#ffffff) must be caught as weak
  const darkResting = makeSolidPng(80, 40, [255, 255, 255], (png) => drawBorder(png, [0, 0, 0]));
  const faintSwap = makeSolidPng(80, 40, [255, 255, 255], (png) => drawBorder(png, [203, 213, 225]));
  const darkToFaintRes = analyzeFocusCropPair(faintSwap, darkResting, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 64, height: 24 },
    styleChanged: true,
    changedProperties: ["borderTopColor", "borderBottomColor"],
  });
  assert.equal(darkToFaintRes.classification, "weak");

  // Pre-filled text input selecting >160 interior text pixels on Tab without perimeter style change -> caret_only
  const emptyInput = makeSolidPng(160, 40, [255, 255, 255]);
  const selectedInput = makeSolidPng(160, 40, [255, 255, 255], (png) => {
    for (let y = 14; y < 28; y++) {
      for (let x = 20; x < 90; x++) setPixel(png, x, y, [59, 130, 246]);
    }
  });
  const selectionCaretRes = analyzeFocusCropPair(selectedInput, emptyInput, {
    isTextInput: true,
    elementBoxWithinCrop: { x: 8, y: 8, width: 144, height: 24 },
    styleChanged: false,
    changedProperties: [],
  });
  assert.equal(selectionCaretRes.classification, "caret_only");
});

test("Stage 4A.1 focusVisual: outer-margin ring resists translucent interior fill and contiguous full-side indicator bars classify strong while partial fragments remain weak", () => {
  // 1. Translucent white focus fill inside a 48x32 dark-teal button should NOT dilute a bright white 2px outer outline.
  // Outer background: #0f766e (dark teal [15, 118, 110]); resting button: #115e59; box: x=10..58, y=10..42
  const unfocusedTranslucent = makeSolidPng(72, 56, [15, 118, 110], (png) => {
    for (let y = 10; y < 42; y++) {
      for (let x = 10; x < 58; x++) setPixel(png, x, y, [17, 94, 89]);
    }
  });
  const focusedTranslucent = makeSolidPng(72, 56, [15, 118, 110], (png) => {
    // Low-contrast translucent inner fill (~1.25:1 against resting #115e59) covering box border edges
    for (let y = 10; y < 42; y++) {
      for (let x = 10; x < 58; x++) setPixel(png, x, y, [38, 112, 108]);
    }
    // Crisp white outer focus outline strictly outside box (x: 7..60, y: 7..44 -> >= 5:1 vs #0f766e)
    for (let x = 7; x <= 60; x++) {
      for (const y of [7, 8, 43, 44]) setPixel(png, x, y, [255, 255, 255]);
    }
    for (let y = 7; y <= 44; y++) {
      for (const x of [7, 8, 59, 60]) setPixel(png, x, y, [255, 255, 255]);
    }
  });
  const translucentRes = analyzeFocusCropPair(focusedTranslucent, unfocusedTranslucent, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 10, y: 10, width: 48, height: 32 },
    styleChanged: true,
    changedProperties: ["outlineStyle", "outlineColor", "backgroundColor"],
  });
  assert.equal(translucentRes.classification, "strong");
  assert.ok(translucentRes.p75ContrastRatio >= 3.0);

  // 2. Full-height crisp blue left focus bar (#0265dc, ~5.5:1 on white) + light gray hover fill (#f0f0f0, ~1.14:1)
  const unfocusedMenu = makeSolidPng(128, 44, [255, 255, 255]);
  const focusedMenuBar = makeSolidPng(128, 44, [255, 255, 255], (png) => {
    // Subtle hover/focus background across the entire menu row
    for (let y = 8; y < 34; y++) {
      for (let x = 8; x < 120; x++) setPixel(png, x, y, [240, 240, 240]);
    }
    // Contiguous 2px vertical #0265dc indicator bar along 100% of left edge
    for (let y = 8; y < 34; y++) {
      setPixel(png, 8, y, [2, 101, 220]);
      setPixel(png, 9, y, [2, 101, 220]);
    }
  });
  const menuBarRes = analyzeFocusCropPair(focusedMenuBar, unfocusedMenu, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 112, height: 26 },
    styleChanged: true,
    changedProperties: ["boxShadow", "backgroundColor"],
  });
  assert.equal(menuBarRes.classification, "strong");
  assert.ok(menuBarRes.p75ContrastRatio >= 3.0);

  // 3. Faint single-side bar (#cbd5e1 ~1.48:1) MUST remain weak
  const focusedFaintBar = makeSolidPng(128, 44, [255, 255, 255], (png) => {
    for (let y = 8; y < 34; y++) {
      setPixel(png, 8, y, [203, 213, 225]);
      setPixel(png, 9, y, [203, 213, 225]);
    }
  });
  const faintBarRes = analyzeFocusCropPair(focusedFaintBar, unfocusedMenu, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 112, height: 26 },
    styleChanged: true,
    changedProperties: ["borderLeftColor"],
  });
  assert.equal(faintBarRes.classification, "weak");

  // 4. Short 25% partial dark edge corner on top of faint box fill MUST NOT promote to strong
  const focusedShortCorner = makeSolidPng(128, 44, [255, 255, 255], (png) => {
    for (let y = 8; y < 34; y++) {
      for (let x = 8; x < 120; x++) setPixel(png, x, y, [235, 235, 235]);
    }
    for (let y = 8; y < 14; y++) {
      setPixel(png, 8, y, [0, 0, 0]);
      setPixel(png, 9, y, [0, 0, 0]);
    }
  });
  const shortCornerRes = analyzeFocusCropPair(focusedShortCorner, unfocusedMenu, {
    isTextInput: false,
    elementBoxWithinCrop: { x: 8, y: 8, width: 112, height: 26 },
    styleChanged: true,
    changedProperties: ["borderLeftColor", "backgroundColor"],
  });
  assert.notEqual(shortCornerRes.classification, "strong");
});
