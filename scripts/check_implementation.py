"""PR guard for the legacy paths in IMPLEMENTATION.json (Python 3.10+)."""
import datetime
import json
import os
import re
import subprocess
import sys

CONFIG = "IMPLEMENTATION.json"
REASON = "Legacy-Change:"


def rules(text):
    """Return {literal path or directory prefix: (deadline, removal plan)}."""
    result = {}
    for entry in json.loads(text).get("legacy", []):
        marker = re.fullmatch(r"REMOVE_AFTER\((\d{4}-\d{2}-\d{2})\): (.+)",
                              entry["remove_after"])
        if not marker:
            raise ValueError("expected REMOVE_AFTER(YYYY-MM-DD): removal plan")
        date, plan = marker.groups()
        deadline = datetime.date.fromisoformat(date)
        for path in entry["paths"]:
            if (not path or any(p in {"", ".", ".."} for p in path.removesuffix("/").split("/"))
                    or path in result):
                raise ValueError(f"invalid or repeated legacy path: {path!r}")
            result[path] = (deadline, plan)
    return result


def overlaps(rule, path):
    return path.startswith(rule) if rule.endswith("/") else path == rule


def touched(diff):
    """Parse git diff --name-status -z; include both ends of a rename."""
    fields = iter(diff.split("\0")[:-1])
    paths = set()
    for status in fields:
        path = next(fields)
        if status != "D":
            paths.add(path)
        if status.startswith(("R", "C")):
            paths.add(next(fields))
    return paths


def findings(before, after, changed, tracked, body, today):
    live = {rule for rule in before.keys() | after.keys()
            if any(overlaps(rule, path) for path in tracked)}
    expired = sorted(rule for rule in live & after.keys() if after[rule][0] < today)
    edits = sorted(rule for rule in before.keys() | after.keys() if (
        any(overlaps(rule, path) for path in changed)
        or (rule in live and rule in before and before[rule] != after.get(rule))
    ))
    reason = any(line.startswith(REASON) and line[len(REASON):].strip()
                 for line in body.splitlines())
    return ([] if reason else edits), expired


def git(*args):
    return subprocess.check_output(["git", *args], text=True, encoding="utf-8",
                                   errors="surrogateescape")


def main(base, body, today):
    try:
        # Distinguish an absent file on the base from a failed git read.
        old = git("show", f"{base}:{CONFIG}") if git("ls-tree", base, "--", CONFIG) else "{}"
        new = git("show", f"HEAD:{CONFIG}") if git("ls-tree", "HEAD", "--", CONFIG) else "{}"
        diff = git("diff", "--name-status", "-z", "--find-renames", base, "HEAD")
        tracked = git("ls-tree", "-r", "--name-only", "-z", "HEAD").split("\0")[:-1]
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"warning: current implementation could not be checked: {error}")
        return 0
    try:
        edits, expired = findings(rules(old), rules(new), touched(diff), tracked, body, today)
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        print(f"Invalid {CONFIG}: {error}")
        return 1
    if edits:
        print("Legacy change needs a reason: " + ", ".join(edits))
        print(f"Use the current implementation in {CONFIG}, or add a line "
              f"'{REASON} <why the shipped legacy code needs this change>' to the PR description.")
    if expired:
        print("REMOVE_AFTER expired: " + ", ".join(expired))
        print(f"Remove the retired code, or update the deadline in {CONFIG} with a PR reason.")
    if not edits and not expired:
        print("Current implementation check passed.")
    return int(bool(edits or expired))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], os.environ.get("LEGACY_PR_BODY", ""),
                  datetime.datetime.now(datetime.timezone.utc).date()))
