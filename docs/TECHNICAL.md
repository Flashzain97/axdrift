# Integrating Axdrift

Start with the [four-story walkthrough](../examples/storybook-demo/README.md). See the [sample report](demo.md) or download [the self-contained HTML](demo.html) to inspect it locally. Both are outputs from the bundled fixture. For historical measurements and misses see [Evaluation](EVALUATION.md).

## Compare builds from JavaScript

Use Node.js 24+ with ES modules. Save the example as `compare.mjs` in the project where you installed Axdrift. Run `node compare.mjs` from that directory. In a source checkout, first compile and change the demo path to `examples/storybook-demo`.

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

Two reads of the same JSON file only test deterministic comparison. Fresh captures can expose unstable rendering. In the final evaluation of an asynchronous Spectrum overlay, axe reported `aria-required-children` inconsistently on the same build. That produced three false regression blockers in four self-comparisons. The underlying accessibility issue may be real in a particular state. Stabilize the preview state and check that it recurs before attributing it to the change. The sample gate leaves axe out. The advisory example keeps it enabled. Saved captures retain axe evidence if both were recorded with it, even if `--with-axe` is absent during the later diff.

Run trusted local comparisons on small batches. For an unfamiliar preview, use an unprivileged disposable runner, restrict network access independently and avoid credentials. See [Security](../SECURITY.md). The [advisory workflow](../examples/github-actions/axdrift-advisory.yml) assumes two prebuilt static directories in Git. The [gate](../examples/github-actions/axdrift-reliable-gate.yml) should be adopted only after reviewing your own false alarms and misses. Both examples depend on the named npm release being available.
