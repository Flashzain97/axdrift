# Axdrift

[Source](https://github.com/Flashzain97/axdrift) · [Example report](https://github.com/Flashzain97/axdrift/blob/main/docs/demo.md) · [Evaluation](https://github.com/Flashzain97/axdrift/blob/main/docs/EVALUATION.md) · [Issues](https://github.com/Flashzain97/axdrift/issues)

**Catch accessibility regressions between two builds.** A checkout button can look identical after a refactor yet lose its button role. Axdrift compares Storybook previews or matching web routes in Chromium, reads the accessibility tree, presses Tab and Escape, and reports which stories changed.

This is an experimental MIT-licensed alpha. The CLI runs locally, without an account, subscription, model or hosted service. Try it as a review aid first. It does not certify WCAG conformance, reproduce a screen reader or catch every defect.

## Try four stories

Use **Node.js 24 or newer** (26 recommended) and a current sandbox-capable Chrome, Edge or Chromium browser. Run as a non-root user. From a reviewed Axdrift source checkout, run

```sh
npm ci --ignore-scripts
npm run build
node dist/cli.js diff --base examples/storybook-demo/base --head examples/storybook-demo/head --with-axe --html .axdrift-out/demo.html
```

If a browser is missing, run `node node_modules/playwright-core/cli.js install chromium` after installing dependencies, then repeat the comparison. To choose a trusted executable explicitly, pass `--executable-path` or set `PLAYWRIGHT_CHROME_PATH` or `CHROME_PATH`. Browser downloads and package installation need internet access. The demo itself uses local files.

Open `.axdrift-out/demo.html`. The [demo guide](examples/storybook-demo/README.md) walks through all four stories. Here are three findings to look for.

| Story | Finding | What to inspect |
| --- | --- | --- |
| `button--checkout` | `ROLE_DOWNGRADE` · blocking | The checkout action lost its button role. |
| `dialog--confirm-modal` | `NEW_FOCUS_OBSCURED` · blocking | A fixed header covers the purchase button. |
| `banner--announcement` | `DISABLED_FOCUSABILITY_CHANGED` · warning | The disabled publish button left the Tab order. |

The source archive includes the generated report in `docs/demo.md` and `docs/demo.html`, plus integration notes in `docs/TECHNICAL.md`.

**Why did the command return 0 with blockers?** The CLI reports by default. To make this demo fail a CI job on reliable blockers, repeat the command with `--fail-on-reliable`. That run should return 1.

## Install in another project

To install the reviewed archive from a local path, run `npm install --save-dev --save-exact --ignore-scripts ./axdrift-0.1.0-alpha.1.tgz`. Once the version is available on npm, you can also use

```sh
npm install --save-dev --save-exact --ignore-scripts axdrift@0.1.0-alpha.1
```

From the project containing the installation, compare two self-contained static Storybooks. Each directory needs `index.json` or `stories.json` and `iframe.html`.

```sh
npm exec --offline -- axdrift diff --base ./storybook-before --head ./storybook-after --with-axe --markdown .axdrift-out/report.md --html .axdrift-out/report.html --json .axdrift-out/report.json
```

`--offline` here tells npm to use the local installation. Axdrift executes page JavaScript. Only use reviewed, authorized previews and protect their reports. Read [the security policy](SECURITY.md) before inspecting code from others.

## Choose what to compare

- **Storybooks** pair by story ID. Use `--filter "^button--"` to limit the ID, title and name search. Filters are case-insensitive, limited to 256 characters and subject to safety checks. Keep batches small.
- **URLs** pair by path, query and fragment, ignoring the host. Pass `--urls` with `diff` and a URL or comma-separated URL list on each side. Use matching routes with unique IDs. A changed query, fragment or story ID can leave a target unmatched.
- **Saved captures** use schema `0.2`. Capture both sides with the same browser, settings and optional axe checks. Pass both JSON files to `diff` for a browser-free comparison. Keep files below 50 MiB, and inspect import limits in [SECURITY.md](SECURITY.md).

For example, with the compiled source CLI, run

```sh
node dist/cli.js capture --storybook ./storybook-before --with-axe --out .axdrift-out/before.json
node dist/cli.js capture --storybook ./storybook-after --with-axe --out .axdrift-out/after.json
node dist/cli.js diff --base .axdrift-out/before.json --head .axdrift-out/after.json --html .axdrift-out/review.html
```

To compare local web routes, start your own two previews and substitute their URLs in

```sh
node dist/cli.js diff --urls --base http://127.0.0.1:4100/cart --head http://127.0.0.1:4200/cart
```

Use `node dist/cli.js --help` for all commands. The installed command is `npm exec --offline -- axdrift --help`.

## Interpret a report

The default CLI profile is `tiered`. A finding's severity describes the observation. Its tier explains whether it is eligible for the optional reliable gate.

| Tier | Examples | Default treatment |
| --- | --- | --- |
| Reliable | Lost role or accessible name, selected keyboard traps, confirmed full focus coverage, new serious or critical axe violations when enabled | Eligible for blocking when the gate is enabled |
| Advisory | Label and disabled-state changes, partial coverage, lost focus styling, certain dialog dismissal failures | Review warnings and uncertain results |
| Experimental | Tab reachability heuristics, ambiguous alignment, caret-only indicators and unmeasurable focus | Review separately, with no automatic failure in tiered mode |

| Exit | Meaning |
| --- | --- |
| `0` | A usable evaluation ran without tripping a selected gate. Findings, unmatched targets or uncertainty may still require review. |
| `1` | The explicit `--fail-on-reliable` gate found reliable blockers, or explicit `--profile strict` found a raw blocker. |
| `2` | Invalid input, runtime error or no usable comparison. Check the target IDs, filters and capture errors. |

Use one gate at a time. Strict mode can fail on less reliable heuristics. In the JavaScript API, call `diffCaptures(base, head, { profile: "tiered" })` to match the CLI. The API retains its strict severity default and never sets the process exit code.

**Check coverage before drawing conclusions.** Added and removed targets are listed separately. A failed render cannot support a comparison. A shortened keyboard walk can still provide semantic evidence. Review `INCOMPLETE_TRAVERSAL` and consider raising `--max-tab-steps` (default 120, maximum 2,000). Adjust `--target-timeout-ms` for slow rendering (default 30,000, range 1,000–120,000). Ambiguous focus cycles are informational. A noisy visual measurement can be inconclusive on an unchanged build.

## Scope and evidence

Axdrift aligns semantic nodes across versions, so you can compare builds without maintaining an approved snapshot for every story. `--with-axe` adds selected WCAG-tagged serious and critical axe-core results. Matches can be wrong, and an unchanged issue can remain invisible in a regression report. Continue to run single-version checks and test with a keyboard, screen readers and people who use them.

The preserved Stage 4B.1 evaluation covered 16 selected historical pairs from GitHub Primer React and Adobe Spectrum Web Components. Twelve pairs had been examined before. Four structural refactors were added. In the earlier Stage 4B attempt, 9 of 21 pairs failed to build or prepare. These are small, overlapping samples.

Reversing the Primer #7915 fix produced Escape-key **warnings** on four initially open dialog stories. The project's axe comparison recorded no new serious or critical violations there. Its custom serialized Chromium accessibility-tree comparison recorded no change. That comparator differs from Playwright's ARIA snapshot feature. On the four refactors both tools recorded zero alerts, so the predefined goal of strictly lower snapshot noise **failed**. This is evidence for a specific keyboard check, with no general ranking of tools.

The final replay used the same cases and one frozen engine across two Chrome patch versions on Windows. All 16 pairs ran. One picker capture timed out while settling. The optional axe check produced **three false regression blockers on unchanged content** in a dynamic Spectrum overlay. Reliable repeatability missed the 95% target.

| Run | Complete captures | Reliable repeatability | Advisory repeatability | All non-info repeatability |
| --- | --- | --- | --- | --- |
| Original | 858/858 | 16/16 | 16/16 | 14/16 |
| Final alpha | 857/858 | 15/16 | 14/16 | 13/16 |

Across eight selected benign/refactor pairs there were no blockers or warnings in either direction. This does not establish a zero false-positive rate. The source archive includes the intermediate results, individual pairs, timeouts and methodology in `docs/EVALUATION.md` and `docs/evaluation.json`.

Known misses include an arrow-key navigation change, an asynchronous overlay race and a subtle container border contrast change. The default walk sees the initial page state. It cannot explore arbitrary interactions, closed shadow roots, every modal state, animation or assistive-technology behavior. Focus measurements sample pixels and geometry at one viewport in Chromium. Transparent or complex overlays can remain inconclusive.

## CI and privacy

Start with the [advisory workflow](examples/github-actions/axdrift-advisory.yml), which includes axe. The [optional core gate](examples/github-actions/axdrift-reliable-gate.yml) uses `--fail-on-reliable` without `--with-axe`. This leaves axe-only defects outside that gate. Continue to run axe separately or in advisory mode.

**Check repeatability before requiring a green check.** Compare two independent captures of the same build. A changing menu caused an axe-based blocker on unchanged content in our evaluation. Core checks can also vary. Keep unstable previews advisory and confirm findings manually.

After publication, copy an example into `.github/workflows/` only if both commits contain a reviewed `storybook-static/` directory. The examples use the exact PR commits, a fresh hosted runner and its installed Chrome. They do not install project dependencies or build the PR. Adapt the paths and runner to your own trusted build process.

The CLI prints Markdown and appends it to `GITHUB_STEP_SUMMARY` when set. Use `--no-step-summary` to opt out. Keep all reports private if the page contains private data. Avoid extra network grants. `--allow-hosts` adds comma-separated hosts or host-and-port entries. `--no-asset-cache` disables the capture-scoped static cache.

See the [release notes](CHANGELOG.md), [contribution guide](CONTRIBUTING.md), [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
