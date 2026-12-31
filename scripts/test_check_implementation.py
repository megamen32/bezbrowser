"""Run with python3 -m unittest discover -s scripts -p test_check_implementation.py."""
import datetime
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from check_implementation import findings, overlaps, rules, touched

SCRIPT = Path(__file__).with_name("check_implementation.py").resolve()
TODAY = datetime.date(2026, 12, 31)


class Decisions(unittest.TestCase):
    def test_rules(self):
        self.assertEqual(rules('{"legacy":[]}'), {})
        item = {"paths": ["old/"], "remove_after": "REMOVE_AFTER(2027-01-31): use new/"}
        self.assertEqual(rules(json.dumps({"legacy": [item]})),
                         {"old/": (datetime.date(2027, 1, 31), "use new/")})
        item["remove_after"] = "REMOVE_AFTER(2027-02-31): use new/"
        with self.assertRaises(ValueError):
            rules(json.dumps({"legacy": [item]}))

    def test_paths(self):
        self.assertTrue(overlaps("old/", "old/a file"))
        self.assertFalse(overlaps("old/", "older/a file"))
        self.assertFalse(overlaps("old", "old/a file"))
        self.assertTrue(overlaps("old", "old"))
        self.assertEqual(touched("R100\0old/a\0new/a\0D\0old/b\0M\0old/c\0"),
                         {"old/a", "new/a", "old/c"})

    def test_findings(self):
        active = {"old": (TODAY, "use new")}
        expired = {"old": (TODAY - datetime.timedelta(days=1), "use new")}
        cases = [
            (active, {"new"}, {"old", "new"}, "", ([], [])),
            (active, {"old"}, {"old"}, "Legacy-Change:  ", (["old"], [])),
            (active, {"old"}, {"old"}, "Legacy-Change: fix shipped outage", ([], [])),
            ({}, set(), set(), "", ([], [])),
            ({}, set(), {"old"}, "", (["old"], [])),
            (expired, set(), {"old"}, "Legacy-Change: fix shipped outage", ([], ["old"])),
        ]
        for after, changed, tracked, reason, expected in cases:
            with self.subTest(expected=expected, changed=changed):
                before = expired if after == expired else active
                self.assertEqual(findings(before, after, changed, tracked, reason, TODAY), expected)


class BezBrowserCheck(unittest.TestCase):
    def test_real_config_and_pr_guard(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)

            def git(*args):
                return subprocess.check_output(["git", "-c", "user.name=Test",
                                                "-c", "user.email=test@example.invalid",
                                                *args], cwd=root, text=True, stderr=subprocess.PIPE)

            git("init", "-q")
            config = json.loads((SCRIPT.parents[1] / "IMPLEMENTATION.json").read_text())
            self.assertIn("rust-server/src/", config["develop"])
            self.assertIn("Node.js", config["runtime"])
            # Move only the date for a clock-independent run against the real path map.
            for entry in config["legacy"]:
                entry["remove_after"] = "REMOVE_AFTER(9999-12-31): use rust-server/"
            (root / "IMPLEMENTATION.json").write_text(json.dumps(config))
            path = root / "src/server.mjs"
            path.parent.mkdir()
            path.write_text("// original fixture\n")
            git("add", ".")
            git("commit", "-qm", "base")
            base = git("rev-parse", "HEAD").strip()
            path.write_text("// modified fixture\n")
            git("commit", "-qam", "modify old server")
            for body, result, message in [
                ("", 1, "Legacy change needs a reason: src/server.mjs"),
                ("Legacy-Change: emergency fix for the shipped Node server",
                 0, "Current implementation check passed."),
            ]:
                outcome = subprocess.run([sys.executable, str(SCRIPT), base], cwd=root,
                                         env=os.environ | {"LEGACY_PR_BODY": body},
                                         capture_output=True, text=True)
                self.assertEqual(outcome.returncode, result, outcome.stderr)
                self.assertIn(message, outcome.stdout)
                print(outcome.stdout.splitlines()[0])
