#!/usr/bin/env python3
"""The vendored fixtures are blessed, not remembered.

    pytest test/test_contract_fixtures.py -q

`contracts/player/*.json` is a capture of what this player answers, and its
`HEADER` says which revision of the HTTP surface it was captured from
(`contract:`) and where it came from (`source_repo:`). That header is only
useful if something reads it: bumping `CONTRACT` changes the surface, so the
fixtures are stale until they are re-captured and re-blessed.

This file is that something. It fails when:

* `CONTRACT` was bumped and the header still carries the previous revision;
* a fixture was edited (or half-written) and its digest no longer matches;
* a fixture is on disk but not in the header, or the header names one that is
  missing;
* the provenance was dropped — `source_repo` must name the api commit the copy
  came from.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CONTRACTS = os.path.join(ROOT, "contracts", "player")
HEADER = os.path.join(CONTRACTS, "HEADER")
DIGEST = re.compile(r"^sha256 (\S+): ([0-9a-f]{64})$")
SOURCE = re.compile(r"^anime-tracker@[0-9a-f]{40}$")


def _lines() -> list:
    with open(HEADER, encoding="utf-8") as fh:
        return [line.strip() for line in fh if line.strip() and not line.lstrip().startswith("#")]


def _header() -> dict:
    """`key: value` lines, comments and blanks already dropped, in file order."""
    fields = {}
    for line in _lines():
        key, _, value = line.partition(":")
        fields[key.strip()] = value.strip()
    return fields


def _contract_revision() -> int:
    with open(os.path.join(ROOT, "CONTRACT"), encoding="utf-8") as fh:
        return int(fh.read().strip())


def _digest(name: str) -> str:
    with open(os.path.join(CONTRACTS, name), "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def _fixtures() -> list:
    return sorted(name for name in os.listdir(CONTRACTS) if name.endswith(".json"))


def _blessed_digests() -> dict:
    blessed = {}
    for line in _lines():
        match = DIGEST.match(line)
        if match:
            blessed[match.group(1)] = match.group(2)
    return blessed


def _load(name: str) -> dict:
    with open(os.path.join(CONTRACTS, name), encoding="utf-8") as fh:
        return json.load(fh)


class BlessedFixturesTest(unittest.TestCase):
    def setUp(self):
        self.header = _header()
        self.contract = _contract_revision()
        self.blessed = _blessed_digests()

    def test_the_header_speaks_the_contract_this_build_answers(self):
        self.assertEqual(
            int(self.header.get("contract", "-1")), self.contract,
            "CONTRACT changed without re-blessing contracts/player/*.json: "
            "re-capture both payloads and update `contract:` in contracts/player/HEADER",
        )

    def test_every_fixture_is_blessed_and_every_blessed_file_exists(self):
        self.assertEqual(sorted(self.blessed), _fixtures())

    def test_every_fixture_matches_its_blessed_digest(self):
        for name in _fixtures():
            self.assertEqual(
                self.blessed.get(name), _digest(name),
                "%s was edited without re-blessing: update its sha256 line in "
                "contracts/player/HEADER in the same commit" % name,
            )

    def test_the_provenance_names_the_api_commit_the_copy_came_from(self):
        self.assertRegex(self.header.get("source_repo", ""), SOURCE)
        self.assertEqual(self.header.get("source_path"), "contracts/player")

    def test_both_payloads_still_parse_and_keep_their_top_level_shape(self):
        torrents = _load("torrents.v1.json")
        subtitles = _load("subtitle-info.v1.json")
        self.assertIsInstance(torrents["torrents"], list)
        self.assertEqual(list(torrents["torrents"][0])[:3], ["hash", "id", "name"])
        self.assertEqual(
            list(subtitles),
            ["tracks", "ptbr", "default", "default_index", "default_lang",
             "translate", "source"],
        )


if __name__ == "__main__":
    unittest.main()
