## Lighthouse (mobile), 2026-12-02T14:55:03.622Z

Lighthouse 12.8.2, its mobile settings, one run per page. Full reports are in the lighthouse-reports artifact.

| Page | Performance | Accessibility | Best practices | SEO | LCP | TBT | CLS |
|---|---|---|---|---|---|---|---|
| Landing page | 84 | 100 | 100 | 100 | 0.9 s | 640 ms | 0.001 |
| Trainee door (sign-in) | 98 | 100 | 96 | 100 | 1.6 s | 170 ms | 0 |
| Student: Today | 92 | 100 | 96 | 100 | 2.3 s | 290 ms | 0 |
| Supervisor: Review | 88 | 100 | 96 | 100 | 2.0 s | 260 ms | 0.15 |
| Coordinator: Dashboard | 93 | 99 | 96 | 100 | 1.8 s | 260 ms | 0.072 |

- **Landing page** below 90: Total Blocking Time; Max Potential First Input Delay; Minimize main-thread work; Serve images in next-gen formats; Properly size images; Avoid an excessive DOM size; Forced reflow; Render blocking requests
- **Trainee door (sign-in)** below 90: Max Potential First Input Delay; Browser errors were logged to the console; Minimize main-thread work; Eliminate render-blocking resources; Network dependency tree; Render blocking requests
- **Student: Today** below 90: Total Blocking Time; Max Potential First Input Delay; Browser errors were logged to the console; Minimize main-thread work; Preconnect to required origins; Enable text compression; Forced reflow; Network dependency tree; Render blocking requests
- **Supervisor: Review** below 90: Total Blocking Time; Max Potential First Input Delay; Cumulative Layout Shift; Browser errors were logged to the console; Minimize main-thread work; Preconnect to required origins; Avoid large layout shifts; Enable text compression; Layout shift culprits; Forced reflow; Network dependency tree; Render blocking requests
- **Coordinator: Dashboard** below 90: Total Blocking Time; Max Potential First Input Delay; Browser errors were logged to the console; Minimize main-thread work; Preconnect to required origins; Uses ARIA roles on incompatible elements; Serve images in next-gen formats; Enable text compression; Properly size images; Forced reflow; Network dependency tree; Render blocking requests
