#!/usr/bin/env python3
"""`.github/workflows/release.yml` stays aligned with the publish contract.

    pytest test/test_release_workflow.py -q

Actions is disabled in this repo and is NOT the release/deploy path (the hub
pipeline is). The workflow file is kept as a reference, so its policy is
pinned here without executing it:

* only release/prerelease tags trigger it (no branch/common-build trigger);
* the publish step pushes ONLY the exact immutable `vX.Y.Z`/`vX.Y.Z-beta.N`
  tag — no `sha-*`, no mutable `beta`, no `latest`;
* a separate `smoke` job (needs publish) runs the external-ffmpeg player smoke
  and the exact-digest `/api/health` version/contract check;
* a separate `promote` job (needs publish + smoke) moves `latest` only for
  stable (`prerelease == 'false'`) from the smoked digest and confirms it;
* GitHub release creation happens after green smoke, never in the build job;
* there is no deploy job/step and no workflow_dispatch trigger.
"""

from __future__ import annotations

import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
WORKFLOW = os.path.join(ROOT, ".github", "workflows", "release.yml")


def _text() -> str:
    with open(WORKFLOW, encoding="utf-8") as fh:
        return fh.read()


def _job(text: str, name: str) -> str:
    """The YAML block of one top-level job (2-space indented key)."""
    match = re.search(r"^  %s:\n(.*?)(?=^  [A-Za-z0-9_-]+:\n|\Z)" % re.escape(name),
                      text, re.MULTILINE | re.DOTALL)
    if not match:
        raise AssertionError("job %r not found in release.yml" % name)
    return match.group(1)


class ReleaseWorkflowPolicyTest(unittest.TestCase):
    def setUp(self):
        self.text = _text()

    def test_actions_is_documented_as_disabled_not_deploy(self):
        self.assertIn("GitHub Actions is disabled", self.text)
        self.assertIn("NOT the release/deploy path", self.text)

    def test_trigger_is_release_tags_only(self):
        # Only push.tags: v* — no branch/pull_request/common build trigger.
        self.assertRegex(self.text, r'on:\n  push:\n    tags:\n      - "v\*"')
        self.assertNotIn("branches:", self.text)
        self.assertNotIn("workflow_dispatch", self.text)
        self.assertNotIn("pull_request", self.text)

    def test_publish_pushes_only_the_exact_immutable_tag(self):
        publish = _job(self.text, "publish")
        self.assertIn("push: true", publish)
        self.assertIn("WITH_LOCAL_TRANSLATION=0", publish)
        self.assertRegex(
            publish,
            r"tags:\s*\|\s*\n\s*ghcr\.io/\$\{\{ steps\.version\.outputs\.owner \}\}/liveplay:\$\{\{ steps\.version\.outputs\.tag \}\}",
        )
        # No mutable/sha tags in the publish job at all.
        self.assertNotIn("sha-", publish)
        self.assertNotIn(":beta", publish)
        self.assertNotIn(":latest", publish)
        self.assertNotIn("liveplay:latest", publish)
        # Labels/version args are carried.
        self.assertIn("org.opencontainers.image.version", publish)
        self.assertIn("org.opencontainers.image.revision", publish)
        self.assertIn("liveplay.contract", publish)
        # Gate runs before build; version/package alignment is checked.
        self.assertIn("node scripts/gate.sh", publish)
        self.assertIn("packages/player-ui/package.json", publish)
        self.assertLess(publish.index("node scripts/gate.sh"),
                        publish.index("docker/build-push-action"))

    def test_smoke_job_runs_the_published_image_with_external_ffmpeg(self):
        smoke = _job(self.text, "smoke")
        self.assertIn("needs: publish", smoke)
        # The smoke must exercise the published image pulled by exact digest
        # (and verify the exact tag), not the checkout on the host.
        self.assertIn("scripts/smoke_published_image.py", smoke)
        self.assertIn('--digest "$DIGEST"', smoke)
        self.assertIn('--tag "$TAG"', smoke)
        self.assertIn('--version "$VERSION"', smoke)
        self.assertIn('--contract "$CONTRACT"', smoke)
        self.assertIn('--ffmpeg-dir "$RUNNER_TEMP/ffmpeg-static"', smoke)
        self.assertIn("REPO: ghcr.io/${{ needs.publish.outputs.owner }}/liveplay", smoke)
        self.assertIn("docker/login-action", smoke)
        self.assertIn("ffmpeg-release-amd64-static.tar.xz", smoke)
        self.assertNotIn("python3 test/test_player_smoke.py", smoke,
                         "workflow smoke must not run only against the checkout")

    def test_latest_is_promoted_separately_only_for_stable_after_smoke(self):
        promote = _job(self.text, "promote")
        self.assertIn("needs: [publish, smoke]", promote)
        self.assertIn("needs.publish.outputs.prerelease == 'false'", promote)
        self.assertIn("docker buildx imagetools create", promote)
        self.assertIn(":latest", promote)
        self.assertIn("${DIGEST}", promote)
        self.assertIn("imagetools inspect", promote)
        # The promote job does not rebuild or push the version tag.
        self.assertNotIn("docker/build-push-action", promote)

    def test_release_is_created_only_after_smoke(self):
        release = _job(self.text, "release")
        self.assertIn("needs: [publish, smoke, promote]", release)
        self.assertIn("needs.smoke.result == 'success'", release)
        self.assertIn("gh release create", release)
        publish = _job(self.text, "publish")
        self.assertNotIn("gh release create", publish)

    def test_no_deploy_job_or_step(self):
        for name in ("deploy", "rollback", "provision"):
            with self.assertRaises(AssertionError):
                _job(self.text, name)
        self.assertNotIn("docker compose up", self.text)
        self.assertNotIn("docker stack deploy", self.text)
        self.assertNotIn("/opt/stacks", self.text)


if __name__ == "__main__":
    unittest.main()
