#!/usr/bin/env python3
"""`.github/workflows/release.yml` is a historical, disabled reference.

    pytest test/test_release_workflow.py -q

GitHub Actions is disabled in this repo and is NOT the release/deploy path:
publication runs in the media-stack hub pipeline (`nrv pipeline run` / hub
API). The old tag-triggered workflow used to publish the image and create a
GitHub release automatically; it must stay disabled so no tag/push can ever
publish implicitly:

* manual trigger only (`workflow_dispatch`) — no push, tag, branch, PR or
  release event;
* every job is disabled with `if: false`;
* no active publish/promote/release/deploy step (no registry push, no
  `latest`/mutable tag movement, no GitHub release, no deploy);
* the canonical hub-pipeline policy is documented in the file:
  common=local, exact immutable version tag, `GHCR_TOKEN` from the hub
  environment, clean-daemon smoke via `scripts/smoke_published_image.py`,
  and separate `latest` promotion only for stable releases after green smoke;
* README/CONTRACT document the same historical + pipeline path.
"""

from __future__ import annotations

import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "release.yml")
README = os.path.join(ROOT, "README.md")
CONTRACT = os.path.join(ROOT, "CONTRACT.md")


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _jobs(text: str) -> dict[str, str]:
    """Top-level jobs under `jobs:` keyed by name (2-space indented keys)."""
    section = text.split("\njobs:\n", 1)[1]
    jobs = {}
    for match in re.finditer(
        r"^  ([A-Za-z0-9_-]+):\n(.*?)(?=^  [A-Za-z0-9_-]+:\n|\Z)",
        section,
        re.MULTILINE | re.DOTALL,
    ):
        jobs[match.group(1)] = match.group(2)
    if not jobs:
        raise AssertionError("no jobs found in release.yml")
    return jobs


class ReleaseWorkflowPolicyTest(unittest.TestCase):
    def setUp(self):
        self.text = _read(WORKFLOW)

    def test_actions_is_documented_as_disabled_not_deploy(self):
        self.assertIn("HISTORICAL / DISABLED REFERENCE", self.text)
        self.assertIn("GitHub Actions is disabled", self.text)
        self.assertIn("NOT the release/deploy path", self.text)

    def test_trigger_is_manual_only_no_tag_or_push_publish(self):
        self.assertRegex(
            self.text,
            r"\non:\n(?:  #.*\n)*  workflow_dispatch:\n",
        )
        self.assertNotRegex(self.text, r"\n  push:\n")
        self.assertNotRegex(self.text, r"\n  tags:\n")
        self.assertNotIn("branches:", self.text)
        self.assertNotIn("pull_request", self.text)
        self.assertNotRegex(self.text, r"\n  release:\n")
        self.assertNotIn("GITHUB_REF_NAME", self.text)

    def test_every_job_is_disabled_with_if_false(self):
        jobs = _jobs(self.text)
        self.assertIn("historical-disabled", jobs)
        for name, block in jobs.items():
            self.assertIn(
                "\n    if: false\n",
                "\n" + block,
                "job %r must be disabled with if: false" % name,
            )

    def test_no_active_publish_promote_or_release_mechanics(self):
        forbidden = [
            "docker/build-push-action",
            "push: true",
            "docker/login-action",
            "docker buildx imagetools create",
            "gh release create",
            "packages: write",
            "contents: write",
            "secrets.GITHUB_TOKEN",
        ]
        for token in forbidden:
            self.assertNotIn(token, self.text,
                             "disabled workflow must not carry active publishing: %r" % token)
        # No implicit latest or mutable tag pushes in the historical stub.
        self.assertNotIn("imagetools", self.text)
        self.assertNotIn("ghcr.io", self.text)

    def test_points_to_canonical_hub_pipeline_policy(self):
        for needle in (
            "hub pipeline",
            "nrv pipeline run",
            "GHCR_TOKEN",
            "WITH_LOCAL_TRANSLATION=0",
            "common builds",
            "stay local",
            "vX.Y.Z",
            "vX.Y.Z-beta.N",
            "immutable",
            "sha-*",
            "beta",
            "latest",
            "smoke_published_image.py",
            "clean",
            "separate",
            "prerelease",
        ):
            self.assertIn(needle, self.text, "workflow must document pipeline policy: %r" % needle)

    def test_no_deploy_job_or_step(self):
        for name in ("deploy", "rollback", "provision"):
            self.assertNotIn(name, _jobs(self.text))
        self.assertNotIn("docker compose up", self.text)
        self.assertNotIn("docker stack deploy", self.text)
        self.assertNotIn("/opt/stacks", self.text)


class ReleaseDocsPolicyTest(unittest.TestCase):
    def test_readme_points_to_historical_workflow_and_hub_pipeline(self):
        text = _read(README)
        self.assertIn("pipeline do hub", text)
        self.assertIn("referência histórica", text)
        self.assertIn("workflow_dispatch", text)
        self.assertIn("scripts/release.sh", text)
        self.assertNotIn("job `smoke` do workflow", text)
        # Local dev/build instructions stay documented.
        self.assertIn("docker compose up -d --build", text)
        self.assertIn("node scripts/gate.sh", text)

    def test_contract_points_to_historical_workflow_and_hub_pipeline(self):
        text = _read(CONTRACT)
        self.assertIn("pipeline do hub", text)
        self.assertIn("referência histórica", text)
        self.assertIn("desligad", text)
        self.assertIn("scripts/smoke_published_image.py", text)


if __name__ == "__main__":
    unittest.main()
