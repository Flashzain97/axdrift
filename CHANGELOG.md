# Release notes

## 0.1.0

The first non-prerelease version keeps the CLI advisory by default. The version number does not imply complete coverage or a passing research gate. Start by comparing two independent captures of a reviewed build.

### Capture reliability

- Wait for network idle, DOM quiet, loaded fonts and two stable animation frames before sampling. Suppress CSS transition and animation durations in the document and accessible shadow roots.
- Recheck focus, active descendants and overlay geometry after keyboard interactions. A missed deadline produces incomplete evidence and a CLI diagnostic. The next story can still run.
- Match serious and critical axe findings by computed role and name when available, retaining stable anchors and one-to-one counts. Legacy data keeps the selector fallback.

### Keyboard and reporting

- Probe ArrowRight and ArrowDown on eligible tablists, menus, listboxes and radio groups. A loss of movement is an advisory warning. Incomparable observations require manual review.
- Run `diff --format sarif` for SARIF 2.1.0, optionally with `--out` and an explicit `--sarif-map`. See the [example for GitHub code scanning](examples/github-actions/axdrift-sarif.yml).
- The capture schema remains `0.2` with optional fields. Recapture both sides with the same version for comparable keyboard and axe evidence.

### Runtime and upgrading

- Install `axdrift@0.1.0`. The compiled JavaScript supports Node.js 20.0.0 and later. Choose a maintained LTS for production. A sandbox-capable Chromium browser is still required for live pages.
- Added a serial test entry point and a GitHub Actions matrix including the Node 20 floor, 20.x, 22.x, 24.x and 26.x. There is no automatic publishing workflow.
- The [historical alpha evaluation](https://github.com/Flashzain97/axdrift/blob/033d00e5bd1bfd4b5498e28f38c48133c0783de1/docs/EVALUATION.md) is preserved. The [0.1.0 replay](https://github.com/Flashzain97/axdrift/blob/main/docs/EVALUATION-0.1.0.md) completed 858/858 captures. Reliable and advisory checks each repeated on 16/16 pairs. The broader measure reached 14/16. The strict lower-noise criterion failed on a tie.

## 0.1.0-alpha.1 · Experimental

The first Axdrift alpha compares two Storybook previews, two sets of matching web routes or two saved captures. It runs locally on Node.js 24+ and a separately supplied Chromium browser. Start with the [four-story demo](examples/storybook-demo/README.md).

### What you can try

- Compare accessibility-tree roles, names, descriptions, disabled states, headings and landmarks across builds.
- Walk the initial page with a keyboard, check open dialogs and inspect focus visibility and coverage.
- Include selected serious and critical axe-core findings with `--with-axe`.
- Read Markdown, self-contained HTML or JSON reports. Keep the default advisory behavior or opt into `--fail-on-reliable`.

### Changes during release review

- Fixed false focus-coverage alerts for slotted flex items, boxless grid wrappers and transparent covers. Uncertain paint remains inconclusive.
- Distinguished focus moving through browser controls from focus reaching background content. A modal cycle that reaches a possible dismissal button needs a manual activation check. A disabled or unreachable button cannot excuse a trap. Escape behavior is reported separately.
- Preserved controls inside layout tables. Kept raw contrast precision at the 3:1 boundary. Restricted comparisons when the baseline keyboard walk is incomplete.
- Made failed or empty evaluations visible. No usable comparison returns exit 2. Warnings and unmatched targets remain visible even without a failing gate.
- Requested the Chromium sandbox explicitly, constrained redirect handling and port grants, and hardened catalog, saved input and report handling.
- Replaced a timing-dependent cache test with controlled concurrent-request and invalidation tests. The runtime cookie checks are unchanged.
- Pinned runtime packages, removed tests and maps from the npm payload, and added checks against a clean installation.

### Limits

This is a passive Chromium comparison at one viewport. It can miss state-dependent behavior, closed shadow trees, subtle visual changes and widget-specific keyboard commands. Animation and partial evidence can produce inconclusive results. A clean diff can coexist with pre-existing barriers. Read the [scope and evidence](README.md#scope-and-evidence) and [security policy](SECURITY.md) before CI adoption.

The final replay found a false regression on unchanged Spectrum content when axe saw a changing menu. The advisory workflow includes axe. The optional blocking workflow uses core detectors only. Treat every gate as experimental and test your previews for stability before enforcing one.
