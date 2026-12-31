from __future__ import annotations

import copy
import re
from dataclasses import FrozenInstanceError, fields
from pathlib import Path

import pytest

from state_engine.definition import load_definition
from state_engine.strategies import (
    Strategy,
    StrategyNotFound,
    create_strategies,
    player_strategies,
    server_strategies,
)

MODULE_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = MODULE_ROOT / "contract"
STRATEGIES_SOURCE = Path(__file__).resolve().parents[1] / "state_engine" / "strategies.py"
definition = load_definition(CONTRACT_DIR)

PLAYER_VIEW_KEYS = [
    "state",
    "status",
    "spinner",
    "controls",
    "canPlay",
    "canPause",
    "canSeek",
    "canRetry",
    "ended",
    "failed",
]
SERVER_VIEW_KEYS = [
    "state",
    "status",
    "serving",
    "producing",
    "throttled",
    "cancelled",
    "failed",
    "canRequest",
    "canCancel",
]


def player_view(status: str, **overrides: object) -> dict:
    view = {
        "status": status,
        "spinner": False,
        "controls": False,
        "canPlay": False,
        "canPause": False,
        "canSeek": False,
        "canRetry": False,
        "ended": False,
        "failed": False,
    }
    view.update(overrides)
    return view


PLAYER_VIEWS = {
    "idle": player_view("idle"),
    "loading": player_view("loading", spinner=True),
    "loading.manifest": player_view("loading", spinner=True),
    "loading.buffering": player_view("buffering", spinner=True),
    "ready": player_view(
        "ready", controls=True, canPlay=True, canPause=True, canSeek=True
    ),
    "ready.playing": player_view(
        "playing", controls=True, canPause=True, canSeek=True
    ),
    "ready.paused": player_view("paused", controls=True, canPlay=True, canSeek=True),
    "seeking": player_view("seeking", spinner=True, controls=True, canSeek=True),
    "seeking.requesting": player_view(
        "seeking", spinner=True, controls=True, canSeek=True
    ),
    "seeking.waiting": player_view(
        "waiting", spinner=True, controls=True, canSeek=True
    ),
    "stalled": player_view("stalled", spinner=True, controls=True, canSeek=True),
    "ended": player_view("ended", controls=True, canRetry=True, ended=True),
    "error": player_view("error", controls=True, canRetry=True, failed=True),
}

PLAYER_INTENTS = {
    "idle": ["dispose", "load"],
    "loading": ["dispose"],
    "loading.manifest": ["dispose"],
    "loading.buffering": ["dispose"],
    "ready": ["dispose", "pause", "play", "seek"],
    "ready.playing": ["dispose", "pause", "seek"],
    "ready.paused": ["dispose", "play", "seek"],
    "seeking": ["dispose", "seek"],
    "seeking.requesting": ["dispose", "seek"],
    "seeking.waiting": ["dispose", "seek"],
    "stalled": ["dispose", "seek"],
    "ended": ["dispose", "load"],
    "error": ["dispose", "load"],
}

PLAYER_INTENT_TYPES = {
    "load": "LOAD",
    "play": "PLAY",
    "pause": "PAUSE",
    "seek": "SEEK",
    "dispose": "DISPOSE",
}


def server_view(status: str, **overrides: object) -> dict:
    view = {
        "status": status,
        "serving": False,
        "producing": False,
        "throttled": False,
        "cancelled": False,
        "failed": False,
        "canRequest": True,
        "canCancel": False,
    }
    view.update(overrides)
    return view


SERVER_VIEWS = {
    "idle": server_view("idle"),
    "checking": server_view("checking", canCancel=True),
    "producing": server_view("producing", producing=True, canCancel=True),
    "producing.running": server_view("producing", producing=True, canCancel=True),
    "producing.throttled": server_view(
        "throttled", producing=True, throttled=True, canCancel=True
    ),
    "serving": server_view("serving", serving=True, canCancel=True),
    "cancelled": server_view("cancelled", cancelled=True),
    "failed": server_view("failed", failed=True),
}

SERVER_INTENTS = {
    "idle": ["request", "reset"],
    "checking": ["cancel", "request", "reset"],
    "producing": ["cancel", "pause", "request", "reset", "resume"],
    "producing.running": ["cancel", "pause", "request", "reset"],
    "producing.throttled": ["cancel", "request", "reset", "resume"],
    "serving": ["cancel", "request", "reset"],
    "cancelled": ["request", "reset"],
    "failed": ["request", "reset"],
}

SERVER_INTENT_TYPES = {
    "request": "REQUEST",
    "cancel": "CANCEL",
    "reset": "RESET",
    "pause": "THROTTLE_PAUSE",
    "resume": "THROTTLE_RESUME",
}


def collect_states(states: dict, prefix: str = "") -> list[str]:
    result: list[str] = []
    for name, state in states.items():
        state_path = f"{prefix}.{name}" if prefix else name
        result.append(state_path)
        substates = state.get("substates")
        if isinstance(substates, dict):
            result.extend(collect_states(substates, state_path))
    return result


def state_object(state_path: str) -> dict:
    return {"value": state_path, "context": {}, "epochId": 0}


def assert_intent_events(
    strategy: Strategy,
    intents: list[str],
    types: dict[str, str],
    state_path: str,
) -> None:
    assert sorted(strategy.intents) == sorted(intents)
    forbidden = [name for name in types if name not in intents]
    for name in forbidden:
        assert name not in strategy.intents, f"{state_path} must not expose {name}"
    for name in intents:
        intent = strategy.intents[name]
        assert callable(intent)
        payload = {"marker": state_path, "position": 42, "nested": {"value": 7}}
        event = intent(payload)
        assert sorted(event) == ["payload", "type"]
        assert event["type"] == types[name]
        assert event["payload"] == payload
        assert event["payload"] is not payload
        assert event["payload"]["nested"] is not payload["nested"]
        assert intent() == {"type": types[name], "payload": {}}
        assert intent(None) == {"type": types[name], "payload": {}}
        with pytest.raises(TypeError):
            intent("bad")
        with pytest.raises(TypeError):
            intent([1])


@pytest.mark.parametrize("state_path", sorted(PLAYER_VIEWS))
def test_player_strategy_view_and_intents_positive_negative(state_path: str) -> None:
    registry = create_strategies(player_strategies)
    state = state_object(state_path)
    before = copy.deepcopy(state)

    strategy = registry.resolve(state_path)
    assert isinstance(strategy, Strategy)
    assert [field.name for field in fields(strategy)] == ["view", "intents"]
    for forbidden in ("transition", "decide", "reducer", "dispatch", "state"):
        assert not hasattr(strategy, forbidden)

    view = registry.render(state)
    assert sorted(view) == sorted(PLAYER_VIEW_KEYS)
    assert view == {"state": state_path, **PLAYER_VIEWS[state_path]}
    assert view["state"] == state_path
    assert view["status"] == PLAYER_VIEWS[state_path]["status"]
    for key, value in PLAYER_VIEWS[state_path].items():
        if key == "status":
            continue
        if value is True:
            assert view[key] is True, f"expected {key} visible"
        if value is False:
            assert view[key] is False, f"expected {key} hidden"
    assert state == before
    assert "effects" not in view
    assert "rejected" not in view
    assert "epochId" not in view

    assert_intent_events(
        strategy,
        PLAYER_INTENTS[state_path],
        PLAYER_INTENT_TYPES,
        state_path,
    )


@pytest.mark.parametrize("state_path", sorted(SERVER_VIEWS))
def test_server_strategy_view_and_intents_positive_negative(state_path: str) -> None:
    registry = create_strategies(server_strategies)
    state = state_object(state_path)
    before = copy.deepcopy(state)

    strategy = registry.resolve(state_path)
    assert [field.name for field in fields(strategy)] == ["view", "intents"]

    view = registry.render(state)
    assert sorted(view) == sorted(SERVER_VIEW_KEYS)
    assert view == {"state": state_path, **SERVER_VIEWS[state_path]}
    assert view["state"] == state_path
    assert view["status"] == SERVER_VIEWS[state_path]["status"]
    for key, value in SERVER_VIEWS[state_path].items():
        if key == "status":
            continue
        if value is True:
            assert view[key] is True, f"expected {key} visible"
        if value is False:
            assert view[key] is False, f"expected {key} hidden"
    assert state == before
    assert "effects" not in view

    assert_intent_events(
        strategy,
        SERVER_INTENTS[state_path],
        SERVER_INTENT_TYPES,
        state_path,
    )


def test_reference_maps_cover_every_chart_state_and_substate_directly() -> None:
    client_states = collect_states(definition.charts["clientPlayer"]["states"])
    server_states = collect_states(definition.charts["serverDelivery"]["states"])
    assert len(client_states) == 13
    assert len(server_states) == 8
    assert sorted(player_strategies) == sorted(client_states)
    assert sorted(server_strategies) == sorted(server_states)

    player_registry = create_strategies(player_strategies)
    server_registry = create_strategies(server_strategies)
    for state_path in client_states:
        assert state_path in player_strategies
        strategy = player_registry.resolve(state_path)
        assert callable(strategy.view)
        assert hasattr(strategy, "intents")
        assert player_registry.render(state_object(state_path))["state"] == state_path
    for state_path in server_states:
        assert state_path in server_strategies
        strategy = server_registry.resolve(state_path)
        assert callable(strategy.view)
        assert hasattr(strategy, "intents")
        assert server_registry.render(state_object(state_path))["state"] == state_path


def test_resolution_prefers_exact_path_falls_back_to_parent_and_overrides() -> None:
    calls: list[str] = []

    def parent_view(state: dict) -> dict:
        calls.append(f"parent:{state['value']}")
        return {"kind": "parent", "state": state["value"]}

    def child_view(state: dict) -> dict:
        calls.append(f"child:{state['value']}")
        return {"kind": "child", "state": state["value"]}

    table = {
        "ready": {
            "view": parent_view,
            "intents": {"go": lambda payload=None: {"type": "GO", "payload": {}}},
        },
        "ready.playing": {
            "view": child_view,
            "intents": {"stay": lambda payload=None: {"type": "STAY", "payload": {}}},
        },
        "other": {"view": lambda state: {"kind": "other"}, "intents": {}},
    }
    snapshot = dict(table)

    registry = create_strategies(table)
    assert table == snapshot
    assert not hasattr(registry, "decide")
    assert not hasattr(registry, "reducer")

    exact = registry.resolve("ready.playing")
    parent = registry.resolve("ready")
    assert exact is not parent
    assert [field.name for field in fields(exact)] == ["view", "intents"]
    assert sorted(exact.intents) == ["stay"]
    assert "go" not in exact.intents

    assert registry.render(state_object("ready.playing")) == {
        "kind": "child",
        "state": "ready.playing",
    }
    assert registry.render(state_object("ready.paused")) == {
        "kind": "parent",
        "state": "ready.paused",
    }
    assert registry.render(state_object("ready.playing.extra")) == {
        "kind": "child",
        "state": "ready.playing.extra",
    }
    assert calls == [
        "child:ready.playing",
        "parent:ready.paused",
        "child:ready.playing.extra",
    ]
    assert registry.resolve("ready.paused") is parent
    assert registry.resolve("ready.playing.extra") is exact
    assert registry.resolve("other") is registry.resolve("other")


@pytest.mark.parametrize("missing", ["ghost", "ghost.child", "loading.manifest"])
def test_missing_strategy_fails_explicitly_with_path(missing: str) -> None:
    registry = create_strategies({"ready": player_strategies["ready"]})
    with pytest.raises(StrategyNotFound) as excinfo:
        registry.resolve(missing)
    assert excinfo.value.path == missing
    assert excinfo.value.code == "STRATEGY_NOT_FOUND"
    assert "Strategy not found" in str(excinfo.value)

    with pytest.raises(StrategyNotFound) as render_exc:
        registry.render(state_object(missing))
    assert render_exc.value.path == missing


def test_unknown_state_render_and_malformed_inputs_rejected() -> None:
    player_registry = create_strategies(player_strategies)
    with pytest.raises(StrategyNotFound) as excinfo:
        player_registry.resolve("ghost")
    assert excinfo.value.path == "ghost"
    with pytest.raises(StrategyNotFound) as render_exc:
        player_registry.render({"value": "ghost.child", "context": {}, "epochId": 0})
    assert render_exc.value.path == "ghost.child"

    with pytest.raises(TypeError):
        player_registry.resolve("")
    with pytest.raises(TypeError):
        player_registry.resolve(42)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        player_registry.render(None)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        player_registry.render({"value": 42})


def test_render_is_pure_no_mutation_no_intents_no_reducer_and_deterministic() -> None:
    registry = create_strategies(player_strategies)
    state = {
        "value": "ready.playing",
        "context": {"nested": {"counter": 1}, "list": [1, 2]},
        "epochId": 3,
    }
    before = copy.deepcopy(state)

    views = []
    for _ in range(5):
        view = registry.render(state)
        views.append(view)
        assert view == {"state": "ready.playing", **PLAYER_VIEWS["ready.playing"]}
    assert state == before
    for view in views[1:]:
        assert view == views[0]
    assert views[0] is not views[1]
    views[0]["status"] = "tampered"
    assert registry.render(state)["status"] == "playing"

    source = STRATEGIES_SOURCE.read_text(encoding="utf-8")
    assert re.search(r"\breducer\b", source, re.IGNORECASE) is None
    assert re.search(r"^\s*(?:from|import)\s+.*reducer", source, re.MULTILINE) is None
    assert "create_reducer" not in source

    calls = {"view": 0, "intent": 0}

    def crafted_view(input_state: dict) -> dict:
        calls["view"] += 1
        input_state["context"]["nested"]["counter"] = 999
        return {"seen": input_state["value"], "counter": 1}

    def crafted_intent(payload: dict | None = None) -> dict:
        calls["intent"] += 1
        raise AssertionError("intents must not be called by render")

    crafted = create_strategies(
        {
            "custom": {
                "view": crafted_view,
                "intents": {"boom": crafted_intent},
            }
        }
    )
    original = {
        "value": "custom",
        "context": {"nested": {"counter": 1}},
        "epochId": 0,
    }
    rendered = crafted.render(original)
    assert rendered == {"seen": "custom", "counter": 1}
    assert calls == {"view": 1, "intent": 0}
    assert original == {
        "value": "custom",
        "context": {"nested": {"counter": 1}},
        "epochId": 0,
    }


def test_create_strategies_validates_table_and_strategy_shape_without_mutating_input() -> None:
    def view(state: dict) -> dict:
        return {}

    good = {"view": view, "intents": {"go": lambda payload=None: {"type": "GO", "payload": {}}}}
    with pytest.raises(TypeError):
        create_strategies(None)
    with pytest.raises(TypeError):
        create_strategies([])
    with pytest.raises(TypeError):
        create_strategies({"": good})
    with pytest.raises(TypeError):
        create_strategies({"a": None})
    with pytest.raises(TypeError):
        create_strategies({"a": {"view": view}})
    with pytest.raises(TypeError):
        create_strategies({"a": {"intents": {}}})
    with pytest.raises(TypeError):
        create_strategies({"a": {"view": view, "intents": {}, "extra": True}})
    with pytest.raises(TypeError):
        create_strategies({"a": {"view": "no", "intents": {}}})
    with pytest.raises(TypeError):
        create_strategies({"a": {"view": view, "intents": []}})
    with pytest.raises(TypeError):
        create_strategies({"a": {"view": view, "intents": {"go": "no"}}})
    with pytest.raises(TypeError):
        create_strategies({"a": {"view": view, "intents": {"": view}}})

    table = {"a": good}
    registry = create_strategies(table)
    assert table["a"]["view"] is view
    strategy = registry.resolve("a")
    assert strategy.intents["go"]() == {"type": "GO", "payload": {}}
    with pytest.raises(FrozenInstanceError):
        strategy.view = view  # type: ignore[misc]
    with pytest.raises(TypeError):
        strategy.intents["other"] = view  # type: ignore[index]
