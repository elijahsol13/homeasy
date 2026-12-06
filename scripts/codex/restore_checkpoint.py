#!/usr/bin/env python3
"""Inject a bounded project handoff into Codex after context compaction."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path


MAX_CONTEXT_BYTES = 6000
HANDOFF = Path("agent_docs/latest_session_work.md")
STATUS = Path("PROJECT_STATUS.md")


def find_checkpoint(cwd: Path) -> tuple[Path, bool] | None:
    git = subprocess.run(
        ["git", "-C", str(cwd), "rev-parse", "--show-toplevel"],
        capture_output=True, text=True, timeout=2,
    )
    root = Path(git.stdout.strip()).resolve() if git.returncode == 0 else cwd
    for directory in (cwd, *cwd.parents):
        status = directory / STATUS
        if status.is_file():
            return status, True
        if directory == root:
            break

    # A nested checkout can share the enclosing project's status document.
    if (root.parent / ".git").exists():
        status = root.parent / STATUS
        if status.is_file():
            return status, True

    handoff = root / HANDOFF
    if handoff.is_file():
        return handoff, False
    return None


def main() -> None:
    try:
        event = json.loads(sys.stdin.read(65536))
        if not isinstance(event, dict) or event.get("source") != "compact":
            return

        cwd = event.get("cwd")
        if not isinstance(cwd, str) or not Path(cwd).is_dir():
            return

        selected = find_checkpoint(Path(cwd).resolve())
        if selected is None:
            return
        checkpoint_file, is_status = selected
        with checkpoint_file.open("rb") as file:
            content = file.read(MAX_CONTEXT_BYTES + 1)
        if not content.strip():
            return

        preamble = (
            "Context was compacted. Recover prior project facts from this "
            "checkpoint, while following the current user request and retained "
            "task plan if they are newer. Do not repeat completed audits or "
            "reopen settled investigations.\n"
        )
        if is_status:
            preamble += (
                f"Project status: {checkpoint_file}. "
                "Use the linked canonical documents only as needed.\n\n"
            )
            truncation_notice = (
                f"\n[checkpoint truncated — read {checkpoint_file} "
                "at the relevant heading if more detail is required]"
            )
        else:
            preamble += (
                "Authoritative state: agent_docs/project_progress.md. "
                "Owner decisions: agent_docs/decisions.md. "
                "Latest task checkpoint follows:\n\n"
            )
            truncation_notice = (
                "\n[checkpoint truncated — read agent_docs/latest_session_work.md "
                "at the relevant heading if more detail is required]"
            )
        remaining = MAX_CONTEXT_BYTES - len(preamble.encode("utf-8"))
        if len(content) > remaining:
            remaining -= len(truncation_notice.encode("utf-8"))
            checkpoint = content[:max(0, remaining)].decode("utf-8", errors="ignore")
            context = preamble + checkpoint + truncation_notice
        else:
            context = preamble + content.decode("utf-8")

        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": context,
            }
        }, ensure_ascii=False))
    except (OSError, ValueError, subprocess.SubprocessError):
        # A checkpoint is optional. Never block Codex lifecycle on recovery.
        return


if __name__ == "__main__":
    main()
