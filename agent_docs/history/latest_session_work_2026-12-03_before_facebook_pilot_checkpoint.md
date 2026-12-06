# Homeasy — active handoff (2026-12-03)

## Current objective
Adopt the useful KV-STO task/workflow pattern and recover the existing Homeasy plan without repeating the audit. Product evidence is dated 2026-11-24. No new production acceptance was performed during this workflow task.

## Current checkpoint
- Serena active project homeasy; native semantic lookup of checkpoint script succeeded. Existing global compact hook uses scripts/codex/restore_checkpoint.py, total injected context capped at 6000 UTF-8 bytes. The December 1 KV-STO refactor already generalized the hook and removed duplicate bootstrap; no further global change needed.
- Previous active handoff (57460 bytes) and progress (18072 bytes) archived byte-identically: [handoff](history/latest_session_work_2026-11-24_before_workflow_consolidation_2026-12-03.md), [progress](history/project_progress_2026-11-24_before_workflow_consolidation_2026-12-03.md). Canonical current gates: [project_progress.md](project_progress.md); durable permissions: [decisions.md](decisions.md); approved design: [modernization_plan.md](modernization_plan.md).
- Last documented VPS AI image homeasy-api:25714de-groq-20261124, schema v60; natural Khmer24 test complete, five source records saved, four classified, fifth rejected automatically on retry. Known recall gaps on 6683/6684/6685. Facebook complete Marketplace galleries verified locally; automatic one-photo upload ACK, multi-photo public E2E still open. Gallery 1 inactive; preserve moderation holds and live data.
- Local HEAD observed 7b89bfc with existing dirty code/docs, including unreleased gallery/AI work. Do not reset, clean, overwrite or infer deployment from HEAD. No live scraper, paid calls, DB mutation, Git publication or deployment in this workflow task.

## Workflow verification
- Native Serena core was absent (list/read confirmed); created the small index and read it back. Prior auto-review refused a presumed overwrite; the subsequent guarded creation preserved any existing core. Native Goal, browser, GitHub and subagent tools discovered; get_goal returned null. Browser/GitHub production operations and agent execution were not needed for this documentation task.
- Seven checkpoint tests passed; direct compact payload restored the entire handoff without truncation. Archive SHA-256 checks and scoped git diff --check passed. Genuine Codex compaction and comparative task token/time efficiency remain unmeasured.

## Next action
Resume owner-approved Nov 24 sequence, starting with bounded Facebook end-to-end verification on the free AI route, after checking only the affected Mac/VPS release, session readiness and authorization. Use [goal_mvp_acceptance.md](goal_mvp_acceptance.md) for task framing, measurable acceptance and delegation. Then fix source-backed recall gaps and verify schedules/outbox. Keep evidence in dated reports and checkpoint only the outcome and next action. Existing audit and Khmer24 pilot are inputs; do not rerun them on compaction.
