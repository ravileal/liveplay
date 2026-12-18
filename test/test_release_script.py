#!/usr/bin/env python3
"""`scripts/release.sh` prepares the local release tag without touching Actions.

    pytest test/test_release_script.py -q

GitHub Actions is disabled and is not a release/deploy path: publication runs
in the hub pipeline (immutable version tag, then smoke, then separate `latest`
promotion for a stable release only). These tests pin the script's contract:

* dry run validates VERSION/CONTRACT, runs the gate, shows the local tag
  command and the hub-pipeline next step, and writes nothing (no tag, no push);
* `--tag` creates an annotated local tag and NEVER pushes — a bare remote stays
  without tags; `--push` is only a legacy alias and likewise does not push;
* a non-numeric VERSION/CONTRACT, or a missing file, stops before the gate;
* an existing tag on HEAD is idempotent, while a tag on another commit is an
  error: a released tag is never moved;
* prerelease versions are tagged on their exact `-beta.N` tag and the message
  says `latest` is not moved.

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


def _write(path: str, text: str):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


class _RepoCase(unittest.TestCase):
    """A controlled git repo with VERSION/CONTRACT (never the checkout's tags)."""

    version = "0.1.0"

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="release-repo-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.assertEqual(_git("init", "-q", cwd=self.dir)[0], 0)
        _write(os.path.join(self.dir, "VERSION"), self.version + "\n")
        _write(os.path.join(self.dir, "CONTRACT"), "1\n")
        self._commit("first")

    def _commit(self, message):
        self.assertEqual(_git("add", "VERSION", "CONTRACT", cwd=self.dir)[0], 0)
        self.assertEqual(_git("commit", "-q", "-m", message, cwd=self.dir)[0], 0)

    def _add_remote(self):
        remote = tempfile.mkdtemp(prefix="release-remote-")
        self.addCleanup(shutil.rmtree, remote, True)
        self.assertEqual(_git("init", "-q", "--bare", remote, cwd=remote)[0], 0)
        self.assertEqual(_git("remote", "add", "origin", remote, cwd=self.dir)[0], 0)
        return remote


class DryRunTest(_RepoCase):
    """Default mode: validate, run the gate, print the plan, write nothing."""

    def test_dry_run_writes_nothing_and_shows_the_hub_next_step(self):
        _, tags_before, _ = _git("tag", "-l", cwd=self.dir)
        _, status_before, _ = _git("status", "--porcelain", cwd=self.dir)

        rc, out, err = _run(cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertIn("would run:", out)
        self.assertIn("git tag -a v0.1.0", out)
        self.assertIn("hub pipeline", out)
        self.assertIn("channel=stable version=0.1.0", out)
        # Never promises a workflow publish or a remote push.
        self.assertNotIn("git push", out)
        self.assertNotIn("workflow publishes", err)
        self.assertIn("nothing was written to git", err)
        self.assertIn("Actions is disabled", err)

        _, tags_after, _ = _git("tag", "-l", cwd=self.dir)
        _, status_after, _ = _git("status", "--porcelain", cwd=self.dir)
        self.assertEqual(tags_before, tags_after, "the dry run created a tag")
        self.assertEqual(status_before, status_after, "the dry run changed the tree")

    def test_it_prints_the_two_versions_it_validated(self):
        rc, _, err = _run(cwd=self.dir)
        self.assertEqual(rc, 0, err)
        self.assertIn("version 0.1.0, contract 1, channel stable, tag v0.1.0", err)

    def test_unknown_argument_is_refused(self):
        rc, _, err = _run("--nope", cwd=self.dir)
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


class TagStateTest(_RepoCase):
    """Local immutable tag only: idempotent on HEAD, fatal on another commit."""

    def test_tag_creates_local_tag_and_never_pushes(self):
        remote = self._add_remote()

        rc, out, err = _run("--tag", cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertEqual(_git("tag", "-l", cwd=self.dir)[1], "v0.1.0")
        self.assertEqual(_git("cat-file", "-t", "refs/tags/v0.1.0", cwd=self.dir)[1],
                         "tag")
        self.assertEqual(_git("ls-remote", "--tags", remote, cwd=self.dir)[1], "",
                         "release.sh must not push tags (Actions is disabled)")
        self.assertIn("created annotated local tag v0.1.0", err)
        self.assertIn("not pushed", err)
        self.assertIn("hub release pipeline", err)
        self.assertIn("latest is promoted separately only after a green smoke", err)

    def test_legacy_push_alias_still_does_not_push(self):
        remote = self._add_remote()

        rc, _, err = _run("--push", cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertIn("legacy alias for --tag; this helper never pushes", err)
        self.assertEqual(_git("tag", "-l", cwd=self.dir)[1], "v0.1.0")
        self.assertEqual(_git("ls-remote", "--tags", remote, cwd=self.dir)[1], "")

    def test_tag_already_on_head_is_left_alone(self):
        self.assertEqual(_git("tag", "-a", "v0.1.0", "-m", "release", cwd=self.dir)[0], 0)
        before = _git("rev-parse", "v0.1.0^{commit}", cwd=self.dir)[1]

        rc, out, err = _run(cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertIn("already exists on HEAD", err)
        self.assertIn("nothing to create", out)
        after = _git("rev-parse", "v0.1.0^{commit}", cwd=self.dir)[1]
        self.assertEqual(before, after, "the dry run moved the tag")

    def test_beta_version_is_accepted_and_never_moves_latest(self):
        _write(os.path.join(self.dir, "VERSION"), "0.1.0-beta.1\n")
        self._commit("beta")

        rc, out, err = _run("--tag", cwd=self.dir)

        self.assertEqual(rc, 0, err)
        self.assertIn("channel prerelease, tag v0.1.0-beta.1", err)
        self.assertIn("prerelease publishes only v0.1.0-beta.1 and never moves latest", err)
        self.assertEqual(_git("tag", "-l", cwd=self.dir)[1], "v0.1.0-beta.1")

    def test_tag_on_another_commit_is_refused(self):
        self.assertEqual(_git("tag", "-a", "v0.1.0", "-m", "release", cwd=self.dir)[0], 0)
        _write(os.path.join(self.dir, "later.txt"), "more\n")
        self.assertEqual(_git("add", "later.txt", cwd=self.dir)[0], 0)
        self.assertEqual(_git("commit", "-q", "-m", "second", cwd=self.dir)[0], 0)

        rc, _, err = _run(cwd=self.dir)

        self.assertEqual(rc, 1)
        self.assertIn("bump VERSION instead of moving a released tag", err)

    def test_dirty_tree_is_fatal_for_tag_creation_but_warns_on_dry_run(self):
        _write(os.path.join(self.dir, "dirty.txt"), "uncommitted\n")

        rc, _, err = _run("--tag", cwd=self.dir)
        self.assertEqual(rc, 1)
        self.assertIn("uncommitted changes", err)
        self.assertEqual(_git("tag", "-l", cwd=self.dir)[1], "")

        rc, _, err = _run(cwd=self.dir)
        self.assertEqual(rc, 0, err)
        self.assertIn("warning: working tree has uncommitted changes", err)


if __name__ == "__main__":
    unittest.main()
