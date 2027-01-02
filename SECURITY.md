# Security policy

Axdrift runs JavaScript from the pages it inspects. A static Storybook can contain active code. Use an isolated, disposable, unprivileged runner for unfamiliar builds. Keep credentials, production data, browser profiles, private services, cloud metadata and shared writable volumes out of reach. Restrict network access at the runner boundary. Do not point Axdrift at a service where a keyboard interaction could change real data.

## Reporting a concern

Open the [Axdrift security page](https://github.com/Flashzain97/axdrift/security) and choose **Report a vulnerability** if available. Use [GitHub private vulnerability reporting](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately). If the private button is absent, request a private channel without posting technical details.

Include the Axdrift, Node, OS and browser versions, the affected feature, potential impact and a small sanitized local reproduction. Remove tokens, personal data, screenshots of private pages and real endpoints. Test only systems you own or have permission to test. Fixes target the current release. Prefer a maintained Node.js LTS and an up-to-date browser. No support time is guaranteed.

## Boundaries

- **Browser.** The launcher explicitly requests [Chromium sandboxing](https://playwright.dev/docs/api/class-browsertype#browser-type-launch) and has no unsandboxed retry. Use a maintained browser with OS sandbox support and a non-root account. Fix an incompatible runner instead of disabling the sandbox. Chromium can apply different policies to renderers and utility processes. Page contexts are fresh per target. Service workers are blocked. Isolated-world probes reduce interference from page scripts, which can still change the DOM, intercept keys and present misleading states.
- **Network.** Each live target grants its host and effective port. Local targets also allow loopback aliases on that port. A local static preview binds to an ephemeral IPv4 loopback port. The browser route and local proxy restrict destinations, check resolved IP addresses and pin connections. Private and reserved IPs are restricted. Read redirects must stay on the same origin. Catalog redirects are rejected. WebSockets require a local target and allowed loopback destination. These controls reduce risk and do not replace network isolation.
- **Extra hosts.** Each `--allow-hosts` entry broadens access. Prefer explicit `host:port` entries. A bare host gets the scheme default, 80 or 443. Never grant a private service, loopback port or sensitive destination to an unfamiliar page. Keep credentials and secrets out of URLs, queries, fragments, story IDs and HTML. The catalog and target URLs reject embedded user information.
- **Static files.** Serve a dedicated, immutable directory containing only public preview assets. The loopback server accepts GET and HEAD, checks resolved paths and rejects paths outside the root. It has no authentication. Exclude symlinks, hard links, junctions, device files, hidden configuration, source repositories and secrets before use. Another process changing the tree during capture can defeat path checks. Operator-provided executable, input, output and summary paths must be trusted. Use distinct output paths outside the served directories.
- **Caching.** Eligible static resources can be shared between contexts within one capture. The in-memory cache checks response policy, host/port scope, credential and cookie signals and variation headers. It expires entries and bypasses uncertain cookie reads. Disable it with `--no-asset-cache` for personalized or stateful previews. It cannot guarantee a server labeled private data correctly.
- **Reports.** Treat captures and reports as sensitive, untrusted data. They can include page text, selectors, URLs, snippets, errors and image crops. Reports escape page text, and the HTML report constrains scripts and image sources. PNG header and size checks do not certify an image. Keep retention short, restrict access and never inject findings into shell commands. Use `--no-step-summary` to avoid appending Markdown to `GITHUB_STEP_SUMMARY`. Users of the TypeScript API must validate external JSON before supplying typed values.

## Resource limits

The default budget is 30 seconds and 120 Tab steps **per target**. The CLI accepts 1,000–120,000 ms and 1–2,000 steps. A catalog response is limited to 10 MiB with a 10-second HTTP deadline after DNS resolution. A selection is limited to 5,000 targets. A saved capture input is limited to 50 MiB. Individual per-target lists such as AX nodes, clickables and axe findings are capped at 2,000 entries on import. A large live capture can exceed the import limits. Split large suites with `--filter` before capturing.

Playwright may buffer response bodies before Axdrift can enforce its 25 MiB check. DNS, browser startup, page scripts, large captures, complex alignment and report generation consume additional resources. Use trusted filters, small batches, a job deadline and OS memory, CPU, disk and network limits. Treat an incomplete report as a request for investigation.

## Report visibility

The CLI can press ArrowRight and ArrowDown in addition to Tab and Escape. Selecting a radio, switching a tab or moving keyboard focus may change state. Use synthetic data with no destructive actions.

SARIF can include story names, accessible text, source locations and error details. Review the report and the code scanning audience before uploading it. A map contains repository paths and line numbers. The reporter treats these as data and never reads those paths. Keep reports out of public logs if the underlying information is private.

## Continuous integration

Use the [least-privilege guidance for GitHub Actions](https://docs.github.com/en/actions/reference/security/secure-use). The examples assume prebuilt static files in both commits, a fresh hosted runner, read-only repository permissions, no persisted Git credentials, no secrets and pinned actions. Review workflow changes before approving jobs, especially from forks. A contributor can propose changes to the workflow itself. Avoid privileged pull request events, shared self-hosted runners and installing or building contributor code in the comparison job. Build previews separately in a disposable restricted environment if needed.
