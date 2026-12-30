from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from state_engine.definition import StatechartError, lint_statechart, validate_statechart

MODULE_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = MODULE_ROOT / "contract"
CHARTS_DIR = CONTRACT_DIR / "charts"


def read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def valid_chart() -> dict:
    return {
        "id": "fixture",
        "version": 1,
        "initial": "idle",
        "events": ["GO"],
        "channels": {"work": {}},
        "states": {
            "idle": {},
            "done": {},
        },
        "transitions": [
            {
                "from": "idle",
                "event": "GO",
                "target": "done",
                "effects": [{"op": "do-work", "channel": "work", "key": "job", "args": {}}],
            }
        ],
    }


INVALID_CASES = [
    (
        "unknown transition target",
        "UNKNOWN_TARGET",
        "transitions[0].target",
        lambda chart: chart["transitions"][0].__setitem__("target", "missing"),
    ),
    (
        "undeclared event",
        "UNKNOWN_EVENT",
        "transitions[0].event",
        lambda chart: chart["transitions"][0].__setitem__("event", "NOPE"),
    ),
    (
        "undeclared channel",
        "UNKNOWN_CHANNEL",
        "transitions[0].effects[0].channel",
        lambda chart: chart["transitions"][0]["effects"][0].__setitem__("channel", "other"),
    ),
    (
        "missing chart initial state",
        "MISSING_INITIAL",
        "initial",
        lambda chart: chart.pop("initial"),
    ),
    (
        "missing substate initial state",
        "MISSING_INITIAL",
        "states.loading.initial",
        lambda chart: chart["states"].__setitem__("loading", {"substates": {"one": {}}}),
    ),
    (
        "effect without op",
        "MISSING_EFFECT_OP",
        "transitions[0].effects[0].op",
        lambda chart: chart["transitions"][0]["effects"][0].pop("op"),
    ),
    (
        "unknown guard name",
        "UNKNOWN_GUARD",
        "transitions[0].guard",
        lambda chart: chart["transitions"][0].__setitem__("guard", "nope"),
    ),
    (
        "invalid guard op",
        "INVALID_GUARD",
        "guards.bad.op",
        lambda chart: chart.__setitem__("guards", {"bad": {"op": "eval", "path": "payload.value"}}),
    ),
]


def test_valid_chart_is_accepted_and_lint_does_not_mutate_input() -> None:
    chart = valid_chart()
    before = copy.deepcopy(chart)
    assert lint_statechart(chart) == []
    validate_statechart(chart)
    assert chart == before


def test_v1_accepts_declarative_guards_eq_ne_exists_in() -> None:
    chart = valid_chart()
    chart["guards"] = {
        "equals": {"op": "eq", "path": "payload.mode", "value": "play"},
        "differs": {"op": "ne", "path": "payload.mode", "value": "idle"},
        "exists": {"op": "exists", "path": "payload.position"},
        "member": {"op": "in", "path": "payload.kind", "values": ["network", "timeout"]},
    }
    assert lint_statechart(chart) == []


@pytest.mark.parametrize(
    ("name", "code", "path", "mutate"),
    INVALID_CASES,
    ids=[case[0] for case in INVALID_CASES],
)
def test_invalid_chart_is_rejected_with_stable_code(name, code, path, mutate) -> None:
    chart = valid_chart()
    mutate(chart)
    before = copy.deepcopy(chart)

    assert lint_statechart(chart) == [{"code": code, "path": path}]
    with pytest.raises(StatechartError) as excinfo:
        validate_statechart(chart)
    assert excinfo.value.code == code
    assert excinfo.value.path == path
    assert str(excinfo.value)
    assert chart == before


def test_reference_chart_client_player_loads_and_validates() -> None:
    chart = read_json(CHARTS_DIR / "client-player.json")
    assert lint_statechart(chart) == []
    validate_statechart(chart)

    assert chart["id"] == "clientPlayer"
    assert chart["version"] == 1
    assert chart["initial"] == "idle"
    assert sorted(chart["states"]) == [
        "ended",
        "error",
        "idle",
        "loading",
        "ready",
        "seeking",
        "stalled",
    ]
    assert sorted(chart["states"]["loading"]["substates"]) == ["buffering", "manifest"]
    assert chart["states"]["loading"]["initial"] == "manifest"
    assert sorted(chart["states"]["ready"]["substates"]) == ["paused", "playing"]
    assert chart["states"]["ready"]["initial"] == "playing"
    assert sorted(chart["states"]["seeking"]["substates"]) == ["requesting", "waiting"]
    assert chart["states"]["seeking"]["initial"] == "requesting"
    assert sorted(chart["events"]) == [
        "BUFFER_EMPTY",
        "BUFFER_READY",
        "DISPOSE",
        "ENDED",
        "FAILED",
        "LOAD",
        "MANIFEST_READY",
        "PAUSE",
        "PLAY",
        "SEEK",
        "SEGMENT_PENDING",
        "SEGMENT_READY",
    ]
    assert sorted(chart["channels"]) == [
        "manifest",
        "playback",
        "prefetch",
        "seek",
        "session",
    ]

    seek = [item for item in chart["transitions"] if item["event"] == "SEEK"]
    assert seek
    for transition in seek:
        assert transition["startsEpoch"] is True
        assert any(effect["channel"] == "seek" for effect in transition["effects"])
        assert transition["guard"] in chart["guards"]


def test_reference_chart_server_delivery_loads_and_validates() -> None:
    chart = read_json(CHARTS_DIR / "server-delivery.json")
    assert lint_statechart(chart) == []
    validate_statechart(chart)

    assert chart["id"] == "serverDelivery"
    assert chart["version"] == 1
    assert chart["initial"] == "idle"
    assert sorted(chart["states"]) == [
        "cancelled",
        "checking",
        "failed",
        "idle",
        "producing",
        "serving",
    ]
    assert sorted(chart["states"]["producing"]["substates"]) == ["running", "throttled"]
    assert chart["states"]["producing"]["initial"] == "running"
    assert sorted(chart["events"]) == [
        "CANCEL",
        "CHECK_MISSING",
        "CHECK_READY",
        "FAIL",
        "REQUEST",
        "RESET",
        "SEGMENT_READY",
        "THROTTLE_PAUSE",
        "THROTTLE_RESUME",
    ]

    cancel = next(
        item
        for item in chart["transitions"]
        if item["from"] == "producing" and item["event"] == "CANCEL"
    )
    assert cancel["target"] == "cancelled"
