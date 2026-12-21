import type { ClickableElement, NormalizedAXNode, Rect } from "../types.js";

export interface MatchedAXPair {
  base: NormalizedAXNode;
  head: NormalizedAXNode;
  tier: 1 | 2;
}

export interface RoleDowngradePair {
  base: NormalizedAXNode;
  headClickable: ClickableElement;
}

export interface AmbiguousMatch {
  base: NormalizedAXNode;
  candidates: NormalizedAXNode[];
}

export interface AlignmentResult {
  matchedPairs: MatchedAXPair[];
  roleDowngrades: RoleDowngradePair[];
  ambiguousMatches: AmbiguousMatch[];
  unmatchedBase: NormalizedAXNode[];
  unmatchedHead: NormalizedAXNode[];
}

const MIN_ELIGIBLE_SCORE = 35;

function sameLandmarkPath(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function rectCenterDistance(a?: Rect, b?: Rect): number {
  if (!a || !b) return 9999;
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2;
  const by = b.y + b.height / 2;
  return Math.hypot(ax - bx, ay - by);
}

function rectsOverlapOrNear(a?: Rect, b?: Rect, maxDistancePx = 90): boolean {
  if (!a || !b) return false;
  return rectCenterDistance(a, b) <= maxDistancePx;
}

function tokenizeName(name: string): Set<string> {
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return new Set(words);
}

function tokenOverlapRatio(nameA: string, nameB: string): number {
  const aTrim = nameA.trim().toLowerCase();
  const bTrim = nameB.trim().toLowerCase();
  if (!aTrim || !bTrim) return 0;
  if (aTrim === bTrim) return 1;
  const toksA = tokenizeName(aTrim);
  const toksB = tokenizeName(bTrim);
  if (toksA.size === 0 || toksB.size === 0) return 0;

  let shared = 0;
  for (const w of toksA) {
    if (toksB.has(w)) shared += 1;
  }
  if (shared === 0) return 0;
  const jaccard = shared / (toksA.size + toksB.size - shared);
  if (jaccard >= 0.5) return jaccard;
  if (
    shared === Math.min(toksA.size, toksB.size) &&
    (bTrim.includes(aTrim) || aTrim.includes(bTrim)) &&
    toksA.size + toksB.size >= 3
  ) {
    return 0.5;
  }
  return jaccard;
}

function isAnchoredContainerKey(containerKey: string): boolean {
  return (
    containerKey.includes("#") ||
    containerKey.includes('[data-testid="') ||
    containerKey.includes('[name="')
  );
}

function containerPrefix(containerKey: string): string {
  const m = containerKey.match(/^([a-z0-9_-]+)/i);
  return m ? m[1]!.toLowerCase() : "";
}

interface ScoreEvaluation {
  eligible: boolean;
  score: number;
  isAnchor: boolean;
  exactName: boolean;
}

function isStationaryExactMatch(
  b: NormalizedAXNode,
  h: NormalizedAXNode,
  ev: ScoreEvaluation,
): boolean {
  return (
    ev.eligible &&
    ev.exactName &&
    !(b.stableId && h.stableId && b.stableId !== h.stableId) &&
    b.structuralPath === h.structuralPath &&
    rectCenterDistance(b.bounds, h.bounds) <= 40
  );
}

function scorePair(b: NormalizedAXNode, h: NormalizedAXNode): ScoreEvaluation {
  if (b.role !== h.role) {
    return { eligible: false, score: 0, isAnchor: false, exactName: false };
  }
  if (!sameLandmarkPath(b.landmarkPath, h.landmarkPath)) {
    return { eligible: false, score: 0, isAnchor: false, exactName: false };
  }

  // Conflicting explicit identifiers: testId conflict or non-matching renamed IDs with differing names
  if (b.testId && h.testId && b.testId !== h.testId) {
    return { eligible: false, score: 0, isAnchor: false, exactName: false };
  }

  const exactTestId = Boolean(b.testId && h.testId && b.testId === h.testId);
  const exactStableId = Boolean(b.stableId && h.stableId && b.stableId === h.stableId);
  const stableIdConflict = Boolean(b.stableId && h.stableId && b.stableId !== h.stableId);
  const bNorm = b.name.trim().toLowerCase();
  const hNorm = h.name.trim().toLowerCase();
  const exactName = Boolean(bNorm && hNorm && bNorm === hNorm);
  const overlap = exactName ? 1 : tokenOverlapRatio(bNorm, hNorm);

  if (stableIdConflict && !exactTestId && (!exactName && overlap < 0.5)) {
    return { eligible: false, score: 0, isAnchor: false, exactName: false };
  }

  // Asymmetric explicit stableId guard: an explicitly ID'd base/head node should not
  // match an un-ID'd sibling solely by shifted position/bounds when names disagree.
  if (Boolean(b.stableId) !== Boolean(h.stableId)) {
    if (!exactTestId && !exactName && overlap < 0.5) {
      return { eligible: false, score: 0, isAnchor: false, exactName: false };
    }
  }

  // Cross-container unrelated heading guard
  if (b.role === "heading" && !exactTestId && !exactStableId && bNorm && hNorm && overlap === 0) {
    const diffPrefix = containerPrefix(b.containerKey) !== containerPrefix(h.containerKey);
    const bothAnchoredDiff =
      isAnchoredContainerKey(b.containerKey) &&
      isAnchoredContainerKey(h.containerKey) &&
      b.containerKey !== h.containerKey;
    if (diffPrefix || bothAnchoredDiff) {
      return { eligible: false, score: 0, isAnchor: false, exactName: false };
    }
  }

  let score = 0;
  if (exactTestId) score += 1000;
  if (exactStableId) score += 900;
  if (stableIdConflict) score -= 35;
  if (exactName) score += 120;
  else if (overlap >= 0.5) score += 55;

  if (
    b.containerKey &&
    b.containerKey === h.containerKey &&
    isAnchoredContainerKey(b.containerKey)
  ) {
    score += 45;
  }

  if (b.structuralPath === h.structuralPath) {
    score += 40;
  }

  const dist = rectCenterDistance(b.bounds, h.bounds);
  if (dist <= 40) score += 35;
  else if (dist <= 120) score += 20;
  else if (dist <= 240) score += 10;

  if (
    b.domSelectorHint &&
    h.domSelectorHint &&
    b.domSelectorHint === h.domSelectorHint &&
    b.domSelectorHint !== b.role
  ) {
    score += 10;
  }

  const isAnchor = exactTestId || exactStableId;
  return {
    eligible: isAnchor || score >= MIN_ELIGIBLE_SCORE,
    score,
    isAnchor,
    exactName,
  };
}

/**
 * Exact O(R^2 * C) Jonker-Volgenant / Kuhn-Munkres maximum-weight rectangular assignment
 * with dedicated 0-weight skip columns per row so nodes may cleanly stay unmatched
 * whenever all candidate edges fall below MIN_ELIGIBLE_SCORE (or leaving a sibling
 * for a stronger partner increases total weight).
 */
function hungarianMaxWeight(
  rowCount: number,
  colCount: number,
  weights: number[][],
): number[] {
  const totalCols = colCount + rowCount; // Last `rowCount` cols are zero-weight dummy skip slots
  const n = rowCount;
  const m = totalCols;
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0);
  const way = new Array<number>(m + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(m + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;

      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const rawW = j <= colCount ? weights[i0 - 1]![j - 1]! : 0;
        // Negate weights to solve minimum-cost assignment via potentials
        const cur = -rawW - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }

      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]!]! += delta;
          v[j]! -= delta;
        } else {
          minv[j]! -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(rowCount).fill(-1);
  for (let j = 1; j <= colCount; j++) {
    const row = p[j]!;
    if (row > 0) {
      assignment[row - 1] = j - 1;
    }
  }
  return assignment;
}

/**
 * Copy-resilient 1-to-1 AX-tree node aligner using global maximum-weight bipartite
 * assignment partitioned by `(role, landmarkPath)`, plus ambiguity withholding
 * and Tier-3 interactive role-downgrade detection.
 */
export function alignAXNodes(
  baseNodes: NormalizedAXNode[],
  headNodes: NormalizedAXNode[],
  headClickables: ClickableElement[],
): AlignmentResult {
  const matchedBaseIds = new Set<string>();
  const matchedHeadIds = new Set<string>();
  const matchedPairs: MatchedAXPair[] = [];
  const ambiguousMatches: AmbiguousMatch[] = [];

  // Partition by (role, landmarkPath) because cross-partition alignment is disallowed
  const basePartitions = new Map<string, NormalizedAXNode[]>();
  const headPartitions = new Map<string, NormalizedAXNode[]>();

  for (const b of baseNodes) {
    const key = `${b.role}||${b.landmarkPath.join(">")}`;
    const arr = basePartitions.get(key) ?? [];
    arr.push(b);
    basePartitions.set(key, arr);
  }
  for (const h of headNodes) {
    const key = `${h.role}||${h.landmarkPath.join(">")}`;
    const arr = headPartitions.get(key) ?? [];
    arr.push(h);
    headPartitions.set(key, arr);
  }

  for (const [partKey, partBase] of basePartitions.entries()) {
    const partHead = headPartitions.get(partKey);
    if (!partHead || partHead.length === 0) continue;

    // Fast-path exact unique testId/stableId anchors on very large partitions (> 250 nodes)
    let remBase = partBase;
    let remHead = partHead;
    if (partBase.length > 250 || partHead.length > 250) {
      const usedB = new Set<string>();
      const usedH = new Set<string>();
      for (const b of partBase) {
        if (!b.testId && !b.stableId && !b.name) continue;
        const exact = partHead.find((h) => {
          if (usedH.has(h.id)) return false;
          if (b.testId && h.testId === b.testId) return true;
          if (b.stableId && h.stableId === b.stableId) return true;
          if (b.name && h.name && b.structuralPath === h.structuralPath && b.name.toLowerCase() === h.name.toLowerCase()) {
            return true;
          }
          return false;
        });
        if (exact) {
          usedB.add(b.id);
          usedH.add(exact.id);
          matchedBaseIds.add(b.id);
          matchedHeadIds.add(exact.id);
          matchedPairs.push({ base: b, head: exact, tier: (b.testId || b.stableId) ? 1 : 2 });
        }
      }
      remBase = partBase.filter((b) => !usedB.has(b.id));
      remHead = partHead.filter((h) => !usedH.has(h.id));
      if (remBase.length === 0 || remHead.length === 0) continue;
    }

    const R = remBase.length;
    const C = remHead.length;
    if (R > 250 || C > 250) {
      // Bounded greedy fallback above 250 unmatched nodes avoids O(R^2 * C) worst-case Hungarian latency
      const rowBest: Array<{ j: number; ev: ScoreEvaluation } | null> = new Array(R).fill(null);
      const firmHeadColsGreedy = new Set<number>();
      const highConfidenceHeadColsGreedy = new Set<number>();

      for (let i = 0; i < R; i++) {
        const b = remBase[i]!;
        let bestForRow: { j: number; ev: ScoreEvaluation } | undefined;
        for (let j = 0; j < C; j++) {
          const ev = scorePair(b, remHead[j]!);
          if (!ev.eligible) continue;
          if (!bestForRow || ev.score > bestForRow.ev.score) {
            bestForRow = { j, ev };
          }
        }
        if (bestForRow) {
          rowBest[i] = bestForRow;
          const h = remHead[bestForRow.j]!;
          if (bestForRow.ev.isAnchor || isStationaryExactMatch(b, h, bestForRow.ev)) {
            firmHeadColsGreedy.add(bestForRow.j);
          }
          if (bestForRow.ev.isAnchor || bestForRow.ev.exactName) {
            highConfidenceHeadColsGreedy.add(bestForRow.j);
          }
        }
      }

      const candidateEdges: Array<{ i: number; j: number; ev: ScoreEvaluation }> = [];
      for (let i = 0; i < R; i++) {
        const bestForRow = rowBest[i];
        if (!bestForRow) continue;
        const b = remBase[i]!;
        const h = remHead[bestForRow.j]!;
        const stationaryExactName = isStationaryExactMatch(b, h, bestForRow.ev);

        if (!bestForRow.ev.isAnchor && (!bestForRow.ev.exactName || !stationaryExactName)) {
          const rivalMargin = bestForRow.ev.exactName ? 30 : 10;
          let closeRivalIdx = -1;
          let closeRivalScore = -1;
          for (let k = 0; k < C; k++) {
            if (k === bestForRow.j) continue;
            if (
              bestForRow.ev.exactName
                ? firmHeadColsGreedy.has(k)
                : highConfidenceHeadColsGreedy.has(k)
            ) {
              continue;
            }
            const alt = scorePair(b, remHead[k]!);
            if (!alt.eligible || alt.isAnchor) continue;
            if (bestForRow.ev.exactName !== alt.exactName) continue;
            if (bestForRow.ev.score - alt.score <= rivalMargin && alt.score > closeRivalScore) {
              closeRivalScore = alt.score;
              closeRivalIdx = k;
            }
          }
          if (closeRivalIdx !== -1) {
            ambiguousMatches.push({
              base: b,
              candidates: [h, remHead[closeRivalIdx]!],
            });
            continue;
          }
        }
        candidateEdges.push({ i, j: bestForRow.j, ev: bestForRow.ev });
      }
      candidateEdges.sort((a, b) => b.ev.score - a.ev.score);
      const usedRows = new Set<number>();
      const usedCols = new Set<number>();
      for (const edge of candidateEdges) {
        if (usedRows.has(edge.i) || usedCols.has(edge.j)) continue;
        usedRows.add(edge.i);
        usedCols.add(edge.j);
        const b = remBase[edge.i]!;
        const h = remHead[edge.j]!;
        matchedBaseIds.add(b.id);
        matchedHeadIds.add(h.id);
        matchedPairs.push({ base: b, head: h, tier: edge.ev.isAnchor ? 1 : 2 });
      }
      continue;
    }

    const evalMatrix: ScoreEvaluation[][] = Array.from({ length: R }, () => new Array(C));
    const weights: number[][] = Array.from({ length: R }, () => new Array<number>(C).fill(-1_000_000));

    for (let i = 0; i < R; i++) {
      for (let j = 0; j < C; j++) {
        const ev = scorePair(remBase[i]!, remHead[j]!);
        evalMatrix[i]![j] = ev;
        if (ev.eligible) {
          weights[i]![j] = ev.score;
        }
      }
    }

    const assignedHeadIdx = hungarianMaxWeight(R, C, weights);
    const firmHeadCols = new Set<number>();
    const highConfidenceHeadCols = new Set<number>();
    for (let i = 0; i < R; i++) {
      const j = assignedHeadIdx[i]!;
      if (j < 0) continue;
      const ev = evalMatrix[i]![j]!;
      if (ev.eligible && (ev.isAnchor || isStationaryExactMatch(remBase[i]!, remHead[j]!, ev))) {
        firmHeadCols.add(j);
      }
      if (ev.eligible && (ev.isAnchor || ev.exactName)) {
        highConfidenceHeadCols.add(j);
      }
    }

    for (let i = 0; i < R; i++) {
      const b = remBase[i]!;
      const j = assignedHeadIdx[i]!;
      if (j < 0) continue;
      const chosen = evalMatrix[i]![j]!;
      if (!chosen.eligible) continue;

      // Withhold ambiguous unanchored matches when another unanchored viable candidate
      // rivals the chosen edge (10 pts general; 30 pts for visually/structurally swapped identical-name siblings)
      const h = remHead[j]!;
      const stationaryExactName = isStationaryExactMatch(b, h, chosen);
      if (!chosen.isAnchor && (!chosen.exactName || !stationaryExactName)) {
        const rivalMargin = chosen.exactName ? 30 : 10;
        let closeRivalIdx = -1;
        let closeRivalScore = -1;
        for (let k = 0; k < C; k++) {
          if (k === j) continue;
          if (chosen.exactName ? firmHeadCols.has(k) : highConfidenceHeadCols.has(k)) continue;
          const alt = evalMatrix[i]![k]!;
          if (!alt.eligible || alt.isAnchor) continue;
          if (chosen.exactName && !alt.exactName) continue;
          if (!chosen.exactName && alt.exactName) continue;
          if (Math.abs(chosen.score - alt.score) <= rivalMargin && alt.score > closeRivalScore) {
            closeRivalScore = alt.score;
            closeRivalIdx = k;
          }
        }
        if (closeRivalIdx !== -1) {
          ambiguousMatches.push({
            base: b,
            candidates: [h, remHead[closeRivalIdx]!],
          });
          continue;
        }
      }

      matchedBaseIds.add(b.id);
      matchedHeadIds.add(h.id);
      matchedPairs.push({ base: b, head: h, tier: chosen.isAnchor ? 1 : 2 });
    }
  }

  // Tier 2.5: Cross-landmark fallback ONLY for matching role + stripped landmark skeleton
  // when benign aria-label refinements changed landmark labels on surviving components.
  const landmarkRoleSkeleton = (lp: string[]): string =>
    lp.map((entry) => entry.split(":")[0] ?? entry).join(">");
  for (const b of baseNodes) {
    if (matchedBaseIds.has(b.id)) continue;
    const bSkel = landmarkRoleSkeleton(b.landmarkPath);
    const candidates = headNodes.filter((h) => {
      if (matchedHeadIds.has(h.id) || h.role !== b.role) return false;
      if (landmarkRoleSkeleton(h.landmarkPath) !== bSkel) return false;
      if (b.testId && h.testId === b.testId) return true;
      if (b.stableId && h.stableId === b.stableId) return true;
      const sameName =
        Boolean(b.name.trim()) &&
        b.name.trim().toLowerCase() === h.name.trim().toLowerCase();
      if (!sameName) return false;
      return b.structuralPath === h.structuralPath || rectCenterDistance(b.bounds, h.bounds) <= 60;
    });
    if (candidates.length === 1) {
      const h = candidates[0]!;
      matchedBaseIds.add(b.id);
      matchedHeadIds.add(h.id);
      matchedPairs.push({
        base: b,
        head: h,
        tier: b.testId || b.stableId ? 1 : 2,
      });
    }
  }

  // Tier 3: Role-downgrade detection (interactive base node -> clickable generic/none/presentation in head)
  const roleDowngrades: RoleDowngradePair[] = [];
  const usedClickableSigs = new Set<string>();

  for (const b of baseNodes) {
    if (matchedBaseIds.has(b.id) || !b.isInteractive) continue;

    const downgrade = headClickables.find((hc) => {
      if (usedClickableSigs.has(hc.signature)) return false;
      if (hc.role !== "generic" && hc.role !== "none" && hc.role !== "presentation") return false;
      if (b.testId && hc.testId && b.testId !== hc.testId) return false;
      if (b.stableId && hc.stableId && b.stableId !== hc.stableId) return false;
      if (b.testId && hc.testId === b.testId) return true;
      if (b.stableId && hc.stableId === hc.stableId) return true;
      if (!sameLandmarkPath(b.landmarkPath, hc.landmarkPath)) return false;
      if (b.name && hc.name && b.name.toLowerCase() === hc.name.toLowerCase()) return true;
      if (b.name && hc.name && b.name.toLowerCase() !== hc.name.toLowerCase()) return false;
      if (rectsOverlapOrNear(b.bounds, hc.bounds, 80)) return true;
      return false;
    });

    if (downgrade) {
      matchedBaseIds.add(b.id);
      usedClickableSigs.add(downgrade.signature);
      roleDowngrades.push({ base: b, headClickable: downgrade });
    }
  }

  const unmatchedBase = baseNodes.filter((b) => !matchedBaseIds.has(b.id));
  const unmatchedHead = headNodes.filter((h) => !matchedHeadIds.has(h.id));

  return {
    matchedPairs,
    roleDowngrades,
    ambiguousMatches,
    unmatchedBase,
    unmatchedHead,
  };
}
