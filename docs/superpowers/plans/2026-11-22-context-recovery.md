# Codex Context Recovery Implementation Plan

> **For agentic workers:** Execute task-by-task in this session. Keep each checkpoint short and update the checkboxes as work completes.

**Goal:** Resume Homeasy work after context compaction from one concise, verified handoff without repeating completed intake or investigations.

**Architecture:** Preserve the current canonical progress and handoff files byte-for-byte in the existing history folder, then reduce the active documents to current state. Add a small Python standard-library hook that reads the current repository handoff and returns bounded `SessionStart` additional context only for `source=compact`. Register it in the existing global `~/.codex/hooks.json`.

**Tech Stack:** Codex lifecycle hooks, Python standard library, existing Homeasy `agent_docs/` records.

**Spec:** `agent_docs/harness_protocol.md` and the owner-approved request in the 2026-11-22 conversation.

## Global Constraints

- Preserve the existing `agent_docs/` source-of-truth ownership and history archive conventions.
- Do not parse Codex transcript files or create a transcript archive, database, background service, or duplicate memory store.
- The hook must be read-only, compact-only, bounded in output, and a no-op outside repositories with `agent_docs/latest_session_work.md`.
- Preserve the clean worktree and all live data. No commit, push, deployment, production mutation, or scraper execution.

## Review Focus

- Non-Git working directory — hook exits successfully without output.
- Git subdirectory — hook resolves the repository root before reading the handoff.
- Missing or malformed handoff — hook exits successfully without fabricated context.
- Oversized handoff — output is capped before returning to Codex.
- Non-Homeasy repository — hook is a no-op when the canonical handoff file is absent.

---

### Task 1: Compact canonical Homeasy context

**Files:**
- Create: `agent_docs/history/project_progress_2026-11-22_before_context_compaction.md`
- Create: `agent_docs/history/session_work_2026-11-22_before_context_compaction.md`
- Modify: `agent_docs/project_progress.md`
- Modify: `agent_docs/latest_session_work.md`
- Modify: `agent_docs/history/README.md`
- Modify: `agent_docs/harness_protocol.md`
- Modify: `agent_docs/decisions.md`

- [x] Archive both current files byte-identically and record SHA-256 hashes.
- [x] Replace `project_progress.md` with current verified state, active approved sequence, and outstanding gates only.
- [x] Replace `latest_session_work.md` with a short active handoff containing objective, completed work, exact next action, and blockers.
- [x] Document compact continuation and the new hook in `harness_protocol.md`, and record the approved decision in `decisions.md`.
- [x] Update the history index and verify archive hashes.

### Task 2: Restore the active handoff after compaction

**Files:**
- Create: `scripts/codex/restore_checkpoint.py`
- Modify: `~/.codex/hooks.json`

- [x] Implement a read-only hook that accepts Codex's JSON stdin, resolves `cwd` to the Git root, and returns bounded JSON `hookSpecificOutput.additionalContext` only for `SessionStart` with `source=compact`.
- [x] Add a `SessionStart` matcher for `compact`; the script itself caps additional context to 6,000 bytes.
- [x] Preserve all existing hook handlers and trust records, retaining the intentional no-compact Superpowers bootstrap optimization.

### Task 3: Verify and hand off

- [x] Test the hook with synthetic compact, startup, non-Git, missing-file, subdirectory, and oversized-input cases. 7/7 passed.
- [x] Validate `hooks.json`, document links, archive hashes, and `git diff --check`.
- [x] Record exactly what is verified and whether Codex has trusted/executed the new hook in this app session. Trust present; genuine lifecycle event pending.
- [x] Update the relevant Serena discussion memory without duplicating project status.
