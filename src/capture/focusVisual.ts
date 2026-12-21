import { PNG } from "pngjs";
import type { FocusClassification, FocusIndicatorMetrics, Rect } from "../types.js";

export interface DecodedPng {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface FocusCropAnalysisOptions {
  isTextInput: boolean;
  elementBoxWithinCrop: Rect;
  styleChanged: boolean;
  changedProperties: string[];
  ambientChangedPixels?: number;
  revealedOnFocus?: boolean;
  includeBase64?: boolean;
  includePngBase64?: boolean;
}

function channelToLinear(c8: number): number {
  const s = c8 / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(r: number, g: number, b: number): number {
  return (
    0.2126 * channelToLinear(r) +
    0.7152 * channelToLinear(g) +
    0.0722 * channelToLinear(b)
  );
}

export function contrastRatio(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const l1 = relativeLuminance(r1, g1, b1);
  const l2 = relativeLuminance(r2, g2, b2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  // Rounding here promotes values just below the 3:1 boundary to strong.
  return (lighter + 0.05) / (darker + 0.05);
}

export function decodePng(pngBuffer: Buffer): DecodedPng {
  const decoded = PNG.sync.read(pngBuffer);
  return {
    width: decoded.width,
    height: decoded.height,
    data: decoded.data,
  };
}

function clampRectToPng(
  png: DecodedPng,
  region: Rect,
): { x: number; y: number; width: number; height: number } {
  const x = Math.max(0, Math.min(png.width - 1, Math.floor(region.x)));
  const y = Math.max(0, Math.min(png.height - 1, Math.floor(region.y)));
  const maxW = Math.max(1, png.width - x);
  const maxH = Math.max(1, png.height - y);
  const width = Math.max(1, Math.min(maxW, Math.ceil(region.width)));
  const height = Math.max(1, Math.min(maxH, Math.ceil(region.height)));
  return { x, y, width, height };
}

export function cropDecodedPngToBuffer(decoded: DecodedPng, region: Rect): Buffer {
  const r = clampRectToPng(decoded, region);
  const out = new PNG({ width: r.width, height: r.height });
  for (let row = 0; row < r.height; row++) {
    const srcStart = ((r.y + row) * decoded.width + r.x) * 4;
    const srcEnd = srcStart + r.width * 4;
    const dstStart = row * r.width * 4;
    out.data.set(decoded.data.subarray(srcStart, srcEnd), dstStart);
  }
  return PNG.sync.write(out);
}

export function cropPngBuffer(pngBuffer: Buffer, region: Rect): Buffer {
  return cropDecodedPngToBuffer(decodePng(pngBuffer), region);
}

export function countAmbientChangedPixelsDecoded(
  frameA: DecodedPng,
  frameB: DecodedPng,
  region: Rect,
): number {
  const rA = clampRectToPng(frameA, region);
  const width = Math.min(rA.width, Math.max(1, frameB.width - rA.x));
  const height = Math.min(rA.height, Math.max(1, frameB.height - rA.y));
  let changed = 0;

  for (let row = 0; row < height; row++) {
    const y = rA.y + row;
    const rowOffA = y * frameA.width;
    const rowOffB = y * frameB.width;
    for (let col = 0; col < width; col++) {
      const idxA = (rowOffA + rA.x + col) * 4;
      const idxB = (rowOffB + rA.x + col) * 4;
      const dr = Math.abs(frameA.data[idxA]! - frameB.data[idxB]!);
      const dg = Math.abs(frameA.data[idxA + 1]! - frameB.data[idxB + 1]!);
      const db = Math.abs(frameA.data[idxA + 2]! - frameB.data[idxB + 2]!);
      if (dr + dg + db > 24 || dr >= 14 || dg >= 14 || db >= 14) {
        changed += 1;
      }
    }
  }
  return changed;
}

export function countAmbientChangedPixels(
  frameABuf: Buffer,
  frameBBuf: Buffer,
  region: Rect,
): number {
  return countAmbientChangedPixelsDecoded(decodePng(frameABuf), decodePng(frameBBuf), region);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 1;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx] ?? 1;
}

const PERIMETER_FOCUS_STYLE_RE =
  /^(?:ancestor:)?(?:outlineStyle|outlineColor|outlineWidth|boxShadow|borderTopColor|borderRightColor|borderBottomColor|borderLeftColor|borderColor|borderWidth|backgroundColor)$/i;

function sampleOuterMarginSurface(
  unfocusedImg: DecodedPng,
  uOriginX: number,
  uOriginY: number,
  width: number,
  height: number,
  box: Rect,
): [number, number, number] | null {
  const samples: Array<{ r: number; g: number; b: number; lum: number }> = [];
  const step = Math.max(1, Math.floor((width + height) / 120));

  for (let row = 0; row < height; row += step) {
    const uRowOff = (uOriginY + row) * unfocusedImg.width;
    for (let col = 0; col < width; col += step) {
      // Sample pixels strictly outside the element box so borders inside box compare cleanly
      // against the adjacent surrounding surface.
      if (
        col >= box.x - 1 &&
        col <= box.x + box.width + 1 &&
        row >= box.y - 1 &&
        row <= box.y + box.height + 1
      ) {
        continue;
      }
      const idx = (uRowOff + uOriginX + col) * 4;
      const r = unfocusedImg.data[idx]!;
      const g = unfocusedImg.data[idx + 1]!;
      const b = unfocusedImg.data[idx + 2]!;
      samples.push({ r, g, b, lum: relativeLuminance(r, g, b) });
    }
  }
  if (samples.length < 8) return null;
  samples.sort((a, b) => a.lum - b.lum);
  const mid = samples[Math.floor(samples.length / 2)]!;
  return [mid.r, mid.g, mid.b];
}

function analyzeFocusPixelRegion(
  focusedImg: DecodedPng,
  fOriginX: number,
  fOriginY: number,
  unfocusedImg: DecodedPng,
  uOriginX: number,
  uOriginY: number,
  width: number,
  height: number,
  options: FocusCropAnalysisOptions,
): FocusIndicatorMetrics {
  const totalPixels = width * height;
  const box = options.elementBoxWithinCrop;
  const perimLeft = box.x - 8;
  const perimRight = box.x + box.width + 8;
  const perimTop = box.y - 8;
  const perimBottom = box.y + box.height + 8;

  const hasInterior = box.width >= 10 && box.height >= 10;
  const innerLeft = box.x + 4;
  const innerRight = box.x + box.width - 4;
  const innerTop = box.y + 4;
  const innerBottom = box.y + box.height - 4;

  const outerSurfaceRgb = sampleOuterMarginSurface(
    unfocusedImg,
    uOriginX,
    uOriginY,
    width,
    height,
    box,
  );

  let changedPixels = 0;
  let perimeterChangedPixels = 0;
  let interiorChangedPixels = 0;
  const allContrasts: number[] = [];
  const perimeterContrasts: number[] = [];
  const outsideBoxContrasts: number[] = [];

  type SideBarAcc = {
    span: number;
    hcPixels: number;
    allCoords: Set<number>;
    hcCoords: Set<number>;
    hcContrasts: number[];
  };
  const makeSideAcc = (span: number): SideBarAcc => ({
    span,
    hcPixels: 0,
    allCoords: new Set<number>(),
    hcCoords: new Set<number>(),
    hcContrasts: [],
  });
  const sideBars = {
    left: makeSideAcc(box.height),
    right: makeSideAcc(box.height),
    top: makeSideAcc(box.width),
    bottom: makeSideAcc(box.width),
  };

  for (let row = 0; row < height; row++) {
    const fRowOff = (fOriginY + row) * focusedImg.width;
    const uRowOff = (uOriginY + row) * unfocusedImg.width;
    for (let col = 0; col < width; col++) {
      const fIdx = (fRowOff + fOriginX + col) * 4;
      const uIdx = (uRowOff + uOriginX + col) * 4;

      const fr = focusedImg.data[fIdx]!;
      const fg = focusedImg.data[fIdx + 1]!;
      const fb = focusedImg.data[fIdx + 2]!;
      const ur = unfocusedImg.data[uIdx]!;
      const ug = unfocusedImg.data[uIdx + 1]!;
      const ub = unfocusedImg.data[uIdx + 2]!;

      const dr = Math.abs(fr - ur);
      const dg = Math.abs(fg - ug);
      const db = Math.abs(fb - ub);
      if (dr + dg + db <= 20 && dr < 12 && dg < 12 && db < 12) {
        continue;
      }

      changedPixels += 1;
      const temporalContrast = contrastRatio(fr, fg, fb, ur, ug, ub);

      const inStrictInterior =
        hasInterior &&
        col >= innerLeft &&
        col <= innerRight &&
        row >= innerTop &&
        row <= innerBottom;
      const inPerimeter =
        !inStrictInterior &&
        col >= perimLeft &&
        col <= perimRight &&
        row >= perimTop &&
        row <= perimBottom;

      const inOuterBorderBand =
        col >= box.x &&
        col < box.x + box.width &&
        row >= box.y &&
        row < box.y + box.height &&
        (col < box.x + 2 ||
          col >= box.x + box.width - 2 ||
          row < box.y + 2 ||
          row >= box.y + box.height - 2);

      let effectiveContrast = temporalContrast;
      if (inPerimeter && outerSurfaceRgb !== null && inOuterBorderBand) {
        const restingAdj = contrastRatio(
          ur,
          ug,
          ub,
          outerSurfaceRgb[0],
          outerSurfaceRgb[1],
          outerSurfaceRgb[2],
        );
        const focusedAdj = contrastRatio(
          fr,
          fg,
          fb,
          outerSurfaceRgb[0],
          outerSurfaceRgb[1],
          outerSurfaceRgb[2],
        );
        // If resting border already met >=3:1 against adjacent outer surface but focused border drops
        // below 3:1, report the focused adjacent contrast so dark-to-faint regressions are caught.
        if (restingAdj >= 3.0 && focusedAdj < 3.0) {
          effectiveContrast = focusedAdj;
        } else if (focusedAdj > effectiveContrast) {
          effectiveContrast = focusedAdj;
        }
      }

      allContrasts.push(effectiveContrast);
      if (inStrictInterior) {
        interiorChangedPixels += 1;
      } else if (inPerimeter) {
        perimeterChangedPixels += 1;
        perimeterContrasts.push(effectiveContrast);

        const strictlyOutsideBox =
          col < box.x ||
          col >= box.x + box.width ||
          row < box.y ||
          row >= box.y + box.height;
        if (strictlyOutsideBox) {
          outsideBoxContrasts.push(effectiveContrast);
        }

        const recordSide = (side: SideBarAcc, coord: number) => {
          side.allCoords.add(coord);
          if (effectiveContrast >= 3.0) {
            side.hcPixels += 1;
            side.hcCoords.add(coord);
            side.hcContrasts.push(effectiveContrast);
          }
        };
        if (row >= box.y && row < box.y + box.height) {
          if (col >= box.x - 3 && col <= box.x + 3) {
            recordSide(sideBars.left, row);
          }
          if (col >= box.x + box.width - 4 && col <= box.x + box.width + 2) {
            recordSide(sideBars.right, row);
          }
        }
        if (col >= box.x && col < box.x + box.width) {
          if (row >= box.y - 3 && row <= box.y + 3) {
            recordSide(sideBars.top, col);
          }
          if (row >= box.y + box.height - 4 && row <= box.y + box.height + 2) {
            recordSide(sideBars.bottom, col);
          }
        }
      }
    }
  }

  const contrastSample =
    perimeterContrasts.length >= 8 ? perimeterContrasts : allContrasts;
  contrastSample.sort((a, b) => a - b);

  const maxContrastRatio =
    contrastSample.length > 0 ? contrastSample[contrastSample.length - 1]! : 1;
  let effectiveP75ContrastRatio = percentile(contrastSample, 0.75);
  let effectiveP90ContrastRatio = percentile(contrastSample, 0.9);

  // Prevent translucent inner background fills from diluting continuous outer-margin focus rings.
  const minOutsideRingPixels = Math.max(24, Math.round((box.width + box.height) * 0.5));
  if (outsideBoxContrasts.length >= minOutsideRingPixels) {
    outsideBoxContrasts.sort((a, b) => a - b);
    const outsideP75 = percentile(outsideBoxContrasts, 0.75);
    if (outsideP75 >= 3.0 && outsideP75 > effectiveP75ContrastRatio) {
      effectiveP75ContrastRatio = outsideP75;
    }
  }

  // Detect contiguous full-side indicator bars (e.g. menu item left border bars) covering >= 75% of one edge.
  for (const side of Object.values(sideBars)) {
    if (side.span < 12) continue;
    const minSidePixels = Math.max(16, Math.round(side.span));
    if (
      side.hcCoords.size / side.span >= 0.75 &&
      side.hcPixels >= minSidePixels &&
      side.hcContrasts.length > 0
    ) {
      side.hcContrasts.sort((a, b) => a - b);
      const barP75 = percentile(side.hcContrasts, 0.75);
      if (barP75 >= 3.0 && barP75 > effectiveP75ContrastRatio) {
        effectiveP75ContrastRatio = barP75;
      }
    }
  }
  if (effectiveP75ContrastRatio > effectiveP90ContrastRatio) {
    effectiveP90ContrastRatio = effectiveP75ContrastRatio;
  }

  const ambientChanged = options.ambientChangedPixels ?? 0;
  const hasPerimeterFocusStyleChange = options.changedProperties.some((p) =>
    PERIMETER_FOCUS_STYLE_RE.test(p),
  );

  // When significant ambient motion (`ambientChanged >= 10`) overlaps the target
  // without a perimeter focus-ring style change (or with 0 local pixel delta during
  // fade-in/fade-out transitions like <sp-overlay>), classify as "inconclusive"
  // so animation timing never produces a false FOCUS_INDICATOR_LOST flake.
  let classification: FocusClassification = "none";
  if (ambientChanged >= 10 && (!hasPerimeterFocusStyleChange || changedPixels === 0)) {
    classification = "inconclusive";
  } else if (
    !options.isTextInput &&
    !hasPerimeterFocusStyleChange &&
    ambientChanged > 0 &&
    changedPixels <= ambientChanged * 2
  ) {
    classification = "inconclusive";
  } else if (
    options.isTextInput &&
    perimeterChangedPixels === 0 &&
    interiorChangedPixels > 0 &&
    (!hasPerimeterFocusStyleChange || interiorChangedPixels <= 160)
  ) {
    classification = "caret_only";
  } else if (options.revealedOnFocus && changedPixels >= 16) {
    classification = effectiveP75ContrastRatio >= 3.0 ? "strong" : "weak";
  } else if (changedPixels === 0) {
    classification = "none";
  } else if (perimeterChangedPixels >= 8 || (hasPerimeterFocusStyleChange && changedPixels >= 12)) {
    classification = effectiveP75ContrastRatio >= 3.0 ? "strong" : "weak";
  } else if (perimeterChangedPixels >= 4) {
    classification = effectiveP75ContrastRatio >= 3.0 ? "strong" : "weak";
  } else if (hasPerimeterFocusStyleChange && changedPixels >= 4) {
    classification = effectiveP75ContrastRatio >= 3.0 ? "strong" : "weak";
  } else {
    classification = "none";
  }

  const shouldEncodeBase64 =
    options.includePngBase64 === true || options.includeBase64 === true;
  let focusedPngBase64: string | undefined;
  let unfocusedPngBase64: string | undefined;
  if (shouldEncodeBase64) {
    focusedPngBase64 = cropDecodedPngToBuffer(focusedImg, {
      x: fOriginX,
      y: fOriginY,
      width,
      height,
    }).toString("base64");
    unfocusedPngBase64 = cropDecodedPngToBuffer(unfocusedImg, {
      x: uOriginX,
      y: uOriginY,
      width,
      height,
    }).toString("base64");
  }

  return {
    styleChanged: options.styleChanged,
    changedProperties: options.changedProperties,
    cropWidth: width,
    cropHeight: height,
    totalPixels,
    changedPixels,
    perimeterChangedPixels,
    interiorChangedPixels,
    ...(options.ambientChangedPixels !== undefined
      ? { ambientChangedPixels: options.ambientChangedPixels }
      : {}),
    maxContrastRatio,
    p75ContrastRatio: effectiveP75ContrastRatio,
    p90ContrastRatio: effectiveP90ContrastRatio,
    classification,
    ...(focusedPngBase64 ? { focusedPngBase64 } : {}),
    ...(unfocusedPngBase64 ? { unfocusedPngBase64 } : {}),
  };
}

export function analyzeDecodedRegionPair(
  focusedImg: DecodedPng,
  unfocusedImg: DecodedPng,
  cropRect: Rect,
  options: FocusCropAnalysisOptions,
): FocusIndicatorMetrics {
  const crop = clampRectToPng(unfocusedImg, cropRect);
  const width = Math.min(crop.width, Math.max(1, focusedImg.width - crop.x));
  const height = Math.min(crop.height, Math.max(1, focusedImg.height - crop.y));
  return analyzeFocusPixelRegion(
    focusedImg,
    crop.x,
    crop.y,
    unfocusedImg,
    crop.x,
    crop.y,
    width,
    height,
    options,
  );
}

export function analyzeClippedFocusAgainstViewport(
  focusedClip: DecodedPng,
  unfocusedViewport: DecodedPng,
  viewportCropRect: Rect,
  options: FocusCropAnalysisOptions,
): FocusIndicatorMetrics {
  const crop = clampRectToPng(unfocusedViewport, viewportCropRect);
  const width = Math.min(crop.width, focusedClip.width);
  const height = Math.min(crop.height, focusedClip.height);
  return analyzeFocusPixelRegion(
    focusedClip,
    0,
    0,
    unfocusedViewport,
    crop.x,
    crop.y,
    width,
    height,
    options,
  );
}

export function analyzeFocusCropPair(
  focusedPng: Buffer,
  unfocusedPng: Buffer,
  options: FocusCropAnalysisOptions,
): FocusIndicatorMetrics {
  const fImg = decodePng(focusedPng);
  const uImg = decodePng(unfocusedPng);
  return analyzeDecodedRegionPair(
    fImg,
    uImg,
    {
      x: 0,
      y: 0,
      width: Math.min(fImg.width, uImg.width),
      height: Math.min(fImg.height, uImg.height),
    },
    options,
  );
}
