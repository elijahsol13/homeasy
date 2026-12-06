# Historical checkpoints — read only on demand

This folder preserves full, **byte-identical** working memory from immediately before the 2026-10-21 consolidation. The history contains superseded interim claims, repeated `latest/current` labels, detailed production outputs and older authorizations. Do not load it wholesale at task start or infer renewed permission from an old command.

- `project_progress_through_2026-10-20.md` — old 73,613-byte progress log; SHA-256 `73b6d8a30c676cd99bb9f1103ff39b622397edac3df482fc05e7cda6cf3eeac7`.
- `session_work_through_2026-10-20.md` — old 267,878-byte session log; SHA-256 `3f094c314b14a24a0d065a45665671f110a116311fa569d3da5de8417cdbb2a3`.
- `session_work_2026-10-21_prior.md` — earlier 2026-10-21 work entries moved from the bounded handoff after numeric API validation and safe localStorage restoration; covers the 4+ BR regression, FilterDrawer fix, Superpowers/Serena setup, memory cleanup and prior 2026-10-20 checkpoint.
- `session_work_2026-10-21_before-git-hardening.md` — byte-identical checkpoint of the 2026-10-21 local Git/SQLite consolidation and Mini App investigation, archived before the branch audit and pre-commit hardening handoff.
- `session_work_2026-10-22_pre-full-audit.md` — byte-identical 15,470-byte checkpoint (including the independent backend audit) archived before the 2026-10-22 full-audit handoff; SHA-256 `8f7f0197645380b43e402472366e8d41d340ce0ad46fe1c3066b44c485eeda1b`.
- `session_work_2026-10-22_before-ai-stage1-final.md` — byte-identical previous latest handoff covering the earlier AI implementation, QA, Facebook photo research and operational checks; archived before the Stage 1 final verification checkpoint.
- `session_work_2026-11-12_before_full_audit.md` — byte-identical 2026-11-12 handoff covering the VPS refresh, Web/TMA releases, Pending diagnostics and earlier detailed history; SHA-256 `91df81a5d124ad6cdb2f57a51b93e444d2018fe04a0fbd98d163e073e71d4062`. Archived before the 2026-11-21 audit handoff.
- `session_work_2026-11-21_before_release_baseline.md` — byte-identical 2026-11-21 full-audit handoff, archived before the Git/release-baseline handoff; SHA-256 `476f3195093fca9495f80c868222b2a560b4aab03950700dd8598bf144d8aebe`.
- `session_work_2026-11-21_before_stage2_handoff.md` — byte-identical 2026-11-21 Git cleanup and production baseline handoff, archived before the Stage 2 implementation handoff; SHA-256 `1f6cea207994b1767b3e6ef503d5131b5475d6b2ca6b8839f447e3cbddbacec3`.
- `session_work_2026-11-21_before_stage3_handoff.md` — byte-identical 2026-11-21 Stage 2 ingestion/SQLite/alerts verification handoff, archived before Stage 3 catalog work; SHA-256 `4bf02d9338f78583b480fc13a169b34934e8e8b763b1e5dc517536a6f39bc8c6`.

- `session_work_2026-11-21_before_stage3_og_handoff.md` — byte-identical earlier Stage 3 geography/cover-fallback checkpoint, archived before Facebook OG renewal; SHA-256 `2aa6a24ffff718f2263c355ae820a3a4336b3d3de87ffc64471be72526893ad8`.
- `session_work_2026-11-21_before_stage3_map_handoff.md` — byte-identical earlier Stage 3 Facebook OG cover-renewal checkpoint, archived before map optimization; SHA-256 `cd0719e214668e9c868af9b361a3cac9c4fb95b2adc00c7c963a1ce437f474a5`.

- `project_progress_2026-11-22_before_context_compaction.md` — byte-identical prior active progress log, SHA-256 `29f3c1ca09508fa3f325d3f4df197c8dced0a74a7bf0a5ff5d48862f953fb591`.
- `session_work_2026-11-22_before_context_compaction.md` — byte-identical Nov 22 multi-stage local handoff, SHA-256 `15bb18930689a7bc4f38842111ef639e7c12023d026c6c7e4eb223ab8acd6869`.

- `session_work_2026-11-23_before_vps_photo_design.md` — byte-identical 3,894-byte context-recovery handoff, SHA-256 `413e1f29ef8fe0a0e4c445f52bd4197e5c9341b6b7128db0327b4097a4192dba`.

Current progress and work handoff: `../project_progress.md` and `../latest_session_work.md`. Accepted owner decisions: `../decisions.md`; detailed dated evaluation outputs in `../../reports/`.

To locate an old event, search for an ID, module or date within these files; read only the matching heading and its local lines.

- `latest_session_work_2026-11-24_before_workflow_consolidation_2026-12-03.md` — byte-identical pre-consolidation checkpoint (57460 bytes); SHA-256 `2c80a53172c207c42550167ca3a48032c0351e39ae1925d389f7f1ade759840d`. Original relative links are interpreted from `agent_docs/`.

- `project_progress_2026-11-24_before_workflow_consolidation_2026-12-03.md` — byte-identical pre-consolidation checkpoint (18072 bytes); SHA-256 `3de727888880d3ed2af93ad054cf93609746e1336fdfbac134c2b6a7a158b728`. Original relative links are interpreted from `agent_docs/`.

- `latest_session_work_2026-12-03_before_facebook_pilot_checkpoint.md` — 3000-byte workflow handoff; SHA-256 `d11e40c4b85011527a11476d50c41c0b9fd7f008e8a51e39888f776661aed007`.
- `project_progress_2026-12-03_before_facebook_pilot_checkpoint.md` — 5257-byte pre-pilot progress; SHA-256 `1e9af8cb0156a2c15e75509a212a2493ce8267533ce576bc111fdc4f672a3286`.


## 2026-12-05 memory maintenance

- `project_progress_2026-12-05_before_memory_reorganization.md` — byte-identical Dec 4 checkpoint (50290 bytes), SHA-256 `22fc7c6c55582674cb02ed3a8301073ca48181d411fcb96999a4c15271b94b97`. Detailed evidence; interpret relative links from `agent_docs/`.
- `latest_session_work_2026-12-05_before_memory_reorganization.md` — byte-identical Dec 4 checkpoint (15571 bytes), SHA-256 `02b4426732180723a9b1f6bb0437612603c77baa2b5abf249e9ef226c98b5110`. Detailed evidence; interpret relative links from `agent_docs/`.

- `latest_session_work_2026-12-05_before_gate_c_acceptance_2026-12-06.md` — byte-identical Dec 5 handoff before Gate C acceptance on Dec 6; SHA-256 `55c5f8eac16cd1f21aafcb82a37954eda46fafd43871a1ddb8d4e04c89cba9d4`.
