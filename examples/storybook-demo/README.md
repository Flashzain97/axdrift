# Four stories to try

Each directory is a tiny static Storybook-compatible preview with a catalog and an iframe. No Storybook installation, build service or external site is required. Use Node.js 20+ (prefer a maintained LTS) and a sandbox-capable Chrome, Edge or Chromium browser.

From the Axdrift source root, install dependencies with `npm ci --ignore-scripts` and compile with `npm run build`. From a local npm installation, change into `node_modules/axdrift` and use the same commands below with the included compiled CLI.

```sh
node dist/cli.js diff --base examples/storybook-demo/base --head examples/storybook-demo/head --with-axe --html .axdrift-out/demo.html --json .axdrift-out/demo.json
```

Open `.axdrift-out/demo.html` and look for these findings.

For SARIF, add `--format sarif --sarif-map examples/storybook-demo/sources.json --out .axdrift-out/demo.sarif`. These mappings point to the example lines in Axdrift’s own repository. Supply paths and line numbers from your own checkout before uploading results for your project.

| Story | Change in head | Expected result in the default tiered profile |
| --- | --- | --- |
| `button--checkout` | The checkout button becomes a clickable div and loses button semantics. | Reliable `ROLE_DOWNGRADE` blocker |
| `dialog--confirm-modal` | An opaque fixed header covers the focused purchase button. The story ID is historical. The page has no open dialog. | Reliable `NEW_FOCUS_OBSCURED` blocker |
| `banner--announcement` | The region label changes and a publish button switches from `aria-disabled` to native `disabled`. | Advisory `LANDMARK_LABEL_CHANGED` and `DISABLED_FOCUSABILITY_CHANGED` warnings |
| `card--refactor-benign` | Wrappers are added and “Manage Plan” becomes “Manage Subscription”. | Informational copy change. No blocker, warning or inconclusive finding. |

The first command should return **0**. Repeat with the optional gate. This example should return **1** because the first two stories introduce reliable blockers.

```sh
node dist/cli.js diff --base examples/storybook-demo/base --head examples/storybook-demo/head --with-axe --fail-on-reliable
```

To try a warning-only comparison, run

```sh
node dist/cli.js diff --base examples/storybook-demo/base --head examples/storybook-demo/head --filter "^banner--announcement" --fail-on-reliable
```

It should return **0** with warnings. A **2** means the evaluation could not run usefully. Check the browser, input directories and filter first. Browser versions and rendering conditions can affect visual checks.
