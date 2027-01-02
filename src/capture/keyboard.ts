import type { CDPSession, Page } from "playwright-core";
import type {
  ArrowNavigationCheck,
  ClickableElement,
  CycleKind,
  FocusIndicatorMetrics,
  FocusStop,
  KeyboardCapture,
  OpenDialogCheck,
  Rect,
  TrapDetails,
} from "../types.js";
import {
  createIsolatedDomProbe,
  type AncestorFocusSnapshot,
  type IsolatedDomProbe,
  type ProbeClickableCandidate,
  type ProbeElementInfo,
} from "./domProbe.js";
import {
  analyzeClippedFocusAgainstViewport,
  countAmbientChangedPixelsDecoded,
  decodePng,
  type DecodedPng,
} from "./focusVisual.js";
import { waitForStability } from "./stability.js";
import { createIsolatedWorld, type IsolatedWorldSession } from "./isolatedWorld.js";
import {
  DEFAULT_MAX_TAB_STEPS,
  MAX_MAX_TAB_STEPS,
  MIN_MAX_TAB_STEPS,
  VIEWPORT_HEIGHT,
  VIEWPORT_WIDTH,
} from "./sharedConstants.js";

const CROP_PADDING_PX = 8;
const MAX_DEFERRED_STOPS = 200;
const MAX_DEFERRED_PNG_BYTES = 32 * 1024 * 1024;
const MAX_EMBEDDED_CROP_BYTES_PER_TARGET = 8 * 1024 * 1024;

const ANCESTOR_STYLE_PROPS = new Set([
  "outlineStyle",
  "outlineColor",
  "outlineWidth",
  "boxShadow",
  "borderColor",
  "borderWidth",
  "backgroundColor",
]);

interface DeferredFocusStop {
  stopIndex: number;
  signature: string;
  clip: Rect;
  targetFocusRect: Rect;
  focusedPng: Buffer;
  scrollX: number;
  scrollY: number;
  isTextInput: boolean;
  snapStyles: Record<string, string>;
  ancestorSignature?: string;
  ancestorStyles?: Record<string, string>;
  hadPreWalkVisibleBounds: boolean;
  focusedBounds: Rect;
}

export interface CaptureKeyboardOptions {
  maxTabSteps?: number;
  cdp?: CDPSession;
  isolatedWorld?: IsolatedWorldSession;
  unfocusedFrameA?: { buffer: Buffer; capturedAtMs: number };
  signal?: AbortSignal;
}

async function captureViewportPng(
  page: Page,
  cdp?: CDPSession,
  clip?: Rect,
  scrollOffset?: { x: number; y: number },
): Promise<Buffer> {
  if (cdp) {
    const res = (await cdp.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      optimizeForSpeed: true,
      ...(clip
        ? {
            clip: {
              x: clip.x + (scrollOffset?.x ?? 0),
              y: clip.y + (scrollOffset?.y ?? 0),
              width: clip.width,
              height: clip.height,
              scale: 1,
            },
          }
        : {}),
    })) as { data: string };
    return Buffer.from(res.data, "base64");
  }
  return page.screenshot({ ...(clip ? { clip } : {}), animations: "disabled" });
}

function diffStyles(
  focused: Record<string, string>,
  unfocused: Record<string, string>,
): string[] {
  const changed: string[] = [];
  for (const key of Object.keys(focused)) {
    if (focused[key] !== unfocused[key]) {
      changed.push(key);
    }
  }
  return changed;
}

function clampClip(rect: Rect, viewportW: number, viewportH: number): Rect | null {
  const x = Math.max(0, Math.floor(rect.x - CROP_PADDING_PX));
  const y = Math.max(0, Math.floor(rect.y - CROP_PADDING_PX));
  const right = Math.min(viewportW, Math.ceil(rect.x + rect.width + CROP_PADDING_PX));
  const bottom = Math.min(viewportH, Math.ceil(rect.y + rect.height + CROP_PADDING_PX));
  const width = right - x;
  const height = bottom - y;
  if (width <= 2 || height <= 2) return null;
  return { x, y, width, height };
}

function boundsClose(a?: Rect, b?: Rect, tol = 2): boolean {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
}

function clipFitsViewport(
  clip: Rect,
  viewportW = VIEWPORT_WIDTH,
  viewportH = VIEWPORT_HEIGHT,
): boolean {
  return (
    clip.x >= 0 &&
    clip.y >= 0 &&
    clip.x + clip.width <= viewportW &&
    clip.y + clip.height <= viewportH
  );
}

function findStyledAncestorMatch(
  snapAncestors: AncestorFocusSnapshot[],
  preAncestors: AncestorFocusSnapshot[] | undefined,
): { ancestor: AncestorFocusSnapshot; changedProps: string[] } | undefined {
  for (const sa of snapAncestors) {
    const pre = preAncestors?.find((pa) => pa.signature === sa.signature);
    if (pre) {
      const changed = diffStyles(sa.styles, pre.styles);
      if (changed.some((p) => ANCESTOR_STYLE_PROPS.has(p))) {
        return { ancestor: sa, changedProps: changed };
      }
    } else if (
      (sa.styles["outlineStyle"] && sa.styles["outlineStyle"] !== "none") ||
      (sa.styles["boxShadow"] && sa.styles["boxShadow"] !== "none")
    ) {
      return { ancestor: sa, changedProps: [] };
    }
  }
  return undefined;
}

function unmeasuredFocusMetrics(): FocusIndicatorMetrics {
  return {
    styleChanged: false,
    changedProperties: [],
    cropWidth: 0,
    cropHeight: 0,
    totalPixels: 0,
    changedPixels: 0,
    perimeterChangedPixels: 0,
    interiorChangedPixels: 0,
    maxContrastRatio: 1,
    p75ContrastRatio: 1,
    p90ContrastRatio: 1,
    classification: "unmeasured",
  };
}

function packPass2Bands(
  deferred: DeferredFocusStop[],
  maxScrollY: number,
): Array<{ scrollX: number; bandY: number; stops: DeferredFocusStop[] }> {
  const byX = new Map<number, DeferredFocusStop[]>();
  for (const ds of deferred) {
    const arr = byX.get(ds.scrollX) ?? [];
    arr.push(ds);
    byX.set(ds.scrollX, arr);
  }

  const bands: Array<{ scrollX: number; bandY: number; stops: DeferredFocusStop[] }> = [];
  for (const [scrollX, items] of byX.entries()) {
    const sorted = [...items].sort(
      (a, b) => a.clip.y + a.scrollY - (b.clip.y + b.scrollY),
    );
    let currentBand: { scrollX: number; bandY: number; stops: DeferredFocusStop[] } | null = null;

    for (const ds of sorted) {
      const docTop = ds.clip.y + ds.scrollY;
      const docBottom = docTop + ds.clip.height;
      const canFitInCurrent =
        currentBand !== null &&
        docTop >= currentBand.bandY &&
        docBottom <= currentBand.bandY + VIEWPORT_HEIGHT;

      if (canFitInCurrent && currentBand) {
        currentBand.stops.push(ds);
      } else {
        const idealY = Math.max(0, Math.min(maxScrollY, Math.floor(docTop)));
        const fitsIdeal = docTop >= idealY && docBottom <= idealY + VIEWPORT_HEIGHT;
        const bandY = fitsIdeal ? idealY : ds.scrollY;
        currentBand = { scrollX, bandY, stops: [ds] };
        bands.push(currentBand);
      }
    }
  }
  return bands;
}

async function probeArrows(page: Page, probe: IsolatedDomProbe, world: IsolatedWorldSession,
  signal?: AbortSignal): Promise<ArrowNavigationCheck[]> {
  const widgets = await probe.call("listArrowWidgets");
  const checks: ArrowNavigationCheck[] = [];
  for (const [index, group] of widgets.entries()) {
    for (const key of ["ArrowRight", "ArrowDown"] as const) {
      if (signal?.aborted) throw new Error("capture_timeout");
      const focused = await probe.call("focusArrowWidget", index);
      if (focused) await waitForStability(world);
      const from = focused ? await probe.call("readArrowPosition", index) : null;
      let to: number | null = null;
      if (from !== null) {
        await page.keyboard.press(key);
        await waitForStability(world);
        to = await probe.call("readArrowPosition", index);
      }
      checks.push({ ...group, key, from, to });
    }
  }
  return checks;
}

async function checkOpenDialogsViaProbe(
  page: Page,
  probe: IsolatedDomProbe,
  world: IsolatedWorldSession,
  signal?: AbortSignal,
): Promise<OpenDialogCheck[]> {
  const dialogs = await probe.call("checkOpenDialogs");
  const results: OpenDialogCheck[] = [];

  for (const dlg of dialogs) {
    if (signal?.aborted) {
      throw new Error("capture_timeout");
    }
    if (!dlg.isModal) {
      results.push({
        selectorHint: dlg.selectorHint,
        name: dlg.name,
        isModal: false,
        hasCloseButton: dlg.hasCloseButton,
        tabContained: false,
        escapeDismissedOrExited: true,
      });
      continue;
    }

    const focusInfo = await probe.call("focusFirstTabbableInDialog", dlg.signature);

    let tabContained = true;
    const checkSteps = Math.min(12, Math.max(2, focusInfo.insideCount + 2));
    for (let i = 0; i < checkSteps; i++) {
      if (signal?.aborted) {
        throw new Error("capture_timeout");
      }
      await page.keyboard.press("Tab");
      await waitForStability(world);
      const stillInside = await probe.call("isActiveInsideDialog", dlg.signature);
      if (!stillInside) {
        tabContained = false;
        break;
      }
    }

    // Exercise Escape from a control inside the dialog, even after Tab
    // reached browser chrome or another part of the document.
    if (focusInfo.insideCount > 0) {
      await probe.call("focusFirstTabbableInDialog", dlg.signature);
      await waitForStability(world);
    }
    await page.keyboard.press("Escape");
    await waitForStability(world);

    const escapeDismissedOrExited = await probe.call(
      "checkDialogAfterEscape",
      dlg.signature,
      focusInfo.insideCount > 0,
    );

    results.push({
      selectorHint: dlg.selectorHint,
      name: dlg.name,
      isModal: true,
      hasCloseButton: dlg.hasCloseButton,
      tabContained,
      escapeDismissedOrExited,
    });
  }

  return results;
}

export async function captureKeyboardBehavior(
  page: Page,
  options: CaptureKeyboardOptions = {},
): Promise<{
  keyboard: KeyboardCapture;
  clickables: ClickableElement[];
}> {
  const rawSteps = options.maxTabSteps ?? DEFAULT_MAX_TAB_STEPS;
  if (
    !Number.isInteger(rawSteps) ||
    rawSteps < MIN_MAX_TAB_STEPS ||
    rawSteps > MAX_MAX_TAB_STEPS
  ) {
    throw new Error(
      `Invalid maxTabSteps ${rawSteps}: must be an integer between ${MIN_MAX_TAB_STEPS} and ${MAX_MAX_TAB_STEPS}.`,
    );
  }
  const maxTabSteps = rawSteps;

  const ownCdp = !options.cdp;
  const cdp = options.cdp ?? (await page.context().newCDPSession(page));
  const world = options.isolatedWorld ?? (await createIsolatedWorld(cdp));
  const probe = await createIsolatedDomProbe(world);

  try {
    const preCapture = await probe.call("collectClickables");
    const rawClickables = preCapture.clickables;
    const preWalkBySig = new Map<string, ProbeClickableCandidate>();
    for (const c of rawClickables) {
      preWalkBySig.set(c.signature, c);
    }

    const frameABuf = options.unfocusedFrameA?.buffer ?? await captureViewportPng(page, cdp);
    await waitForStability(world);
    const frameBBuf = await captureViewportPng(page, cdp);

    const unfocusedImgA = decodePng(frameABuf);
    const unfocusedImgB = decodePng(frameBBuf);

    const scopedClickables = rawClickables.filter((c) => !c.outsideActiveModal);
    const scopedTabbableTargets = preCapture.activeModalSignature
      ? preCapture.tabbableTargets.filter((t) => t.inModal)
      : preCapture.tabbableTargets;

    const totalTabbableCount = preCapture.totalTabbableCount;
    const effectiveTabbableCount = preCapture.activeModalSignature
      ? preCapture.modalTabbableCount
      : totalTabbableCount;

    const stops: FocusStop[] = [];
    const visitedSignatures: string[] = [];
    const visitedSet = new Set<string>();
    const visitedShadowHosts = new Set<string>();
    const deferredStops: DeferredFocusStop[] = [];
    const pass1ImmediateChecks: Array<{ stopIndex: number; signature: string }> = [];
    let deferredPngBytes = 0;
    let embeddedCropBytes = 0;

    const enforceCropBudget = (fm: FocusIndicatorMetrics) => {
      if (fm.classification === "strong") {
        delete fm.focusedPngBase64;
        delete fm.unfocusedPngBase64;
        return;
      }
      const addBytes =
        (fm.focusedPngBase64?.length ?? 0) + (fm.unfocusedPngBase64?.length ?? 0);
      if (embeddedCropBytes + addBytes > MAX_EMBEDDED_CROP_BYTES_PER_TARGET) {
        delete fm.focusedPngBase64;
        delete fm.unfocusedPngBase64;
      } else {
        embeddedCropBytes += addBytes;
      }
    };

    let stepsExecuted = 0;
    let cycleDetected = false;
    let cycleKind: CycleKind = "none";
    let trapDetails: TrapDetails | undefined;
    let consecutiveBodyHits = 0;

    // PASS 1: Non-mutating Tab traversal inside CDP isolated probe
    for (let step = 0; step < maxTabSteps; step++) {
      if (options.signal?.aborted) {
        throw new Error("capture_timeout");
      }
      await page.keyboard.press("Tab");
      stepsExecuted += 1;

      await waitForStability(world);
      const snap: ProbeElementInfo | null = await probe.call("readActiveElement");

      if (!snap) {
        consecutiveBodyHits += 1;
        if (stops.length > 0 || consecutiveBodyHits >= 2) {
          break;
        }
        continue;
      }
      consecutiveBodyHits = 0;

      const priorIdx = visitedSignatures.indexOf(snap.signature);
      if (priorIdx !== -1) {
        cycleDetected = true;
        const cycleSlice = visitedSignatures.slice(priorIdx);
        const uniqueInCycle = new Set(cycleSlice);
        const cycleStops = stops.slice(priorIdx);
        const allInModal = cycleStops.length > 0 && cycleStops.every((s) => s.inModal);
        const modalTabbableCount = preCapture.modalTabbableCount;
        const allInComposite =
          cycleStops.length > 0 &&
          Boolean(cycleStops[0]?.inCompositeWidget) &&
          cycleStops.every((s) => s.inCompositeWidget === cycleStops[0]?.inCompositeWidget);

        if (
          allInModal &&
          (uniqueInCycle.size >= modalTabbableCount || modalTabbableCount === 0)
        ) {
          cycleKind = "modal_containment";
        } else if (allInComposite && uniqueInCycle.size >= effectiveTabbableCount) {
          cycleKind = "composite_widget";
        } else if (
          priorIdx === 0 &&
          (effectiveTabbableCount === 0 || uniqueInCycle.size >= effectiveTabbableCount)
        ) {
          cycleKind = "normal_wrap";
        } else {
          await page.keyboard.press("Shift+Tab");
          await waitForStability(world);
          const afterShift = await probe.call("readActiveElement");
          const escapedViaShiftTab = !afterShift || !uniqueInCycle.has(afterShift.signature);

          if (escapedViaShiftTab && cycleStops[0]) {
            await probe.call("focusElementBySignature", cycleStops[0].signature);
          }

          await page.keyboard.press("Escape");
          await waitForStability(world);
          const afterEsc = await probe.call("readActiveElement");
          const escapedViaEscape = !afterEsc || !uniqueInCycle.has(afterEsc.signature);

          // Focus sentinels can route Tab back to a working Close button.
          // Do not activate controls on arbitrary previews. Only a candidate
          // actually visited in this cycle casts doubt on a trap.
          const possibleExit = allInModal && !escapedViaShiftTab && !escapedViaEscape &&
            (await probe.call("checkOpenDialogs")).some(d => d.isModal &&
              d.closeButtonSignatures.some(signature => uniqueInCycle.has(signature)));
          cycleKind = !escapedViaShiftTab && !escapedViaEscape && !possibleExit
            ? "unintentional_trap"
            : "ambiguous";
          trapDetails = {
            cycleSignatures: Array.from(uniqueInCycle),
            cycleStartStep: priorIdx,
            cycleLength: cycleSlice.length,
            totalTabbableCount: effectiveTabbableCount,
            escapedViaShiftTab,
            escapedViaEscape,
            reason:
              cycleKind === "unintentional_trap"
                ? `Focus trapped in ${uniqueInCycle.size} element(s) out of ${effectiveTabbableCount} tabbable elements; neither Shift+Tab nor Escape exited.`
                : possibleExit
                  ? "Focus reached a possible dismissal button inside the modal cycle. Verify activation manually."
                  : `Focus repeated subset of ${uniqueInCycle.size}/${effectiveTabbableCount} elements, but escaped via ${escapedViaShiftTab ? "Shift+Tab" : "Escape"}.`,
          };
        }
        break;
      }

      visitedSignatures.push(snap.signature);
      visitedSet.add(snap.signature);
      for (const hs of snap.shadowHostSignatures ?? []) {
        visitedShadowHosts.add(hs);
      }

      const pre = preWalkBySig.get(snap.signature);
      const ownStyles = snap.styles;
      const ownHasRing =
        (ownStyles["outlineStyle"] && ownStyles["outlineStyle"] !== "none") ||
        (ownStyles["boxShadow"] && ownStyles["boxShadow"] !== "none");
      const ancestorMatch = !ownHasRing
        ? findStyledAncestorMatch(snap.ancestors, pre?.ancestors)
        : undefined;

      const targetFocusRect = ancestorMatch?.ancestor.bounds ?? snap.bounds;
      const clip = clampClip(targetFocusRect, VIEWPORT_WIDTH, VIEWPORT_HEIGHT);

      let focusMetrics = unmeasuredFocusMetrics();

      if (clip) {
        const focusedBuf = await captureViewportPng(page, cdp, clip, {
          x: snap.scrollX,
          y: snap.scrollY,
        });
        const canUsePreWalk =
          Math.abs(snap.scrollX) < 1 &&
          Math.abs(snap.scrollY) < 1 &&
          Boolean(pre) &&
          !pre!.isVisuallyClippedHidden &&
          boundsClose(pre!.bounds, snap.bounds) &&
          clipFitsViewport(clip);

        if (canUsePreWalk && pre) {
          const focusedClip = decodePng(focusedBuf);
          const ambientChangedPixels = countAmbientChangedPixelsDecoded(
            unfocusedImgA,
            unfocusedImgB,
            clip,
          );
          const changedOwn = diffStyles(snap.styles, pre.styles);
          const changedAnc = ancestorMatch
            ? ancestorMatch.changedProps.map((p) => `ancestor:${p}`)
            : [];
          const changedProperties = [...changedOwn, ...changedAnc];
          const elementBoxWithinCrop: Rect = {
            x: Math.max(0, targetFocusRect.x - clip.x),
            y: Math.max(0, targetFocusRect.y - clip.y),
            width: targetFocusRect.width,
            height: targetFocusRect.height,
          };

          focusMetrics = analyzeClippedFocusAgainstViewport(focusedClip, unfocusedImgA, clip, {
            isTextInput: snap.isTextInput,
            elementBoxWithinCrop,
            styleChanged: changedProperties.length > 0,
            changedProperties,
            ambientChangedPixels,
            includePngBase64: true,
          });
          enforceCropBudget(focusMetrics);
          pass1ImmediateChecks.push({ stopIndex: stops.length, signature: snap.signature });
        } else if (
          deferredStops.length < MAX_DEFERRED_STOPS &&
          deferredPngBytes + focusedBuf.byteLength <= MAX_DEFERRED_PNG_BYTES
        ) {
          deferredPngBytes += focusedBuf.byteLength;
          deferredStops.push({
            stopIndex: stops.length,
            signature: snap.signature,
            clip,
            targetFocusRect,
            focusedPng: focusedBuf,
            scrollX: snap.scrollX,
            scrollY: snap.scrollY,
            isTextInput: snap.isTextInput,
            snapStyles: snap.styles,
            ancestorSignature: ancestorMatch?.ancestor.signature,
            ancestorStyles: ancestorMatch?.ancestor.styles,
            hadPreWalkVisibleBounds: Boolean(pre && pre.isVisible && !pre.isVisuallyClippedHidden),
            focusedBounds: snap.bounds,
          });
        }
      }

      stops.push({
        step,
        signature: snap.signature,
        role: snap.role,
        name: snap.name,
        tagName: snap.tagName,
        ...(snap.testId ? { testId: snap.testId } : {}),
        ...(snap.stableId ? { stableId: snap.stableId } : {}),
        domSelectorHint: snap.domSelectorHint,
        landmarkPath: snap.landmarkPath,
        bounds: {
          x: Math.round(snap.bounds.x),
          y: Math.round(snap.bounds.y),
          width: Math.round(snap.bounds.width),
          height: Math.round(snap.bounds.height),
        },
        isTextInput: snap.isTextInput,
        inModal: snap.inModal,
        ...(snap.outsideActiveModal ? { outsideActiveModal: true } : {}),
        ...(snap.inCompositeWidget ? { inCompositeWidget: snap.inCompositeWidget } : {}),
        focusMetrics,
        occlusion: snap.occlusion,
        ...(snap.occlusionUncertain ? { occlusionUncertain: true } : {}),
        ...(snap.occludingSelector ? { occludingSelector: snap.occludingSelector } : {}),
        ...(snap.backdropDismissalContext
          ? { backdropDismissalContext: snap.backdropDismissalContext }
          : {}),
      });
    }

    // Verify above-the-fold Pass 1 controls didn't vanish permanently upon Tab blur
    if (pass1ImmediateChecks.length > 0 && !options.signal?.aborted) {
      const p1Sigs = Array.from(new Set(pass1ImmediateChecks.map((c) => c.signature)));
      const p1MetaMap = await probe.call("readElementsBySignatures", p1Sigs);
      for (const chk of pass1ImmediateChecks) {
        const postMeta = p1MetaMap[chk.signature];
        if (!postMeta || !postMeta.isVisible || postMeta.isVisuallyClippedHidden) {
          const st = stops[chk.stopIndex];
          if (st && st.focusMetrics.classification !== "inconclusive") {
            st.focusMetrics = {
              ...st.focusMetrics,
              classification: "inconclusive",
            };
          }
        }
      }
    }

    // PASS 2: 720px viewport-band batched background capture ONLY for deferred stops
    if (deferredStops.length > 0) {
      await probe.call("blurActiveElement");
      await waitForStability(world);
      const pageState = await probe.call("getPageState");
      const maxScrollY = Math.max(0, pageState.scrollHeight - pageState.viewportHeight);
      const bands = packPass2Bands(deferredStops, maxScrollY);

      for (const band of bands) {
        if (options.signal?.aborted) {
          throw new Error("capture_timeout");
        }
        const actualScrollY = await probe.call("scrollToY", band.bandY);
        await waitForStability(world);

        const sigsToRead = Array.from(
          new Set(
            band.stops.flatMap((ds) =>
              ds.ancestorSignature ? [ds.signature, ds.ancestorSignature] : [ds.signature],
            ),
          ),
        );
        const metaMap = await probe.call("readElementsBySignatures", sigsToRead);

        const bgABuf = await captureViewportPng(page, cdp);
        await waitForStability(world);
        const bgBBuf = await captureViewportPng(page, cdp);

        const bgImgA: DecodedPng = decodePng(bgABuf);
        const bgImgB: DecodedPng = decodePng(bgBBuf);

        for (const ds of band.stops) {
          const unfocusedMeta = metaMap[ds.signature];

          // Vanished visible panel check: element was visible in pre-walk, then disappeared after blur()
          if (
            ds.hadPreWalkVisibleBounds &&
            (!unfocusedMeta || !unfocusedMeta.isVisible || unfocusedMeta.isVisuallyClippedHidden)
          ) {
            stops[ds.stopIndex]!.focusMetrics = {
              ...unmeasuredFocusMetrics(),
              classification: "inconclusive",
            };
            continue;
          }

          const ancMeta = ds.ancestorSignature ? metaMap[ds.ancestorSignature] : undefined;
          const ownStyles = unfocusedMeta?.styles ?? {};
          const changedOwn = diffStyles(ds.snapStyles, ownStyles);
          const changedAnc =
            ds.ancestorStyles && ancMeta
              ? diffStyles(ds.ancestorStyles, ancMeta.styles).map((p) => `ancestor:${p}`)
              : [];
          const changedProperties = [...changedOwn, ...changedAnc];

          const revealedOnFocus =
            !ds.hadPreWalkVisibleBounds &&
            (!unfocusedMeta ||
              !unfocusedMeta.isVisible ||
              unfocusedMeta.isVisuallyClippedHidden ||
              !boundsClose(unfocusedMeta.bounds, ds.focusedBounds, 10));

          const liveBox = ds.ancestorSignature ? ancMeta?.bounds : unfocusedMeta?.bounds;
          let rawCropX = ds.clip.x;
          let rawCropY = Math.round(ds.clip.y + (ds.scrollY - actualScrollY));
          if (liveBox && unfocusedMeta?.isVisible && !revealedOnFocus) {
            const offsetX = ds.targetFocusRect.x - ds.clip.x;
            const offsetY = ds.targetFocusRect.y - ds.clip.y;
            rawCropX = Math.round(liveBox.x - offsetX);
            rawCropY = Math.round(liveBox.y - offsetY);
          }

          const clipInBand: Rect = {
            x: Math.max(0, Math.min(bgImgA.width - ds.clip.width, rawCropX)),
            y: Math.max(0, Math.min(bgImgA.height - ds.clip.height, rawCropY)),
            width: ds.clip.width,
            height: ds.clip.height,
          };

          const focusedClip = decodePng(ds.focusedPng);
          const ambientChangedPixels = countAmbientChangedPixelsDecoded(
            bgImgA,
            bgImgB,
            clipInBand,
          );
          const elementBoxWithinCrop: Rect = {
            x: Math.max(0, ds.targetFocusRect.x - ds.clip.x),
            y: Math.max(0, ds.targetFocusRect.y - ds.clip.y),
            width: ds.targetFocusRect.width,
            height: ds.targetFocusRect.height,
          };

          const metrics = analyzeClippedFocusAgainstViewport(focusedClip, bgImgA, clipInBand, {
            isTextInput: ds.isTextInput,
            elementBoxWithinCrop,
            styleChanged: changedProperties.length > 0,
            changedProperties,
            ambientChangedPixels,
            revealedOnFocus,
            includePngBase64: true,
          });
          enforceCropBudget(metrics);
          stops[ds.stopIndex]!.focusMetrics = metrics;
        }
      }
    }

    if (options.signal?.aborted) {
      throw new Error("capture_timeout");
    }

    const traversalTruncated =
      !cycleDetected &&
      stepsExecuted >= maxTabSteps &&
      visitedSet.size < effectiveTabbableCount;

    const visitedComposites = new Set(
      stops.map((s) => s.inCompositeWidget).filter((w): w is string => Boolean(w)),
    );

    // Save the original Tab and dialog observations before any arrow can
    // switch a panel, select a radio button or open a submenu.
    const openDialogs = await checkOpenDialogsViaProbe(page, probe, world, options.signal);
    const arrows = await probeArrows(page, probe, world, options.signal);

    const clickables: ClickableElement[] = rawClickables.map((c) => ({
      signature: c.signature,
      tagName: c.tagName,
      role: c.role,
      name: c.name,
      ...(c.testId ? { testId: c.testId } : {}),
      ...(c.stableId ? { stableId: c.stableId } : {}),
      domSelectorHint: c.domSelectorHint,
      landmarkPath: c.landmarkPath,
      bounds: {
        x: Math.round(c.bounds.x),
        y: Math.round(c.bounds.y),
        width: Math.round(c.bounds.width),
        height: Math.round(c.bounds.height),
      },
      reason: c.reason,
      ...(c.inCompositeWidget ? { inCompositeWidget: c.inCompositeWidget } : {}),
      ...(c.outsideActiveModal ? { outsideActiveModal: true } : {}),
    }));

    const unreachableClickables = scopedClickables
      .filter((c) => {
        if (visitedSet.has(c.signature)) return false;
        if (visitedShadowHosts.has(c.signature)) return false;
        if (c.inCompositeWidget && visitedComposites.has(c.inCompositeWidget)) return false;
        return true;
      })
      .map((c) => ({
        signature: c.signature,
        tagName: c.tagName,
        role: c.role,
        name: c.name,
        ...(c.testId ? { testId: c.testId } : {}),
        ...(c.stableId ? { stableId: c.stableId } : {}),
        domSelectorHint: c.domSelectorHint,
        landmarkPath: c.landmarkPath,
        bounds: {
          x: Math.round(c.bounds.x),
          y: Math.round(c.bounds.y),
          width: Math.round(c.bounds.width),
          height: Math.round(c.bounds.height),
        },
        reason: c.reason,
        ...(c.inCompositeWidget ? { inCompositeWidget: c.inCompositeWidget } : {}),
      }));

    const reachedTabbableCount = scopedTabbableTargets.filter(
      (t) =>
        visitedSet.has(t.signature) ||
        visitedShadowHosts.has(t.signature) ||
        Boolean(t.inCompositeWidget && visitedComposites.has(t.inCompositeWidget)),
    ).length;
    const unvisitedTabbableCount = Math.max(0, effectiveTabbableCount - reachedTabbableCount);

    return {
      keyboard: {
        stops,
        totalTabbableCount: effectiveTabbableCount,
        maxTabSteps,
        traversalTruncated,
        unvisitedTabbableCount,
        cycleDetected,
        cycleKind,
        ...(trapDetails ? { trapDetails } : {}),
        openDialogs,
        arrows,
        unreachableClickables,
      },
      clickables,
    };
  } finally {
    await probe.dispose().catch(() => {});
    if (ownCdp) {
      await cdp.detach().catch(() => {});
    }
  }
}
