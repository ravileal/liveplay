#!/usr/bin/env python3
"""`scripts/release.sh` proves the release without touching git.

    pytest test/test_release_script.py -q

The script is dry-run by default because a release is the one thing that should
never happen by reflex: it validates `VERSION`/`CONTRACT`, runs the gate, and
prints the tag/push commands. These tests pin the two properties that make that
safe and the failures that make it useful:

* a dry run leaves the repository exactly as it was — same tags, same working
  tree — and still shows the commands it would have run;
* a non-numeric `VERSION`/`CONTRACT`, or a missing file, stops the script
  *before* the gate and before any git command;
* an existing tag on HEAD is reported and left alone (idempotent), while a tag
  on another commit is an error: a released tag is never moved.

The gate is replaced by `/bin/true` (env `GATE`), so nothing here recurses back
into pytest and the tests stay fast.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SCRIPT = os.path.join(ROOT, "scripts", "release.sh")

GIT = ["git", "-c", "user.name=gate", "-c", "user.email=gate@example.invalid"]


def _run(*args, cwd=ROOT, env=None):
    """Run the script with the gate stubbed out; returns (rc, stdout, stderr)."""
    base = {k: v for k, v in os.environ.items() if not k.startswith("PLAYER_")}
    base.update({"GATE": "/bin/true", "REPO_ROOT": cwd})
    base.update(env or {})
    result = subprocess.run(
        ["/bin/sh", SCRIPT, *args],
        cwd=cwd,
        env=base,
        capture_output=True,
        text=True,
        timeout=120,
    )
    return result.returncode, result.stdout, result.stderr


def _git(*args, cwd=ROOT):
    result = subprocess.run([*GIT, *args], cwd=cwd, capture_output=True, text=True,
                            timeout=60)
    return result.returncode, result.stdout.strip(), result.stderr.strip()


def _version() -> str:
    with open(os.path.join(ROOT, "VERSION"), encoding="utf-8") as fh:
        return fh.read().strip()


def _contract() -> str:
    with open(os.path.join(ROOT, "CONTRACT"), encoding="utf-8") as fh:
        return fh.read().strip()


class DryRunTest(unittest.TestCase):
    """Default mode: validate, run the gate, print the commands, write nothing."""

    def test_dry_run_writes_nothing_and_shows_the_commands(self):
        _, tags_before, _ = _git("tag", "-l")
        _, status_before, _ = _git("status", "--porcelain")

        rc, out, err = _run()

        self.assertEqual(rc, 0, err)
        self.assertIn("would run:", out)
        # Either it would create the tag, or the tag is already on HEAD and it
        # says so: both are the same plan, and the second is the state of a
        # clone that just checked out a release commit.
        tag = "git tag -a v%s" % _version()
        if tag not in out:
            self.assertIn("tag already on HEAD", out)
        self.assertIn("git push origin v%s" % _version(), out)
        self.assertIn("nothing was written to git", err)

        _, tags_after, _ = _git("tag", "-l")
        _, status_after, _ = _git("status", "--porcelain")
        self.assertEqual(tags_before, tags_after, "the dry run created a tag")
        self.assertEqual(status_before, status_after, "the dry run changed the tree")

    def test_it_prints_the_two_versions_it_validated(self):
        rc, _, err = _run()
        self.assertEqual(rc, 0, err)
        self.assertIn("version %s, contract %s" % (_version(), _contract()), err)

    def test_unknown_argument_is_refused(self):
        rc, _, err = _run("--nope")
        self.assertEqual(rc, 2)
        self.assertIn("unknown argument", err)


class ValidationTest(unittest.TestCase):
    """Bad numbers and missing files stop the run before the gate and git."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.marker = os.path.join(self.dir, "gate-ran")
        gate = os.path.join(self.dir, "gatetrace")
        with open(gate, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\ntouch %s\n" % self.marker)
        os.chmod(gate, 0o755)
        self.gate = gate

    def _write(self, name, text):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as fh:
            fh.write(text)

    def _assert_stopped(self, name):
        self.assertFalse(os.path.exists(self.marker),
                         "the gate ran before %s was validated" % name)

    def test_version_must_be_xyz(self):
        self._write("VERSION", "0.1\n")
        self._write("CONTRACT", "1\n")
        rc, _, err = _run(cwd=self.dir, env={"GATE": self.gate})
        self.assertEqual(rc, 1)
        self.assertIn("VERSION must be X.Y.Z", err)
        self._assert_stopped("VERSION")

    def test_beta_suffix_must_match_format(self):
        self._write("VERSION", "0.1.0-rc.1\n")
        self._write("CONTRACT", "1\n")
        rc, _, err = _run(cwd=self.dir, env={"GATE": self.gate})
        self.assertEqual(rc, 1)
        self.assertIn("VERSION must be X.Y.Z", err)
        self._assert_stopped("VERSION")

    def test_contract_must_be_an_integer(self):
        self._write("VERSION", "0.1.0\n")
        self._write("CONTRACT", "um\n")
        rc, _, err = _run(cwd=self.dir, env={"GATE": self.gate})
        self.assertEqual(rc, 1)
        self.assertIn("CONTRACT must be an integer", err)
        self._assert_stopped("CONTRACT")

    def test_contract_must_be_at_least_one(self):
        self._write("VERSION", "0.1.0\n")
        self._write("CONTRACT", "0\n")
        rc, _, err = _run(cwd=self.dir, env={"GATE": self.gate})
        self.assertEqual(rc, 1)
        self.assertIn("CONTRACT must be >= 1", err)
        self._assert_stopped("CONTRACT")

    def test_missing_files_are_named(self):
        rc, _, err = _run(cwd=self.dir, env={"GATE": self.gate})
        self.assertEqual(rc, 1)
        self.assertIn("VERSION not found", err)
        self._assert_stopped("VERSION")


class TagStateTest(unittest.TestCase):
    """Idempotent on HEAD, fatal when the tag already means another commit."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.assertEqual(_git("init", "-q", cwd=self.dir)[0], 0)
        self._write("VERSION", "0.1.0\n")
        self._write("CONTRACT", "1\n")
        self._commit("first")

    def _write(self, name, text):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as fh:
            fh.write(text)

    def _commit(self, message):
        self.assertEqual(_git("add", "-A", cwd=self.dir)[0], 0)
        self.assertEqual(_git("commit", "-q", "-m", message, cwd=self.dir)[0], 0)

    def test_tag_already_on_head_is_left_alone(self):
        self.assertEqual(_git("tag", "-a", "v0.1.0", "-m", "release", cwd=self.dir)[0], 0)
        before = _git("rev-parse", "v0.1.0^{commit}", cwd=self.dir)[1]

        rc, out, err = _run(cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertIn("already exists on HEAD", err)
        self.assertIn("nothing to create", out)
        after = _git("rev-parse", "v0.1.0^{commit}", cwd=self.dir)[1]
        self.assertEqual(before, after, "the dry run moved the tag")

    def test_beta_version_is_accepted_and_tagged(self):
        self._write("VERSION", "0.1.0-beta.1\n")
        self._commit("beta")

        rc, out, err = _run(cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertIn("git tag -a v0.1.0-beta.1", out)
        self.assertIn("git push origin v0.1.0-beta.1", out)

    def test_tag_on_another_commit_is_refused(self):
        self.assertEqual(_git("tag", "-a", "v0.1.0", "-m", "release", cwd=self.dir)[0], 0)
        self._write("later.txt", "more\n")
        self._commit("second")

        rc, _, err = _run(cwd=self.dir)

        self.assertEqual(rc, 1)
        self.assertIn("bump VERSION instead of moving a released tag", err)


if __name__ == "__main__":
    unittest.main()
