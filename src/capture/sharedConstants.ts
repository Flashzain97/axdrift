export const VIEWPORT_WIDTH = 1280;
export const VIEWPORT_HEIGHT = 720;

export const MIN_MAX_TAB_STEPS = 1;
export const MAX_MAX_TAB_STEPS = 2000;
export const DEFAULT_MAX_TAB_STEPS = 120;

export const MIN_TARGET_TIMEOUT_MS = 1_000;
export const MAX_TARGET_TIMEOUT_MS = 120_000;
export const DEFAULT_TARGET_TIMEOUT_MS = 30_000;

export const MAX_CDP_CONCURRENCY = 16;
export const MAX_CAPTURE_TARGETS = 5000;

export const MAX_ALLOWED_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_FILTER_PATTERN_LENGTH = 256;
export const MAX_FETCH_BYTES = 10 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 10_000;

export const LANDMARK_ROLES = new Set<string>([
  "banner",
  "navigation",
  "main",
  "complementary",
  "contentinfo",
  "search",
  "region",
  "form",
]);

export const SECTIONING_CONTENT_TAGS = new Set<string>([
  "article",
  "aside",
  "main",
  "nav",
  "section",
]);

export const CONTAINER_TAGS = new Set<string>([
  "section",
  "article",
  "aside",
  "nav",
  "main",
  "header",
  "footer",
  "form",
  "fieldset",
  "dialog",
  "tr",
  "li",
]);

export const CONTAINER_ROLES = new Set<string>([
  "section",
  "article",
  "aside",
  "navigation",
  "main",
  "banner",
  "complementary",
  "contentinfo",
  "search",
  "region",
  "form",
  "dialog",
  "alertdialog",
  "tabpanel",
  "group",
  "row",
  "listitem",
]);

export const COMPOSITE_WIDGET_ROLES = new Set<string>([
  "tablist",
  "menu",
  "menubar",
  "tree",
  "treegrid",
  "grid",
  "listbox",
  "radiogroup",
  "toolbar",
]);

export const INTERACTIVE_ARIA_ROLES = new Set<string>([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
  "gridcell",
  "scrollbar",
]);

export const TEXT_INPUT_ROLES = new Set<string>([
  "textbox",
  "searchbox",
  "combobox",
  "spinbutton",
]);

export const TEXT_INPUT_HTML_TYPES = new Set<string>([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "password",
  "number",
]);

export function isVolatileId(rawId: string | null | undefined): boolean {
  if (!rawId) return false;
  const trimmed = rawId.trim();
  if (!trimmed) return false;
  if (/^:[rR][a-z0-9_-]+:$/i.test(trimmed)) return true;
  if (/^(?:_r_[a-z0-9]+_|react-aria[-_:]|react-select-\d+-|:r[a-z0-9]+:|headlessui-[\w-]+-\d+$)/i.test(trimmed)) return true;
  if (/^(radix|mui|headlessui|chakra|downshift|ariakit)[_-]?:[a-z0-9:_-]+$/i.test(trimmed)) return true;
  if (/radix-[:a-z0-9_-]+/i.test(trimmed)) return true;
  if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(trimmed)) return true;
  if (/\d{5,}$/.test(trimmed)) return true;
  return false;
}

export function stableIdOrUndefined(rawId: string | null | undefined): string | undefined {
  if (!rawId) return undefined;
  const trimmed = rawId.trim();
  if (!trimmed || isVolatileId(trimmed)) return undefined;
  return trimmed;
}

/**
 * Extracts explicit author-defined ARIA name attributes (aria-label / aria-labelledby)
 * without ever falling back to subtree innerText — per ARIA AccName 1.2 for landmarks.
 */
export function normalizeText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}
