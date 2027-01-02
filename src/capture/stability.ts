import type { IsolatedWorldSession } from "./isolatedWorld.js";

export class StabilityTimeout extends Error {
  constructor() {
    super("Focus or overlay geometry did not settle before the interaction deadline.");
  }
}

// Serialised into a clean CDP world. Constructed sheets work under a strict
// style-src policy without editing application markup or relaxing the CSP.
function installMotionOverride(): void {
  const css = new CSSStyleSheet();
  css.replaceSync(`*, *::before, *::after {
    transition-duration: 0s !important;
    animation-duration: 0s !important;
    transition-delay: 0s !important;
    animation-delay: 0s !important;
  }`);
  const roots: (Document | ShadowRoot)[] = [document];
  let visited = 0;
  for (const root of roots) {
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, css];
    for (const el of root.querySelectorAll("*")) {
      if (++visited > 25_000) return;
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
}

export async function disableMotion(world: IsolatedWorldSession): Promise<void> {
  await world.evaluateExpression(`(${installMotionOverride.toString()})()`);
}

// A new or replaced overlay must reset the quiet period even if its geometry
// happens to match. Keep identities local to this observation, never to a diff.
async function stableFrames(deadlineMs: number): Promise<boolean> {
  const ids = new WeakMap<Element, number>();
  let serial = 0;
  function id(el: Element): number {
    if (!ids.has(el)) ids.set(el, ++serial);
    return ids.get(el)!;
  }
  function sample(): string {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    const parts: (string | number)[] = [scrollX, scrollY, active ? id(active) : 0,
      active?.getAttribute("aria-activedescendant") ?? ""];
    const roots: (Document | ShadowRoot)[] = [document];
    let visited = 0;
    for (const root of roots) {
      for (const el of root.querySelectorAll("*")) {
        if (++visited > 25_000) throw new Error("Document too large for bounded overlay sampling");
        if (el.shadowRoot) roots.push(el.shadowRoot);
        const style = getComputedStyle(el);
        if (el !== active && !["fixed", "sticky", "absolute"].includes(style.position) &&
            !el.matches('dialog[open],[popover],[aria-modal=true],[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[role=tooltip]')) continue;
        const r = el.getBoundingClientRect();
        if (!r.width && !r.height && el !== active) continue;
        parts.push(id(el), r.x, r.y, r.width, r.height, style.visibility, style.opacity);
      }
    }
    return JSON.stringify(parts);
  }
  const start = performance.now();
  await document.fonts.ready;
  let last = sample(), unchanged = 0;
  while (performance.now() - start < deadlineMs) {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const current = sample();
    unchanged = current === last && document.fonts.status === "loaded" ? unchanged + 1 : 0;
    if (unchanged >= 2) return true;
    last = current;
  }
  return false;
}

export async function waitForStability(world: IsolatedWorldSession, timeoutMs = 1500): Promise<void> {
  // Bound from Node as well, including a suspended rAF, a stalled renderer
  // or a never-resolving font. The caller disposes that story on timeout.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ok = await Promise.race([
      world.evaluateExpression<boolean>(`(${stableFrames.toString()})(${timeoutMs})`),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
    if (!ok) throw new StabilityTimeout();
  } finally {
    clearTimeout(timer);
  }
}
