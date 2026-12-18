#!/usr/bin/env python3
"""One release version, one source: VERSION and the packed player-ui package.

    pytest test/test_version_sync.py -q

`VERSION` is the release the image tag, /api/health and git tag are cut from.
`packages/player-ui/package.json` is what `npm pack` stamps into the tarball
consumers vendor, so the two must never drift: `scripts/bump.mjs` is the only
writer that updates both in one step, and this file fails the moment they
diverge (the gate's step 0b refuses to build on the same mismatch).
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
VERSION_FILE = os.path.join(ROOT, "VERSION")
PLAYER_PKG = os.path.join(ROOT, "packages", "player-ui", "package.json")
BUMP = os.path.join(ROOT, "scripts", "bump.mjs")
SEMVER = re.compile(r"^\d+\.\d+\.\d+(-beta\.\d+)?$")


def _read_version(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read().strip()


def _player_version(path: str = PLAYER_PKG) -> str:
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)["version"]


class VersionAlignmentTest(unittest.TestCase):
    def test_version_is_release_semver(self):
        version = _read_version(VERSION_FILE)
        self.assertRegex(version, SEMVER)

    def test_prerelease_semver_is_accepted(self):
        self.assertRegex("0.7.0-beta.1", SEMVER)

    def test_version_and_player_ui_package_match(self):
        self.assertEqual(
            _player_version(),
            _read_version(VERSION_FILE),
            "VERSION and packages/player-ui/package.json diverged: "
            "run `node scripts/bump.mjs <version>` so both say the same release",
        )


class BumpScriptTest(unittest.TestCase):
    """`scripts/bump.mjs` is the single writer for both version claims."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="bump-sync-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        os.makedirs(os.path.join(self.dir, "scripts"))
        os.makedirs(os.path.join(self.dir, "packages", "player-ui"))
        shutil.copyfile(BUMP, os.path.join(self.dir, "scripts", "bump.mjs"))
        self.version_file = os.path.join(self.dir, "VERSION")
        self.pkg_file = os.path.join(self.dir, "packages", "player-ui", "package.json")
        with open(self.version_file, "w", encoding="utf-8") as fh:
            fh.write("0.1.0\n")
        with open(self.pkg_file, "w", encoding="utf-8") as fh:
            json.dump({"name": "@ravileal/liveplay-player", "version": "0.0.9"},
                      fh, indent=2)
            fh.write("\n")

    def _run(self, *args):
        return subprocess.run(
            ["node", os.path.join(self.dir, "scripts", "bump.mjs"), *args],
            cwd=self.dir, capture_output=True, text=True, timeout=60,
        )

    def test_bump_aligns_both_files(self):
        result = self._run("v1.2.3-beta.4")

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(_read_version(self.version_file), "1.2.3-beta.4")
        self.assertEqual(_player_version(self.pkg_file), "1.2.3-beta.4")

    def test_bad_version_is_refused_and_writes_nothing(self):
        result = self._run("not-a-version")

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(_read_version(self.version_file), "0.1.0")
        self.assertEqual(_player_version(self.pkg_file), "0.0.9")


if __name__ == "__main__":
    unittest.main()
