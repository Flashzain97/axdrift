import type { CDPSession, Page } from "playwright-core";
import type { NormalizedAXNode, Rect } from "../types.js";
import {
  COMPOSITE_WIDGET_ROLES,
  CONTAINER_ROLES,
  CONTAINER_TAGS,
  INTERACTIVE_ARIA_ROLES,
  LANDMARK_ROLES,
  MAX_CDP_CONCURRENCY,
  TEXT_INPUT_HTML_TYPES,
  TEXT_INPUT_ROLES,
  isVolatileId,
  normalizeText,
  stableIdOrUndefined,
} from "./sharedConstants.js";

export { isVolatileId };

export interface RawAXProperty {
  name: string;
  value?: { value?: unknown };
}

export interface RawAXValueSource {
  type?: string;
  attribute?: string;
  superseded?: boolean;
  invalid?: boolean;
  nativeSource?: string;
  value?: { value?: unknown };
  attributeValue?: { value?: unknown };
}

export interface RawAXValue {
  value?: unknown;
  sources?: RawAXValueSource[];
}

export interface RawAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: RawAXValue;
  description?: RawAXValue;
  properties?: RawAXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

export interface DomNodeMeta {
  tagName?: string;
  id?: string;
  testId?: string;
  tabIndex?: number;
  bounds?: Rect;
  inputType?: string;
  ariaLabel?: string;
  explicitRole?: string;
  containerKey?: string;
  inCompositeWidget?: string;
  nativeDisabled?: boolean;
  ariaDisabled?: boolean;
}

const NATIVE_DISABLEABLE_TAGS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "fieldset",
  "option",
  "optgroup",
]);

const WRAPPER_ROLES = new Set([
  "generic", "none", "presentation", "RootWebArea", "LayoutTableCell", "LayoutTableRow", "LayoutTable",
]);
const SKIPPED_ROLES = new Set(["InlineTextBox", "StaticText", "LineBreak"]);
const FORM_CONTROL_TAGS = new Set(["button", "input", "select", "textarea"]);

const AX_INTERACTIVE_ROLES = new Set([
  ...INTERACTIVE_ARIA_ROLES,
  "link",
  "button",
]);

interface SnapshotDoc {
  nodes?: {
    parentIndex?: number[];
    nodeName?: number[];
    backendNodeId?: number[];
    attributes?: number[][];
  };
  layout?: {
    nodeIndex?: number[];
    bounds?: number[][];
  };
}

interface SnapshotResponse {
  documents?: SnapshotDoc[];
  strings?: string[];
}

export function extractDomMetaFromSnapshot(snap: SnapshotResponse): Map<number, DomNodeMeta> {
  const result = new Map<number, DomNodeMeta>();
  const strings = snap.strings ?? [];
  const doc = snap.documents?.[0];
  if (!doc?.nodes) return result;

  const nodes = doc.nodes;
  const count = nodes.backendNodeId?.length ?? 0;
  if (count === 0) return result;

  const parentIndices = nodes.parentIndex ?? [];
  const nodeNames = nodes.nodeName ?? [];
  const backendIds = nodes.backendNodeId ?? [];
  const attrLists = nodes.attributes ?? [];

  // Map layout bounds by node index (take first layout box per nodeIndex)
  const boundsByNi = new Map<number, Rect>();
  const layoutNodes = doc.layout?.nodeIndex ?? [];
  const layoutBounds = doc.layout?.bounds ?? [];
  for (let li = 0; li < layoutNodes.length; li++) {
    const ni = layoutNodes[li]!;
    if (boundsByNi.has(ni)) continue;
    const b = layoutBounds[li];
    if (b && b.length >= 4 && b[2]! > 0 && b[3]! > 0) {
      boundsByNi.set(ni, {
        x: Math.round(b[0]! * 100) / 100,
        y: Math.round(b[1]! * 100) / 100,
        width: Math.round(b[2]! * 100) / 100,
        height: Math.round(b[3]! * 100) / 100,
      });
    }
  }

  // Parse attributes & element sibling ordinal indices in one pass
  const parsedAttrs: Array<Record<string, string>> = new Array(count);
  const tagNames: string[] = new Array(count);
  const childCountPerParent = new Map<number, number>();
  const siblingOrdinals: number[] = new Array(count);

  for (let ni = 0; ni < count; ni++) {
    const rawName = (strings[nodeNames[ni] ?? -1] ?? "").toLowerCase();
    tagNames[ni] = rawName;
    const rawAttrs = attrLists[ni] ?? [];
    const attrs = Object.create(null) as Record<string, string>;
    for (let j = 0; j + 1 < rawAttrs.length; j += 2) {
      const k = (strings[rawAttrs[j]!] ?? "").toLowerCase();
      const v = strings[rawAttrs[j + 1]!] ?? "";
      attrs[k] = v;
    }
    parsedAttrs[ni] = attrs;

    const pIdx = parentIndices[ni] ?? -1;
    const isElement = rawName !== "#text" && rawName !== "#document" && rawName !== "#comment" && !rawName.startsWith("#");
    if (isElement) {
      const ord = childCountPerParent.get(pIdx) ?? 0;
      siblingOrdinals[ni] = ord;
      childCountPerParent.set(pIdx, ord + 1);
    } else {
      siblingOrdinals[ni] = 0;
    }
  }

  // Record each <fieldset>'s first <legend> child so descendant controls inside
  // that first <legend> remain enabled per HTML standard even on <fieldset disabled>.
  const firstLegendChildOfFieldset = new Map<number, number>();
  for (let ni = 0; ni < count; ni++) {
    if (tagNames[ni] !== "legend") continue;
    const pIdx = parentIndices[ni] ?? -1;
    if (pIdx >= 0 && tagNames[pIdx] === "fieldset" && !firstLegendChildOfFieldset.has(pIdx)) {
      firstLegendChildOfFieldset.set(pIdx, ni);
    }
  }

  const semanticIndexPathCache = new Map<number, string>();
  const getSemanticIndexPath = (ni: number): string => {
    const cached = semanticIndexPathCache.get(ni);
    if (cached !== undefined) return cached;
    const segs: string[] = [];
    let cur = ni;
    let guard = 0;
    while (cur >= 0 && guard++ < 48) {
      const tag = tagNames[cur] ?? "";
      if (tag && !tag.startsWith("#") && tag !== "div" && tag !== "span") {
        segs.push(`${tag}[${siblingOrdinals[cur] ?? 0}]`);
      }
      cur = parentIndices[cur] ?? -1;
    }
    const path = segs.reverse().join(">");
    semanticIndexPathCache.set(ni, path);
    return path;
  };

  for (let ni = 0; ni < count; ni++) {
    const tag = tagNames[ni]!;
    if (!tag || tag.startsWith("#")) continue;
    const backendId = backendIds[ni];
    if (!backendId) continue;

    const attrs = parsedAttrs[ni]!;
    const rawId = attrs["id"];
    const testId = attrs["data-testid"];
    const explicitRole = attrs["role"]?.trim().toLowerCase().split(/\s+/)[0];
    const tabAttr = attrs["tabindex"];
    const tabParsed = tabAttr !== undefined ? Number.parseInt(tabAttr, 10) : undefined;
    const tabIndex = tabParsed !== undefined && !Number.isNaN(tabParsed) ? tabParsed : undefined;

    // Walk ancestors (starting at parentIndices[ni]) for deterministic containerKey,
    // composite widget key, and enclosing `<fieldset disabled>` inheritance.
    let containerKey: string | undefined;
    let inCompositeWidget: string | undefined;
    let disabledByFieldset = false;
    const checkFieldsetDisabled = FORM_CONTROL_TAGS.has(tag);
    let prevChild = ni;
    let cur = parentIndices[ni] ?? -1;
    let guard = 0;
    while (cur >= 0 && guard++ < 48) {
      const cTag = tagNames[cur] ?? "";
      if (cTag && !cTag.startsWith("#") && cTag !== "html" && cTag !== "body") {
        const cAttrs = parsedAttrs[cur]!;
        if (
          checkFieldsetDisabled &&
          !disabledByFieldset &&
          cTag === "fieldset" &&
          Object.prototype.hasOwnProperty.call(cAttrs, "disabled") &&
          firstLegendChildOfFieldset.get(cur) !== prevChild
        ) {
          disabledByFieldset = true;
        }
        const cRole = cAttrs["role"]?.trim().toLowerCase().split(/\s+/)[0] ?? "";
        if (!inCompositeWidget && COMPOSITE_WIDGET_ROLES.has(cRole)) {
          const cStable = stableIdOrUndefined(cAttrs["id"]);
          const cTestId = cAttrs["data-testid"];
          const cLabel = normalizeText(cAttrs["aria-label"]).slice(0, 32);
          inCompositeWidget = `${cRole}:${cTestId ?? cStable ?? (cLabel || getSemanticIndexPath(cur))}`;
        }
        if (
          !containerKey &&
          (CONTAINER_TAGS.has(cTag) || CONTAINER_ROLES.has(cRole))
        ) {
          const kind = cRole && cRole !== "generic" ? cRole : cTag;
          const cTestId = cAttrs["data-testid"];
          const cStable = stableIdOrUndefined(cAttrs["id"]);
          const cLabel = normalizeText(cAttrs["aria-label"]).slice(0, 40);
          if (cTestId) containerKey = `${kind}[data-testid="${cTestId}"]`;
          else if (cStable) containerKey = `${kind}#${cStable}`;
          else if (cLabel) containerKey = `${kind}[name="${cLabel}"]`;
          else containerKey = `${kind}@${getSemanticIndexPath(cur)}`;
        }
      }
      if (containerKey && inCompositeWidget && (!checkFieldsetDisabled || disabledByFieldset)) {
        break;
      }
      prevChild = cur;
      cur = parentIndices[cur] ?? -1;
    }

    const ariaDisabled =
      attrs["aria-disabled"]?.trim().toLowerCase() === "true" || undefined;
    const nativeDisabled =
      (NATIVE_DISABLEABLE_TAGS.has(tag) &&
        Object.prototype.hasOwnProperty.call(attrs, "disabled")) ||
      disabledByFieldset ||
      undefined;

    result.set(backendId, {
      tagName: tag,
      ...(rawId ? { id: rawId } : {}),
      ...(testId ? { testId } : {}),
      ...(tabIndex !== undefined ? { tabIndex } : {}),
      ...(boundsByNi.has(ni) ? { bounds: boundsByNi.get(ni) } : {}),
      ...(attrs["type"] ? { inputType: attrs["type"].toLowerCase() } : {}),
      ...(attrs["aria-label"] ? { ariaLabel: attrs["aria-label"] } : {}),
      ...(explicitRole ? { explicitRole } : {}),
      ...(containerKey ? { containerKey } : {}),
      ...(inCompositeWidget ? { inCompositeWidget } : {}),
      ...(nativeDisabled ? { nativeDisabled } : {}),
      ...(ariaDisabled ? { ariaDisabled } : {}),
    });
  }

  return result;
}

function propValue(node: RawAXNode, propName: string): unknown {
  return node.properties?.find((p) => p.name === propName)?.value?.value;
}

function getHeadingLevel(node: RawAXNode): number | undefined {
  const level = propValue(node, "level");
  return typeof level === "number" ? level : undefined;
}

function getLiveRegion(node: RawAXNode): string | undefined {
  const live = propValue(node, "live");
  return typeof live === "string" && live !== "off" ? live : undefined;
}

function getDescribedByText(node: RawAXNode): string | undefined {
  const desc = normalizeText(typeof node.description?.value === "string" ? node.description.value : "");
  return desc || undefined;
}

function isModalNode(node: RawAXNode): boolean {
  return propValue(node, "modal") === true;
}

function getWinningNameSource(node: RawAXNode): RawAXValueSource | undefined {
  const sources = node.name?.sources;
  if (!sources || sources.length === 0) return undefined;
  const nonEmptyStringSource = sources.find(
    (s) =>
      !s.superseded &&
      !s.invalid &&
      typeof s.value?.value === "string" &&
      s.value.value.trim().length > 0,
  );
  if (nonEmptyStringSource) return nonEmptyStringSource;
  return sources.find(
    (s) =>
      !s.superseded &&
      !s.invalid &&
      s.value?.value !== undefined &&
      (typeof s.value.value !== "string" || s.value.value.trim().length > 0),
  );
}

function computeDomSelectorHint(meta: DomNodeMeta | undefined, role: string): string {
  if (!meta?.tagName) return role;
  if (meta.testId) return `${meta.tagName}[data-testid="${meta.testId}"]`;
  const sId = stableIdOrUndefined(meta.id);
  if (sId) return `${meta.tagName}#${sId}`;
  return meta.tagName;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        await fn(items[idx]!);
      }
    }),
  );
}

export function normalizeRawAXTree(
  rawNodes: RawAXNode[],
  domMetaByBackendId?: Map<number, DomNodeMeta>,
): NormalizedAXNode[] {
  if (rawNodes.length === 0) return [];

  const byId = new Map<string, RawAXNode>();
  const childToParent = new Map<string, string>();
  for (const node of rawNodes) {
    byId.set(node.nodeId, node);
    for (const cid of node.childIds ?? []) {
      if (!childToParent.has(cid)) {
        childToParent.set(cid, node.nodeId);
      }
    }
  }

  const normalized: NormalizedAXNode[] = [];

  const siblingCounterPerParentPath = new Map<string, number>();
  const visitedNodeIds = new Set<string>();
  const MAX_AX_DEPTH = 256;

  const visit = (
    nodeId: string,
    landmarkPath: string[],
    structuralSegments: string[],
    fallbackContainerKey: string,
    fallbackComposite: string | undefined,
    depth = 0,
  ) => {
    if (depth > MAX_AX_DEPTH || visitedNodeIds.has(nodeId)) return;
    visitedNodeIds.add(nodeId);
    const node = byId.get(nodeId);
    if (!node) return;

    const rawRole = node.role?.value ?? "generic";
    if (SKIPPED_ROLES.has(rawRole)) return;

    const meta = node.backendDOMNodeId ? domMetaByBackendId?.get(node.backendDOMNodeId) : undefined;
    const rawName = normalizeText(typeof node.name?.value === "string" ? node.name.value : "");
    const winningSource = getWinningNameSource(node);
    const nameSource = winningSource?.type;

    // Do not include generic/wrapper nodes in structural path; collapse through cleanly
    if (node.ignored || WRAPPER_ROLES.has(rawRole)) {
      let nextContainer = fallbackContainerKey;
      let nextComposite = fallbackComposite;
      if (!node.ignored && meta?.containerKey) {
        nextContainer = meta.containerKey;
      }
      if (!node.ignored && COMPOSITE_WIDGET_ROLES.has(rawRole)) {
        nextComposite = `${rawRole}:${meta?.testId ?? stableIdOrUndefined(meta?.id) ?? rawName}`;
      }
      for (const cid of node.childIds ?? []) {
        visit(cid, landmarkPath, structuralSegments, nextContainer, nextComposite, depth + 1);
      }
      return;
    }

    const parentKey = structuralSegments.join("/");
    const countKey = `${parentKey}::${rawRole}`;
    const siblingIdx = siblingCounterPerParentPath.get(countKey) ?? 0;
    siblingCounterPerParentPath.set(countKey, siblingIdx + 1);

    const segment = `${rawRole}[${siblingIdx}]`;
    const structuralPath = [...structuralSegments, segment].join("/");
    const nextSegments = [...structuralSegments, rawRole];

    // Build landmark path for descendants without copying subtree innerText
    let nextLandmarks = landmarkPath;
    if (LANDMARK_ROLES.has(rawRole)) {
      const hasAuthorName = Boolean(rawName) && nameSource !== "contents";
      const landmarkEntry = hasAuthorName ? `${rawRole}:${rawName.slice(0, 40)}` : rawRole;
      nextLandmarks = [...landmarkPath, landmarkEntry];
    }

    // Deterministic container key without ephemeral CDP nodeIds
    let currentContainerKey = meta?.containerKey ?? fallbackContainerKey;
    if (!meta?.containerKey && (CONTAINER_ROLES.has(rawRole) || LANDMARK_ROLES.has(rawRole))) {
      const stableId = stableIdOrUndefined(meta?.id);
      if (meta?.testId) currentContainerKey = `${rawRole}[data-testid="${meta.testId}"]`;
      else if (stableId) currentContainerKey = `${rawRole}#${stableId}`;
      else if (rawName && LANDMARK_ROLES.has(rawRole)) currentContainerKey = `${rawRole}[name="${rawName.slice(0, 40)}"]`;
      else currentContainerKey = `${rawRole}@${structuralPath}`;
    }

    const currentComposite =
      meta?.inCompositeWidget ??
      (COMPOSITE_WIDGET_ROLES.has(rawRole)
        ? `${rawRole}:${meta?.testId ?? stableIdOrUndefined(meta?.id) ?? (rawName || structuralPath)}`
        : fallbackComposite);

    const isInteractive = AX_INTERACTIVE_ROLES.has(rawRole);
    const nativeDisabled = meta?.nativeDisabled || undefined;
    const isFocusable =
      !nativeDisabled &&
      (propValue(node, "focusable") === true ||
        (meta?.tabIndex !== undefined && meta.tabIndex >= 0));
    const isTextInput =
      TEXT_INPUT_ROLES.has(rawRole) ||
      meta?.tagName === "textarea" ||
      (meta?.tagName === "input" && TEXT_INPUT_HTML_TYPES.has(meta.inputType ?? ""));

    const stableId = stableIdOrUndefined(meta?.id);
    const liveRegion = getLiveRegion(node);
    const describedByText = getDescribedByText(node);
    const headingLevel = rawRole === "heading" ? getHeadingLevel(node) : undefined;
    const disabled = propValue(node, "disabled") === true || undefined;
    const ariaDisabled = meta?.ariaDisabled || undefined;
    const modal = isModalNode(node) || undefined;
    const labelledByPresent =
      (winningSource?.type === "relatedElement" &&
        winningSource.attribute?.toLowerCase() === "aria-labelledby") ||
      undefined;

    normalized.push({
      id: node.nodeId,
      role: rawRole,
      name: rawName,
      ...(nameSource ? { nameSource } : {}),
      landmarkPath,
      structuralPath,
      containerKey: currentContainerKey,
      ...(meta?.testId ? { testId: meta.testId } : {}),
      ...(stableId ? { stableId } : {}),
      ...(headingLevel !== undefined ? { headingLevel } : {}),
      ...(liveRegion ? { liveRegion } : {}),
      ...(describedByText ? { describedByText } : {}),
      ...(labelledByPresent ? { labelledByPresent } : {}),
      ...(disabled ? { disabled } : {}),
      ...(nativeDisabled ? { nativeDisabled } : {}),
      ...(ariaDisabled ? { ariaDisabled } : {}),
      ...(modal ? { modal } : {}),
      ...(meta?.bounds ? { bounds: meta.bounds } : {}),
      domSelectorHint: computeDomSelectorHint(meta, rawRole),
      ...(meta?.tabIndex !== undefined ? { tabIndex: meta.tabIndex } : {}),
      isInteractive,
      isTextInput,
      isFocusable,
      ...((meta?.inCompositeWidget ?? fallbackComposite)
        ? { inCompositeWidget: meta?.inCompositeWidget ?? fallbackComposite }
        : {}),
    });

    for (const cid of node.childIds ?? []) {
      visit(cid, nextLandmarks, nextSegments, currentContainerKey, currentComposite, depth + 1);
    }
  };

  // Start from root node(s) with no parent
  const roots = rawNodes.filter((n) => !childToParent.has(n.nodeId));
  for (const root of roots) {
    visit(root.nodeId, [], [], "main", undefined);
  }

  return normalized;
}

export interface NormalizedAXCaptureResult {
  axNodes: NormalizedAXNode[];
  rawAxNodeCount: number;
}

export async function captureNormalizedAXTreeWithMeta(
  page: Page,
  existingCdp?: CDPSession,
): Promise<NormalizedAXCaptureResult> {
  const cdp = existingCdp ?? (await page.context().newCDPSession(page));
  try {
    const [axRes, snapRes] = await Promise.all([
      cdp.send("Accessibility.getFullAXTree") as Promise<{ nodes?: RawAXNode[] }>,
      cdp.send("DOMSnapshot.captureSnapshot", {
        computedStyles: [],
        includeDOMRects: true,
      }) as Promise<SnapshotResponse>,
    ]);

    const rawNodes = axRes.nodes ?? [];
    const domMetaByBackendId = extractDomMetaFromSnapshot(snapRes);

    // Bounded fallback ONLY for relevant semantic nodes absent from DOMSnapshot
    const missingBackendIds: number[] = [];
    for (const n of rawNodes) {
      if (n.ignored || !n.backendDOMNodeId) continue;
      const role = n.role?.value ?? "";
      if (SKIPPED_ROLES.has(role) || WRAPPER_ROLES.has(role)) continue;
      if (!domMetaByBackendId.has(n.backendDOMNodeId)) {
        missingBackendIds.push(n.backendDOMNodeId);
      }
    }

    if (missingBackendIds.length > 0) {
      await runWithConcurrency(missingBackendIds, MAX_CDP_CONCURRENCY, async (backendNodeId) => {
        try {
          const desc = (await cdp.send("DOM.describeNode", { backendNodeId })) as {
            node?: { localName?: string; attributes?: string[] };
          };
          const attrs = desc.node?.attributes ?? [];
          const attrMap = Object.create(null) as Record<string, string>;
          for (let i = 0; i + 1 < attrs.length; i += 2) {
            attrMap[attrs[i]!.toLowerCase()] = attrs[i + 1] ?? "";
          }
          let bounds: Rect | undefined;
          try {
            const box = (await cdp.send("DOM.getBoxModel", { backendNodeId })) as {
              model?: { border?: number[] };
            };
            const border = box.model?.border;
            if (border && border.length >= 6) {
              const x = border[0]!;
              const y = border[1]!;
              const width = Math.max(0, border[2]! - x);
              const height = Math.max(0, border[5]! - y);
              if (width > 0 && height > 0) {
                bounds = { x, y, width, height };
              }
            }
          } catch {
            // Node may have no layout box
          }
          const tabParsed = attrMap["tabindex"] !== undefined ? Number.parseInt(attrMap["tabindex"], 10) : undefined;
          const fbTag = desc.node?.localName?.toLowerCase();
          const fbNativeDisabled =
            Boolean(fbTag && NATIVE_DISABLEABLE_TAGS.has(fbTag) && Object.prototype.hasOwnProperty.call(attrMap, "disabled"));
          const fbAriaDisabled = attrMap["aria-disabled"]?.trim().toLowerCase() === "true";
          domMetaByBackendId.set(backendNodeId, {
            ...(fbTag ? { tagName: fbTag } : {}),
            ...(attrMap["id"] ? { id: attrMap["id"] } : {}),
            ...(attrMap["data-testid"] ? { testId: attrMap["data-testid"] } : {}),
            ...(tabParsed !== undefined && !Number.isNaN(tabParsed) ? { tabIndex: tabParsed } : {}),
            ...(attrMap["type"] ? { inputType: attrMap["type"].toLowerCase() } : {}),
            ...(fbNativeDisabled ? { nativeDisabled: true } : {}),
            ...(fbAriaDisabled ? { ariaDisabled: true } : {}),
            ...(bounds ? { bounds } : {}),
          });
        } catch {
          // Node may have detached cleanly
        }
      });
    }

    return {
      axNodes: normalizeRawAXTree(rawNodes, domMetaByBackendId),
      rawAxNodeCount: rawNodes.length,
    };
  } finally {
    if (!existingCdp) {
      await cdp.detach().catch(() => {});
    }
  }
}

export async function captureNormalizedAXTree(
  page: Page,
  existingCdp?: CDPSession,
): Promise<NormalizedAXNode[]> {
  const { axNodes } = await captureNormalizedAXTreeWithMeta(page, existingCdp);
  return axNodes;
}
