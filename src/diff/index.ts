import type {
  AxeViolationFingerprint,
  CaptureArtifact,
  ClickableElement,
  DiffFinding,
  DiffProfile,
  DiffResult,
  FocusStop,
  NormalizedAXNode,
  OpenDialogCheck,
  Rect,
  TargetCapture,
} from "../types.js";
import { LANDMARK_ROLES, isVolatileId } from "../capture/sharedConstants.js";
import { alignAXNodes } from "./align.js";
import { applyDiffProfile } from "./tiers.js";

const GENERIC_NAME_RE =
  /^(click here|here|button|btn|link|icon|image|img|item)$/i;

const GLYPH_ONLY_RE = /^[^\p{L}\p{N}]+$/u;

function isDegradedPlaceholderName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return GENERIC_NAME_RE.test(trimmed) || GLYPH_ONLY_RE.test(trimmed);
}

function rectDistance(a?: Rect, b?: Rect): number {
  if (!a || !b) return 9999;
  return Math.hypot(
    a.x + a.width / 2 - (b.x + b.width / 2),
    a.y + a.height / 2 - (b.y + b.height / 2)
  );
}

function matchStop(headStop: FocusStop, baseStops: FocusStop[], requireUniqueIn?: FocusStop[]): FocusStop | undefined {
  if (requireUniqueIn) {
    // An unvisited baseline control might share a label or position with a
    // visited one. Only pair unambiguous identities when coverage is partial.
    for (const key of ["testId", "stableId", "signature"] as const) {
      if (!headStop[key]) continue;
      const matches = (stop: FocusStop) => stop.role === headStop.role && stop[key] === headStop[key];
      const candidates = baseStops.filter(matches);
      if (candidates.length === 1 && requireUniqueIn.filter(matches).length === 1) return candidates[0];
    }
    return undefined;
  }
  if (headStop.testId) {
    const m = baseStops.find((b) => b.testId === headStop.testId && b.role === headStop.role);
    if (m) return m;
  }
  if (headStop.stableId) {
    const m = baseStops.find((b) => b.stableId === headStop.stableId && b.role === headStop.role);
    if (m) return m;
  }
  const sigMatch = baseStops.find((b) => b.signature === headStop.signature && b.role === headStop.role);
  if (sigMatch) return sigMatch;

  if (headStop.name) {
    const nameMatch = baseStops.find(
      (b) =>
        b.role === headStop.role &&
        b.name.toLowerCase() === headStop.name.toLowerCase() &&
        b.landmarkPath.join(">") === headStop.landmarkPath.join(">")
    );
    if (nameMatch) return nameMatch;
  }

  let best: FocusStop | undefined;
  let bestDist = 80;
  for (const b of baseStops) {
    if (b.role !== headStop.role) continue;
    if (b.landmarkPath.join(">") !== headStop.landmarkPath.join(">")) continue;
    const d = rectDistance(b.bounds, headStop.bounds);
    if (d < bestDist) {
      bestDist = d;
      best = b;
    }
  }
  return best;
}

function matchesClickable(a: ClickableElement, b: ClickableElement): boolean {
  if (a.testId && b.testId && a.testId === b.testId) return true;
  if (a.stableId && b.stableId && a.stableId === b.stableId) return true;
  if (a.signature === b.signature && a.role === b.role) return true;
  if (
    a.role === b.role &&
    a.name &&
    b.name &&
    a.name.toLowerCase() === b.name.toLowerCase() &&
    a.landmarkPath.join(">") === b.landmarkPath.join(">")
  ) {
    return true;
  }
  if (
    a.role === b.role &&
    a.reason === b.reason &&
    a.landmarkPath.join(">") === b.landmarkPath.join(">") &&
    rectDistance(a.bounds, b.bounds) <= 60
  ) {
    return true;
  }
  return false;
}

/**
 * Counts heading hierarchy skips scoped independently per top-level landmark/dialog
 * so `<nav><h2>Menu</h2></nav>` does not interfere with `<main><h1>Title</h1></main>`.
 */
function countHeadingSkips(nodes: NormalizedAXNode[]): number {
  const byScope = new Map<string, number[]>();
  for (const n of nodes) {
    if (n.role === "heading" && typeof n.headingLevel === "number") {
      const scope = n.landmarkPath[0] ?? "root";
      const arr = byScope.get(scope) ?? [];
      arr.push(n.headingLevel);
      byScope.set(scope, arr);
    }
  }
  let skips = 0;
  for (const levels of byScope.values()) {
    let prev = 0;
    for (const lvl of levels) {
      if (prev === 0 && lvl > 1) {
        // Ignore single <h2> inside nav/complementary landmarks when no h1 is expected there
        if (lvl > 2) skips++;
      } else if (prev > 0 && lvl > prev + 1) {
        skips++;
      }
      prev = lvl;
    }
  }
  return skips;
}

function countDuplicateUnlabelledLandmarks(nodes: NormalizedAXNode[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (["navigation", "complementary", "region"].includes(n.role) && !n.name) {
      counts.set(n.role, (counts.get(n.role) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Groups sibling interactive names by immediate semantic `containerKey` rather than
 * global `<main>`, so two separate `<article>` cards each having `"Edit"` do not false-warn.
 */
function countSiblingNameDuplicates(nodes: NormalizedAXNode[]): Map<string, number> {
  const seen = new Map<string, number>();
  for (const n of nodes) {
    if (!n.isInteractive || !n.name) continue;
    const scope = n.containerKey || n.landmarkPath.join(">") || "root";
    const key = `${scope}\0${n.role}\0${n.name.toLowerCase()}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return seen;
}

function normalizeAxeHtmlSnippet(html: string): string {
  const stripIfVolatile = (attr: string, val: string): string => {
    const lowerAttr = attr.toLowerCase();
    if (lowerAttr === "id" || lowerAttr === "for") {
      return isVolatileId(val) ? "" : ` ${lowerAttr}="${val}"`;
    }
    return "";
  };
  return html
    .replace(
      /\s(id|aria-controls|aria-labelledby|aria-describedby|for|style)="([^"]*)"/gi,
      (_m, attr: string, val: string) => stripIfVolatile(attr, val),
    )
    .replace(
      /\s(id|aria-controls|aria-labelledby|aria-describedby|for|style)='([^']*)'/gi,
      (_m, attr: string, val: string) => stripIfVolatile(attr, val),
    )
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function extractAxeLeafSelector(sig: string): string {
  const commaParts = sig.split(",");
  const tail = commaParts[commaParts.length - 1] ?? sig;
  const childParts = tail.split(">");
  return (childParts[childParts.length - 1] ?? tail).trim();
}

function extractAxeOuterHostId(sig: string): string | undefined {
  const commaParts = sig.split(",");
  if (commaParts.length < 2) return undefined;
  let lastStable: string | undefined;
  for (let i = 0; i < commaParts.length - 1; i++) {
    const matches = commaParts[i]!.matchAll(/#([a-zA-Z0-9_-]+)/g);
    for (const m of matches) {
      const candidate = m[1]!;
      if (!isVolatileId(candidate)) {
        lastStable = candidate.toLowerCase();
      }
    }
  }
  return lastStable;
}

function extractHtmlStableId(html: string): string | undefined {
  const openTagMatch = html.match(/^\s*<[^>]+>/);
  if (!openTagMatch) return undefined;
  const idMatch = openTagMatch[0].match(/\sid=(?:"([^"]*)"|'([^']*)')/i);
  const rawId = idMatch?.[1] ?? idMatch?.[2];
  if (!rawId || isVolatileId(rawId)) return undefined;
  return rawId.trim().toLowerCase();
}

function isAnchoredLeafSelector(leaf: string): boolean {
  return /^(?:[a-z0-9_-]+)?[#.[]/i.test(leaf);
}

function hasExplicitStableIdOrTestIdSelector(leaf: string): boolean {
  if (/\[data-testid=/i.test(leaf)) return true;
  for (const m of leaf.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
    if (!isVolatileId(m[1]!)) return true;
  }
  return false;
}

function filterNewAxeViolations(
  baseViolations: AxeViolationFingerprint[],
  headViolations: AxeViolationFingerprint[],
): AxeViolationFingerprint[] {
  const byRule = new Map<string, AxeViolationFingerprint[]>();
  for (const bv of baseViolations) {
    const list = byRule.get(bv.ruleId) ?? [];
    list.push(bv);
    byRule.set(bv.ruleId, list);
  }

  const usedByRule = new Map<string, boolean[]>();
  for (const [ruleId, list] of byRule.entries()) {
    usedByRule.set(ruleId, new Array<boolean>(list.length).fill(false));
  }

  const remainingHead: AxeViolationFingerprint[] = [];

  // Prefer computed semantics, consuming each instance only once. Retain
  // selector matching for older artifacts and nodes axe cannot resolve.
  for (const hv of headViolations) {
    const candidates = byRule.get(hv.ruleId);
    const used = usedByRule.get(hv.ruleId);
    if (!candidates || !used) {
      remainingHead.push(hv);
      continue;
    }
    const idx = candidates.findIndex((bv, i) => !used[i] && bv.impact === hv.impact &&
      (bv.semanticTarget && hv.semanticTarget
        ? bv.semanticTarget === hv.semanticTarget
        : bv.targetSignature === hv.targetSignature));
    if (idx !== -1) {
      used[idx] = true;
    } else {
      remainingHead.push(hv);
    }
  }

  // Pass 2: strict 1-to-1 selector-drift deduplication (outer Shadow host shift or wrapper rename
  // around an anchored control), refusing to match across conflicting stable IDs or distinct leaf controls.
  const unmatched: AxeViolationFingerprint[] = [];
  for (const hv of remainingHead) {
    const candidates = byRule.get(hv.ruleId);
    const used = usedByRule.get(hv.ruleId);
    const headNormHtml = normalizeAxeHtmlSnippet(hv.htmlSnippet);
    const headLeaf = extractAxeLeafSelector(hv.targetSignature);
    const headIsShadow = hv.targetSignature.includes(",");
    const headHostId = extractAxeOuterHostId(hv.targetSignature);
    const headHtmlId = extractHtmlStableId(hv.htmlSnippet);

    if (!candidates || !used || !headNormHtml || !headLeaf) {
      unmatched.push(hv);
      continue;
    }
    if (headIsShadow ? !isAnchoredLeafSelector(headLeaf) : !hasExplicitStableIdOrTestIdSelector(headLeaf)) {
      unmatched.push(hv);
      continue;
    }

    const idx = candidates.findIndex((bv, i) => {
      if (used[i] || bv.impact !== hv.impact) return false;
      const baseIsShadow = bv.targetSignature.includes(",");
      if (baseIsShadow !== headIsShadow) return false;
      if (extractAxeLeafSelector(bv.targetSignature) !== headLeaf) return false;
      if (normalizeAxeHtmlSnippet(bv.htmlSnippet) !== headNormHtml) return false;

      const baseHostId = extractAxeOuterHostId(bv.targetSignature);
      if (baseHostId && headHostId && baseHostId !== headHostId) return false;
      // Adding or removing an ID on a shadow host changes the scope of the
      // fingerprint even if the rule, anchored leaf and its markup are identical.
      // Allow that corroborated fallback only when exactly one host has an ID.
      if (bv.semanticTarget && hv.semanticTarget &&
          (!headIsShadow || Boolean(baseHostId) === Boolean(headHostId))) return false;

      const baseHtmlId = extractHtmlStableId(bv.htmlSnippet);
      if (baseHtmlId && headHtmlId && baseHtmlId !== headHtmlId) return false;

      return true;
    });

    if (idx !== -1) {
      used[idx] = true;
    } else {
      unmatched.push(hv);
    }
  }

  return unmatched;
}

function matchOpenDialog(headDlg: OpenDialogCheck, baseDlgs: OpenDialogCheck[]): OpenDialogCheck | undefined {
  return (
    baseDlgs.find((b) => b.selectorHint === headDlg.selectorHint) ??
    baseDlgs.find((b) => b.name && headDlg.name && b.name.toLowerCase() === headDlg.name.toLowerCase())
  );
}

/**
 * Pure, deterministic diff engine comparing a `base` TargetCapture against a `head` TargetCapture.
 */
// A truncated walk can still give useful semantic evidence. Failed page loads
// and incomplete renders cannot support a comparison.
export function hasUsableCapture(target: TargetCapture): boolean {
  if (target.errors.length || target.renderState?.status === "render_failed") return false;
  if (target.incompleteReasons.some(reason => reason !== "traversal_truncated")) return false;
  return target.keyboard.traversalTruncated ||
    (target.completeness === "complete" && !target.incompleteReasons.length &&
      target.renderState?.status !== "incomplete");
}

export function diffTarget(base: TargetCapture, head: TargetCapture): DiffFinding[] {
  const findings: DiffFinding[] = [];
  const targetId = head.id;

  if (head.errors.length > 0 || base.errors.length > 0) {
    const msgs = [...head.errors, ...base.errors];
    findings.push({
      ruleId: "INCOMPLETE_CAPTURE",
      severity: "inconclusive",
      targetId,
      summary: `Capture failed on ${head.errors.length > 0 ? "head" : "base"} target: ${msgs[0]}`,
      details: msgs.join("; "),
    });
    return findings;
  }

  // Gate incomplete captures (async hydration timeout or stuck aria-busy) BEFORE running diffs
  // so unfinished DOM shells are never misreported as regressions or clean passes.
  if (!hasUsableCapture(base) || !hasUsableCapture(head)) {
    findings.push({
      ruleId: "INCOMPLETE_CAPTURE",
      severity: "inconclusive",
      targetId,
      summary: `Capture incomplete (${[...base.incompleteReasons, ...head.incompleteReasons].join(", ") || "missing render evidence"})`,
      details: `Base reasons: [${base.incompleteReasons.join(", ")}]; Head reasons: [${head.incompleteReasons.join(", ")}].`,
    });
    return findings;
  }

  if ((base.axeViolations === undefined) !== (head.axeViolations === undefined)) {
    findings.push({
      ruleId: "INCOMPLETE_CAPTURE",
      severity: "inconclusive",
      targetId,
      summary: "Only one capture includes axe results.",
      details: "Capture both sides with the same --with-axe setting.",
    });
    return findings;
  }

  const baseTrunc = base.keyboard.traversalTruncated;
  const headTrunc = head.keyboard.traversalTruncated;
  if (baseTrunc || headTrunc) {
    const truncatedTargets = [
      ...(baseTrunc
        ? [`base(maxTabSteps=${base.keyboard.maxTabSteps}, unvisited=${base.keyboard.unvisitedTabbableCount})`]
        : []),
      ...(headTrunc
        ? [`head(maxTabSteps=${head.keyboard.maxTabSteps}, unvisited=${head.keyboard.unvisitedTabbableCount})`]
        : []),
    ];
    findings.push({
      ruleId: "INCOMPLETE_TRAVERSAL",
      severity: "inconclusive",
      targetId,
      summary: headTrunc
        ? `Head keyboard traversal reached step cap (${head.keyboard.maxTabSteps}) with ${head.keyboard.unvisitedTabbableCount} unvisited tabbable element(s)`
        : `Base keyboard traversal reached step cap (${base.keyboard.maxTabSteps}) with ${base.keyboard.unvisitedTabbableCount} unvisited tabbable element(s)`,
      details: `Truncated targets: ${truncatedTargets.join("; ")}. Unvisited controls on a truncated target cannot verify full keyboard reachability.`,
    });
  }

  const alignment = alignAXNodes(base.axNodes, head.axNodes, head.clickables);

  for (const amb of alignment.ambiguousMatches) {
    findings.push({
      ruleId: "AMBIGUOUS_ALIGNMENT",
      severity: "inconclusive",
      targetId,
      summary: `Ambiguous node alignment for ${amb.base.role} ("${amb.base.name || amb.base.domSelectorHint}") across ${amb.candidates.length} close candidates`,
      details: `Skipped forced matching to prevent silent misalignment or false pass.`,
    });
  }

  // 1. Role downgrades (button/link -> clickable div/span)
  for (const dg of alignment.roleDowngrades) {
    findings.push({
      ruleId: "ROLE_DOWNGRADE",
      severity: "blocking",
      targetId,
      summary: `Interactive role "${dg.base.role}" ("${dg.base.name || dg.base.domSelectorHint}") downgraded to clickable "${dg.headClickable.role}"`,
      details: `Base control ${dg.base.domSelectorHint} had semantic role "${dg.base.role}", but head renders clickable ${dg.headClickable.domSelectorHint} (${dg.headClickable.reason}) without semantic role.`,
      baseSnippet: `${dg.base.domSelectorHint} [role=${dg.base.role}, name="${dg.base.name}"]`,
      headSnippet: `${dg.headClickable.domSelectorHint} [role=${dg.headClickable.role}, name="${dg.headClickable.name}"]`,
    });
  }

  // 2. Matched-node degradations & copy-change tracking
  for (const pair of alignment.matchedPairs) {
    const b = pair.base;
    const h = pair.head;

    if (b.name && !h.name && (b.isInteractive || h.isInteractive)) {
      findings.push({
        ruleId: "LABEL_OR_DESCRIPTION_LOST",
        severity: "blocking",
        targetId,
        summary: `${h.role} (${h.domSelectorHint}) lost its accessible name (was "${b.name}")`,
        details: `Matched control lost its accessible name/label between base and head.`,
        baseSnippet: `${b.domSelectorHint} name="${b.name}"`,
        headSnippet: `${h.domSelectorHint} name=""`,
      });
    } else if (b.describedByText && !h.describedByText && (b.isInteractive || h.isInteractive)) {
      findings.push({
        ruleId: "LABEL_OR_DESCRIPTION_LOST",
        severity: "blocking",
        targetId,
        summary: `${h.role} ("${h.name || h.domSelectorHint}") lost its accessible description`,
        details: "Chromium reported an accessible description in base and none in head.",
        baseSnippet: `description="${b.describedByText}"`,
        headSnippet: "description=(none)",
      });
    } else if (b.name && h.name && b.name !== h.name && (b.isInteractive || h.isInteractive)) {
      if (isDegradedPlaceholderName(h.name) && !isDegradedPlaceholderName(b.name)) {
        findings.push({
          ruleId: "DEGRADED_ACCESSIBLE_NAME",
          severity: "warning",
          targetId,
          summary: `${h.role} name degraded from "${b.name}" to generic/glyph label "${h.name}"`,
          details: `Accessible name changed to a non-descriptive placeholder or bare symbol.`,
          baseSnippet: `name="${b.name}"`,
          headSnippet: `name="${h.name}"`,
        });
      } else {
        findings.push({
          ruleId: "COPY_CHANGED",
          severity: "info",
          targetId,
          summary: `Copy changed on ${h.role}: "${b.name}" -> "${h.name}"`,
          details: `Descriptive accessible name updated; non-blocking informational diff.`,
          baseSnippet: `name="${b.name}"`,
          headSnippet: `name="${h.name}"`,
        });
      }
    }

    if (b.isInteractive || h.isInteractive) {
      const baseDisabledFocusable = Boolean(
        (b.ariaDisabled || b.disabled) && b.isFocusable && !b.nativeDisabled,
      );
      const headNativeDisabledUnfocusable = Boolean(
        (h.nativeDisabled || (h.disabled && !h.ariaDisabled)) && !h.isFocusable,
      );
      if (baseDisabledFocusable && headNativeDisabledUnfocusable) {
        findings.push({
          ruleId: "DISABLED_FOCUSABILITY_CHANGED",
          severity: "warning",
          targetId,
          summary: `Disabled ${h.role} ("${h.name || h.domSelectorHint}") dropped from keyboard Tab order`,
          details: `Base kept disabled control focusable (aria-disabled), whereas head uses native disabled (unfocusable / unreachable via Tab).`,
          baseSnippet: `${b.domSelectorHint} [disabled=${Boolean(b.disabled)}, ariaDisabled=${Boolean(b.ariaDisabled)}, isFocusable=${b.isFocusable}]`,
          headSnippet: `${h.domSelectorHint} [disabled=${Boolean(h.disabled)}, nativeDisabled=${Boolean(h.nativeDisabled)}, isFocusable=${h.isFocusable}]`,
        });
      }
    }
  }

  // 3. New unnamed interactive nodes
  for (const h of alignment.unmatchedHead) {
    if (h.isInteractive && !h.name) {
      findings.push({
        ruleId: "NEW_UNNAMED_INTERACTIVE",
        severity: "blocking",
        targetId,
        summary: `New interactive ${h.role} (${h.domSelectorHint}) has an empty accessible name`,
        details: `Interactive control added in head exposes no accessible name to assistive technology.`,
        headSnippet: `${h.domSelectorHint} [role=${h.role}, name=""]`,
      });
    } else if (h.isInteractive && isDegradedPlaceholderName(h.name)) {
      findings.push({
        ruleId: "DEGRADED_ACCESSIBLE_NAME",
        severity: "warning",
        targetId,
        summary: `New interactive ${h.role} has generic/glyph label "${h.name}"`,
        details: `Newly introduced control uses a placeholder or bare glyph accessible name.`,
        headSnippet: `${h.domSelectorHint} [role=${h.role}, name="${h.name}"]`,
      });
    }
  }

  // 4. Newly duplicated identical sibling names (alignment-aware to suppress parent container rename
  // and uniform renames of already-duplicated sibling groups while catching true duplicate collapses)
  const baseDupCounts = countSiblingNameDuplicates(base.axNodes);
  const headIdToBase = new Map<string, NormalizedAXNode>(
    alignment.matchedPairs.map((p) => [p.head.id, p.base]),
  );
  const headIdToAmbiguousBase = new Map<string, NormalizedAXNode>();
  for (const amb of alignment.ambiguousMatches) {
    for (const cand of amb.candidates) {
      if (!headIdToAmbiguousBase.has(cand.id)) {
        headIdToAmbiguousBase.set(cand.id, amb.base);
      }
    }
  }
  const headDupGroups = new Map<
    string,
    { scope: string; role: string; name: string; members: NormalizedAXNode[] }
  >();
  for (const h of head.axNodes) {
    if (!h.isInteractive || !h.name) continue;
    const scope = h.containerKey || h.landmarkPath.join(">") || "root";
    const key = `${scope}\0${h.role}\0${h.name.toLowerCase()}`;
    const entry = headDupGroups.get(key);
    if (entry) {
      entry.members.push(h);
    } else {
      headDupGroups.set(key, { scope, role: h.role, name: h.name, members: [h] });
    }
  }
  for (const [key, { scope, role, name, members }] of headDupGroups.entries()) {
    const hCount = members.length;
    if (hCount < 2) continue;
    const bCount = baseDupCounts.get(key) ?? 0;
    if (hCount <= bCount) continue;

    const matchedBases = members
      .map((m) => headIdToBase.get(m.id))
      .filter((x): x is NormalizedAXNode => Boolean(x));
    const distinctBaseNames = new Set(
      matchedBases.map((b) => b.name.trim().toLowerCase()).filter(Boolean),
    );
    const distinctBaseScopes = new Set(
      matchedBases.map((b) => b.containerKey || b.landmarkPath.join(">") || "root"),
    );

    if (bCount <= 1) {
      const everyBaseAlreadyEquallyDuplicated =
        matchedBases.length === hCount &&
        distinctBaseNames.size === 1 &&
        distinctBaseScopes.size === 1 &&
        matchedBases.every((b) => {
          const bScope = b.containerKey || b.landmarkPath.join(">") || "root";
          const bKey = `${bScope}\0${b.role}\0${b.name.toLowerCase()}`;
          return (baseDupCounts.get(bKey) ?? 0) >= hCount;
        });
      if (everyBaseAlreadyEquallyDuplicated) continue;

      if (matchedBases.length < hCount) {
        const resolvedOrAmbiguousBases = members
          .map((m) => headIdToBase.get(m.id) ?? headIdToAmbiguousBase.get(m.id))
          .filter((x): x is NormalizedAXNode => Boolean(x));
        if (resolvedOrAmbiguousBases.length === hCount) {
          const ambNames = new Set(
            resolvedOrAmbiguousBases.map((b) => b.name.trim().toLowerCase()).filter(Boolean),
          );
          const ambScopes = new Set(
            resolvedOrAmbiguousBases.map((b) => b.containerKey || b.landmarkPath.join(">") || "root"),
          );
          const ambRoles = new Set(resolvedOrAmbiguousBases.map((b) => b.role));
          const allFromSameEqualDupGroup =
            ambNames.size === 1 &&
            ambScopes.size === 1 &&
            ambRoles.size === 1 &&
            resolvedOrAmbiguousBases.every((b) => {
              const bScope = b.containerKey || b.landmarkPath.join(">") || "root";
              const bKey = `${bScope}\0${b.role}\0${b.name.toLowerCase()}`;
              return (baseDupCounts.get(bKey) ?? 0) >= hCount;
            });
          if (allFromSameEqualDupGroup) continue;
        }
      }
    }

    findings.push({
      ruleId: "DEGRADED_ACCESSIBLE_NAME",
      severity: "warning",
      targetId,
      summary: `Duplicate accessible name "${name.toLowerCase()}" across ${hCount} sibling ${role} controls`,
      details: `Distinct sibling ${role} controls in container "${scope || "root"}" now share the same accessible name "${name.toLowerCase()}".`,
    });
  }

  // 5. Cleanly removed interactive nodes (informational only)
  const removedInteractive = alignment.unmatchedBase.filter((b) => b.isInteractive);
  if (removedInteractive.length > 0) {
    findings.push({
      ruleId: "REMOVED_COMPONENT_SECTION",
      severity: "info",
      targetId,
      summary: `${removedInteractive.length} interactive control(s) cleanly removed`,
      details: removedInteractive.map((n) => `${n.role}("${n.name || n.domSelectorHint}")`).join(", "),
    });
  }

  // 6. Newly unreachable clickables (skip if traversal truncated or stopped early on ambiguous cycle!)
  if (!head.keyboard.traversalTruncated && head.keyboard.cycleKind !== "ambiguous") {
    const downgradeSigs = new Set(alignment.roleDowngrades.map((d) => d.headClickable.signature));
    for (const hc of head.keyboard.unreachableClickables) {
      if (downgradeSigs.has(hc.signature)) continue;
      const alreadyUnreachable = base.keyboard.unreachableClickables.some((bc) =>
        matchesClickable(bc, hc)
      );
      if (!alreadyUnreachable) {
        findings.push({
          ruleId: "NEW_UNREACHABLE_CLICKABLE",
          severity: "blocking",
          targetId,
          summary: `Clickable ${hc.role} ("${hc.name || hc.domSelectorHint}") is unreachable via Tab`,
          details: `Element is clickable (${hc.reason}) and visible in head, but not reached during Tab navigation.`,
          headSnippet: `${hc.domSelectorHint} (${hc.reason})`,
        });
      }
    }
  }

  // A truncated baseline cannot establish whether a trap was introduced.
  if (
    !baseTrunc &&
    head.keyboard.cycleKind === "unintentional_trap" &&
    base.keyboard.cycleKind !== "unintentional_trap"
  ) {
    findings.push({
      ruleId: "NEW_KEYBOARD_TRAP",
      severity: "blocking",
      targetId,
      summary: `New unintentional keyboard trap detected`,
      details:
        head.keyboard.trapDetails?.reason ??
        "Tab focus became trapped inside a subset of page elements and neither Shift+Tab nor Escape exited.",
    });
  } else if (
    head.keyboard.cycleKind === "ambiguous" &&
    base.keyboard.cycleKind !== "ambiguous"
  ) {
    findings.push({
      ruleId: "AMBIGUOUS_FOCUS_CYCLE",
      severity: "info",
      targetId,
      summary: "Ambiguous partial focus cycle observed",
      details:
        head.keyboard.trapDetails?.reason ??
        "Tab focus repeated a subset of controls before reaching remaining page controls; manual keyboard verification required.",
    });
  }

  // 8. Open-dialog Escape / containment regressions (strictly for isModal dialogs)
  for (const hd of head.keyboard.openDialogs) {
    if (!hd.isModal) continue;
    const bd = matchOpenDialog(hd, base.keyboard.openDialogs);
    if (bd && bd.isModal) {
      if (bd.escapeDismissedOrExited && !hd.escapeDismissedOrExited) {
        findings.push({
          ruleId: "OPEN_DIALOG_ESCAPE_BROKEN",
          severity: "blocking",
          targetId,
          summary: `Open dialog (${hd.name || hd.selectorHint}) no longer closes or exits on Escape`,
          details: `Base dialog responded to Escape, but head dialog trapped focus or ignored Escape.`,
        });
      } else if (bd.tabContained && !hd.tabContained) {
        findings.push({
          ruleId: "OPEN_DIALOG_ESCAPE_BROKEN",
          severity: "blocking",
          targetId,
          summary: `Open dialog (${hd.name || hd.selectorHint}) lost Tab focus containment`,
          details: `Tab escaped out of modal dialog in head while staying contained in base.`,
        });
      }
    } else {
      if (!hd.tabContained) {
        findings.push({
          ruleId: "OPEN_DIALOG_ESCAPE_BROKEN",
          severity: "blocking",
          targetId,
          summary: `New open modal dialog (${hd.name || hd.selectorHint}) fails to contain Tab focus`,
          details: `Tab focus escaped out of the active modal dialog into background content.`,
        });
      }
      if (!hd.escapeDismissedOrExited) {
        findings.push({
          ruleId: "OPEN_DIALOG_ESCAPE_BROKEN",
          severity: hd.hasCloseButton ? "warning" : "blocking",
          targetId,
          summary: `New open dialog (${hd.name || hd.selectorHint}) does not dismiss on Escape`,
          details: hd.hasCloseButton
            ? "Dialog has a close button, so marked warning; Escape key did not close or exit."
            : "Dialog has neither Escape dismissal nor a detectable close button.",
        });
      }
    }
  }

  // 9. Focus-indicator visibility & occlusion deltas
  const hasActiveModal = head.keyboard.openDialogs.some((d) => d.isModal);
  for (const hStop of head.keyboard.stops) {
    const bStop = matchStop(hStop, base.keyboard.stops, baseTrunc ? head.keyboard.stops : undefined);
    if (baseTrunc && !bStop) continue;
    const hClass = hStop.focusMetrics.classification;
    const bClass = bStop?.focusMetrics.classification;
    const suppressedByModalBg = hasActiveModal && hStop.outsideActiveModal === true;

    const focusCrops = {
      ...(bStop?.focusMetrics.focusedPngBase64 ? { baseFocused: bStop.focusMetrics.focusedPngBase64 } : {}),
      ...(bStop?.focusMetrics.unfocusedPngBase64 ? { baseUnfocused: bStop.focusMetrics.unfocusedPngBase64 } : {}),
      ...(hStop.focusMetrics.focusedPngBase64 ? { headFocused: hStop.focusMetrics.focusedPngBase64 } : {}),
      ...(hStop.focusMetrics.unfocusedPngBase64 ? { headUnfocused: hStop.focusMetrics.unfocusedPngBase64 } : {}),
    };

    if (hStop.occlusion === "full") {
      const uncertainBase = bStop?.occlusion === "full" && bStop.occlusionUncertain && !hStop.occlusionUncertain;
      if (!suppressedByModalBg && (bStop?.occlusion !== "full" || uncertainBase)) {
        if (hStop.backdropDismissalContext === "confirmed_sr_sentinel") {
          findings.push({
            ruleId: "NEW_FOCUS_OBSCURED",
            severity: "warning",
            targetId,
            summary: `Overlay screen-reader dismissal control (${hStop.role} "${hStop.name || hStop.domSelectorHint}") is occluded by ${hStop.occludingSelector ?? "backdrop"}`,
            details: `Control has visually-hidden/SR-only CSS styling inside an active overlay subtree covered by a full-viewport backdrop. Classified as advisory warning rather than a blocker.`,
          });
        } else if (hStop.backdropDismissalContext === "uncertain_overlay_control") {
          findings.push({
            ruleId: "NEW_FOCUS_OBSCURED",
            severity: "inconclusive",
            targetId,
            summary: `Overlay control (${hStop.role} "${hStop.name || hStop.domSelectorHint}") is obscured by backdrop ${hStop.occludingSelector ?? "overlay"}`,
            details: `Partial overlay/backdrop contextual evidence detected without explicit SR-only CSS hiding. Manual review required to distinguish an intentional screen-reader dismissal helper from unintended z-index occlusion.`,
          });
        } else if (hStop.occlusionUncertain || uncertainBase) {
          findings.push({
            ruleId: "NEW_FOCUS_OBSCURED",
            severity: "inconclusive",
            targetId,
            summary: `Check focus visibility on ${hStop.role} ("${hStop.name || hStop.domSelectorHint}")`,
            details: uncertainBase
              ? "All sampled points are covered. Base visibility was uncertain, so a new regression cannot be confirmed."
              : "An overlay intersects all sampled points. Transparency or compositing makes visibility uncertain.",
          });
        } else {
          findings.push({
            ruleId: "NEW_FOCUS_OBSCURED",
            severity: "blocking",
            targetId,
            summary: `Focused ${hStop.role} ("${hStop.name || hStop.domSelectorHint}") is completely obscured by ${hStop.occludingSelector ?? "overlay"}`,
            details: `All sampled focus points were covered by a fixed/sticky/absolute overlay (WCAG 2.4.11/2.4.12 regression screen).`,
          });
        }
      }
      continue;
    }

    if (hClass === "inconclusive" || hClass === "unmeasured") {
      findings.push({
        ruleId: "INCONCLUSIVE_FOCUS_CHECK",
        severity: "inconclusive",
        targetId,
        summary: `Focus indicator check inconclusive on ${hStop.role} ("${hStop.name || hStop.domSelectorHint}")`,
        details:
          hClass === "inconclusive"
            ? `Visual focus state was ambiguous (ambient animation ${hStop.focusMetrics.ambientChangedPixels ?? 0} changed px or focus/blur state transition).`
            : `Focus indicator dimensions could not be measured cleanly.`,
        focusCrops,
      });
    } else {
      const hadValidOrWeakInBase = bClass === "strong" || bClass === "weak";
      const isNewStop = !bStop;

      if (hClass === "none" && (hadValidOrWeakInBase || isNewStop)) {
        findings.push({
          ruleId: "FOCUS_INDICATOR_LOST",
          severity: "blocking",
          targetId,
          summary: `Missing focus indicator on ${hStop.role} ("${hStop.name || hStop.domSelectorHint}")`,
          details: `No visual focus ring or outline detected by pixel/style regression heuristic (changedPixels=${hStop.focusMetrics.changedPixels}, styleChanged=${hStop.focusMetrics.styleChanged}; heuristic screen, not a complete WCAG conformance audit).`,
          focusCrops,
        });
      } else if (hClass === "caret_only" && (hadValidOrWeakInBase || isNewStop)) {
        findings.push({
          ruleId: "CARET_ONLY_FOCUS_INDICATOR",
          severity: "blocking",
          targetId,
          summary: `Text input "${hStop.name || hStop.domSelectorHint}" shows only an interior text caret on focus (no visible ring/border change)`,
          details: `Interior changed pixels=${hStop.focusMetrics.interiorChangedPixels}, perimeter changed pixels=${hStop.focusMetrics.perimeterChangedPixels} (heuristic screen, not a complete WCAG conformance audit).`,
          focusCrops,
        });
      } else if (hClass === "weak" && (bClass === "strong" || isNewStop)) {
        findings.push({
          ruleId: "LOW_CONTRAST_FOCUS_INDICATOR",
          severity: "warning",
          targetId,
          summary: `Low-contrast focus indicator on ${hStop.role} ("${hStop.name || hStop.domSelectorHint}")`,
          details: `Focus indicator pixel-contrast heuristic measured p75=${hStop.focusMetrics.p75ContrastRatio}:1 (< 3.0:1 threshold; heuristic regression screen, not a complete WCAG 2.2 SC 2.4.13 conformance audit).`,
          focusCrops,
        });
      }
    }

    if (!suppressedByModalBg && hStop.occlusion === "partial" && (!bStop || bStop.occlusion === "none")) {
      findings.push({
        ruleId: "NEW_FOCUS_PARTIAL_OBSCURED",
        severity: "warning",
        targetId,
        summary: `Focused ${hStop.role} ("${hStop.name || hStop.domSelectorHint}") is partially obscured by ${hStop.occludingSelector ?? "overlay"}`,
        details: `At least one sampled point of the focused element is covered by a fixed/sticky/absolute overlay.`,
      });
    }
  }

  // 10. Landmark, heading, and live-region regressions (guarded against intentional full section removal)
  const headHasContent = head.axNodes.length > 0;
  if (headHasContent) {
    const baseMains = base.axNodes.filter((n) => n.role === "main").length;
    const headMains = head.axNodes.filter((n) => n.role === "main").length;
    if (baseMains > 0 && headMains === 0) {
      findings.push({
        ruleId: "LANDMARK_OR_HEADING_REGRESSION",
        severity: "blocking",
        targetId,
        summary: `Primary <main> landmark removed`,
        details: `Base had ${baseMains} main landmark(s), head has 0 while content remains.`,
      });
    }

    const baseSkips = countHeadingSkips(base.axNodes);
    const headSkips = countHeadingSkips(head.axNodes);
    if (headSkips > baseSkips) {
      findings.push({
        ruleId: "LANDMARK_OR_HEADING_REGRESSION",
        severity: "blocking",
        targetId,
        summary: `New heading hierarchy skip introduced (${baseSkips} -> ${headSkips} skip(s))`,
        details: `Heading levels in head skip levels or omit h1 before deeper headings.`,
      });
    }

    // Check dropped live regions ONLY if they weren't purely inside an entire cleanly removed card/section
    const baseLives = base.axNodes.filter((n) => Boolean(n.liveRegion));
    const headLives = head.axNodes.filter((n) => Boolean(n.liveRegion));
    if (baseLives.length > 0 && headLives.length < baseLives.length) {
      const headContainers = new Set(head.axNodes.map((n) => n.containerKey));
      const matchedBaseIds = new Set(alignment.matchedPairs.map((p) => p.base.id));
      const droppedFromSurvivingScope = baseLives.filter((bl) => {
        // If its specific sub-container (section/article/region/aside/dialog/form/tabpanel)
        // was cleanly removed alongside its controls/headings, do not block
        const isSectionScoped =
          /^(section|article|region|aside|dialog|alertdialog|tabpanel|form)([#@\[]|$)/.test(
            bl.containerKey,
          );
        if (!isSectionScoped) return true;

        const isAnchored =
          bl.containerKey.includes("#") ||
          bl.containerKey.includes('[data-testid="') ||
          bl.containerKey.includes('[name="');
        const peersInContainer = base.axNodes.filter(
          (n) =>
            n.id !== bl.id &&
            n.containerKey === bl.containerKey &&
            (n.isInteractive || n.role === "heading"),
        );
        const anyPeerSurvived = peersInContainer.some((n) => matchedBaseIds.has(n.id));

        if (isAnchored) {
          return headContainers.has(bl.containerKey) || anyPeerSurvived;
        }
        // Positional `@` containerKeys shift ordinals when a sibling section is deleted,
        // so rely on peer survival when peers exist; standalone live regions still block.
        return peersInContainer.length > 0 ? anyPeerSurvived : true;
      });

      if (droppedFromSurvivingScope.length > 0) {
        findings.push({
          ruleId: "LANDMARK_OR_HEADING_REGRESSION",
          severity: "blocking",
          targetId,
          summary: `ARIA live region removed (${baseLives.length} -> ${headLives.length})`,
          details: `Base exposed live region(s) [${droppedFromSurvivingScope.map((l) => l.liveRegion).join(", ")}] missing in surviving head scope.`,
        });
      }
    }

    const baseDupLandmarks = countDuplicateUnlabelledLandmarks(base.axNodes);
    const headDupLandmarks = countDuplicateUnlabelledLandmarks(head.axNodes);
    for (const [role, hCount] of headDupLandmarks.entries()) {
      const bCount = baseDupLandmarks.get(role) ?? 0;
      if (hCount >= 2 && hCount > bCount && bCount <= 1) {
        findings.push({
          ruleId: "LANDMARK_OR_HEADING_REGRESSION",
          severity: "blocking",
          targetId,
          summary: `Multiple unlabelled "${role}" landmarks (${hCount}) introduced`,
          details: `Screen-reader users cannot distinguish duplicate "${role}" landmarks without aria-label/aria-labelledby.`,
        });
      }
    }

    for (const { base: b, head: h } of alignment.matchedPairs) {
      if (!LANDMARK_ROLES.has(b.role) || b.role !== h.role) continue;
      const bName = b.name.trim();
      const hName = h.name.trim();
      if (bName && !hName) {
        findings.push({
          ruleId: "LANDMARK_LABEL_CHANGED",
          severity: "warning",
          targetId,
          summary: `Landmark "${b.role}" (${b.domSelectorHint}) lost its accessible name (was "${bName}")`,
          details: `Previously named landmark exposes no accessible name in head.`,
          baseSnippet: `${b.domSelectorHint} [role=${b.role}, name="${bName}"]`,
          headSnippet: `${h.domSelectorHint} [role=${h.role}, name=""]`,
        });
      } else if (
        b.labelledByPresent &&
        !h.labelledByPresent &&
        bName &&
        hName &&
        bName.toLowerCase() !== hName.toLowerCase()
      ) {
        findings.push({
          ruleId: "LANDMARK_LABEL_CHANGED",
          severity: "warning",
          targetId,
          summary: `Landmark "${h.role}" lost aria-labelledby reference ("${bName}" -> "${hName}")`,
          details: `Landmark label shifted from an element-referenced heading/title (aria-labelledby) to a static attribute label.`,
          baseSnippet: `${b.domSelectorHint} [role=${b.role}, aria-labelledby="${bName}"]`,
          headSnippet: `${h.domSelectorHint} [role=${h.role}, name="${hName}"]`,
        });
      }
    }
  }

  // Compare behaviour, not author-supplied descendant IDs. A key that did
  // nothing in both builds is not a new regression (for example a vertical menu).
  const before = base.keyboard.arrows;
  const after = head.keyboard.arrows;
  if (before && after) {
    const considered = new Set<string>();
    for (const prior of before) {
      const { widget, role, key } = prior;
      const identity = JSON.stringify([role, widget, key]);
      if (considered.has(identity)) continue;
      considered.add(identity);
      const same = (v: typeof prior) => v.widget === widget && v.role === role && v.key === key;
      const matches = after.filter(same);
      const next = matches[0];
      const label = `${role} "${widget}"`;
      if (before.filter(same).length !== 1 || matches.length !== 1 ||
          !next || prior.from === null || prior.to === null || next.to === null ||
          next.from !== prior.from || next.itemCount !== prior.itemCount) {
        findings.push({ targetId, ruleId: "INCONCLUSIVE_ARROW_CHECK", severity: "inconclusive",
          summary: `Cannot compare ${key} in ${label}`,
          details: "Missing, ambiguous or changed widget, focus position or item count. Check manually." });
      } else if (prior.from !== prior.to && next.from === next.to) {
        findings.push({ targetId, ruleId: "ARROW_NAVIGATION_LOST", severity: "warning",
          summary: `${key} no longer moves focus in ${label}`,
          details: "Neither DOM focus nor the active descendant advanced. Check the intended orientation and boundary behaviour.",
          baseSnippet: `${prior.from} → ${prior.to}`, headSnippet: `${next.from} → ${next.to}` });
      }
    }
  } else if (before?.length || after?.length) {
    findings.push({ targetId, ruleId: "INCONCLUSIVE_ARROW_CHECK", severity: "inconclusive",
      summary: "Only one capture includes arrow-key evidence.",
      details: "Recapture both builds with the same version of Axdrift." });
  }

  // 11. Optional axe-core regression delta (with 1-to-1 Shadow DOM / wrapper selector-drift deduplication)
  if (base.axeViolations && head.axeViolations) {
    const newViolations = filterNewAxeViolations(base.axeViolations, head.axeViolations);
    for (const hv of newViolations) {
      findings.push({
        ruleId: "NEW_AXE_VIOLATION",
        severity: "blocking",
        targetId,
        summary: `New ${hv.impact} axe-core rule "${hv.ruleId}" on ${hv.semanticTarget ?? hv.targetSignature}`,
        details: hv.description,
        headSnippet: hv.htmlSnippet,
      });
    }
  }

  return findings;
}

export interface DiffCapturesOptions {
  profile?: DiffProfile;
  /** The caller can supply wall time. Pure comparisons default to the head capture timestamp. */
  comparedAt?: string;
}

export function diffCaptures(
  base: CaptureArtifact,
  head: CaptureArtifact,
  options: DiffCapturesOptions = {},
): DiffResult {
  const profile: DiffProfile = options.profile ?? "strict";
  const baseMap = new Map(base.targets.map((t) => [t.id, t]));
  const headMap = new Map(head.targets.map((t) => [t.id, t]));
  if (baseMap.size !== base.targets.length || headMap.size !== head.targets.length ||
      [...baseMap.keys(), ...headMap.keys()].some(id => !id.trim())) {
    throw new Error("Duplicate or empty target ID. Each capture must have unique target IDs.");
  }

  const rawFindings: DiffFinding[] = [];
  let targetsCompared = 0;
  let incompleteTargetsCount = 0;
  const targetsAdded: string[] = [];
  const targetsRemoved: string[] = [];

  for (const hTarget of head.targets) {
    const bTarget = baseMap.get(hTarget.id);
    if (!bTarget) {
      targetsAdded.push(hTarget.id);
      continue;
    }
    targetsCompared++;
    const targetFindings = diffTarget(bTarget, hTarget);
    if (targetFindings.some(f => f.ruleId === "INCOMPLETE_CAPTURE" || f.ruleId === "INCOMPLETE_TRAVERSAL")) {
      incompleteTargetsCount++;
    }
    rawFindings.push(...targetFindings);
  }

  for (const bTarget of base.targets) {
    if (!headMap.has(bTarget.id)) {
      targetsRemoved.push(bTarget.id);
    }
  }

  const findings = applyDiffProfile(rawFindings, profile);
  const blockingCount = findings.filter((f) => f.severity === "blocking").length;
  const warningCount = findings.filter((f) => f.severity === "warning").length;
  const inconclusiveCount = findings.filter((f) => f.severity === "inconclusive").length;
  const infoCount = findings.filter((f) => f.severity === "info").length;
  const tierCounts = {
    reliable: findings.filter((f) => f.tier === "reliable").length,
    advisory: findings.filter((f) => f.tier === "advisory").length,
    experimental: findings.filter((f) => f.tier === "experimental").length,
  };

  return {
    schemaVersion: "0.2",
    comparedAt: options.comparedAt ?? head.capturedAt,
    summary: {
      profile,
      targetsCompared,
      targetsAdded,
      targetsRemoved,
      blockingCount,
      warningCount,
      inconclusiveCount,
      infoCount,
      incompleteTargetsCount,
      tierCounts,
    },
    findings,
  };
}
