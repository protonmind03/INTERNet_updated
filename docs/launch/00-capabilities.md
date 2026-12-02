# 00 — Capabilities discovered (2026-12-02)

Master prompt Section 1 asks for `ListSkills`, `ListPlugins`, `ListConnectors` and `SearchSkills`. **None of these tools exists in this Claude Code session.** The skill list below comes from the session's own skill registry. Nothing here is simulated: a skill marked "used" was actually invoked.

## Skills that apply, and when they are used

| Skill | Installed | Use in this launch | Used so far |
|---|---|---|---|
| `superpowers:using-superpowers` | yes | loaded at session start | yes (session start) |
| `superpowers:brainstorming` | yes | before each Phase 2 design | Phase 2 |
| `superpowers:writing-plans` | yes | Phase 2 plans | Phase 2 |
| `superpowers:test-driven-development` | yes | Phase 3 build | not yet |
| `superpowers:subagent-driven-development`, `dispatching-parallel-agents` | yes | Phase 3 workstreams | not yet |
| `superpowers:using-git-worktrees`, `finishing-a-development-branch` | yes | Phase 3 | not yet |
| `superpowers:systematic-debugging` | yes | every failure | as needed |
| `superpowers:requesting-code-review` | yes | after each workstream | not yet |
| `superpowers:verification-before-completion` | yes | before every "done" | end of each phase |
| `hallmark` | **yes** | polish pass on finished screens (Phase 5) | not yet |
| `frontend-design` (example-skills and the frontend-design plugin) | yes | every new or changed screen | Phase 3 |
| `document-skills:docx` / `anthropic-skills:docx` | yes | reading the 24 OJT forms; template upload pipeline | **yes**: form extraction |
| `xlsx`, `pdf` | yes | exports, reports | Phase 3 |
| `dataviz` | yes | admin and coordinator dashboards | Phase 3 |
| `anthropic-skills:chrome-browser`, `built-in-browser`, `playwright-cli`, `webapp-testing`, gstack `qa` / `browse` | yes | smoke audit, role E2E | Phase 1 smoke / Phase 4 |
| gstack `cso`, `security-review` | yes | OWASP / RA 10173 review | Phase 4 |
| `front-a11y` | yes | WCAG 2.2 AA checks | Phase 4 |
| gstack `benchmark` | yes | performance budgets | Phase 4 |
| gstack `plan-eng-review` | yes | review of the Phase 2 plans | Phase 2 |

## Tools

- Agent (Explore / Plan / general-purpose), worktrees, AskUserQuestion: available.
- `TaskCreate` / `TaskUpdate`: **not available in this session**; progress is tracked in `docs/launch/PROGRESS.md` instead.
- `pandoc`: **not installed**; the forms were read with a small Python extractor (paragraphs, tables, headers, footers), with nothing executed from the files.
- Lighthouse: no CLI installed; to be run through Chrome DevTools or `npx lighthouse` in Phase 4.
- k6: not installed; to be decided in the Phase 2 load-test plan.
- PostgreSQL 18 (local, `C:\Program Files\PostgreSQL\18\bin`), Node, Docker Desktop, GitHub CLI: present.

## Connectors

- GitHub MCP (read-only tools): available.
- Google Drive (claude.ai connector): **needs authorization in claude.ai settings**, not used.
- Claude Docs: available, not used (deliverables are repo files).
