## axdrift Accessibility Regression Report — REVIEW — Blocking findings

- **Profile:** `tiered` | **Gate mode:** advisory-first (exits 0 on findings) | **Targets compared:** 4 | **Blocking:** 2 | **Warnings:** 2 | **Inconclusive:** 0 | **Incomplete targets:** 0 | **Info:** 1
- **Detector tiers:** reliable=2, advisory=3, experimental=0

| Severity | Target | Rule | Summary |
| :--- | :--- | :--- | :--- |
| BLOCKING | <code>button--checkout</code> | `ROLE_DOWNGRADE` | [reliable] Interactive role "button" ("Complete Checkout") downgraded to clickable "presentation" |
| BLOCKING | <code>dialog--confirm-modal</code> | `NEW_FOCUS_OBSCURED` | [reliable] Focused button ("Confirm Purchase") is completely obscured by div.sticky-header-obscuring |
| WARNING | <code>banner--announcement</code> | `DISABLED_FOCUSABILITY_CHANGED` | [advisory] Disabled button ("Publish Changes") dropped from keyboard Tab order |
| WARNING | <code>banner--announcement</code> | `LANDMARK_LABEL_CHANGED` | [advisory] Landmark "region" lost aria-labelledby reference ("Release Notes" -&gt; "Announcement") |
| INFO | <code>card--refactor-benign</code> | `COPY_CHANGED` | [advisory] Copy changed on button: "Manage Plan" -&gt; "Manage Subscription" |

> Visual focus checks use pixel-contrast regression heuristics. Unchanged defects may remain. Review with a keyboard and assistive technology before drawing conclusions about WCAG conformance.