# Homeasy — active handoff (2026-11-22)

## Objective

Fix Codex development loops caused by context compaction and repeated rediscovery. The owner authorized autonomous work and expects a tested, observable improvement. Already established Facebook CDN expiry is outside this workflow repair.

## Verified baseline

- On Mac `develop`, only `docs/superpowers/plans/2026-11-22-context-recovery.md` was untracked at intake. No live data, deployment, GitHub push or scraper change authorized in this workstream.
- Existing global `~/.codex/hooks.json` runs Serena on `SessionStart`, including `compact`, but the previous Superpowers bootstrap matcher excluded `compact`. The actual Homeasy `latest_session_work.md` was not restored as an explicit bounded project checkpoint.
- Built `scripts/codex/restore_checkpoint.py` to resolve the current Git root and emit bounded `SessionStart.hookSpecificOutput.additionalContext` from this handoff only for `source=compact`. Other projects without the handoff, other session sources and invalid inputs are silent.
- TDD RED with missing hook, then GREEN. Fresh `python3 -m unittest -v tests/test_codex_restore_checkpoint.py` passed **7/7** on 2026-11-22, covering compact/startup, subdirectory, other Git repository, non-Git, missing/empty handoff, malformed JSON and oversized checkpoint. `python3 -m py_compile scripts/codex/restore_checkpoint.py` and `git diff --check` passed.
- Archived the previous progress and handoff byte-identically under `agent_docs/history/` with SHA-256 recorded in the index. Fresh `git show HEAD:<original>` comparison confirmed both byte-identical archives (80,649 and 16,563 bytes). Active documents are short and prior evidence remains in history.
- Installed a dedicated `SessionStart` hook with matcher `compact` at index 2 in `~/.codex/hooks.json`. Its trust record has a nonempty `trusted_hash`. A direct call from the Homeasy working directory produced valid, sub-6-KB `SessionStart.hookSpecificOutput.additionalContext` including the current handoff. A direct `startup` call produced no output.
- Configuration forensics confirmed that the previously recorded Superpowers optimization intentionally excludes `compact` from its full-text skill injection, reducing repeated context load. Serena activation still matches `compact`. The Superpowers handler remains `startup|resume|clear|fork`; all original handler definitions remain intact. Backup/current differences are this intentional matcher optimization plus the new compact-only handler.

- Independent read-only review on 2026-11-22 found no actionable issues in the hook, tests or context archives; the reviewer matched archived bytes and recorded hashes. A fresh focused rerun passed 7/7, Python compilation and `git diff --check` passed, and a direct Homeasy compact input emitted a 3,887-byte SessionStart context with the active handoff.

## Verification boundary

- The Python entry point, bounded output, global hook JSON and trust-record presence were checked. A genuine Codex post-compaction lifecycle injection was **not observed** in this run. Treat its operational effect and long-session improvement as pending until such an event happens naturally.
- Do not restart this implementation or re-read archives on resume. If an actual compact event occurs, check that this checkpoint was injected and carry on with the active task. Investigate only a concrete deviation.

## Resume normal product development

Read [project_progress.md](project_progress.md) for the approved seven-step sequence. Locally verified 2026-11-22 results include backend Jest **1148 tests**, Web Vitest **192**, root checks and Chrome loopback UI smoke. Production/same-SHA rollback, phone acceptance and catalog pilot remain open. Avoid repeating the old source-image-expiry investigation. Read the precise dated archived evidence only if the current task requires it.
