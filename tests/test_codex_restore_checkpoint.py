"""Regression tests for compact-only Codex checkpoint restoration."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/codex/restore_checkpoint.py"


class RestoreCheckpointTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        self.handoff = self.root / "agent_docs/latest_session_work.md"
        self.handoff.parent.mkdir()
        self.handoff.write_text("# Current work\n\nVerified milestone 123.\n", encoding="utf-8")

    def run_hook(self, **overrides):
        payload = {"source": "compact", "cwd": str(self.root)}
        payload.update(overrides)
        process = subprocess.run(
            [sys.executable, str(SCRIPT)],
            input=json.dumps(payload),
            text=True,
            capture_output=True,
            timeout=5,
        )
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(process.stderr, "")
        return json.loads(process.stdout) if process.stdout.strip() else None

    def test_compact_restores_handoff_with_correct_hook_output(self):
        result = self.run_hook()
        self.assertEqual(result["hookSpecificOutput"]["hookEventName"], "SessionStart")
        self.assertIn("Verified milestone 123", result["hookSpecificOutput"]["additionalContext"])
        self.assertIn("agent_docs/project_progress.md", result["hookSpecificOutput"]["additionalContext"])

    def test_other_session_sources_are_noop(self):
        for source in ("startup", "resume", "clear", "fork", None):
            with self.subTest(source=source):
                self.assertIsNone(self.run_hook(source=source))

    def test_repo_subdirectory_uses_root(self):
        nested = self.root / "some" / "nested"
        nested.mkdir(parents=True)
        self.assertIn("Verified milestone 123", self.run_hook(cwd=str(nested))["hookSpecificOutput"]["additionalContext"])

    def test_missing_or_empty_handoff_is_noop(self):
        self.handoff.unlink()
        self.assertIsNone(self.run_hook())
        self.handoff.write_text(" \n", encoding="utf-8")
        self.assertIsNone(self.run_hook())

    def test_non_git_directory_is_noop(self):
        other = self.root / "other"
        other.mkdir()
        # Its own Git root with no handoff represents a different project.
        subprocess.run(["git", "init", "-q", str(other)], check=True)
        self.assertIsNone(self.run_hook(cwd=str(other)))
        with tempfile.TemporaryDirectory() as outside:
            self.assertIsNone(self.run_hook(cwd=outside))
        self.assertIsNone(self.run_hook(cwd=str(self.root / "does-not-exist")))

    def test_large_handoff_is_bounded(self):
        self.handoff.write_text("Current task first.\n" + "more context\n" * 3000, encoding="utf-8")
        context = self.run_hook()["hookSpecificOutput"]["additionalContext"]
        self.assertLessEqual(len(context.encode("utf-8")), 6000)
        self.assertIn("Current task first", context)
        self.assertIn("truncated", context)

    def test_malformed_json_is_noop(self):
        process = subprocess.run(
            [sys.executable, str(SCRIPT)], input="{oops", text=True,
            capture_output=True, timeout=5,
        )
        self.assertEqual(process.returncode, 0)
        self.assertEqual(process.stdout, "")


if __name__ == "__main__":
    unittest.main()
