from __future__ import annotations

import copy
import json
import math
from dataclasses import FrozenInstanceError
from pathlib import Path

import pytest

from state_engine.definition import (
    StatechartError,
    create_definition,
    lint_statechart,
    load_definition,
    parse_chart_json,
    resolve_effect_key,
    state_path,
    validate_statechart,
)

MODULE_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = MODULE_ROOT / "contract"
CHARTS_DIR = CONTRACT_DIR / "charts"
FIXTURES_DIR = CONTRACT_DIR / "vectors" / "fixtures"


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def valid_chart() -> dict:
    return {
        "id": "fixture",
        "version": 1,
        "initial": "idle",
        "events": ["GO"],
        "channels": {"work": {}},
        "states": {"idle": {}, "done": {}},
        "transitions": [{"from": "idle", "event": "GO", "target": "done"}],
    }


FIXTURE_FILES = sorted(FIXTURES_DIR.glob("*.json"))


@pytest.mark.parametrize(
    "fixture_file",
    FIXTURE_FILES,
    ids=[path.stem for path in FIXTURE_FILES],
)
def test_shared_fixture_matches_expected_code_and_path(fixture_file: Path) -> None:
    fixture = read_json(fixture_file)
    if "raw" in fixture:
        with pytest.raises(StatechartError) as excinfo:
            parse_chart_json(fixture["raw"])
        assert excinfo.value.code == fixture["expect"]["code"]
        assert excinfo.value.path == fixture["expect"]["path"]
        assert str(excinfo.value)
        return

    chart = copy.deepcopy(fixture["chart"])
    before = copy.deepcopy(chart)
    expect = fixture["expect"]
    expected = expect if isinstance(expect, list) else [expect]
    assert lint_statechart(chart) == expected
    if not expected:
        validate_statechart(chart)
    else:
        with pytest.raises(StatechartError) as excinfo:
            validate_statechart(chart)
        assert excinfo.value.code == expected[0]["code"]
        assert excinfo.value.path == expected[0]["path"]
        assert str(excinfo.value)
    assert chart == before


def test_create_definition_validates_reference_charts_without_mutating_input() -> None:
    charts = [
        read_json(CHARTS_DIR / "client-player.json"),
        read_json(CHARTS_DIR / "server-delivery.json"),
    ]
    before = copy.deepcopy(charts)

    definition = create_definition(charts)
    assert definition.contract_version == 1
    assert sorted(definition.charts) == ["clientPlayer", "serverDelivery"]
    assert charts == before

    with pytest.raises(FrozenInstanceError):
        definition.contract_version = 2  # type: ignore[misc]
    with pytest.raises(FrozenInstanceError):
        definition.charts = {}  # type: ignore[misc]


def test_create_definition_accepts_chart_map_rejects_duplicates_and_merges_guards() -> None:
    chart = valid_chart()
    shared = {"hasValue": {"op": "exists", "path": "payload.value"}}
    definition = create_definition({"fixture": chart}, guards=shared)
    assert definition.charts["fixture"]["guards"]["hasValue"]["op"] == "exists"
    assert definition.guards["hasValue"]["op"] == "exists"
    assert "guards" not in chart

    guarded = valid_chart()
    guarded["transitions"][0]["guard"] = "hasValue"
    from_shared = create_definition([guarded], guards=shared)
    assert from_shared.charts["fixture"]["transitions"][0]["guard"] == "hasValue"

    with pytest.raises(StatechartError) as excinfo:
        create_definition([valid_chart(), valid_chart()])
    assert excinfo.value.code == "DUPLICATE_CHART_ID"
    assert excinfo.value.path == "id"

    with pytest.raises(StatechartError) as excinfo:
        create_definition([valid_chart()], guards={"bad": {"op": "eval", "path": "payload.x"}})
    assert excinfo.value.code == "INVALID_GUARD"
    assert excinfo.value.path == "guards.bad.op"

    with pytest.raises(StatechartError) as excinfo:
        create_definition("nope")
    assert excinfo.value.code == "INVALID_CHART"
    assert excinfo.value.path == "charts"


def test_state_path_resolves_nested_states_and_rejects_unknown() -> None:
    definition = load_definition(CONTRACT_DIR)

    ready = state_path(definition, "clientPlayer", "ready")
    assert ready["chart_id"] == "clientPlayer"
    assert ready["path"] == "ready"
    assert ready["parent"] is None
    assert ready["initial"] == "ready.playing"
    assert ready["children"] == ["ready.playing", "ready.paused"]

    playing = state_path(definition, "clientPlayer", "ready.playing")
    assert playing["parent"] == "ready"
    assert playing["initial"] is None
    assert playing["children"] == []

    with pytest.raises(StatechartError) as excinfo:
        state_path(definition, "missing", "ready")
    assert excinfo.value.code == "UNKNOWN_CHART"
    assert excinfo.value.path == "missing"

    with pytest.raises(StatechartError) as excinfo:
        state_path(definition, "clientPlayer", "ready.missing")
    assert excinfo.value.code == "UNKNOWN_STATE"
    assert excinfo.value.path == "ready.missing"


def test_load_definition_reads_contract_charts_and_reports_bad_json(tmp_path: Path) -> None:
    definition = load_definition(CONTRACT_DIR)
    assert sorted(definition.charts) == ["clientPlayer", "serverDelivery"]

    malformed = tmp_path / "malformed"
    (malformed / "charts").mkdir(parents=True)
    (malformed / "charts" / "broken.json").write_text('{"id": ', encoding="utf-8")
    with pytest.raises(StatechartError) as excinfo:
        load_definition(malformed)
    assert excinfo.value.code == "INVALID_JSON"
    assert excinfo.value.path == "$"

    duplicate = tmp_path / "duplicate"
    (duplicate / "charts").mkdir(parents=True)
    (duplicate / "charts" / "dup.json").write_text(
        '{"id":"x","version":1,"initial":"a","initial":"b","events":["GO"],'
        '"channels":{},"states":{"a":{},"b":{}},'
        '"transitions":[{"from":"a","event":"GO","target":"b"}]}',
        encoding="utf-8",
    )
    with pytest.raises(StatechartError) as excinfo:
        load_definition(duplicate)
    assert excinfo.value.code == "DUPLICATE_KEY"
    assert excinfo.value.path == "initial"

    with pytest.raises(StatechartError) as excinfo:
        load_definition(tmp_path / "missing")
    assert excinfo.value.code == "MISSING_CONTRACT_FILE"
    assert excinfo.value.path == "charts"


def test_hierarchy_cycle_in_memory_is_rejected_without_looping() -> None:
    chart = valid_chart()
    chart["states"]["idle"] = {"initial": "idle"}
    chart["states"]["idle"]["substates"] = chart["states"]
    assert lint_statechart(chart) == [
        {"code": "HIERARCHY_CYCLE", "path": "states.idle.substates"}
    ]
    with pytest.raises(StatechartError) as excinfo:
        validate_statechart(chart)
    assert excinfo.value.code == "HIERARCHY_CYCLE"
    assert excinfo.value.path == "states.idle.substates"


def test_key_from_segments_must_match_schema() -> None:
    for key_from in (
        "payload.bad-segment",
        "payload.seg/1",
        "payload.é",
        "payload.seg.",
        "payload..seg",
    ):
        chart = valid_chart()
        chart["channels"]["work"] = {"keyFrom": key_from}
        chart["transitions"][0]["effects"] = [{"op": "do-work", "channel": "work", "args": {}}]
        assert lint_statechart(chart) == [
            {"code": "INVALID_CHART", "path": "channels.work.keyFrom"}
        ]

    for key_from in ("payload.seg", "payload.seg_1", "payload.seg1.part2"):
        chart = valid_chart()
        chart["channels"]["work"] = {"keyFrom": key_from}
        chart["transitions"][0]["effects"] = [{"op": "do-work", "channel": "work", "args": {}}]
        assert lint_statechart(chart) == []


def test_chart_version_accepts_only_numeric_one_and_rejects_bool_string_other_numbers() -> None:
    for version in (1, 1.0):
        chart = valid_chart()
        chart["version"] = version
        assert lint_statechart(chart) == []
        validate_statechart(chart)

    for version in (2, 0, 1.5, True, False, "1", None, 10**400):
        chart = valid_chart()
        chart["version"] = version
        assert lint_statechart(chart) == [{"code": "INVALID_CHART", "path": "version"}]

    raw = json.dumps(valid_chart()).replace('"version": 1', '"version": 1.0')
    parsed = parse_chart_json(raw)
    assert parsed["version"] == 1.0
    assert lint_statechart(parsed) == []

    huge_raw = json.dumps(valid_chart()).replace('"version": 1', '"version": ' + "1" + "0" * 400)
    huge_parsed = parse_chart_json(huge_raw)
    assert huge_parsed["version"] == 10**400
    assert lint_statechart(huge_parsed) == [{"code": "INVALID_CHART", "path": "version"}]


def test_resolve_effect_key_formats_numbers_and_rejects_non_finite() -> None:
    effect = {"op": "do-work", "channel": "work"}
    channels = {"work": {"keyFrom": "payload.value"}}

    def key(value: object) -> str:
        return resolve_effect_key(effect, channels, {"type": "GO", "payload": {"value": value}})

    assert key("abc") == "abc"
    assert key(1.0) == "1"
    assert key(12.5) == "12.5"
    assert key(1000.0) == "1000"
    assert key(-0.0) == "0"
    assert key(0) == "0"

    boundaries = [
        (1e-5, "0.00001"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (1e20, "100000000000000000000"),
        (1e21, "1e+21"),
        (9007199254740992, "9007199254740992"),
        (9007199254740993, "9007199254740992"),
        (123456789012345678901, "123456789012345680000"),
        (-1e-7, "-1e-7"),
    ]
    for value, expected in boundaries:
        assert key(value) == expected, f"number {value!r}"

    for value in (math.nan, math.inf, -math.inf, True, None, {}, []):
        with pytest.raises(StatechartError) as excinfo:
            key(value)
        assert excinfo.value.code == "MISSING_EFFECT_KEY"
        assert excinfo.value.path == "key"
