import type { BackdropDismissalContext, OcclusionKind, Rect } from "../types.js";
import type { IsolatedWorldSession } from "./isolatedWorld.js";
import {
  COMPOSITE_WIDGET_ROLES,
  CONTAINER_ROLES,
  CONTAINER_TAGS,
  INTERACTIVE_ARIA_ROLES,
  LANDMARK_ROLES,
  SECTIONING_CONTENT_TAGS,
  TEXT_INPUT_HTML_TYPES,
  TEXT_INPUT_ROLES,
  VIEWPORT_HEIGHT,
  VIEWPORT_WIDTH,
} from "./sharedConstants.js";

export interface FocusVisualStyleSnapshot {
  outlineStyle: string;
  outlineWidth: string;
  outlineColor: string;
  boxShadow: string;
  borderTopColor: string;
  borderRightColor: string;
  borderBottomColor: string;
  borderLeftColor: string;
  borderTopWidth: string;
  backgroundColor: string;
  opacity: string;
  transform: string;
}

export interface AncestorFocusSnapshot {
  signature: string;
  tagName: string;
  selectorHint: string;
  bounds: Rect;
  styles: Record<string, string>;
}

export interface ProbeElementInfo {
  signature: string;
  role: string;
  name: string;
  tagName: string;
  rawId?: string;
  stableId?: string;
  testId?: string;
  domSelectorHint: string;
  landmarkPath: string[];
  containerKey: string;
  bounds: Rect;
  isTextInput: boolean;
  isDisabled: boolean;
  isInert: boolean;
  isVisible: boolean;
  isVisuallyClippedHidden: boolean;
  isTabbable: boolean;
  inModal: boolean;
  outsideActiveModal: boolean;
  inCompositeWidget?: string;
  tabIndex?: number;
  scrollX: number;
  scrollY: number;
  occlusion: OcclusionKind;
  occlusionUncertain?: boolean;
  occludingSelector?: string;
  backdropDismissalContext?: BackdropDismissalContext;
  shadowHostSignatures?: string[];
  styles: Record<string, string>;
  ancestors: AncestorFocusSnapshot[];
}

export interface ProbeClickableCandidate extends ProbeElementInfo {
  reason: "native" | "aria_role" | "tabindex" | "onclick" | "cursor_pointer";
}

export interface ProbeDialogCandidate {
  signature: string;
  selectorHint: string;
  name: string;
  isModal: boolean;
  hasCloseButton: boolean;
  closeButtonSignatures: string[];
}

export interface ProbeTabbableTarget {
  signature: string;
  inModal: boolean;
  inCompositeWidget?: string;
}

export interface DomProbeApi {
  resetScrollTop: () => void;
  getPageState: () => {
    scrollY: number;
    scrollHeight: number;
    viewportHeight: number;
    viewportWidth: number;
    activeSignature: string | null;
    inModal: boolean;
  };
  readActiveElement: (expectedModalSig?: string | null) => ProbeElementInfo | null;
  waitFrameAndReadActive: () => Promise<ProbeElementInfo | null>;
  blurActiveElement: () => void;
  collectClickables: () => {
    totalTabbableCount: number;
    modalTabbableCount: number;
    tabbableTargets: ProbeTabbableTarget[];
    clickables: ProbeClickableCandidate[];
    activeModalSignature: string | null;
  };
  readElementsBySignatures: (signatures: string[]) => Record<string, ProbeElementInfo>;
  focusElementBySignature: (signature: string) => ProbeElementInfo | null;
  scrollToY: (y: number) => number;
  scrollIntoViewAndRead: (signature: string) => ProbeElementInfo | null;
  checkOpenDialogs: () => ProbeDialogCandidate[];
  focusFirstTabbableInDialog: (dialogSig: string) => { found: boolean; insideCount: number };
  isActiveInsideDialog: (dialogSig: string) => boolean;
  checkDialogAfterEscape: (dialogSig: string, hadTabbables: boolean) => boolean;
  readContainerMap: () => Array<{ signature: string; containerKey: string }>;
}

export interface IsolatedDomProbe {
  call: <K extends keyof DomProbeApi>(
    method: K,
    ...args: Parameters<DomProbeApi[K]>
  ) => Promise<Awaited<ReturnType<DomProbeApi[K]>>>;
  dispose: () => Promise<void>;
}

interface ProbeConfig {
  viewportWidth: number;
  viewportHeight: number;
  landmarkRoles: string[];
  sectioningTags: string[];
  containerTags: string[];
  containerRoles: string[];
  compositeRoles: string[];
  interactiveAriaRoles: string[];
  textInputRoles: string[];
  textInputHtmlTypes: string[];
}

function browserProbeFactory(config: ProbeConfig): DomProbeApi {
  const LANDMARK_SET = new Set(config.landmarkRoles);
  const SECTIONING_SET = new Set(config.sectioningTags);
  const CONTAINER_TAG_SET = new Set(config.containerTags);
  const CONTAINER_ROLE_SET = new Set(config.containerRoles);
  const COMPOSITE_SET = new Set(config.compositeRoles);
  const INTERACTIVE_ARIA_SET = new Set(config.interactiveAriaRoles);
  const TEXT_ROLE_SET = new Set(config.textInputRoles);
  const TEXT_TYPE_SET = new Set(config.textInputHtmlTypes);

  const normalizeWs = (s: string | null | undefined): string =>
    (s ?? "").replace(/\s+/g, " ").trim();

  const stableIdFor = (raw: string | null | undefined): string | undefined => {
    if (!raw) return undefined;
    const t = raw.trim();
    if (!t) return undefined;
    if (/^:[rR][a-z0-9_-]+:$/i.test(t)) return undefined;
    if (/^(radix|mui|headlessui|chakra|downshift|ariakit)[_-]?:[a-z0-9:_-]+$/i.test(t)) return undefined;
    if (/radix-[:a-z0-9_-]+/i.test(t)) return undefined;
    if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(t)) return undefined;
    if (/\d{5,}$/.test(t)) return undefined;
    return t;
  };

  const getComposedParent = (node: Node | null): Element | null => {
    if (!node) return null;
    if (node instanceof Element && node.assignedSlot) {
      return node.assignedSlot;
    }
    if (node.parentElement) {
      return node.parentElement;
    }
    const parentNode = node.parentNode;
    if (parentNode && "host" in parentNode && parentNode.host instanceof Element) {
      return parentNode.host;
    }
    return null;
  };

  const getComposedActiveElement = (): Element | null => {
    let active: Element | null = document.activeElement;
    const seen = new Set<Element>();
    while (active && active.shadowRoot && active.shadowRoot.activeElement && !seen.has(active)) {
      seen.add(active);
      active = active.shadowRoot.activeElement;
    }
    return active;
  };

  const queryAllComposed = (): Element[] => {
    const out: Element[] = [];
    const seenRoots = new Set<Node>();
    const MAX_COMPOSED_NODES = 25_000;
    const MAX_COMPOSED_DEPTH = 128;
    const walkRoot = (root: Document | ShadowRoot | Element, depth: number) => {
      if (depth > MAX_COMPOSED_DEPTH || out.length >= MAX_COMPOSED_NODES || seenRoots.has(root)) {
        return;
      }
      seenRoots.add(root);
      const children = root.children;
      for (let i = 0; i < children.length; i++) {
        if (out.length >= MAX_COMPOSED_NODES) break;
        const child = children[i]!;
        out.push(child);
        if (child.shadowRoot) {
          walkRoot(child.shadowRoot, depth + 1);
        }
        walkRoot(child, depth + 1);
      }
    };
    if (document.documentElement) {
      out.push(document.documentElement);
      if (document.documentElement.shadowRoot) {
        walkRoot(document.documentElement.shadowRoot, 1);
      }
      walkRoot(document.documentElement, 1);
    }
    return out;
  };

  const getExplicitRole = (el: Element): string => {
    const attr = el.getAttribute("role");
    if (!attr) return "";
    const tokens = attr.trim().toLowerCase().split(/\s+/);
    return tokens[0] ?? "";
  };

  const resolveByIdInRoot = (el: Element, id: string): Element | null => {
    const root = el.getRootNode();
    if (root && (root instanceof Document || root instanceof ShadowRoot)) {
      const hit = root.getElementById(id);
      if (hit) return hit;
    }
    return document.getElementById(id);
  };

  /**
   * Computes explicit author-defined name via aria-labelledby / aria-label / legend,
   * NEVER falling back to full subtree text for landmarks or section containers.
   */
  const getAuthorAriaName = (el: Element): string => {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts: string[] = [];
      for (const id of labelledBy.trim().split(/\s+/)) {
        if (!id) continue;
        const target = resolveByIdInRoot(el, id);
        if (target) {
          const txt = normalizeWs(target.textContent);
          if (txt) parts.push(txt);
        }
      }
      if (parts.length > 0) return parts.join(" ");
    }
    const ariaLabel = normalizeWs(el.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;
    if (el.tagName.toLowerCase() === "fieldset") {
      const legend = el.querySelector(":scope > legend");
      const txt = normalizeWs(legend?.textContent);
      if (txt) return txt;
    }
    return "";
  };

  const isInSectioningContent = (el: Element): boolean => {
    let cur = getComposedParent(el);
    while (cur) {
      const tag = cur.tagName.toLowerCase();
      if (SECTIONING_SET.has(tag)) return true;
      const role = getExplicitRole(cur);
      if (role === "article" || role === "complementary" || role === "main" || role === "navigation" || role === "region") {
        return true;
      }
      cur = getComposedParent(cur);
    }
    return false;
  };

  const getEffectiveRole = (el: Element): string => {
    const explicit = getExplicitRole(el);
    if (explicit) {
      if ((explicit === "region" || explicit === "form") && !getAuthorAriaName(el)) {
        return "generic";
      }
      return explicit;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "area" && el.hasAttribute("href")) return "link";
    if (tag === "button") return "button";
    if (tag === "summary") return "button";
    if (tag === "input") {
      const t = (el.getAttribute("type") ?? "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset" || t === "image") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      if (t === "hidden") return "none";
      return "textbox";
    }
    if (tag === "select") {
      const mult = el.hasAttribute("multiple");
      const size = Number.parseInt(el.getAttribute("size") ?? "1", 10);
      return mult || size > 1 ? "listbox" : "combobox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "main") return "main";
    if (tag === "nav") return "navigation";
    if (tag === "aside") return "complementary";
    if (tag === "search") return "search";
    if (tag === "header") return isInSectioningContent(el) ? "generic" : "banner";
    if (tag === "footer") return isInSectioningContent(el) ? "generic" : "contentinfo";
    if (tag === "section") return getAuthorAriaName(el) ? "region" : "generic";
    if (tag === "form") return getAuthorAriaName(el) ? "form" : "generic";
    if (tag === "dialog") return "dialog";
    if (tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4" || tag === "h5" || tag === "h6") return "heading";
    if (tag === "img") return el.getAttribute("alt") === "" ? "presentation" : "img";
    return "generic";
  };

  /**
   * Computes accessible name for controls (following ARIA AccName order without polluting
   * landmark containers with innerText).
   */
  const getAccessibleName = (el: Element): string => {
    const author = getAuthorAriaName(el);
    if (author) return author;

    const tag = el.tagName.toLowerCase();
    const role = getEffectiveRole(el);
    if (LANDMARK_SET.has(role) || CONTAINER_TAG_SET.has(tag)) {
      return normalizeWs(el.getAttribute("title"));
    }

    if (tag === "input") {
      const t = (el.getAttribute("type") ?? "text").toLowerCase();
      if (t === "image") {
        const alt = normalizeWs(el.getAttribute("alt"));
        if (alt) return alt;
      }
      if (t === "submit" || t === "reset" || t === "button") {
        const val = normalizeWs((el as HTMLInputElement).value);
        if (val) return val;
      }
    }

    // Associated <label for=...> or wrapping <label>
    if (tag === "input" || tag === "select" || tag === "textarea") {
      const id = el.getAttribute("id");
      if (id) {
        const root = el.getRootNode();
        const scope = root instanceof Document || root instanceof ShadowRoot ? root : document;
        const labels = scope.querySelectorAll("label");
        for (const lbl of labels) {
          if (lbl.getAttribute("for") === id) {
            const txt = normalizeWs(lbl.textContent);
            if (txt) return txt;
          }
        }
      }
      let cur = getComposedParent(el);
      while (cur) {
        if (cur.tagName.toLowerCase() === "label") {
          const txt = normalizeWs(cur.textContent);
          if (txt) return txt;
        }
        cur = getComposedParent(cur);
      }
      const placeholder = normalizeWs(el.getAttribute("placeholder"));
      if (placeholder) return placeholder;
    }

    // Text/alt inside interactive control
    const parts: string[] = [];
    const walkName = (n: Node) => {
      if (n.nodeType === Node.TEXT_NODE) {
        const txt = normalizeWs(n.textContent);
        if (txt) parts.push(txt);
        return;
      }
      if (!(n instanceof Element)) return;
      if (n.getAttribute("aria-hidden") === "true") return;
      const cs = getComputedStyle(n);
      if (cs.display === "none" || cs.visibility === "hidden") return;
      if (n.tagName.toLowerCase() === "img") {
        const alt = normalizeWs(n.getAttribute("alt"));
        if (alt) parts.push(alt);
        return;
      }
      const childAria = normalizeWs(n.getAttribute("aria-label"));
      if (childAria && n !== el) {
        parts.push(childAria);
        return;
      }
      for (const ch of Array.from(n.childNodes)) walkName(ch);
    };
    walkName(el);
    const inner = normalizeWs(parts.join(" "));
    if (inner) return inner;
    return normalizeWs(el.getAttribute("title"));
  };

  const getSelectorHint = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute("id");
    const testId = el.getAttribute("data-testid");
    if (testId) return `${tag}[data-testid="${testId}"]`;
    if (id) return `${tag}#${id}`;
    const cls = normalizeWs(el.getAttribute("class"))
      .split(" ")
      .filter((c) => c && !/^(css|sc|emotion|tw)-/i.test(c))
      .slice(0, 2);
    return cls.length > 0 ? `${tag}.${cls.join(".")}` : tag;
  };

  const getComposedTreeIndexPath = (el: Element): string => {
    const segs: string[] = [];
    let cur: Element | null = el;
    let guard = 0;
    while (cur && guard++ < 40) {
      const parentNode = cur.parentNode;
      let idx = 0;
      if (parentNode) {
        const siblings = parentNode instanceof Document || parentNode instanceof ShadowRoot || parentNode instanceof Element
          ? Array.from(parentNode.children)
          : [];
        idx = Math.max(0, siblings.indexOf(cur));
      }
      const tag = cur.tagName.toLowerCase();
      const shadowTag = cur.assignedSlot ? ":slotted" : cur.parentNode instanceof ShadowRoot ? ":shadow" : "";
      segs.push(`${tag}${shadowTag}[${idx}]`);
      cur = getComposedParent(cur);
    }
    return segs.reverse().join(">");
  };

  const getElementSignature = (el: Element): string => {
    const role = getEffectiveRole(el);
    const name = getAccessibleName(el).slice(0, 60);
    const testId = el.getAttribute("data-testid") ?? "";
    const sId = stableIdFor(el.getAttribute("id")) ?? "";
    const idxPath = getComposedTreeIndexPath(el);
    return `${role}|${name}|${testId}|${sId}|${idxPath}`;
  };

  const getLandmarkPath = (el: Element): string[] => {
    const path: string[] = [];
    let cur: Element | null = getComposedParent(el);
    while (cur) {
      const role = getEffectiveRole(cur);
      if (LANDMARK_SET.has(role)) {
        const author = getAuthorAriaName(cur).slice(0, 40);
        path.push(author ? `${role}:${author}` : role);
      }
      cur = getComposedParent(cur);
    }
    return path.reverse();
  };

  const getSemanticTreeIndexPath = (el: Element): string => {
    const segs: string[] = [];
    let cur: Element | null = el;
    let guard = 0;
    while (cur && guard++ < 48) {
      const tag = cur.tagName.toLowerCase();
      if (tag !== "div" && tag !== "span") {
        const parentNode = cur.parentNode;
        let idx = 0;
        if (parentNode) {
          const siblings = parentNode instanceof Document || parentNode instanceof ShadowRoot || parentNode instanceof Element
            ? Array.from(parentNode.children)
            : [];
          idx = Math.max(0, siblings.indexOf(cur));
        }
        const shadowTag = cur.assignedSlot ? ":slotted" : cur.parentNode instanceof ShadowRoot ? ":shadow" : "";
        segs.push(`${tag}${shadowTag}[${idx}]`);
      }
      cur = getComposedParent(cur);
    }
    return segs.reverse().join(">");
  };

  const getContainerKey = (el: Element): string => {
    let cur: Element | null = getComposedParent(el);
    let firstContainer: Element | null = null;
    while (cur) {
      const tag = cur.tagName.toLowerCase();
      const role = getEffectiveRole(cur);
      if (tag !== "body" && tag !== "html") {
        if (CONTAINER_TAG_SET.has(tag) || CONTAINER_ROLE_SET.has(role)) {
          firstContainer = cur;
          break;
        }
      }
      cur = getComposedParent(cur);
    }
    const target = firstContainer ?? document.body ?? el;
    const tag = target.tagName.toLowerCase();
    const role = getEffectiveRole(target);
    const kind = role !== "generic" ? role : tag;
    const testId = target.getAttribute("data-testid");
    if (testId) return `${kind}[data-testid="${testId}"]`;
    const sId = stableIdFor(target.getAttribute("id"));
    if (sId) return `${kind}#${sId}`;
    const author = getAuthorAriaName(target).slice(0, 40);
    if (author) return `${kind}[name="${author}"]`;
    return `${kind}@${getSemanticTreeIndexPath(target)}`;
  };

  const formatCompositeKey = (node: Element, role: string): string => {
    const testId = node.getAttribute("data-testid") || undefined;
    const sId = stableIdFor(node.getAttribute("id")) || undefined;
    const author = getAuthorAriaName(node).slice(0, 32) || undefined;
    return `${role}:${testId ?? sId ?? author ?? getComposedTreeIndexPath(node)}`;
  };

  const getCompositeAncestor = (el: Element): string | undefined => {
    if (el.tagName.toLowerCase() === "input") {
      const inputType = (el.getAttribute("type") ?? "text").toLowerCase();
      if (inputType === "radio") {
        const radioName = (el.getAttribute("name") || "").trim();
        if (radioName) {
          const root = el.getRootNode();
          const srPrefix =
            root instanceof ShadowRoot && root.host instanceof Element
              ? `sr:${getComposedTreeIndexPath(root.host)}:`
              : "";
          const form = (el as HTMLInputElement).form;
          let scopeKey = srPrefix || "doc";
          if (form) {
            const fTestId = form.getAttribute("data-testid") || undefined;
            const fStableId = stableIdFor(form.getAttribute("id")) || undefined;
            scopeKey = `${srPrefix}${fTestId ?? fStableId ?? getComposedTreeIndexPath(form)}`;
          }
          return `native-radiogroup:${scopeKey}:${radioName}`;
        }
      }
    }

    let cur = getComposedParent(el);
    let outermostHierarchicalMenuKey: string | undefined;
    while (cur) {
      const role = getEffectiveRole(cur);
      if (COMPOSITE_SET.has(role)) {
        if (role === "menu" || role === "menubar" || role === "tree") {
          // Hierarchical menus/trees in shadow submenus share the outermost enclosing container key
          outermostHierarchicalMenuKey = formatCompositeKey(cur, role);
        } else if (!outermostHierarchicalMenuKey) {
          return formatCompositeKey(cur, role);
        }
      }
      cur = getComposedParent(cur);
    }
    return outermostHierarchicalMenuKey;
  };

  const isTrueModalElement = (el: Element): boolean => {
    try {
      if (el.matches(":modal")) return true;
    } catch {
      // Ignore selector error
    }
    const role = getEffectiveRole(el);
    if ((role === "dialog" || role === "alertdialog" || el.tagName.toLowerCase() === "dialog") && el.getAttribute("aria-modal") === "true") {
      return true;
    }
    return false;
  };

  const findActiveModalElement = (): Element | null => {
    const all = queryAllComposed();
    let activeModal: Element | null = null;
    for (const el of all) {
      if (!isTrueModalElement(el)) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      activeModal = el;
    }
    return activeModal;
  };

  const isComposedDescendantOrSame = (ancestor: Element, node: Element): boolean => {
    let cur: Element | null = node;
    let guard = 0;
    while (cur && guard++ < 132) {
      if (cur === ancestor) return true;
      cur = getComposedParent(cur);
    }
    return false;
  };

  const isDisabledOrInert = (
    el: Element,
  ): {
    isNativeDisabled: boolean;
    isAriaDisabled: boolean;
    isDisabled: boolean;
    isInert: boolean;
  } => {
    const isNativeDisabled = "disabled" in el && Boolean((el as HTMLButtonElement).disabled);
    const isAriaDisabled = el.getAttribute("aria-disabled") === "true";
    const isDisabled = isNativeDisabled || isAriaDisabled;
    let isInert = false;
    let cur: Element | null = el;
    let guard = 0;
    while (cur && guard++ < 132) {
      if (cur.hasAttribute("inert") || (cur as HTMLElement).inert === true) {
        isInert = true;
        break;
      }
      cur = getComposedParent(cur);
    }
    return { isNativeDisabled, isAriaDisabled, isDisabled, isInert };
  };

  const isElementVisible = (el: Element): boolean => {
    let cur: Element | null = el;
    let guard = 0;
    while (cur && guard++ < 132) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      cur = getComposedParent(cur);
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  const isVisuallyClippedHidden = (el: Element): boolean => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (Number.parseFloat(cs.opacity) <= 0.02) return true;
    if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clipPath === "inset(50%)") return true;
    if (rect.width <= 2 && rect.height <= 2) return true;
    const docRight = cs.position === "fixed" ? rect.right : rect.right + window.scrollX;
    const docBottom = cs.position === "fixed" ? rect.bottom : rect.bottom + window.scrollY;
    if (docRight < 0 || docBottom < 0) return true;
    return false;
  };

  const isClippedSrNodeStyle = (node: Element): boolean => {
    const cs = getComputedStyle(node);
    if (Number.parseFloat(cs.opacity) <= 0.05) return true;
    if (cs.clip === "rect(0px, 0px, 0px, 0px)") return true;
    if (/^inset\(\s*(?:50%|100%)/i.test(cs.clipPath)) return true;
    const isOverflowHidden =
      cs.overflow === "hidden" ||
      cs.overflow === "clip" ||
      (cs.overflowX === "hidden" && cs.overflowY === "hidden");
    if (isOverflowHidden) {
      const r = node.getBoundingClientRect();
      if (r.width <= 2 && r.height <= 2) return true;
    }
    return false;
  };

  const hasSrOnlyVisualHiding = (el: Element): boolean => {
    let cur: Element | null = el;
    let steps = 0;
    while (cur && steps < 4) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "html" || tag === "body") break;
      if (isClippedSrNodeStyle(cur)) return true;
      cur = getComposedParent(cur);
      steps += 1;
    }
    return false;
  };

  const isOverlayContainerElement = (node: Element): boolean => {
    const tag = node.tagName.toLowerCase();
    const role = getExplicitRole(node);
    if (tag === "dialog" || role === "dialog" || role === "alertdialog") return true;
    try {
      if (node.matches(":popover-open")) return true;
    } catch {
      // Ignore pseudo-class unsupported errors
    }
    const cs = getComputedStyle(node);
    const hasActiveOverlayState =
      node.hasAttribute("open") ||
      node.getAttribute("aria-modal") === "true" ||
      cs.position === "fixed" ||
      cs.position === "absolute";
    if (!hasActiveOverlayState) return false;
    if (tag.includes("-") && /(?:^|-)(?:overlay|popover|tray|dialog|modal)(?:-|$)/.test(tag)) {
      return true;
    }
    const meta = `${node.getAttribute("class") || ""} ${node.getAttribute("part") || ""}`;
    if (/\b(?:overlay|popover|tray|dialog|modal)\b/i.test(meta)) {
      return true;
    }
    return false;
  };

  const isInsideOverlayContainer = (el: Element): boolean => {
    let cur = getComposedParent(el);
    let steps = 0;
    while (cur && steps++ < 16) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "html" || tag === "body") break;
      if (isOverlayContainerElement(cur)) return true;
      cur = getComposedParent(cur);
    }
    return false;
  };

  const hasAnyVisibleOpenOverlay = (): boolean => {
    for (const candidate of queryAllComposed()) {
      if (!isOverlayContainerElement(candidate)) continue;
      if (isElementVisible(candidate)) return true;
    }
    return false;
  };

  const getShadowHostSignatures = (el: Element): string[] | undefined => {
    const hosts: string[] = [];
    let root = el.getRootNode();
    let guard = 0;
    while (root instanceof ShadowRoot && root.host instanceof Element && guard++ < 12) {
      if (root.delegatesFocus) {
        hosts.push(getElementSignature(root.host));
      }
      root = root.host.getRootNode();
    }
    return hosts.length > 0 ? hosts : undefined;
  };

  const readStyles = (el: Element): Record<string, string> => {
    const cs = getComputedStyle(el);
    return {
      outlineStyle: cs.outlineStyle,
      outlineWidth: cs.outlineWidth,
      outlineColor: cs.outlineColor,
      boxShadow: cs.boxShadow,
      borderColor: cs.borderTopColor,
      borderWidth: cs.borderTopWidth,
      borderTopColor: cs.borderTopColor,
      borderRightColor: cs.borderRightColor,
      borderBottomColor: cs.borderBottomColor,
      borderLeftColor: cs.borderLeftColor,
      borderTopWidth: cs.borderTopWidth,
      backgroundColor: cs.backgroundColor,
      opacity: cs.opacity,
      transform: cs.transform,
      clip: cs.clip,
      clipPath: cs.clipPath,
    };
  };

  const readAncestors = (el: Element): AncestorFocusSnapshot[] => {
    const out: AncestorFocusSnapshot[] = [];
    let cur = getComposedParent(el);
    let depth = 0;
    while (cur && depth < 5) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "html" || tag === "body") break;
      const r = cur.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.width <= 1240 && r.height <= 700) {
        out.push({
          signature: getElementSignature(cur),
          tagName: tag,
          selectorHint: getSelectorHint(cur),
          bounds: { x: r.x, y: r.y, width: r.width, height: r.height },
          styles: readStyles(cur),
        });
      }
      cur = getComposedParent(cur);
      depth += 1;
    }
    return out;
  };

  /**
   * Collects top-most piercing elements at (x, y) through open ShadowRoots.
   */
  const piercingElementsFromPoint = (x: number, y: number): Element[] => {
    const hits: Element[] = [];
    const seen = new Set<Element>();
    const visitRoot = (root: Document | ShadowRoot, depth: number): void => {
      if (depth > 24) return;
      const rootHits = root.elementsFromPoint(x, y);
      for (const hit of rootHits) {
        if (!seen.has(hit)) {
          seen.add(hit);
          hits.push(hit);
          if (hit.shadowRoot) {
            visitRoot(hit.shadowRoot, depth + 1);
          }
        }
      }
    };
    visitRoot(document, 0);
    return hits;
  };

  type StackingLayer = { el: Element; z: number };
  type StackingInfo = {
    inTopLayer: boolean;
    hasPositioned: boolean;
    path: StackingLayer[];
  };

  const isElementTopLayer = (el: Element): boolean => {
    try {
      if (el.matches(":modal")) return true;
    } catch {
      // Ignore pseudo-class unsupported errors
    }
    try {
      if (el.matches(":popover-open")) return true;
    } catch {
      // Ignore pseudo-class unsupported errors
    }
    return false;
  };

  const getEffectiveStacking = (node: Element): StackingInfo => {
    let inTopLayer = false;
    let hasPositioned = false;
    const reversedPath: StackingLayer[] = [];
    let cur: Element | null = node;
    let guard = 0;
    while (cur && guard++ < 132) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "html" || tag === "body") break;
      if (isElementTopLayer(cur)) {
        inTopLayer = true;
      }
      const cs = getComputedStyle(cur);
      const isPositioned = cs.position !== "static";
      if (isPositioned) {
        hasPositioned = true;
      }
      const parsedZ = Number.parseInt(cs.zIndex, 10);
      const hasNumericZ = !Number.isNaN(parsedZ);
      let isFlexOrGridItem = false;
      // A default slot or display:contents wrapper has no layout box. Its
      // children participate in the nearest box-generating parent's layout.
      let parentEl = getComposedParent(cur);
      while (parentEl && getComputedStyle(parentEl).display === "contents" && guard++ < 132) {
        parentEl = getComposedParent(parentEl);
      }
      if (parentEl) {
        const parentDisplay = getComputedStyle(parentEl).display;
        isFlexOrGridItem =
          parentDisplay.includes("flex") || parentDisplay.includes("grid");
      }
      const appliesZIndex = hasNumericZ && (isPositioned || isFlexOrGridItem);
      const isolatesStacking =
        cs.isolation === "isolate" ||
        (cs.transform !== "none" && cs.transform !== "") ||
        (cs.filter !== "none" && cs.filter !== "") ||
        Number.parseFloat(cs.opacity) < 1;
      if (appliesZIndex || cs.position === "fixed" || cs.position === "sticky" || isolatesStacking) {
        reversedPath.push({ el: cur, z: appliesZIndex ? parsedZ : 0 });
      }
      cur = parentEl;
    }
    reversedPath.reverse();
    return { inTopLayer, hasPositioned, path: reversedPath };
  };

  const compareComposedDocumentOrder = (a: Element, b: Element): number => {
    if (a === b) return 0;
    const bByRoot = new Map<Node, Element>();
    let curB: Element | null = b;
    let guardB = 0;
    while (curB && guardB++ < 132) {
      const root = curB.getRootNode();
      if (!bByRoot.has(root)) {
        bByRoot.set(root, curB);
      }
      curB = getComposedParent(curB);
    }
    let curA: Element | null = a;
    let guardA = 0;
    while (curA && guardA++ < 132) {
      const root = curA.getRootNode();
      const bInRoot = bByRoot.get(root);
      if (bInRoot && curA !== bInRoot && !(bInRoot.compareDocumentPosition(curA) & Node.DOCUMENT_POSITION_CONTAINED_BY) && !bInRoot.contains(curA)) {
        const pos = curA.compareDocumentPosition(bInRoot);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return 1;
        if (pos & Node.DOCUMENT_POSITION_PRECEDING) return -1;
        return 0;
      }
      curA = getComposedParent(curA);
    }
    return 0;
  };

  const isOverlayAheadOfElement = (
    ovEl: Element,
    ovStack: StackingInfo,
    el: Element,
    elStack: StackingInfo,
  ): boolean => {
    if (elStack.inTopLayer && !ovStack.inTopLayer) return false;
    if (ovStack.inTopLayer && !elStack.inTopLayer) return true;

    let k = 0;
    while (
      k < ovStack.path.length &&
      k < elStack.path.length &&
      ovStack.path[k]!.el === elStack.path[k]!.el
    ) {
      k += 1;
    }
    const ovZ = ovStack.path[k]?.z ?? 0;
    const elZ = elStack.path[k]?.z ?? 0;
    if (ovZ !== elZ) {
      return ovZ > elZ;
    }
    if (ovStack.hasPositioned !== elStack.hasPositioned) {
      return ovStack.hasPositioned;
    }
    return compareComposedDocumentOrder(el, ovEl) > 0;
  };

  let cachedPointerNoneOverlays: Array<{
    el: Element;
    rect: DOMRect;
    stacking: StackingInfo;
  }> | null = null;
  let lastOverlayScanScroll = -1;

  const getPointerNoneOverlays = (): Array<{
    el: Element;
    rect: DOMRect;
    stacking: StackingInfo;
  }> => {
    if (cachedPointerNoneOverlays && Math.abs(window.scrollY - lastOverlayScanScroll) < 1) {
      return cachedPointerNoneOverlays;
    }
    const list: Array<{ el: Element; rect: DOMRect; stacking: StackingInfo }> = [];
    for (const candidate of queryAllComposed()) {
      const cs = getComputedStyle(candidate);
      if (cs.pointerEvents !== "none") continue;
      if (cs.display === "none" || cs.visibility === "hidden" || Number.parseFloat(cs.opacity) <= 0.05) continue;
      const pos = cs.position;
      if (pos !== "fixed" && pos !== "sticky" && pos !== "absolute") continue;
      const bg = cs.backgroundColor;
      const hasBg = bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent";
      const hasBackdrop = cs.backdropFilter && cs.backdropFilter !== "none";
      if (!hasBg && !hasBackdrop) continue;
      const rect = candidate.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      list.push({ el: candidate, rect, stacking: getEffectiveStacking(candidate) });
    }
    cachedPointerNoneOverlays = list;
    lastOverlayScanScroll = window.scrollY;
    return list;
  };

  const classifyBackdropDismissalContext = (
    el: Element,
    occludingEl: Element | null,
  ): BackdropDismissalContext | undefined => {
    if (!occludingEl) return undefined;
    const occRect = occludingEl.getBoundingClientRect();
    const occCs = getComputedStyle(occludingEl);
    const occDesc =
      `${occludingEl.tagName} ${occludingEl.getAttribute("class") || ""} ${occludingEl.getAttribute("part") || ""} ${occludingEl.getAttribute("id") || ""}`.toLowerCase();

    const coversMostViewport =
      occRect.width >= config.viewportWidth * 0.7 &&
      occRect.height >= config.viewportHeight * 0.7;
    const namedBackdrop = /(?:underlay|backdrop|scrim|dimmer|overlay)/i.test(occDesc);
    const positionedFullOverlay =
      (occCs.position === "fixed" || occCs.position === "absolute") &&
      (Number.parseFloat(occCs.opacity) < 0.99 || /rgba\(/i.test(occCs.backgroundColor));
    const occluderIsBackdrop = coversMostViewport && (namedBackdrop || positionedFullOverlay);

    const hasOpenOverlay = hasAnyVisibleOpenOverlay();

    let sharedOverlayHost = false;
    let anc: Element | null = getComposedParent(el);
    let steps = 0;
    while (anc && steps++ < 8) {
      const aTag = anc.tagName.toLowerCase();
      if (aTag === "html" || aTag === "body") break;
      if (isOverlayContainerElement(anc) && isComposedDescendantOrSame(anc, occludingEl)) {
        sharedOverlayHost = true;
        break;
      }
      anc = getComposedParent(anc);
    }
    const ownedByOverlaySubtree = isInsideOverlayContainer(el) || sharedOverlayHost;
    const hasVisuallyHiddenStyling = hasSrOnlyVisualHiding(el);

    if (occluderIsBackdrop && hasOpenOverlay && ownedByOverlaySubtree && hasVisuallyHiddenStyling) {
      return "confirmed_sr_sentinel";
    }
    if (
      (occluderIsBackdrop && hasOpenOverlay && ownedByOverlaySubtree) ||
      (hasOpenOverlay && ownedByOverlaySubtree && hasVisuallyHiddenStyling)
    ) {
      return "uncertain_overlay_control";
    }
    return undefined;
  };

  // A hit-test establishes geometry. Only a solid painted surface can support
  // a high-confidence full-coverage finding.
  const overlayPaint = (node: Element): "clear" | "uncertain" | "solid" => {
    const style = getComputedStyle(node);
    const transparent = style.backgroundColor === "rgba(0, 0, 0, 0)" ||
      style.backgroundColor === "transparent";
    if (transparent && style.backgroundImage === "none" && style.backdropFilter === "none" &&
        (node.tagName === "DIV" || node.tagName === "SPAN") && !node.hasChildNodes() &&
        getComputedStyle(node, "::before").content === "none" &&
        getComputedStyle(node, "::after").content === "none") return "clear";
    let solid = style.backgroundColor.startsWith("rgb(");
    let cur: Element | null = node;
    for (let depth = 0; cur && depth < 132; depth++, cur = getComposedParent(cur)) {
      const cs = getComputedStyle(cur);
      if (cs.display === "contents") continue;
      if (cs.opacity === "0") return "clear";
      if (cs.opacity !== "1" || cs.filter !== "none" || cs.mixBlendMode !== "normal" ||
          cs.maskImage !== "none" || cs.clipPath !== "none") solid = false;
    }
    return solid && !cur ? "solid" : "uncertain";
  };

  const checkOcclusion = (
    el: Element,
  ): {
    occlusion: OcclusionKind;
    occlusionUncertain?: boolean;
    occludingSelector?: string;
    backdropDismissalContext?: BackdropDismissalContext;
  } => {
    const rawRect = el.getBoundingClientRect();
    const left = Math.max(0, rawRect.left);
    const top = Math.max(0, rawRect.top);
    const right = Math.min(config.viewportWidth, rawRect.right);
    const bottom = Math.min(config.viewportHeight, rawRect.bottom);
    if (right <= left + 1 || bottom <= top + 1) {
      return { occlusion: "none" };
    }
    const w = right - left;
    const h = bottom - top;
    const xs = [left + w * 0.1, left + w * 0.5, left + w * 0.9];
    const ys = [top + h * 0.1, top + h * 0.5, top + h * 0.9];

    const wrappingLabel = el.closest("label");
    const pointerNoneOverlays = getPointerNoneOverlays();
    const elStack = getEffectiveStacking(el);
    const elPointerNone = getComputedStyle(el).pointerEvents === "none";

    let coveredPoints = 0;
    let occlusionUncertain = false;
    const paintByElement = new Map<Element, ReturnType<typeof overlayPaint>>();
    const hasPaint = (node: Element): boolean => {
      const paint = paintByElement.get(node) ?? overlayPaint(node);
      paintByElement.set(node, paint);
      if (paint === "uncertain") occlusionUncertain = true;
      return paint !== "clear";
    };
    let firstOccludingSelector: string | undefined;
    let firstOccludingElement: Element | null = null;

    for (const y of ys) {
      for (const x of xs) {
        let occludedAtPoint = false;
        const stack = piercingElementsFromPoint(x, y);
        const elFoundInStack = stack.some(
          (hit) => hit === el || isComposedDescendantOrSame(el, hit),
        );
        for (const topEl of stack) {
          if (topEl === el) break;
          if (isComposedDescendantOrSame(el, topEl)) break;
          if (isComposedDescendantOrSame(topEl, el)) continue;
          if (wrappingLabel && topEl === wrappingLabel) continue;
          if (
            elPointerNone &&
            !elFoundInStack &&
            !isOverlayAheadOfElement(topEl, getEffectiveStacking(topEl), el, elStack)
          ) {
            continue;
          }
          // Non-ancestor painted above `el`
          if (!hasPaint(topEl)) continue;
          occludedAtPoint = true;
          if (!firstOccludingSelector) {
            firstOccludingSelector = getSelectorHint(topEl);
            firstOccludingElement = topEl;
          }
          break;
        }
        if (!occludedAtPoint && pointerNoneOverlays.length > 0) {
          for (const ov of pointerNoneOverlays) {
            if (isComposedDescendantOrSame(ov.el, el) || isComposedDescendantOrSame(el, ov.el)) continue;
            if (x >= ov.rect.left && x <= ov.rect.right && y >= ov.rect.top && y <= ov.rect.bottom) {
              if (isOverlayAheadOfElement(ov.el, ov.stacking, el, elStack) && hasPaint(ov.el)) {
                occludedAtPoint = true;
                if (!firstOccludingSelector) {
                  firstOccludingSelector = getSelectorHint(ov.el);
                  firstOccludingElement = ov.el;
                }
                break;
              }
            }
          }
        }
        if (occludedAtPoint) {
          coveredPoints += 1;
        }
      }
    }

    if (coveredPoints === 0) return { occlusion: "none" };
    if (coveredPoints >= 9) {
      const backdropDismissalContext = classifyBackdropDismissalContext(
        el,
        firstOccludingElement,
      );
      return {
        occlusion: "full",
        ...(occlusionUncertain ? { occlusionUncertain: true } : {}),
        occludingSelector: firstOccludingSelector,
        ...(backdropDismissalContext ? { backdropDismissalContext } : {}),
      };
    }
    return { occlusion: "partial", occludingSelector: firstOccludingSelector };
  };

  const readElementInfo = (el: Element | null, activeModal: Element | null): ProbeElementInfo | null => {
    if (!el || el === document.body || el === document.documentElement) return null;
    const role = getEffectiveRole(el);
    const tag = el.tagName.toLowerCase();
    const rawId = el.getAttribute("id") ?? undefined;
    const stableId = stableIdFor(rawId);
    const testId = el.getAttribute("data-testid") ?? undefined;
    const rect = el.getBoundingClientRect();
    const { isDisabled, isInert } = isDisabledOrInert(el);
    const isVisible = isElementVisible(el);
    const inputType = tag === "input" ? (el.getAttribute("type") ?? "text").toLowerCase() : "";
    const isTextInput =
      TEXT_ROLE_SET.has(role) ||
      tag === "textarea" ||
      (tag === "input" && TEXT_TYPE_SET.has(inputType)) ||
      (el as HTMLElement).isContentEditable === true;
    const inModal = activeModal ? isComposedDescendantOrSame(activeModal, el) : false;
    const outsideActiveModal = Boolean(activeModal && !inModal);
    const tabIdxAttr = el.getAttribute("tabindex");
    const parsedTab = tabIdxAttr !== null ? Number.parseInt(tabIdxAttr, 10) : undefined;
    const occ: {
      occlusion: OcclusionKind;
      occlusionUncertain?: boolean;
      occludingSelector?: string;
      backdropDismissalContext?: BackdropDismissalContext;
    } = isVisible ? checkOcclusion(el) : { occlusion: "none" };
    const compositeAncestor = getCompositeAncestor(el);
    const shadowHostSignatures = getShadowHostSignatures(el);

    return {
      signature: getElementSignature(el),
      role,
      name: getAccessibleName(el),
      tagName: tag,
      ...(rawId ? { rawId } : {}),
      ...(stableId ? { stableId } : {}),
      ...(testId ? { testId } : {}),
      domSelectorHint: getSelectorHint(el),
      landmarkPath: getLandmarkPath(el),
      containerKey: getContainerKey(el),
      bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      isTextInput,
      isDisabled,
      isInert,
      isVisible,
      isVisuallyClippedHidden: isVisuallyClippedHidden(el),
      isTabbable: isPotentiallyTabbable(el),
      inModal,
      outsideActiveModal,
      ...(compositeAncestor ? { inCompositeWidget: compositeAncestor } : {}),
      ...(parsedTab !== undefined && !Number.isNaN(parsedTab) ? { tabIndex: parsedTab } : {}),
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      occlusion: occ.occlusion,
      ...(occ.occlusionUncertain ? { occlusionUncertain: true } : {}),
      ...(occ.occludingSelector ? { occludingSelector: occ.occludingSelector } : {}),
      ...(occ.backdropDismissalContext
        ? { backdropDismissalContext: occ.backdropDismissalContext }
        : {}),
      ...(shadowHostSignatures ? { shadowHostSignatures } : {}),
      styles: readStyles(el),
      ancestors: readAncestors(el),
    };
  };

  const isPotentiallyTabbable = (el: Element): boolean => {
    const tag = el.tagName.toLowerCase();
    if (tag === "html" || tag === "body") return false;
    const { isNativeDisabled, isInert } = isDisabledOrInert(el);
    if (isNativeDisabled || isInert) return false;
    if (!isElementVisible(el)) return false;

    const tabAttr = el.getAttribute("tabindex");
    if (tabAttr !== null) {
      const n = Number.parseInt(tabAttr, 10);
      if (!Number.isNaN(n)) return n >= 0;
    }

    if (tag === "button" || tag === "select" || tag === "textarea" || tag === "summary") return true;
    if ((tag === "a" || tag === "area") && el.hasAttribute("href")) return true;
    if (tag === "input" && (el.getAttribute("type") ?? "").toLowerCase() !== "hidden") return true;
    if ((el as HTMLElement).isContentEditable) return true;
    return false;
  };

  const shadowHasTabbableDescendant = (root: ShadowRoot): boolean => {
    const stack: Element[] = Array.from(root.children);
    let visited = 0;
    while (stack.length > 0 && visited++ < 200) {
      const child = stack.pop()!;
      if (isPotentiallyTabbable(child)) return true;
      if (child.shadowRoot && shadowHasTabbableDescendant(child.shadowRoot)) return true;
      for (let i = 0; i < child.children.length; i++) {
        stack.push(child.children[i]!);
      }
    }
    return false;
  };

  const getValidAssociatedLabelTarget = (el: Element): Element | null => {
    if (el.tagName.toLowerCase() !== "label") return null;
    const lbl = el as HTMLLabelElement;
    let target: Element | null = lbl.control;
    if (!target) {
      const forAttr = el.getAttribute("for");
      if (forAttr) {
        const root = el.getRootNode();
        if (root instanceof Document || root instanceof ShadowRoot) {
          target = root.getElementById(forAttr);
        }
      }
    }
    if (!target) return null;
    if (
      target.tagName.toLowerCase() === "input" &&
      (target.getAttribute("type") ?? "").toLowerCase() === "hidden"
    ) {
      return null;
    }
    if (!isElementVisible(target)) return null;
    return target;
  };

  const isIntrinsicOrAriaInteractive = (node: Element): boolean => {
    const t = node.tagName.toLowerCase();
    const role = getExplicitRole(node);
    if (
      t === "button" ||
      t === "select" ||
      t === "textarea" ||
      t === "summary" ||
      ((t === "a" || t === "area") && node.hasAttribute("href")) ||
      (t === "input" && (node.getAttribute("type") ?? "").toLowerCase() !== "hidden")
    ) {
      return true;
    }
    if (t === "label" && getValidAssociatedLabelTarget(node)) return true;
    if ((node as HTMLElement).isContentEditable) return true;
    if (role && INTERACTIVE_ARIA_SET.has(role)) return true;
    const tabAttr = node.getAttribute("tabindex");
    if (tabAttr !== null) {
      const n = Number.parseInt(tabAttr, 10);
      if (!Number.isNaN(n) && n >= 0) return true;
    }
    if (node.hasAttribute("onclick") || typeof (node as HTMLElement).onclick === "function") {
      return true;
    }
    return false;
  };

  const hasInteractiveOrClickableAncestor = (el: Element): boolean => {
    let cur = getComposedParent(el);
    let guard = 0;
    while (cur && guard++ < 40) {
      const cTag = cur.tagName.toLowerCase();
      if (cTag === "html" || cTag === "body") break;
      if (isIntrinsicOrAriaInteractive(cur)) return true;
      const cStyle = getComputedStyle(cur);
      if (cStyle.cursor === "pointer") {
        const cRect = cur.getBoundingClientRect();
        if (cRect.width <= 600 && cRect.height <= 220) return true;
      }
      cur = getComposedParent(cur);
    }
    return false;
  };

  const getClickableReason = (
    el: Element,
  ): ProbeClickableCandidate["reason"] | null => {
    const tag = el.tagName.toLowerCase();
    const explicitRole = getExplicitRole(el);
    if (
      tag === "button" ||
      tag === "select" ||
      tag === "textarea" ||
      tag === "summary" ||
      ((tag === "a" || tag === "area") && el.hasAttribute("href")) ||
      (tag === "input" && (el.getAttribute("type") ?? "").toLowerCase() !== "hidden")
    ) {
      return "native";
    }
    if (explicitRole && INTERACTIVE_ARIA_SET.has(explicitRole)) {
      return "aria_role";
    }
    const tabAttr = el.getAttribute("tabindex");
    if (tabAttr !== null) {
      const n = Number.parseInt(tabAttr, 10);
      if (!Number.isNaN(n) && n >= 0) return "tabindex";
    }
    if (el.hasAttribute("onclick") || typeof (el as HTMLElement).onclick === "function") {
      return "onclick";
    }
    if (tag === "label" && getValidAssociatedLabelTarget(el)) {
      return null;
    }
    const cs = getComputedStyle(el);
    if (cs.cursor === "pointer") {
      if (hasInteractiveOrClickableAncestor(el)) {
        return null;
      }
      const rect = el.getBoundingClientRect();
      // Skip large layout wrappers with cursor:pointer unless tiny/interactive
      if (rect.width <= 600 && rect.height <= 220 && tag !== "body" && tag !== "html") {
        return "cursor_pointer";
      }
    }
    return null;
  };

  let cachedSigMap: Map<string, Element> | null = null;
  const rebuildSignatureIndex = (): Map<string, Element> => {
    const map = new Map<string, Element>();
    for (const el of queryAllComposed()) {
      map.set(getElementSignature(el), el);
    }
    cachedSigMap = map;
    return map;
  };
  const lookupElementBySignature = (signature: string): Element | undefined => {
    const hit = cachedSigMap?.get(signature);
    if (hit && hit.isConnected) return hit;
    return rebuildSignatureIndex().get(signature);
  };

  return Object.freeze({
    resetScrollTop: () => {
      window.scrollTo(0, 0);
      cachedPointerNoneOverlays = null;
    },
    getPageState: () => {
      const activeModal = findActiveModalElement();
      const active = getComposedActiveElement();
      const activeSignature =
        active && active !== document.body && active !== document.documentElement
          ? getElementSignature(active)
          : null;
      return {
        scrollY: window.scrollY,
        scrollHeight: document.documentElement?.scrollHeight ?? document.body?.scrollHeight ?? config.viewportHeight,
        viewportHeight: window.innerHeight || config.viewportHeight,
        viewportWidth: window.innerWidth || config.viewportWidth,
        activeSignature,
        inModal: Boolean(activeModal && active && isComposedDescendantOrSame(activeModal, active)),
      };
    },
    readActiveElement: (_expectedModalSig?: string | null) => {
      cachedPointerNoneOverlays = null;
      const activeModal = findActiveModalElement();
      const active = getComposedActiveElement();
      return readElementInfo(active, activeModal);
    },
    waitFrameAndReadActive: async () => {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const activeEl = getComposedActiveElement();
      if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
        const candidates: Animation[] = [];
        const seen = new Set<Animation>();
        const addAnim = (anim: Animation) => {
          if (!seen.has(anim)) {
            seen.add(anim);
            candidates.push(anim);
          }
        };
        if (typeof activeEl.getAnimations === "function") {
          try {
            for (const a of activeEl.getAnimations({ subtree: true })) addAnim(a);
          } catch {
            // Ignore getAnimations error
          }
        }
        const root = activeEl.getRootNode();
        if (root instanceof ShadowRoot && typeof root.getAnimations === "function") {
          try {
            for (const a of root.getAnimations()) addAnim(a);
          } catch {
            // Ignore getAnimations error
          }
        }
        let anc = getComposedParent(activeEl);
        let depth = 0;
        while (anc && depth++ < 4) {
          const aTag = anc.tagName.toLowerCase();
          if (aTag === "html" || aTag === "body") break;
          if (typeof anc.getAnimations === "function") {
            try {
              for (const a of anc.getAnimations({ subtree: true })) addAnim(a);
            } catch {
              try {
                for (const a of anc.getAnimations()) addAnim(a);
              } catch {
                // Ignore
              }
            }
          }
          anc = getComposedParent(anc);
        }

        const finitePending: Animation[] = [];
        let maxRemainingMs = 0;
        for (const anim of candidates) {
          if (anim.playState !== "running" && !anim.pending) continue;
          const timing = anim.effect?.getComputedTiming?.();
          if (!timing || timing.iterations === Infinity) continue;
          const endTime = typeof timing.endTime === "number" ? timing.endTime : Number.NaN;
          if (!Number.isFinite(endTime) || endTime <= 0 || endTime > 500) continue;
          const curTime =
            typeof anim.currentTime === "number" && Number.isFinite(anim.currentTime)
              ? anim.currentTime
              : 0;
          const remaining = endTime - curTime;
          if (remaining > 1 && remaining <= 500) {
            finitePending.push(anim);
            if (remaining > maxRemainingMs) maxRemainingMs = remaining;
          }
        }

        if (finitePending.length > 0) {
          const capMs = Math.min(520, Math.ceil(maxRemainingMs) + 30);
          await Promise.race([
            Promise.allSettled(finitePending.map((a) => a.finished.catch(() => undefined))),
            new Promise<void>((r) => setTimeout(r, capMs)),
          ]);
          await new Promise<void>((r) => requestAnimationFrame(() => r()));
        }
      }

      cachedPointerNoneOverlays = null;
      const activeModal = findActiveModalElement();
      const active = getComposedActiveElement();
      return readElementInfo(active, activeModal);
    },
    blurActiveElement: () => {
      const active = getComposedActiveElement();
      if (active && active instanceof HTMLElement) {
        active.blur();
      }
    },
    collectClickables: () => {
      cachedPointerNoneOverlays = null;
      const activeModal = findActiveModalElement();
      const activeModalSignature = activeModal ? getElementSignature(activeModal) : null;
      const all = queryAllComposed();
      const sigMap = new Map<string, Element>();
      const seenNativeRadioGroups = new Set<string>();
      const tabbableTargets: ProbeTabbableTarget[] = [];
      const clickables: ProbeClickableCandidate[] = [];

      for (const el of all) {
        const sig = getElementSignature(el);
        sigMap.set(sig, el);
        const tabbable = isPotentiallyTabbable(el);
        if (tabbable) {
          const isDelegatedHost =
            Boolean(el.shadowRoot?.delegatesFocus) &&
            shadowHasTabbableDescendant(el.shadowRoot!);
          if (!isDelegatedHost) {
            const inModal = activeModal ? isComposedDescendantOrSame(activeModal, el) : false;
            const composite = getCompositeAncestor(el);
            if (composite && composite.startsWith("native-radiogroup:")) {
              const scopeGroupKey = `${inModal ? "1" : "0"}|${composite}`;
              if (!seenNativeRadioGroups.has(scopeGroupKey)) {
                seenNativeRadioGroups.add(scopeGroupKey);
                tabbableTargets.push({ signature: sig, inModal, inCompositeWidget: composite });
              }
            } else {
              tabbableTargets.push({
                signature: sig,
                inModal,
                ...(composite ? { inCompositeWidget: composite } : {}),
              });
            }
          }
        }
        const reason = getClickableReason(el);
        if (!reason) continue;
        const { isDisabled, isInert } = isDisabledOrInert(el);
        if (isDisabled || isInert) continue;
        if (!isElementVisible(el)) continue;
        if (!tabbable && hasSrOnlyVisualHiding(el) && isInsideOverlayContainer(el)) {
          continue;
        }
        const info = readElementInfo(el, activeModal);
        if (!info) continue;
        clickables.push({ ...info, reason });
      }
      cachedSigMap = sigMap;
      const totalTabbableCount = tabbableTargets.length;
      const modalTabbableCount = activeModal
        ? tabbableTargets.filter((t) => t.inModal).length
        : totalTabbableCount;
      return {
        totalTabbableCount,
        modalTabbableCount,
        tabbableTargets,
        clickables,
        activeModalSignature,
      };
    },
    readElementsBySignatures: (signatures: string[]) => {
      const activeModal = findActiveModalElement();
      const result: Record<string, ProbeElementInfo> = {};
      if (signatures.length === 0) return result;
      if (!cachedSigMap) rebuildSignatureIndex();
      let refreshed = false;
      for (const sig of signatures) {
        let el = cachedSigMap!.get(sig);
        if ((!el || !el.isConnected) && !refreshed) {
          rebuildSignatureIndex();
          refreshed = true;
          el = cachedSigMap!.get(sig);
        }
        if (!el || !el.isConnected) continue;
        const info = readElementInfo(el, activeModal);
        if (info) result[sig] = info;
      }
      return result;
    },
    focusElementBySignature: (signature: string) => {
      const activeModal = findActiveModalElement();
      const el = lookupElementBySignature(signature);
      if (!el || !(el instanceof HTMLElement)) return null;
      el.focus({ preventScroll: false });
      const active = getComposedActiveElement();
      if (!active || (active !== el && !isComposedDescendantOrSame(el, active))) {
        return null;
      }
      return readElementInfo(el, activeModal);
    },
    scrollToY: (y: number) => {
      window.scrollTo(0, y);
      cachedPointerNoneOverlays = null;
      return window.scrollY;
    },
    scrollIntoViewAndRead: (signature: string) => {
      const activeModal = findActiveModalElement();
      const el = lookupElementBySignature(signature);
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      cachedPointerNoneOverlays = null;
      return readElementInfo(el, activeModal);
    },
    checkOpenDialogs: () => {
      const dialogs: ProbeDialogCandidate[] = [];
      const all = queryAllComposed();
      for (const el of all) {
        const tag = el.tagName.toLowerCase();
        const role = getExplicitRole(el);
        if (tag !== "dialog" && role !== "dialog" && role !== "alertdialog") continue;
        if (!isElementVisible(el)) continue;

        const isModal = isTrueModalElement(el);
        const name = getAuthorAriaName(el) || normalizeWs(el.getAttribute("title")) || "Dialog";
        const closeButtonSignatures: string[] = [];
        for (const candidate of all) {
          if (!isComposedDescendantOrSame(el, candidate) || candidate === el) continue;
          const cRole = getEffectiveRole(candidate);
          if (cRole !== "button") continue;
          if (!isElementVisible(candidate)) continue;
          const { isDisabled, isInert } = isDisabledOrInert(candidate);
          if (isDisabled || isInert || candidate.matches(":disabled")) continue;
          const cName = getAccessibleName(candidate).toLowerCase();
          const cTitle = normalizeWs(candidate.getAttribute("title")).toLowerCase();
          if (
            /\b(close|dismiss|cancel|done|ok|hide)\b/.test(cName) ||
            /^[x×✕]$/.test(cName.trim()) ||
            /\b(close|dismiss)\b/.test(cTitle)
          ) {
            closeButtonSignatures.push(getElementSignature(candidate));
          }
        }
        dialogs.push({
          signature: getElementSignature(el),
          selectorHint: getSelectorHint(el),
          name,
          isModal,
          hasCloseButton: closeButtonSignatures.length > 0,
          closeButtonSignatures,
        });
      }
      return dialogs;
    },
    focusFirstTabbableInDialog: (dialogSig: string) => {
      const d = lookupElementBySignature(dialogSig);
      if (!d || !isElementVisible(d)) return { found: false, insideCount: 0 };
      const tabbables: Element[] = [];
      for (const el of queryAllComposed()) {
        if (el !== d && isComposedDescendantOrSame(d, el) && isPotentiallyTabbable(el)) {
          tabbables.push(el);
        }
      }
      if (tabbables.length > 0 && tabbables[0] instanceof HTMLElement) {
        tabbables[0].focus({ preventScroll: true });
      }
      return { found: true, insideCount: tabbables.length };
    },
    isActiveInsideDialog: (dialogSig: string) => {
      const d = lookupElementBySignature(dialogSig);
      if (!d || !isElementVisible(d)) return false;
      const active = getComposedActiveElement();
      // Chromium can transfer focus to its own UI between the last and
      // first controls. Only actual page focus demonstrates a leak.
      if (!document.hasFocus() && active === document.body) return true;
      return Boolean(active && isComposedDescendantOrSame(d, active));
    },
    checkDialogAfterEscape: (dialogSig: string, hadTabbables: boolean) => {
      const d = lookupElementBySignature(dialogSig);
      if (!d || !d.isConnected || !isElementVisible(d)) return true;
      if (!hadTabbables) return false;
      const active = getComposedActiveElement();
      return Boolean(active && active !== document.body && !isComposedDescendantOrSame(d, active));
    },
    readContainerMap: () => {
      const out: Array<{ signature: string; containerKey: string }> = [];
      for (const el of queryAllComposed()) {
        out.push({
          signature: getElementSignature(el),
          containerKey: getContainerKey(el),
        });
      }
      return out;
    },
  });
}

function buildProbeConfig(): ProbeConfig {
  return {
    viewportWidth: VIEWPORT_WIDTH,
    viewportHeight: VIEWPORT_HEIGHT,
    landmarkRoles: Array.from(LANDMARK_ROLES),
    sectioningTags: Array.from(SECTIONING_CONTENT_TAGS),
    containerTags: Array.from(CONTAINER_TAGS),
    containerRoles: Array.from(CONTAINER_ROLES),
    compositeRoles: Array.from(COMPOSITE_WIDGET_ROLES),
    interactiveAriaRoles: Array.from(INTERACTIVE_ARIA_ROLES),
    textInputRoles: Array.from(TEXT_INPUT_ROLES),
    textInputHtmlTypes: Array.from(TEXT_INPUT_HTML_TYPES),
  };
}

export async function createIsolatedDomProbe(
  isolatedWorld: IsolatedWorldSession,
): Promise<IsolatedDomProbe> {
  const objectId = await isolatedWorld.createObjectFromFunction(
    browserProbeFactory,
    buildProbeConfig(),
  );
  return {
    call: async <K extends keyof DomProbeApi>(
      method: K,
      ...args: Parameters<DomProbeApi[K]>
    ): Promise<Awaited<ReturnType<DomProbeApi[K]>>> =>
      isolatedWorld.callMethod<Awaited<ReturnType<DomProbeApi[K]>>>(
        objectId,
        method as string,
        args,
      ),
    dispose: async () => isolatedWorld.releaseObject(objectId),
  };
}
