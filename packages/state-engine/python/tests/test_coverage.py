from __future__ import annotations

import copy
import json
import shutil
import subprocess
from pathlib import Path

MODULE_ROOT = Path(__file__).resolve().parents[2]
SCENARIOS_DIR = MODULE_ROOT / "test-harness" / "scenarios"
COVERAGE_SCRIPT = MODULE_ROOT / "scripts" / "check-coverage.mjs"

REDUCER_LINE = (
    "coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0"
)
JOURNEY_LINE = (
    "journeys: scenarios=33 transitions_required=34 transitions_covered=34 missing=0"
)


def run_coverage(*extra_args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["node", str(COVERAGE_SCRIPT), *extra_args],
        cwd=MODULE_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )


def with_scenarios_copy(tmp_path: Path, mutate) -> subprocess.CompletedProcess[str]:
    scenarios_dir = tmp_path / "scenarios"
    shutil.copytree(SCENARIOS_DIR, scenarios_dir)
    catalog_file = scenarios_dir / "catalog.json"
    catalog = json.loads(catalog_file.read_text(encoding="utf-8"))
    mutate(catalog, scenarios_dir)
    catalog_file.write_text(
        json.dumps(catalog, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return run_coverage("--scenarios-dir", str(scenarios_dir))


def _transition_id(transition: dict) -> str:
    return ":".join(
        [
            transition["chart"],
            transition["from"],
            transition["event"],
            transition["target"],
        ]
    )


def test_check_coverage_reports_reducer_and_journey_counters_deterministically() -> None:
    first = run_coverage()
    assert first.returncode == 0, first.stderr or first.stdout
    assert first.stderr == ""
    assert first.stdout.strip() == f"{REDUCER_LINE}\n{JOURNEY_LINE}"

    second = run_coverage()
    assert second.returncode == 0
    assert second.stdout == first.stdout
    assert second.stderr == ""


def test_catalog_validator_accepts_committed_catalog_and_rejects_malformed() -> None:
    from journey_harness import JourneyValidationError, load_catalog, validate_catalog

    catalog = load_catalog(SCENARIOS_DIR)
    assert validate_catalog(catalog) is catalog
    assert catalog["version"] == 1
    assert [journey["id"] for journey in catalog["journeys"]] == [
        f"J{index}" for index in range(1, 12)
    ]
    assert catalog["required_transitions"]
    j11 = next(journey for journey in catalog["journeys"] if journey["id"] == "J11")
    assert j11["test_charts"] == ["clientPrefetch", "serverPrefetch"]
    assert j11["transitions"] == []

    def broken(mutate):
        value = copy.deepcopy(catalog)
        mutate(value)
        return value

    cases = [
        broken(lambda c: c.__setitem__("version", 2)),
        broken(lambda c: c["journeys"][0].__setitem__("extra", True)),
        broken(lambda c: c["journeys"][0].__setitem__("id", "J12")),
        broken(lambda c: c["journeys"][1].__setitem__("id", "J1")),
        broken(lambda c: c["journeys"][0].pop("sides")),
        broken(lambda c: c["journeys"][0].__setitem__("sides", ["client", "desktop"])),
        broken(lambda c: c["journeys"][0].__setitem__("scenarios", [])),
        broken(lambda c: c["journeys"][0]["scenarios"].append(c["journeys"][0]["scenarios"][0])),
        broken(lambda c: c["journeys"][0]["transitions"][0].pop("target")),
        broken(lambda c: c["journeys"][0]["transitions"][0].__setitem__("guard", "x")),
        broken(lambda c: c.__setitem__("required_transitions", [])),
        broken(
            lambda c: c["required_transitions"].append(
                copy.deepcopy(c["required_transitions"][0])
            )
        ),
        broken(lambda c: c["journeys"][10].__setitem__("test_charts", "clientPrefetch")),
    ]
    for case in cases:
        try:
            validate_catalog(case)
        except JourneyValidationError:
            continue
        raise AssertionError(f"validate_catalog accepted malformed catalog: {case}")


def test_removing_a_transition_claim_yields_missing_and_names_the_id(
    tmp_path: Path,
) -> None:
    transition_id = "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting"

    def mutate(catalog: dict, _scenarios_dir: Path) -> None:
        journey = next(entry for entry in catalog["journeys"] if entry["id"] == "J3")
        before = len(journey["transitions"])
        journey["transitions"] = [
            transition
            for transition in journey["transitions"]
            if _transition_id(transition) != transition_id
        ]
        assert len(journey["transitions"]) == before - 1

    result = with_scenarios_copy(tmp_path, mutate)
    assert result.returncode != 0
    assert result.stdout.strip() == (
        f"{REDUCER_LINE}\n"
        "journeys: scenarios=33 transitions_required=34 "
        "transitions_covered=33 missing=1"
    )
    assert f"coverage: FAIL MISSING_TRANSITION {transition_id}" in result.stderr


def test_removing_a_scenario_yields_missing_and_names_the_scenario(
    tmp_path: Path,
) -> None:
    scenario_id = "client-j1-cold-start"

    def unmap(catalog: dict, _scenarios_dir: Path) -> None:
        journey = next(entry for entry in catalog["journeys"] if entry["id"] == "J1")
        journey["scenarios"] = [
            entry for entry in journey["scenarios"] if entry != scenario_id
        ]

    unmapped = with_scenarios_copy(tmp_path / "unmapped", unmap)
    assert unmapped.returncode != 0
    lines = unmapped.stdout.strip().splitlines()
    assert lines[0] == REDUCER_LINE
    assert lines[1].startswith(
        "journeys: scenarios=32 transitions_required=34 transitions_covered=33 missing="
    )
    assert not lines[1].endswith("missing=0")
    assert scenario_id in unmapped.stderr
    assert "coverage: FAIL MISSING_JOURNEY_SIDE J1:client" in unmapped.stderr

    def remove_file(_catalog: dict, scenarios_dir: Path) -> None:
        (scenarios_dir / f"{scenario_id}.json").unlink()

    removed = with_scenarios_copy(tmp_path / "removed", remove_file)
    assert removed.returncode != 0
    assert f"coverage: FAIL MISSING_SCENARIO {scenario_id}" in removed.stderr
    assert "missing=0" not in removed.stdout.strip().splitlines()[1]


def test_removing_a_journey_yields_missing_and_names_the_id(tmp_path: Path) -> None:
    def mutate(catalog: dict, _scenarios_dir: Path) -> None:
        catalog["journeys"] = [
            journey for journey in catalog["journeys"] if journey["id"] != "J11"
        ]

    result = with_scenarios_copy(tmp_path, mutate)
    assert result.returncode != 0
    assert "coverage: FAIL MISSING_JOURNEY J11" in result.stderr
    assert (
        "journeys: scenarios=31 transitions_required=34 transitions_covered=34 missing="
        in result.stdout
    )
    assert not result.stdout.strip().splitlines()[1].endswith("missing=0")


def test_unknown_transition_and_malformed_catalog_fail_with_stable_codes(
    tmp_path: Path,
) -> None:
    def unknown(catalog: dict, _scenarios_dir: Path) -> None:
        journey = next(entry for entry in catalog["journeys"] if entry["id"] == "J3")
        transition = next(
            entry
            for entry in journey["transitions"]
            if entry["event"] == "SEGMENT_PENDING"
            and entry["from"] == "seeking"
            and entry["target"] == "seeking.waiting"
        )
        transition["target"] = "ghost"

    result = with_scenarios_copy(tmp_path / "unknown", unknown)
    assert result.returncode != 0
    assert (
        "coverage: FAIL UNKNOWN_TRANSITION clientPlayer:seeking:SEGMENT_PENDING:ghost"
        in result.stderr
    )
    assert result.stdout.strip().splitlines()[1].endswith("transitions_covered=33 missing=1")

    def malformed(catalog: dict, _scenarios_dir: Path) -> None:
        catalog["version"] = 2

    bad = with_scenarios_copy(tmp_path / "malformed", malformed)
    assert bad.returncode != 0
    assert "coverage: FAIL INVALID_CATALOG" in bad.stderr


def test_critical_set_is_independent_and_validated_against_charts(
    tmp_path: Path,
) -> None:
    catalog = json.loads((SCENARIOS_DIR / "catalog.json").read_text(encoding="utf-8"))
    required = {_transition_id(transition) for transition in catalog["required_transitions"]}
    assert len(required) == len(catalog["required_transitions"]) == 34
    assert "clientPlayer:idle:LOAD:loading" in required
    assert "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting" in required
    assert "serverDelivery:producing:THROTTLE_PAUSE:producing.throttled" in required
    pause = {
        "chart": "clientPlayer",
        "from": "ready.playing",
        "event": "PAUSE",
        "target": "ready.paused",
    }
    assert _transition_id(pause) not in required

    def missing_critical(fixture: dict, _scenarios_dir: Path) -> None:
        fixture["required_transitions"] = [
            transition
            for transition in fixture["required_transitions"]
            if _transition_id(transition)
            != "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting"
        ]

    removed = with_scenarios_copy(tmp_path / "missing-critical", missing_critical)
    assert removed.returncode != 0
    assert (
        "coverage: FAIL MISSING_CRITICAL_TRANSITION "
        "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting"
        in removed.stderr
    )
    assert not removed.stdout.strip().splitlines()[1].endswith("missing=0")

    def add_non_critical(fixture: dict, _scenarios_dir: Path) -> None:
        fixture["required_transitions"].append(pause)

    added = with_scenarios_copy(tmp_path / "non-critical", add_non_critical)
    assert added.returncode != 0
    assert (
        "coverage: FAIL NON_CRITICAL_TRANSITION "
        "clientPlayer:ready.playing:PAUSE:ready.paused"
        in added.stderr
    )


def test_removing_scenario_step_or_state_assertion_fails_naming_transition(
    tmp_path: Path,
) -> None:
    transition_id = "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting"

    def remove_step(catalog: dict, scenarios_dir: Path) -> None:
        scenario_file = scenarios_dir / "client-j3-seek-beyond-frontier.json"
        scenario = json.loads(scenario_file.read_text(encoding="utf-8"))
        before = len(scenario["steps"])
        scenario["steps"] = [
            step
            for step in scenario["steps"]
            if (step.get("args", {}).get("event") or {}).get("type")
            != "SEGMENT_PENDING"
        ]
        assert len(scenario["steps"]) == before - 1
        scenario_file.write_text(
            json.dumps(scenario, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    removed_step = with_scenarios_copy(tmp_path / "step", remove_step)
    assert removed_step.returncode != 0
    assert (
        f"coverage: FAIL UNVERIFIED_TRANSITION J3:{transition_id}"
        in removed_step.stderr
    )
    assert f"coverage: FAIL MISSING_TRANSITION {transition_id}" in removed_step.stderr
    assert removed_step.stdout.strip().splitlines()[1].endswith(
        "transitions_covered=33 missing=1"
    )

    def remove_assertion(catalog: dict, scenarios_dir: Path) -> None:
        scenario_file = scenarios_dir / "client-j3-seek-beyond-frontier.json"
        scenario = json.loads(scenario_file.read_text(encoding="utf-8"))
        scenario["expect"]["during"].pop("state", None)
        scenario["expect"]["positive"] = [
            rule
            for rule in scenario["expect"]["positive"]
            if not str(rule.get("path", "")).startswith("state.")
        ]
        scenario_file.write_text(
            json.dumps(scenario, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )

    removed_assertion = with_scenarios_copy(tmp_path / "assertion", remove_assertion)
    assert removed_assertion.returncode != 0
    assert (
        f"coverage: FAIL UNVERIFIED_TRANSITION J3:{transition_id}"
        in removed_assertion.stderr
    )
    assert (
        f"coverage: FAIL MISSING_TRANSITION {transition_id}"
        in removed_assertion.stderr
    )
    assert removed_assertion.stdout.strip().splitlines()[1].endswith(
        "transitions_covered=33 missing=1"
    )
