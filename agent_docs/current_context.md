# Homeasy — agent entry map

Updated 2026-12-05. This file is a **navigation guide**, not a second state log.

## What this repository is

Cambodian rental catalog with Telegram bot, React Mini App and public Web App, Fastify API, SQLite and Facebook/Khmer24 ingestion. API/bot/SQLite/AI/media and scheduled Facebook via Bright Data on the VPS; Khmer24 collection and daytime schedule on the Mac. Facebook browser automation is dormant; a separate updated Camoufox runtime is authorized and locally verified for Khmer24 public-page diagnostics. Current facts and gates are in project_progress.md; source map: project_structure.md; technical contracts: project_core_tech.md.

## Read path — short by default

1. Read root `AGENTS.md` for permanent safety and scope rules.
2. Read `project_progress.md` for **current agreed priority** and last verified facts.
3. Search `decisions.md` for owner-approved policy, permissions and constraints relevant to your task; open matching rows only.
4. Read `latest_session_work.md` for the most recent handoff and exact next step (keep under 5 KB UTF-8 for the compact hook).
5. For multi-stage work, use `goal_mvp_acceptance.md` and the relevant section of the approved modernization plan. Inspect implementation/tests in the **specific affected module**. Read `project_overview.md`, `project_structure.md`, `project_core_tech.md`, `HOMEASY_ROADMAP.md` or operational runbooks only when relevant.

For a cross-system architecture and release map, read [`../reports/homeasy-full-audit-20261121.md`](../reports/homeasy-full-audit-20261121.md) after the concise intake. It distinguishes local code, last documented VPS checkpoint, and current browser observations. It is a dated audit, not a replacement for decisions or current gates.

Historical forensics: `history/README.md` then the exact archived section or dated report. **Never bulk-read history or the roadmap merely to begin a task.** Old text saying `latest` or `current` is historical evidence, not current authorization.

## Sources of truth

| Question | Read/write here |
| --- | --- |
| What task is currently approved; last verified state; next gates? | `project_progress.md` |
| What did the owner decide and authorize? | `decisions.md` |
| What happened during this session, evidence and handoff? | `latest_session_work.md` |
| Engineering/safety invariants? | root `AGENTS.md` |
| How to execute/review/checkpoint? | `harness_protocol.md` |
| What is the measurable MVP goal and acceptance scope? | `goal_mvp_acceptance.md` (sequence owned by project_progress.md) |
| Product aspirations? | `../HOMEASY_ROADMAP.md` |
| How did we get here? | `history/`, `project_diary.md`, dated `../reports/` |

**Avoid competing memories.** Any future Superpowers plan, Codex memory or Serena note should link to these canonical docs, not duplicate accepted policy, production statistics or task status. Serena `core` indexes six topic notes for owner feedback, unresolved alternatives and durable lessons. Superseded detailed Serena notes are in the ignored local `.serena/archive/2026-12-05_before_memory_reorganization/` with SHA-256 manifest; retrieve only the relevant original. Dec 4 full progress/handoff are preserved in the history index.


## Guard against context drift

Read targeted files and bounded excerpts. If source contradicts docs, verify facts from the implementation or runtime (when authorized), then correct the owning document. Don't infer production state from a git diff or from yesterday's test. Never start a new workstream just because a report mentioned a risk.
