import fs from "node:fs";
import { createRequire } from "node:module";
import type { CDPSession, Page } from "playwright-core";
import type { AxeViolationFingerprint } from "../types.js";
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
  target?: string[];
  html?: string;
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
        runOnly: {
          type: "tag",
          values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]
        }
      }).then(function(res) { return res.violations; });
    })()`;

    const violations = await world.evaluateExpression<RawAxeViolation[]>(runnerExpression, true);

    const fingerprints: AxeViolationFingerprint[] = [];
    for (const v of violations ?? []) {
      if (v.impact !== "serious" && v.impact !== "critical") {
        continue;
      }
      for (const node of v.nodes) {
        const targetSignature = (node.target ?? []).join(" > ").slice(0, 512);
        fingerprints.push({
          ruleId: v.id,
          impact: v.impact,
          description: v.description,
          targetSignature,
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
