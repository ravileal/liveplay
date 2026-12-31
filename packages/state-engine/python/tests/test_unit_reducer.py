from __future__ import annotations

import ast
import copy
import math
from pathlib import Path

import pytest

from state_engine.definition import StatechartError, create_definition, load_definition
from state_engine.reducer import create_reducer, initial_state

MODULE_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = MODULE_ROOT / "contract"
PYTHON_ROOT = Path(__file__).resolve().parents[1]

DEFINITION = load_definition(CONTRACT_DIR)
REDUCER = create_reducer(DEFINITION)


def make_state(value: str, epoch_id: int = 0, context: dict | None = None) -> dict:
    return {"value": value, "context": {} if context is None else context, "epochId": epoch_id}


def json_same(left: object, right: object) -> bool:
    if isinstance(left, float) and isinstance(right, float):
        if math.isnan(left) and math.isnan(right):
            return True
    if isinstance(left, dict) and isinstance(right, dict):
        return set(left) == set(right) and all(json_same(left[key], right[key]) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            json_same(a, b) for a, b in zip(left, right)
        )
    if type(left) is not type(right):
        return False
    return left == right


def single_guard_definition(guard: dict) -> object:
    return create_definition(
        [
            {
                "id": "guarded",
                "version": 1,
                "initial": "idle",
                "events": ["GO"],
                "channels": {},
                "guards": {"g": guard},
                "states": {"idle": {}, "hit": {}},
                "transitions": [
                    {"from": "idle", "event": "GO", "guard": "g", "target": "hit"}
                ],
            }
        ]
    )


def test_initial_state_resolves_chart_initial_and_returns_fresh_copies() -> None:
    assert initial_state(DEFINITION, "clientPlayer") == make_state("idle")
    assert initial_state(DEFINITION, "serverDelivery") == make_state("idle")

    first = initial_state(DEFINITION, "clientPlayer")
    second = initial_state(DEFINITION, "clientPlayer")
    assert first is not second
    assert first["context"] is not second["context"]
    first["context"]["mutated"] = True
    assert second["context"] == {}
    assert initial_state(DEFINITION, "clientPlayer")["context"] == {}

    with pytest.raises(StatechartError) as excinfo:
        initial_state(DEFINITION, "missing")
    assert excinfo.value.code == "UNKNOWN_CHART"
    assert excinfo.value.path == "missing"

    compound = create_definition(
        [
            {
                "id": "compoundInitial",
                "version": 1,
                "initial": "root",
                "events": ["GO"],
                "channels": {},
                "states": {
                    "root": {"initial": "a", "substates": {"a": {}, "b": {}}},
                    "idle": {},
                },
                "transitions": [{"from": "root", "event": "GO", "target": "idle"}],
            }
        ]
    )
    assert initial_state(compound, "compoundInitial") == make_state("root.a")


def test_create_reducer_rejects_invalid_definitions_and_unknown_explicit_charts() -> None:
    with pytest.raises(StatechartError) as excinfo:
        create_reducer({})
    assert excinfo.value.code == "INVALID_CHART"

    with pytest.raises(StatechartError) as excinfo:
        create_reducer(DEFINITION, "missing")
    assert excinfo.value.code == "UNKNOWN_CHART"
    assert excinfo.value.path == "missing"


def test_load_enters_leaf_loading_manifest_with_ordered_entry_effects_and_bumps_epoch() -> None:
    current = make_state("idle")
    event = {"type": "LOAD"}
    before = (copy.deepcopy(current), copy.deepcopy(event))

    decision = REDUCER(current, event)
    assert decision == {
        "state": make_state("loading.manifest", 1),
        "effects": [
            {
                "op": "load-source",
                "channel": "manifest",
                "key": "manifest",
                "args": {},
                "epochId": 1,
            },
            {
                "op": "refresh-loading",
                "channel": "playback",
                "key": "loading",
                "args": {"visible": True},
                "epochId": 1,
            },
        ],
    }
    assert "rejected" not in decision
    assert len(decision["effects"]) == 2
    assert all(effect["epochId"] == 1 for effect in decision["effects"])
    assert not any(effect["channel"] == "seek" for effect in decision["effects"])
    assert decision["state"] is not current
    assert decision["state"]["context"] is not current["context"]

    assert current == before[0]
    assert event == before[1]
    decision["effects"][1]["args"]["visible"] = False
    assert REDUCER(current, event)["effects"][1]["args"] == {"visible": True}


def test_manifest_ready_emits_exit_transition_and_entry_effects_in_declared_order() -> None:
    decision = REDUCER(make_state("loading.manifest", 1), {"type": "MANIFEST_READY"})
    assert decision == {
        "state": make_state("ready.playing", 1),
        "effects": [
            {"op": "cancel", "channel": "manifest", "key": "manifest", "args": {}, "epochId": 1},
            {"op": "start-load", "channel": "manifest", "key": "manifest", "args": {}, "epochId": 1},
            {
                "op": "refresh-loading",
                "channel": "playback",
                "key": "loading",
                "args": {"visible": False},
                "epochId": 1,
            },
        ],
    }
    assert "rejected" not in decision


def test_seek_increments_epoch_before_building_effects() -> None:
    current = make_state("ready.playing", 0)
    event = {"type": "SEEK", "payload": {"position": 12.5}}
    before = (copy.deepcopy(current), copy.deepcopy(event))

    decision = REDUCER(current, event)
    assert decision == {
        "state": make_state("seeking.requesting", 1),
        "effects": [
            {"op": "cancel", "channel": "seek", "key": "12.5", "args": {}, "epochId": 1},
            {"op": "send-seek-demand", "channel": "seek", "key": "12.5", "args": {}, "epochId": 1},
            {
                "op": "refresh-loading",
                "channel": "playback",
                "key": "loading",
                "args": {"visible": True},
                "epochId": 1,
            },
        ],
    }
    assert "rejected" not in decision
    assert all(effect["epochId"] == 1 for effect in decision["effects"])
    assert not any(effect["epochId"] == 0 for effect in decision["effects"])

    second = REDUCER(decision["state"], {"type": "SEEK", "payload": {"position": "240"}})
    assert second["state"] == make_state("seeking.requesting", 2)
    assert all(effect["epochId"] == 2 for effect in second["effects"])
    assert second["effects"][0]["key"] == "240"
    assert decision["state"]["epochId"] == 1
    assert decision["effects"][0]["epochId"] == 1
    assert current == before[0]
    assert event == before[1]


def test_guard_failure_rejects_seek_without_position_and_keeps_state() -> None:
    current = make_state("ready.playing", 3, {"keep": True})
    event = {"type": "SEEK"}
    before = (copy.deepcopy(current), copy.deepcopy(event))

    decision = REDUCER(current, event)
    assert decision == {
        "state": current,
        "effects": [],
        "rejected": {
            "code": "INVALID_TRANSITION",
            "from": "ready.playing",
            "event": {"type": "SEEK"},
        },
    }
    assert decision["state"] is not current
    assert decision["state"]["context"] is not current["context"]
    assert decision["rejected"]["event"] is not event
    assert current == before[0]
    assert event == before[1]
    decision["state"]["context"]["keep"] = False
    decision["rejected"]["event"]["type"] = "MUTATED"
    assert current == before[0]
    assert event == before[1]


def test_failed_selects_first_passing_guard() -> None:
    transient = REDUCER(
        make_state("ready.playing"), {"type": "FAILED", "payload": {"transient": True}}
    )
    assert transient == {
        "state": make_state("stalled"),
        "effects": [
            {
                "op": "refresh-loading",
                "channel": "playback",
                "key": "loading",
                "args": {"visible": True},
                "epochId": 0,
            },
            {"op": "start-load", "channel": "manifest", "key": "manifest", "args": {}, "epochId": 0},
        ],
    }
    assert "rejected" not in transient

    for payload in ({"transient": False}, {}, {"transient": "true"}):
        terminal = REDUCER(make_state("ready.playing"), {"type": "FAILED", "payload": payload})
        assert terminal == {
            "state": make_state("error"),
            "effects": [
                {
                    "op": "refresh-loading",
                    "channel": "playback",
                    "key": "loading",
                    "args": {"visible": False},
                    "epochId": 0,
                }
            ],
        }
        assert "rejected" not in terminal

    loading_transient = REDUCER(
        make_state("loading.manifest"), {"type": "FAILED", "payload": {"transient": True}}
    )
    assert loading_transient == {
        "state": make_state("loading.buffering"),
        "effects": [
            {
                "op": "start-load",
                "channel": "manifest",
                "key": "manifest",
                "args": {},
                "epochId": 0,
            }
        ],
    }
    for payload in ({"transient": False}, {}, {"transient": "true"}):
        loading_terminal = REDUCER(
            make_state("loading.manifest"), {"type": "FAILED", "payload": payload}
        )
        assert loading_terminal["state"] == make_state("error")
        assert [effect["op"] for effect in loading_terminal["effects"]] == [
            "cancel",
            "refresh-loading",
        ]


def test_declarative_guards_evaluate_against_payload_and_context() -> None:
    def run(guard: dict, event: dict) -> dict:
        return create_reducer(single_guard_definition(guard))(make_state("idle"), event)

    eq = {"op": "eq", "path": "payload.mode", "value": "a"}
    assert run(eq, {"type": "GO", "payload": {"mode": "a"}})["state"]["value"] == "hit"
    for payload in ({"mode": "b"}, {}, {"mode": 1}, {"mode": True}):
        decision = run(eq, {"type": "GO", "payload": payload})
        assert decision["rejected"]["code"] == "INVALID_TRANSITION"
        assert decision["state"]["value"] == "idle"
    eq_one = {"op": "eq", "path": "payload.mode", "value": 1}
    assert (
        run(eq_one, {"type": "GO", "payload": {"mode": True}})["rejected"]["code"]
        == "INVALID_TRANSITION"
    )
    assert run(eq_one, {"type": "GO", "payload": {"mode": 1}})["state"]["value"] == "hit"

    deep_eq = {"op": "eq", "path": "payload.meta", "value": {"a": [1, 2], "b": True}}
    assert (
        run(deep_eq, {"type": "GO", "payload": {"meta": {"b": True, "a": [1, 2]}}})["state"][
            "value"
        ]
        == "hit"
    )
    assert (
        run(deep_eq, {"type": "GO", "payload": {"meta": {"a": [1, 3], "b": True}}})["rejected"][
            "code"
        ]
        == "INVALID_TRANSITION"
    )

    ne = {"op": "ne", "path": "payload.mode", "value": "a"}
    assert run(ne, {"type": "GO", "payload": {"mode": "b"}})["state"]["value"] == "hit"
    assert run(ne, {"type": "GO", "payload": {}})["state"]["value"] == "hit"
    assert (
        run(ne, {"type": "GO", "payload": {"mode": "a"}})["rejected"]["code"]
        == "INVALID_TRANSITION"
    )
    ne_one = {"op": "ne", "path": "payload.mode", "value": 1}
    assert run(ne_one, {"type": "GO", "payload": {"mode": True}})["state"]["value"] == "hit"

    exists = {"op": "exists", "path": "payload.x"}
    for payload in ({"x": 0}, {"x": False}, {"x": ""}, {"x": []}):
        assert run(exists, {"type": "GO", "payload": payload})["state"]["value"] == "hit"
    for payload in ({}, {"x": None}):
        assert run(exists, {"type": "GO", "payload": payload})["rejected"]["code"] == (
            "INVALID_TRANSITION"
        )

    member = {"op": "in", "path": "payload.kind", "values": ["net", "timeout"]}
    assert run(member, {"type": "GO", "payload": {"kind": "net"}})["state"]["value"] == "hit"
    assert run(member, {"type": "GO", "payload": {"kind": "timeout"}})["state"]["value"] == "hit"
    assert (
        run(member, {"type": "GO", "payload": {"kind": "other"}})["rejected"]["code"]
        == "INVALID_TRANSITION"
    )
    assert (
        run(member, {"type": "GO", "payload": {}})["rejected"]["code"] == "INVALID_TRANSITION"
    )

    context_guard = create_definition(
        [
            {
                "id": "contextGuard",
                "version": 1,
                "initial": "idle",
                "events": ["GO"],
                "channels": {},
                "guards": {"ready": {"op": "eq", "path": "context.ready", "value": True}},
                "states": {"idle": {}, "hit": {}},
                "transitions": [
                    {"from": "idle", "event": "GO", "guard": "ready", "target": "hit"}
                ],
            }
        ]
    )
    context_reducer = create_reducer(context_guard)
    assert (
        context_reducer(make_state("idle", 0, {"ready": True}), {"type": "GO"})["state"]["value"]
        == "hit"
    )
    assert (
        context_reducer(make_state("idle", 0, {"ready": False}), {"type": "GO"})["rejected"][
            "code"
        ]
        == "INVALID_TRANSITION"
    )


def test_malformed_unknown_and_unresolvable_key_events_reject_explicitly() -> None:
    current = make_state("idle", 0, {"nested": {"n": 1}})
    before = copy.deepcopy(current)
    for event in (None, "SEEK", 5, {}, {"type": ""}, {"type": 7}, {"type": "NOPE"}):
        decision = REDUCER(current, event)
        assert decision["state"] == current
        assert decision["state"] is not current
        assert decision["effects"] == []
        assert decision["rejected"]["code"] == "INVALID_TRANSITION"
        assert decision["rejected"]["from"] == "idle"
        assert isinstance(decision["rejected"]["event"], dict)
        assert current == before

    seeking = make_state("seeking.requesting", 2)
    broken = REDUCER(seeking, {"type": "DISPOSE"})
    assert broken["rejected"]["code"] == "INVALID_TRANSITION"
    assert broken["state"] == seeking
    assert broken["effects"] == []

    disposed = REDUCER(seeking, {"type": "DISPOSE", "payload": {"position": 42}})
    assert disposed == {
        "state": make_state("idle", 2),
        "effects": [
            {"op": "cancel", "channel": "seek", "key": "42", "args": {}, "epochId": 2},
            {"op": "stop-session", "channel": "session", "key": "session", "args": {}, "epochId": 2},
        ],
    }

    server_broken = REDUCER(make_state("producing.running"), {"type": "RESET"})
    assert server_broken["rejected"]["code"] == "INVALID_TRANSITION"
    assert server_broken["state"] == make_state("producing.running")
    assert server_broken["effects"] == []


def test_stale_epoch_is_checked_before_transitions_and_effects() -> None:
    current = make_state("loading.manifest", 1, {"marker": "x"})
    event = {"type": "MANIFEST_READY", "epochId": 0}
    before = (copy.deepcopy(current), copy.deepcopy(event))

    stale = REDUCER(current, event)
    assert stale == {
        "state": current,
        "effects": [],
        "rejected": {
            "code": "STALE_EPOCH",
            "from": "loading.manifest",
            "event": {"type": "MANIFEST_READY", "epochId": 0},
        },
    }
    assert stale["state"] is not current
    assert current == before[0]
    assert event == before[1]

    ready = make_state("ready.playing", 4)
    stale_seek = REDUCER(ready, {"type": "SEEK", "epochId": 3, "payload": {"position": 10}})
    assert stale_seek["rejected"]["code"] == "STALE_EPOCH"
    assert stale_seek["state"]["epochId"] == 4
    assert stale_seek["state"]["value"] == "ready.playing"
    assert stale_seek["effects"] == []

    matching = REDUCER(current, {"type": "MANIFEST_READY", "epochId": 1})
    assert matching["state"] == make_state("ready.playing", 1, {"marker": "x"})
    assert "rejected" not in matching
    absent = REDUCER(current, {"type": "MANIFEST_READY"})
    assert absent["state"] == make_state("ready.playing", 1, {"marker": "x"})
    assert "rejected" not in absent


def test_forbidden_transitions_are_rejected_and_explicit_chart_binding_narrows_dispatch() -> None:
    forbidden = REDUCER(make_state("idle"), {"type": "PAUSE"})
    assert forbidden["rejected"]["code"] == "INVALID_TRANSITION"
    assert forbidden["rejected"]["from"] == "idle"
    assert forbidden["state"] == make_state("idle")
    assert forbidden["effects"] == []

    server_forbidden = REDUCER(make_state("serving"), {"type": "PAUSE"})
    assert server_forbidden["rejected"]["code"] == "INVALID_TRANSITION"
    assert server_forbidden["state"] == make_state("serving")

    client_only = create_reducer(DEFINITION, "clientPlayer")
    not_in_client = client_only(make_state("idle"), {"type": "REQUEST", "payload": {"segment": "seg001"}})
    assert not_in_client["rejected"]["code"] == "INVALID_TRANSITION"
    assert not_in_client["state"] == make_state("idle")

    server_only = create_reducer(DEFINITION, "serverDelivery")
    check = server_only(make_state("producing.running"), {"type": "REQUEST", "payload": {"segment": 7}})
    assert check == {
        "state": make_state("checking", 1),
        "effects": [
            {"op": "cancel", "channel": "produce", "key": "7", "args": {}, "epochId": 1},
            {"op": "check-segment", "channel": "check", "key": "7", "args": {}, "epochId": 1},
        ],
    }


def test_hierarchy_exact_path_precedence_and_parent_inheritance() -> None:
    hierarchy = create_definition(
        [
            {
                "id": "hierarchy",
                "version": 1,
                "initial": "root.a",
                "events": ["GO"],
                "channels": {},
                "guards": {"hasValue": {"op": "exists", "path": "payload.value"}},
                "states": {
                    "root": {
                        "initial": "a",
                        "substates": {"a": {}, "b": {}, "c": {}},
                    }
                },
                "transitions": [
                    {"from": "root", "event": "GO", "target": "root.c"},
                    {"from": "root.a", "event": "GO", "guard": "hasValue", "target": "root.b"},
                ],
            }
        ]
    )
    hierarchy_reducer = create_reducer(hierarchy)
    exact = hierarchy_reducer(make_state("root.a"), {"type": "GO", "payload": {"value": 1}})
    assert exact["state"] == make_state("root.b")
    assert "rejected" not in exact

    fallback = hierarchy_reducer(make_state("root.a"), {"type": "GO", "payload": {}})
    assert fallback["state"] == make_state("root.c")
    assert "rejected" not in fallback

    inherited = hierarchy_reducer(make_state("root.b"), {"type": "GO", "payload": {}})
    assert inherited["state"] == make_state("root.c")

    compound_target = create_definition(
        [
            {
                "id": "compoundTarget",
                "version": 1,
                "initial": "idle",
                "events": ["GO"],
                "channels": {},
                "states": {
                    "idle": {},
                    "root": {"initial": "a", "substates": {"a": {}, "b": {}}},
                },
                "transitions": [{"from": "idle", "event": "GO", "target": "root"}],
            }
        ]
    )
    composite = create_reducer(compound_target)(make_state("idle"), {"type": "GO"})
    assert composite["state"] == make_state("root.a")
    assert composite["effects"] == []


def test_exit_entry_effect_order_follows_hierarchy() -> None:
    def effect(op: str) -> dict:
        return {"op": op, "channel": "chan", "key": "k", "args": {"mark": op}}

    chart = {
        "id": "ordered",
        "version": 1,
        "initial": "outer",
        "events": ["GO", "BACK"],
        "channels": {"chan": {}},
        "states": {
            "outer": {
                "initial": "inner",
                "entry": [effect("e1"), effect("e2")],
                "exit": [effect("x1"), effect("x2")],
                "substates": {
                    "inner": {
                        "entry": [effect("e3")],
                        "exit": [effect("x3")],
                    }
                },
            },
            "other": {
                "entry": [effect("e4")],
                "exit": [effect("xOther")],
            },
        },
        "transitions": [
            {
                "from": "outer.inner",
                "event": "GO",
                "target": "other",
                "effects": [effect("t1")],
            },
            {"from": "other", "event": "BACK", "target": "outer", "effects": [effect("t2")]},
        ],
    }
    ordered_definition = create_definition([chart])
    ordered = create_reducer(ordered_definition)
    assert initial_state(ordered_definition, "ordered") == make_state("outer.inner")

    leaving = ordered(make_state("outer.inner"), {"type": "GO"})
    assert leaving["state"] == make_state("other")
    assert [item["op"] for item in leaving["effects"]] == ["x3", "x1", "x2", "e4", "t1"]
    assert len(leaving["effects"]) == 5

    reentering = ordered(make_state("other"), {"type": "BACK"})
    assert reentering["state"] == make_state("outer.inner")
    assert [item["op"] for item in reentering["effects"]] == ["xOther", "e1", "e2", "e3", "t2"]
    assert len(reentering["effects"]) == 5


def test_reducer_is_pure_and_repeatable() -> None:
    current = make_state("ready.playing", 2, {"nested": {"count": 1}})
    event = {"type": "SEEK", "payload": {"position": 42}}
    before = (copy.deepcopy(current), copy.deepcopy(event))

    first = REDUCER(current, event)
    assert first["state"] == make_state("seeking.requesting", 3, {"nested": {"count": 1}})
    assert first["state"]["context"] == current["context"]
    assert first["state"]["context"] is not current["context"]
    assert first["state"]["context"]["nested"] is not current["context"]["nested"]
    assert first["effects"]

    first["state"]["context"]["nested"]["count"] = 99
    first["effects"][0]["args"]["visible"] = "mutated"
    assert current["context"] == {"nested": {"count": 1}}

    for output in (first["effects"][0], first["effects"][2]):
        assert isinstance(output["op"], str) and output["op"]
        assert isinstance(output["channel"], str) and output["channel"]
        assert isinstance(output["key"], str) and output["key"]
        assert isinstance(output["args"], dict)
        assert isinstance(output["epochId"], int)

    snapshots = [repr(REDUCER(current, event)) for _ in range(10)]
    assert len(set(snapshots)) == 1
    assert current == before[0]
    assert event == before[1]


def test_invalid_states_are_rejected_with_invalid_state_and_returned_unchanged() -> None:
    invalid_states = [
        None,
        "idle",
        5,
        [],
        {"value": "idle", "epochId": 0},
        {"value": "idle", "context": None, "epochId": 0},
        {"value": "idle", "context": [], "epochId": 0},
        {"value": "", "context": {}, "epochId": 0},
        {"value": 7, "context": {}, "epochId": 0},
        {"value": "idle", "context": {}, "epochId": -1},
        {"value": "idle", "context": {}, "epochId": 2.5},
        {"value": "idle", "context": {}, "epochId": math.nan},
        {"value": "idle", "context": {}, "epochId": math.inf},
        {"value": "idle", "context": {}, "epochId": -math.inf},
        {"value": "idle", "context": {}, "epochId": True},
        {"value": "idle", "context": {}, "epochId": "0"},
        {"value": "idle", "context": {}, "epochId": None},
    ]
    events = [{"type": "LOAD"}, {"type": "MANIFEST_READY", "epochId": 0}]

    for state in invalid_states:
        for event in events:
            state_snapshot = copy.deepcopy(state)
            event_snapshot = copy.deepcopy(event)
            decision = REDUCER(state, event)

            assert decision["rejected"]["code"] == "INVALID_STATE"
            assert decision["effects"] == []
            expected_from = (
                state["value"]
                if isinstance(state, dict) and isinstance(state.get("value"), str)
                else ""
            )
            assert decision["rejected"]["from"] == expected_from
            assert json_same(decision["state"], state)
            if isinstance(state, (dict, list)):
                assert decision["state"] is not state
            assert json_same(state, state_snapshot)
            assert json_same(event, event_snapshot)
            assert decision["rejected"]["code"] not in (
                "STALE_EPOCH",
                "INVALID_TRANSITION",
            )
            assert decision["rejected"]["event"] == event
            assert decision["rejected"]["event"] is not event

    null_state = REDUCER(None, {"type": "MANIFEST_READY", "epochId": 0})
    assert null_state["state"] is None
    assert null_state["rejected"]["code"] == "INVALID_STATE"
    assert null_state["effects"] == []

    malformed = {"value": "idle", "context": {"nested": {"n": 1}}, "epochId": -1}
    malformed_decision = REDUCER(malformed, {"type": "LOAD"})
    assert json_same(malformed_decision["state"], malformed)
    assert malformed_decision["state"] is not malformed
    assert malformed_decision["state"]["context"] is not malformed["context"]
    malformed_decision["state"]["context"]["nested"]["n"] = 99
    assert malformed["context"] == {"nested": {"n": 1}}


def test_integral_numeric_epoch_id_is_accepted_and_normalized_before_bumping() -> None:
    current = {"value": "ready.playing", "context": {}, "epochId": 2.0}
    event = {"type": "SEEK", "epochId": 2.0, "payload": {"position": 42}}
    before = (copy.deepcopy(current), copy.deepcopy(event))

    decision = REDUCER(current, event)
    assert decision == {
        "state": make_state("seeking.requesting", 3),
        "effects": [
            {"op": "cancel", "channel": "seek", "key": "42", "args": {}, "epochId": 3},
            {"op": "send-seek-demand", "channel": "seek", "key": "42", "args": {}, "epochId": 3},
            {
                "op": "refresh-loading",
                "channel": "playback",
                "key": "loading",
                "args": {"visible": True},
                "epochId": 3,
            },
        ],
    }
    assert type(decision["state"]["epochId"]) is int
    assert all(type(effect["epochId"]) is int for effect in decision["effects"])
    assert "rejected" not in decision
    assert current == before[0]
    assert event == before[1]

    paused = REDUCER(
        {"value": "ready.playing", "context": {}, "epochId": 2.0}, {"type": "PAUSE"}
    )
    assert paused["state"] == make_state("ready.paused", 2)
    assert type(paused["state"]["epochId"]) is int


def test_reducer_source_stays_free_of_clock_random_timers_io_and_foreign_imports() -> None:
    allowed_modules = {"copy", "math", "typing", "definition", "epoch", "__future__"}
    forbidden_names = {
        "open",
        "eval",
        "exec",
        "compile",
        "__import__",
        "threading",
        "socket",
        "random",
        "time",
        "datetime",
        "setTimeout",
        "setInterval",
    }
    for name in ("reducer.py", "epoch.py"):
        source = (PYTHON_ROOT / "state_engine" / name).read_text(encoding="utf-8")
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    assert alias.name.split(".")[0] in allowed_modules, (name, alias.name)
            if isinstance(node, ast.ImportFrom):
                assert (node.module or "").split(".")[0] in allowed_modules, (name, node.module)
            if isinstance(node, ast.Name):
                assert node.id not in forbidden_names, (name, node.id)
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                assert node.value.id not in forbidden_names, (name, node.value.id)
        for token in ("Math.random", "setTimeout", "threading", "socket", "open("):
            assert token not in source, (name, token)
