import fs from "node:fs";
import { createRequire } from "node:module";
import type { CDPSession, Page } from "playwright-core";
import type { AxeViolationFingerprint } from "../types.js";
import { normalizeText, stableIdOrUndefined } from "./sharedConstants.js";
import { createIsolatedWorld, type IsolatedWorldSession } from "./isolatedWorld.js";

const require = createRequire(import.meta.url);

let cachedAxeSource: string | null = null;
function getAxeSource(): string {
  if (cachedAxeSource === null) {
    const axePath = require.resolve("axe-core/axe.min.js");
    cachedAxeSource = fs.readFileSync(axePath, "utf8");
  }
  return cachedAxeSource;
}

interface RawAxeNode {
  target?: Array<string | string[]>;
  html?: string;
  role?: string;
  name?: string;
  id?: string;
  testId?: string;
  scope?: string[];
  position?: string;
}

function semanticTarget(node: RawAxeNode): string | undefined {
  const role = normalizeText(node.role);
  if (!role || role === "generic" || role === "presentation" || role === "none") return;
  const name = normalizeText(node.name);
  const anchor = node.testId ? ["test", node.testId] : ["id", stableIdOrUndefined(node.id) ?? ""];
  const scope = (node.scope ?? []).map(id => stableIdOrUndefined(id) ?? "");
  // Unnamed controls without an anchor need structural evidence. Never equate
  // two unrelated anonymous buttons just because both have the same rule.
  if (!name && !anchor[1] && !node.position) return;
  return JSON.stringify([role, name, anchor, scope, !name && !anchor[1] ? node.position : ""]);
}

interface RawAxeViolation {
  id: string;
  impact?: string;
  description: string;
  nodes: RawAxeNode[];
}

function isIsolatedWorldSession(target: Page | IsolatedWorldSession): target is IsolatedWorldSession {
  return typeof (target as IsolatedWorldSession).evaluateExpression === "function";
}

export async function captureAxeViolations(
  pageOrWorld: Page | IsolatedWorldSession,
): Promise<AxeViolationFingerprint[]> {
  let cdp: CDPSession | undefined;
  let world: IsolatedWorldSession;

  if (isIsolatedWorldSession(pageOrWorld)) {
    world = pageOrWorld;
  } else {
    cdp = await pageOrWorld.context().newCDPSession(pageOrWorld);
    world = await createIsolatedWorld(cdp);
  }

  try {
    const axeSource = getAxeSource();
    // Execute axe-core exclusively inside the CDP isolated V8 world so main-world
    // Object.defineProperty / window.axe / MutationObserver hooks cannot observe or spoof it.
    const runnerExpression = `(() => {
      var module = { exports: {} };
      var exports = module.exports;
      ${axeSource}
      var axeInstance = (module.exports && typeof module.exports.run === "function")
        ? module.exports
        : window.axe;
      if (!axeInstance || typeof axeInstance.run !== "function") {
        throw new Error("Failed to initialize isolated axe-core runtime.");
      }
      return axeInstance.run(document, {
        elementRef: true,
        runOnly: {
          type: "tag",
          values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]
        }
      }).then(function(res) {
        const serious = res.violations.filter(v => v.impact === "critical" || v.impact === "serious");
        if (!serious.length) return [];
        // axe.run clears its virtual tree. Rebuild it once to resolve computed
        // names (including labelledby and native labels) on the exact elements.
        axeInstance.setup(document);
        try {
          return serious.map(v => ({
            id: v.id, impact: v.impact, description: v.description,
            nodes: v.nodes.map(n => {
              const data = {target: n.target, html: n.html};
              const el = n.element;
              if (!el || !el.isConnected) return data;
              try {
                const role = axeInstance.commons.aria.getRole(el);
                const name = axeInstance.commons.text.accessibleText(el);
                const scope = [];
                let root = el.getRootNode();
                while (root instanceof ShadowRoot) {
                  const host = root.host;
                  scope.push(host.id || "");
                  root = host.getRootNode();
                }
                const path = [];
                if (!name) {
                  let cur = el;
                  while (cur && path.length < 64) {
                    const siblings = cur.parentNode?.children;
                    path.push(cur.localName + "[" + (siblings ? Array.prototype.indexOf.call(siblings, cur) : 0) + "]");
                    cur = cur.parentElement || cur.getRootNode().host;
                  }
                }
                return { ...data, role, name, scope, id: el.id, testId: el.getAttribute("data-testid"), position: path.join("/") };
              } catch { return data; }
            })
          }));
        } finally { axeInstance.teardown(); }
      });
    })()`;

    const violations = await world.evaluateExpression<RawAxeViolation[]>(runnerExpression, true);

    const fingerprints: AxeViolationFingerprint[] = [];
    for (const v of violations ?? []) {
      if (v.impact !== "serious" && v.impact !== "critical") {
        continue;
      }
      for (const node of v.nodes) {
        const targetSignature = (node.target ?? []).join(" > ").slice(0, 512);
        const semantic = semanticTarget(node);
        fingerprints.push({
          ruleId: v.id,
          impact: v.impact,
          description: v.description,
          targetSignature,
          ...(semantic && semantic.length <= 2048 ? { semanticTarget: semantic } : {}),
          htmlSnippet: (node.html ?? "").slice(0, 320),
        });
      }
    }
    return fingerprints;
  } finally {
    if (cdp) {
      await cdp.detach().catch(() => {});
    }
  }
}
