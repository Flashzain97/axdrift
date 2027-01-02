# Integrating Axdrift

Start with the [four-story walkthrough](../examples/storybook-demo/README.md). See the [sample report](demo.md) or download [the self-contained HTML](demo.html) to inspect it locally. Both are outputs from the bundled fixture. See the [0.1.0 replay](EVALUATION-0.1.0.md) and [earlier alpha evaluation](EVALUATION.md) for measurements and misses.

## Compare builds from JavaScript

Use Node.js 20+ with ES modules. Prefer a maintained LTS. Save the example as `compare.mjs` in the project where you installed Axdrift. Run `node compare.mjs` from that directory. In a source checkout, first compile and change the demo path to `examples/storybook-demo`.

```js
import { writeFile } from "node:fs/promises";
import { runCapture, diffCaptures, renderHtmlReport } from "axdrift";

const demo = "node_modules/axdrift/examples/storybook-demo";
const before = await runCapture({ storybook: demo + "/base", withAxe: true });
const after = await runCapture({ storybook: demo + "/head", withAxe: true });
const result = diffCaptures(before, after, { profile: "tiered" });
const { summary, findings } = result;
const failed = findings.filter(f => f.ruleId === "INCOMPLETE_CAPTURE");
await writeFile("review.html", renderHtmlReport(result));
console.log(summary);

if (summary.targetsCompared === 0 || failed.length === summary.targetsCompared) {
  process.exitCode = 2;
} else if (summary.incompleteTargetsCount || summary.inconclusiveCount ||
           summary.targetsAdded.length || summary.targetsRemoved.length) {
  console.warn("Check coverage and unmatched targets in review.html");
}
```

This example leaves findings advisory. Use the CLI's `--fail-on-reliable` option to gate CI. The API returns data and leaves process status to the caller. The API's default profile is `strict`. Always pass `tiered` to reproduce the CLI default.

## What happens during a comparison

1. **Capture.** Supply one of `storybook`, `urls` or `targets`. A target descriptor has a unique `id` and an HTTP(S) `url`, plus an optional `title`. For explicitly paired routes supply `sourceType: "urls"` on both sides. Give equivalent pages the same ID. Use fixed, isolated previews and a consistent browser and configuration. Axdrift starts a fresh browser context for each target at 1280 × 720 with reduced motion. A capture-scoped cache can reuse eligible static resources. The browser samples the initial accessibility tree and optional axe results, then probes keyboard navigation, open dialogs and focus rendering.
2. **Diff.** The schema `0.2` captures are compared by target ID. Roles, names, stable identifiers, structure and geometry inform matching. Large unmatched partitions above 250 nodes use a greedy fallback. Ambiguous alignment is reported explicitly. Repeated comparisons of the same artifacts need no running browser. The API uses the head capture timestamp unless a `comparedAt` value is provided. The CLI supplies the comparison time.
3. **Report.** Use `renderMarkdownReport` or `renderHtmlReport` with a `DiffResult`. The CLI can also write JSON using `--json`. The output contains a summary and findings. Each finding carries a target ID, rule, severity, summary and details. Tier and raw severity explain how the selected profile treated it. Optional snippets and focus crops may contain sensitive content. Keep report paths outside preview roots.

## Reading ambiguous cases

- `targetsCompared` counts matched IDs, including matched captures that failed. Inspect `incompleteTargetsCount`, `targetsAdded`, `targetsRemoved` and inconclusive findings alongside blockers. A successful process exit can include partial coverage.
- `INCOMPLETE_CAPTURE` means there was insufficient render or comparison evidence. Inspect both captures' `errors`, `incompleteReasons`, `renderState`, `blockedRequests` and `pageErrors`. If only one capture includes axe data, capture both again with matching settings.
- `INCOMPLETE_TRAVERSAL` means the step budget did not cover the Tab sequence. Some semantic results are still usable. Review the control order and increase the budget only where needed.
- A Tab loop inside a modal can be deliberate. Focus sentinels often redirect Tab to a control inside the dialog. When the cycle reaches a possible dismissal button, verify its activation manually. A label cannot prove that it works. A separate Escape failure can still merit a warning or blocker. The engine avoids activating unknown page controls.
- A caret, animation or transparent overlay can complicate visual evidence. A heuristic can miss a faint indicator or mistake a layout change for coverage. Reproduce the finding with real keyboard input in the affected browser.

## Operational checks

Before enabling a required CI check, compare two independently loaded copies of the **same** build. Run this example from the built source checkout. Substitute a reviewed preview for the demo to test your own stories.

```sh
node dist/cli.js diff --base examples/storybook-demo/base --head examples/storybook-demo/base --with-axe --json .axdrift-out/repeat.json
```

Two reads of the same JSON file only test deterministic comparison. Fresh captures can expose unstable rendering. In the historical alpha evaluation of an asynchronous Spectrum overlay, axe reported `aria-required-children` inconsistently on the same build. That produced three false regression blockers in four self-comparisons. The underlying accessibility issue may be real in a particular state. Stabilize the preview state and check that it recurs before attributing it to the change. The sample gate leaves axe out. The advisory example keeps it enabled. Saved captures retain axe evidence if both were recorded with it, even if `--with-axe` is absent during the later diff.

Run trusted local comparisons on small batches. For an unfamiliar preview, use an unprivileged disposable runner, restrict network access independently and avoid credentials. See [Security](../SECURITY.md). The [advisory workflow](../examples/github-actions/axdrift-advisory.yml) assumes two prebuilt static directories in Git. The [gate](../examples/github-actions/axdrift-reliable-gate.yml) should be adopted only after reviewing your own false alarms and misses. Both examples depend on the named npm release being available.

## Rendering and keyboard limits

Each story has its own browser context and target deadline, 30 seconds by default. Network idle is a starting signal. Axdrift also checks pending requests, short timers, DOM quiet, font readiness and stable focus and overlay bounds across two animation frames. It sets CSS animation and transition durations to zero on the document and open shadow roots available at setup. This can change the behaviour of components that depend on transition events. JavaScript animation, external data and delayed state changes can still affect results.

The per-interaction stability check is capped at 1.5 seconds. An unstable interaction marks that story incomplete. Inspect the reasons and re-run the fixture separately. A larger target deadline does not remove this cap. A partial batch can return 0 if at least one comparison was usable, so check coverage separately.

After the ordinary Tab and dialog checks, Axdrift tries ArrowRight and ArrowDown on up to 12 visible, explicitly marked tablists, menus, listboxes or radio groups. They need a focusable entry and at least two enabled items. A probe compares the active member or the resolved active descendant inside the widget. Movement in the base followed by no movement from the same index in the head produces `ARROW_NAVIGATION_LOST`. Changed counts, ambiguous matches, invalid active descendants and missing evidence can produce `INCONCLUSIVE_ARROW_CHECK`. A widget closed by earlier keys, off-screen virtual items, custom key bindings and controls requiring additional interaction can escape this check. Confirm selection, direction, wrapping, announcements and any unexpected changes manually.

The optional axe check retains raw selectors. It also records an accessible role and computed name where axe can resolve the element. Stable control identifiers, shadow-host context and structural positions for anonymous controls help keep different violations separate. Identical signatures are consumed one at a time. These are heuristics. A genuine change to a control's name or structure can still change the match.

## SARIF and source mappings

Use `--format sarif` with `diff`. Without `--out` the CLI writes only SARIF JSON to stdout. Incomplete-story diagnostics go to stderr. Markdown, HTML and JSON files can still be requested separately. Exit codes and the opt-in gate are unchanged.

The optional map is a JSON object keyed by exact target ID. Paths are relative to the repository root and lines start at 1. The map takes priority over Storybook’s file-only `importPath`. Use a reviewed source mapping for the exact proposed revision. URL comparisons and old saved captures may lack any source metadata. They use logical locations unless mapped. No synthetic file or line number is generated.

```json
{
  "button--checkout": { "path": "src/Checkout.tsx", "line": 42 }
}
```

```js
import { renderSarifReport } from "axdrift";
const sources = new Map([["button--checkout", { path: "src/Checkout.tsx", line: 42 }]]);
await writeFile("review.sarif", renderSarifReport(result, { sources }));
```

Use this snippet after the JavaScript example above. The API expects an explicit map. The CLI also reads safe import paths from the head capture. Blocking findings are SARIF errors, warnings are warnings, and informational or inconclusive findings are notes. An evaluation without usable comparisons sets `executionSuccessful` to false.

[GitHub](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support) displays inline results only on matching changed lines. A source map identifies the reviewed location, not necessarily the root cause of a UI change. The [upload example](../examples/github-actions/axdrift-sarif.yml) requires a reviewed, same-repository PR, prebuilt previews, code scanning access and a head-side `axdrift-sources.json`. The read-only job runs the previews. A separate job uploads a small report through a pinned CodeQL action. It rejects oversized reports (over 70,000 bytes), missing line mappings and incomplete target coverage. Configure any required checks only after testing the workflow in your own repository.
