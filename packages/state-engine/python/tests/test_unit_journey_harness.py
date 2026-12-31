from __future__ import annotations

import copy
import json
import threading
import time
from pathlib import Path

import pytest

from fake_clock import FakeClock
from fake_worker import FakeWorkerTable, wait_event
from journey_harness import (
    JourneyDeterminismError,
    JourneyExecutionError,
    JourneyExpectationError,
    JourneyValidationError,
    check_scenario_expectations,
    create_server_snapshot,
    load_scenarios,
    run_scenario,
    run_scenario_repeated,
    validate_scenario,
)
from recording_client import RecordingClient
from state_engine.definition import load_definition
from state_engine.server_bridge import ServerBridge

MODULE_ROOT = Path(__file__).resolve().parents[2]
SCENARIOS_DIR = MODULE_ROOT / "test-harness" / "scenarios"
DEFINITION = load_definition(MODULE_ROOT / "contract")


def test_fake_worker_table_uses_gates_and_records_calls() -> None:
    table = FakeWorkerTable(timeout=2.0)
    table.register("work", {"type": "DONE", "payload": {"ok": True}})
    gate = table.gate("work", "job")
    result: list[object] = []
    signal = threading.Event()

    thread = threading.Thread(
        target=lambda: result.append(
            table.workers()["work"]({"op": "work", "key": "job", "epochId": 1}, signal)
        )
    )
    thread.start()
    table.wait_started("work", "job")
    assert gate.started.is_set() is True
    assert gate.release.is_set() is False
    assert gate.finished.is_set() is False
    assert result == []
    assert table.call_count("work") == 1
    assert table.snapshot()["calls"] == [
        {"op": "work", "key": "job", "index": 0, "epochId": 1}
    ]

    table.release("work", "job")
    wait_event(gate.finished, timeout=2.0, label="work finished")
    thread.join(timeout=2.0)
    assert thread.is_alive() is False
    assert result == [{"type": "DONE", "payload": {"ok": True}}]
    snapshot = table.snapshot()
    assert snapshot["counts"] == {"work": 1}
    assert snapshot["gates"][0]["started"] is True
    assert snapshot["gates"][0]["released"] is True
    assert snapshot["gates"][0]["finished"] is True
    assert snapshot["gates"][0]["signal_set"] is False


def test_fake_worker_table_cancel_only_and_error_workers() -> None:
    table = FakeWorkerTable(timeout=2.0)
    table.register("produce", result=None, cancel_only=True)
    table.register("fail", error=RuntimeError("disk full"))
    gate = table.gate("produce", "seg1")
    signals: list[threading.Event] = []
    results: list[object] = []

    thread = threading.Thread(
        target=lambda: results.append(
            table.workers()["produce"](
                {"op": "produce", "key": "seg1", "epochId": 1}, signals[0]
            )
        )
    )
    signals.append(threading.Event())
    thread.start()
    table.wait_started("produce", "seg1")
    assert results == []
    assert gate.release.is_set() is False

    signals[0].set()
    wait_event(gate.finished, timeout=2.0, label="produce cancelled")
    thread.join(timeout=2.0)
    assert thread.is_alive() is False
    assert results == [None]
    assert table.snapshot()["gates"][0]["signal_set"] is True

    fail_gate = table.gate("fail", "seg1")
    errors: list[BaseException] = []

    def run_failing() -> None:
        try:
            table.workers()["fail"](
                {"op": "fail", "key": "seg1", "epochId": 1}, threading.Event()
            )
        except BaseException as exc:  # noqa: BLE001 - asserted below
            errors.append(exc)

    failing = threading.Thread(target=run_failing)
    failing.start()
    table.wait_started("fail", "seg1")
    table.release("fail", "seg1")
    wait_event(fail_gate.finished, timeout=2.0, label="fail finished")
    failing.join(timeout=2.0)
    assert failing.is_alive() is False
    assert len(errors) == 1
    assert str(errors[0]) == "disk full"


def test_recording_client_records_deep_copies_and_waits_for_events() -> None:
    client = RecordingClient()
    event = {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}}
    client.emit(event)
    event["payload"]["segment"] = "mutated"
    assert client.snapshot() == [
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}}
    ]
    assert len(client) == 1
    assert client.types() == ["SEGMENT_READY"]

    def emit_later() -> None:
        client.emit({"type": "SEGMENT_FAILED", "payload": {"segment": "seg2"}})

    thread = threading.Thread(target=emit_later)
    thread.start()
    snapshot = client.wait_for_count(2, timeout=2.0)
    thread.join(timeout=2.0)
    assert thread.is_alive() is False
    assert [entry["type"] for entry in snapshot] == [
        "SEGMENT_READY",
        "SEGMENT_FAILED",
    ]
    assert client.wait_for_event("SEGMENT_FAILED", timeout=2.0)["payload"] == {
        "segment": "seg2"
    }
    with pytest.raises(TimeoutError):
        client.wait_for_count(3, timeout=0.01)
    client.clear()
    assert client.snapshot() == []


def build_server_harness(scenario: dict, clock: FakeClock) -> dict:
    table = FakeWorkerTable(timeout=2.0)
    table.register(
        "check-segment",
        {"type": "CHECK_READY", "payload": {"segment": "seg1"}},
    )
    table.register(
        "serve-segment",
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/seg1.ts"}},
    )
    client = RecordingClient()
    bridge = ServerBridge(DEFINITION, table.workers(), client.emit, clock=clock)

    def submit(_ctx, args):
        return bridge.submit(args["event"])

    def wait_worker(_ctx, args):
        table.wait_started(args["op"], args["key"], args.get("index", 0))

    def release_worker(_ctx, args):
        gate = table.gate(args["op"], args["key"], args.get("index", 0))
        table.release(args["op"], args["key"], args.get("index", 0))
        wait_event(
            gate.finished,
            timeout=2.0,
            label=f"{args['op']}:{args['key']} finished",
        )

    def wait_emitted(_ctx, args):
        return len(client.wait_for_count(args["count"], timeout=2.0))

    return {
        "actions": {
            "submit": submit,
            "wait_worker": wait_worker,
            "release_worker": release_worker,
            "wait_emitted": wait_emitted,
        },
        "snapshot": lambda: create_server_snapshot(
            bridge, client, table, keys=["seg1"], clock=clock
        ),
        "dispose": bridge.close,
    }


SERVER_SCENARIO = {
    "id": "smoke-server-bridge",
    "side": "server",
    "domain": "harness",
    "title": "Harness smoke: bridge request, worker barriers and recording client",
    "steps": [
        {"action": "submit", "at": 0, "args": {"event": {"type": "REQUEST", "payload": {"segment": "seg1"}}}},
        {"action": "wait_worker", "at": 0, "args": {"op": "check-segment", "key": "seg1"}},
        {"action": "checkpoint", "at": 0, "args": {"label": "during"}},
        {"action": "release_worker", "at": 0, "args": {"op": "check-segment", "key": "seg1"}},
        {"action": "wait_worker", "at": 0, "args": {"op": "serve-segment", "key": "seg1"}},
        {"action": "release_worker", "at": 0, "args": {"op": "serve-segment", "key": "seg1"}},
        {"action": "wait_emitted", "at": 0, "args": {"count": 1}},
    ],
    "expect": {
        "before": {
            "state": {"seg1": {"value": "idle", "context": {}, "epochId": 0}},
            "effects": [],
            "observer": [],
            "tokens": {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0},
            "workers": {"calls": [], "counts": {}, "gates": []},
            "clock": {"now": 0, "pending": 0},
        },
        "during": {
            "state": {"seg1": {"value": "checking", "context": {}, "epochId": 1}},
            "observer": [],
            "tokens": {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0},
        },
        "after": {
            "state": {"seg1": {"value": "serving", "context": {}, "epochId": 1}},
            "tokens": {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0},
            "clock": {"now": 0, "pending": 0},
        },
        "positive": [
            {"phase": "during", "path": "workers.counts.check-segment", "equals": 1},
            {"phase": "during", "path": "workers.gates.0.signal_set", "equals": False},
            {"phase": "after", "path": "observer", "length": 1},
            {"phase": "after", "path": "observer.0.type", "equals": "SEGMENT_READY"},
            {"phase": "after", "path": "observer.0.payload.segment", "equals": "seg1"},
            {"phase": "after", "path": "workers.counts.serve-segment", "equals": 1},
            {"phase": "after", "path": "effects", "length": 2},
            {"phase": "after", "path": "state.seg1.value", "exists": True},
            {"phase": "after", "path": "state.missing", "exists": False},
        ],
        "negative": [
            {"phase": "during", "path": "observer", "contains": {"type": "SEGMENT_READY"}},
            {"phase": "before", "path": "state.seg1.value", "equals": "checking"},
            {"phase": "after", "path": "tokens.waiters", "equals": 1},
            {"phase": "after", "path": "state.missing", "exists": True},
        ],
    },
}


def test_journey_harness_runs_server_scenario_repeatedly_with_identical_snapshots() -> None:
    first = run_scenario(SERVER_SCENARIO, build=build_server_harness)
    second = run_scenario(SERVER_SCENARIO, build=build_server_harness)
    assert first["snapshots"] == second["snapshots"]
    assert first == second
    assert sorted(first["snapshots"]["before"].keys()) == [
        "clock",
        "effects",
        "observer",
        "state",
        "tokens",
        "workers",
    ]
    assert [step["action"] for step in first["steps"]] == [
        "submit",
        "wait_worker",
        "checkpoint",
        "release_worker",
        "wait_worker",
        "release_worker",
        "wait_emitted",
    ]

    repeated = run_scenario_repeated(SERVER_SCENARIO, build=build_server_harness, runs=3)
    assert repeated["runs"] == 3
    assert repeated["snapshots"] == first["snapshots"]
    for result in repeated["results"]:
        assert result == first


def build_delayed_harness(scenario: dict, clock: FakeClock) -> dict:
    state = {"value": "idle"}
    effects: list[dict] = []
    client = RecordingClient()

    def schedule(_ctx, args):
        def fire() -> None:
            state["value"] = "ready"
            effects.append({"op": "delayed", "at": clock.now()})
            client.emit({"type": "DELAYED_READY", "payload": {"virtual_ms": clock.now()}})

        clock.set_timeout(fire, args["delay_ms"])
        return clock.pending()

    return {
        "actions": {"schedule": schedule},
        "snapshot": lambda: {
            "state": copy.deepcopy(state),
            "effects": copy.deepcopy(effects),
            "observer": client.snapshot(),
            "tokens": [],
            "workers": {"pending": clock.pending()},
            "clock": {"now": clock.now(), "pending": clock.pending()},
        },
    }


DELAYED_SCENARIO = {
    "id": "smoke-virtual-clock",
    "side": "client",
    "domain": "harness",
    "steps": [
        {"action": "schedule", "at": 0, "args": {"delay_ms": 30_000}},
        {"action": "checkpoint", "at": 30_000, "args": {"label": "during"}},
    ],
    "expect": {
        "before": {
            "state": {"value": "idle"},
            "effects": [],
            "observer": [],
            "workers": {"pending": 0},
            "clock": {"now": 0, "pending": 0},
        },
        "during": {
            "state": {"value": "ready"},
            "effects": [{"op": "delayed", "at": 30_000}],
            "observer": [{"type": "DELAYED_READY", "payload": {"virtual_ms": 30_000}}],
            "clock": {"now": 30_000, "pending": 0},
        },
        "after": {"state": {"value": "ready"}, "clock": {"now": 30_000, "pending": 0}},
        "positive": [
            {"phase": "during", "path": "clock.now", "equals": 30_000},
            {"phase": "during", "path": "observer.0.type", "equals": "DELAYED_READY"},
            {"phase": "after", "path": "observer", "length": 1},
        ],
        "negative": [
            {"phase": "before", "path": "state.value", "equals": "ready"},
            {"phase": "before", "path": "observer", "length": 1},
            {"phase": "after", "path": "clock.pending", "equals": 1},
        ],
    },
}


def test_journey_harness_advances_virtual_clock_without_real_sleep() -> None:
    started = time.monotonic()
    first = run_scenario(DELAYED_SCENARIO, build=build_delayed_harness)
    elapsed = time.monotonic() - started
    assert elapsed < 0.5, f"virtual 30s advance took {elapsed}s of real time"
    assert first["snapshots"]["during"]["state"] == {"value": "ready"}
    assert first["snapshots"]["during"]["clock"] == {"now": 30_000, "pending": 0}
    assert first["snapshots"]["before"]["state"] == {"value": "idle"}

    repeated = run_scenario_repeated(DELAYED_SCENARIO, build=build_delayed_harness, runs=2)
    assert repeated["snapshots"]["before"]["clock"] == {"now": 0, "pending": 0}
    assert repeated["snapshots"]["during"]["clock"] == {"now": 30_000, "pending": 0}
    assert repeated["snapshots"]["after"]["clock"] == {"now": 30_000, "pending": 0}
    assert repeated["results"][0]["snapshots"] == repeated["results"][1]["snapshots"]


def test_journey_harness_supports_builtin_advance_action() -> None:
    scenario = {
        "id": "smoke-advance-action",
        "side": "client",
        "domain": "harness",
        "steps": [{"action": "advance", "at": 0, "args": {"ms": 5_000}}],
        "expect": {
            "before": {"clock": {"now": 0, "pending": 0}},
            "after": {"clock": {"now": 5_000, "pending": 0}},
            "positive": [{"path": "clock.now", "equals": 5_000}],
            "negative": [{"path": "clock.now", "equals": 0}],
        },
    }
    result = run_scenario(scenario, build=build_delayed_harness)
    assert result["snapshots"]["after"]["clock"]["now"] == 5_000
    assert result["steps"][0]["result"] == 5_000

    past = {
        **scenario,
        "id": "smoke-advance-past",
        "steps": [
            {"action": "advance", "at": 0, "args": {"ms": 10}},
            {"action": "checkpoint", "at": 5, "args": {"label": "during"}},
        ],
        "expect": {},
    }
    with pytest.raises(JourneyExecutionError, match="in the past"):
        run_scenario(past, build=build_delayed_harness)


def test_journey_harness_enforces_snapshots_and_positive_negative_rules() -> None:
    mutations = [
        (
            lambda scenario: scenario["expect"].update(
                {"after": {"state": {"seg1": {"value": "broken"}}}}
            ),
            "snapshot after",
            "state.seg1.value",
        ),
        (
            lambda scenario: scenario["expect"].update(
                {
                    "positive": [
                        {
                            "phase": "after",
                            "path": "state.seg1.value",
                            "equals": "broken",
                        }
                    ]
                }
            ),
            "positive",
            "state.seg1.value",
        ),
        (
            lambda scenario: scenario["expect"].update(
                {
                    "negative": [
                        {
                            "phase": "after",
                            "path": "state.seg1.value",
                            "equals": "serving",
                        }
                    ]
                }
            ),
            "negative",
            "state.seg1.value",
        ),
    ]
    for mutate, first_pattern, second_pattern in mutations:
        scenario = copy.deepcopy(SERVER_SCENARIO)
        mutate(scenario)
        with pytest.raises(JourneyExpectationError) as excinfo:
            run_scenario(scenario, build=build_server_harness)
        message = str(excinfo.value)
        assert first_pattern in message
        if second_pattern is not None:
            assert second_pattern in message
        assert excinfo.value.failures

    missing_during = {
        "id": "smoke-missing-during",
        "side": "client",
        "domain": "harness",
        "steps": [{"action": "noop", "at": 0}],
        "expect": {"during": {"state": {"value": "loading"}}},
    }
    with pytest.raises(JourneyExpectationError) as excinfo:
        run_scenario(
            missing_during,
            build=lambda scenario, clock: {
                "actions": {"noop": lambda _ctx, _args: None},
                "snapshot": lambda: {"state": {"value": "idle"}},
            },
        )
    assert "missing snapshot during" in str(excinfo.value)
    assert excinfo.value.failures

    with pytest.raises(JourneyExpectationError):
        check_scenario_expectations(
            SERVER_SCENARIO,
            {"snapshots": {"before": {}, "during": {}, "after": {}}},
        )


@pytest.mark.parametrize(
    ("label", "mutate"),
    [
        ("missing id", lambda s: s.pop("id")),
        ("bad side", lambda s: s.update({"side": "browser"})),
        ("missing domain", lambda s: s.pop("domain")),
        ("bad journey", lambda s: s.update({"journey": "J12"})),
        ("steps not list", lambda s: s.update({"steps": {}})),
        ("negative at", lambda s: s["steps"][0].update({"at": -1})),
        ("bool at", lambda s: s["steps"][0].update({"at": True})),
        ("string at", lambda s: s["steps"][0].update({"at": "0"})),
        ("unknown step key", lambda s: s["steps"][0].update({"delay": 1})),
        ("empty action", lambda s: s["steps"][0].update({"action": ""})),
        (
            "non-monotonic at",
            lambda s: s.update(
                {
                    "steps": [
                        {"action": "noop", "at": 10},
                        {"action": "noop", "at": 5},
                    ]
                }
            ),
        ),
        ("expect not object", lambda s: s.update({"expect": []})),
        ("unknown expect key", lambda s: s["expect"].update({"extra": True})),
        ("positive wrong type", lambda s: s["expect"].update({"positive": {}})),
        (
            "rule missing path",
            lambda s: s["expect"].update({"positive": [{"equals": 1}]}),
        ),
        (
            "rule two matchers",
            lambda s: s["expect"].update(
                {"positive": [{"path": "state", "equals": 1, "length": 1}]}
            ),
        ),
        (
            "rule no matcher",
            lambda s: s["expect"].update({"negative": [{"path": "state"}]}),
        ),
        (
            "rule bad phase",
            lambda s: s["expect"].update(
                {"positive": [{"phase": "later", "path": "state", "equals": 1}]}
            ),
        ),
        (
            "rule bad length",
            lambda s: s["expect"].update(
                {"positive": [{"path": "state", "length": -1}]}
            ),
        ),
        (
            "rule bad exists",
            lambda s: s["expect"].update(
                {"positive": [{"path": "state", "exists": "yes"}]}
            ),
        ),
        (
            "rule empty path segment",
            lambda s: s["expect"].update(
                {"positive": [{"path": "state..value", "exists": True}]}
            ),
        ),
        ("tags not list", lambda s: s.update({"tags": "smoke"})),
    ],
)
def test_validate_scenario_rejects_malformed_data(label: str, mutate) -> None:
    minimal = {
        "id": "valid-scenario",
        "side": "client",
        "domain": "harness",
        "steps": [{"action": "noop", "at": 0, "args": {}}],
        "expect": {},
    }
    valid = copy.deepcopy(minimal)
    assert validate_scenario(valid) is valid

    broken = copy.deepcopy(minimal)
    mutate(broken)
    with pytest.raises(JourneyValidationError):
        validate_scenario(broken)


def test_journey_harness_wraps_unknown_actions_and_action_errors() -> None:
    unknown = {
        "id": "smoke-unknown-action",
        "side": "client",
        "domain": "harness",
        "steps": [{"action": "missing-action", "at": 0}],
        "expect": {},
    }
    with pytest.raises(JourneyExecutionError, match="unknown action.*missing-action"):
        run_scenario(
            unknown,
            build=lambda scenario, clock: {
                "snapshot": lambda: {},
                "dispose": lambda: None,
            },
        )

    throwing = {**unknown, "id": "smoke-throwing-action", "steps": [{"action": "boom", "at": 0}]}

    def boom(_ctx, _args):
        raise RuntimeError("boom from action")

    with pytest.raises(JourneyExecutionError, match="boom from action") as excinfo:
        run_scenario(
            throwing,
            build=lambda scenario, clock: {
                "actions": {"boom": boom},
                "snapshot": lambda: {},
            },
        )
    assert "step 0" in str(excinfo.value)

    non_json = {
        "id": "smoke-non-json-snapshot",
        "side": "client",
        "domain": "harness",
        "steps": [],
        "expect": {},
    }
    with pytest.raises(JourneyExecutionError):
        run_scenario(
            non_json,
            build=lambda scenario, clock: {"snapshot": lambda: {"bad": object()}},
        )


def test_scenario_catalog_maps_j1_to_j11_and_loader_validates_files(tmp_path: Path) -> None:
    catalog = json.loads((SCENARIOS_DIR / "catalog.json").read_text(encoding="utf-8"))
    assert catalog["version"] == 1
    assert [journey["id"] for journey in catalog["journeys"]] == [
        f"J{index}" for index in range(1, 12)
    ]
    expected_sides = {
        "J1": ["client", "loopback"],
        "J2": ["client", "server"],
        "J3": ["client", "server"],
        "J4": ["client", "server", "loopback"],
        "J5": ["client", "server", "loopback"],
        "J6": ["client", "server", "loopback"],
        "J7": ["client", "server"],
        "J8": ["client", "server"],
        "J9": ["client", "server"],
        "J10": ["client", "server", "loopback"],
        "J11": ["client", "server"],
    }
    client_scenarios = load_scenarios(SCENARIOS_DIR, prefix="client-")
    server_scenarios = load_scenarios(SCENARIOS_DIR, prefix="server-")
    loopback_scenarios = load_scenarios(SCENARIOS_DIR, prefix="loopback-")
    assert len(client_scenarios) >= 11
    assert len(server_scenarios) >= 10
    assert len(loopback_scenarios) >= 5
    for scenario in server_scenarios:
        assert scenario["side"] == "server"
    for scenario in loopback_scenarios:
        assert scenario["side"] == "loopback"
    for journey in catalog["journeys"]:
        assert isinstance(journey["title"], str) and journey["title"]
        assert journey["sides"] == expected_sides[journey["id"]]
        assert sorted(journey["scenarios"]) == sorted(
            scenario["id"]
            for scenario in client_scenarios + server_scenarios + loopback_scenarios
            if scenario.get("journey") == journey["id"]
        )
        assert len(journey["scenarios"]) > 0
        if journey["id"] == "J11":
            assert journey["test_charts"] == ["clientPrefetch", "serverPrefetch"]
            assert journey["transitions"] == []
        else:
            assert len(journey["transitions"]) > 0
        for transition in journey["transitions"]:
            assert sorted(transition) == ["chart", "event", "from", "target"]
    required = {
        ":".join(
            [
                transition["chart"],
                transition["from"],
                transition["event"],
                transition["target"],
            ]
        )
        for transition in catalog["required_transitions"]
    }
    assert len(required) == len(catalog["required_transitions"])
    covered = {
        ":".join(
            [
                transition["chart"],
                transition["from"],
                transition["event"],
                transition["target"],
            ]
        )
        for journey in catalog["journeys"]
        for transition in journey["transitions"]
    }
    assert covered == required

    assert len(load_scenarios(SCENARIOS_DIR)) == len(client_scenarios) + len(
        server_scenarios
    ) + len(loopback_scenarios)

    minimal = {
        "id": "valid-scenario",
        "side": "client",
        "domain": "harness",
        "steps": [{"action": "noop", "at": 0, "args": {}}],
        "expect": {},
    }
    (tmp_path / "catalog.json").write_text(json.dumps(catalog), encoding="utf-8")
    (tmp_path / "client-smoke.json").write_text(json.dumps(minimal), encoding="utf-8")
    assert [item["id"] for item in load_scenarios(tmp_path)] == ["valid-scenario"]
    assert load_scenarios(tmp_path, prefix="server-") == []

    (tmp_path / "server-smoke.json").write_text(
        json.dumps({**minimal, "id": "server-smoke"}), encoding="utf-8"
    )
    assert [item["id"] for item in load_scenarios(tmp_path, prefix="server-")] == [
        "server-smoke"
    ]
    (tmp_path / "client-duplicate.json").write_text(json.dumps(minimal), encoding="utf-8")
    with pytest.raises(JourneyValidationError):
        load_scenarios(tmp_path)
    (tmp_path / "client-duplicate.json").unlink()
    (tmp_path / "broken.json").write_text("{", encoding="utf-8")
    with pytest.raises(JourneyValidationError):
        load_scenarios(tmp_path)


def test_run_scenario_repeated_reports_first_differing_path() -> None:
    counter = {"value": 0}

    def tick(_ctx, _args):
        counter["value"] += 1
        return counter["value"]

    scenario = {
        "id": "smoke-nondeterministic",
        "side": "client",
        "domain": "harness",
        "steps": [{"action": "tick", "at": 0}],
        "expect": {},
    }
    with pytest.raises(JourneyDeterminismError) as excinfo:
        run_scenario_repeated(
            scenario,
            build=lambda scenario, clock: {
                "actions": {"tick": tick},
                "snapshot": lambda: {"state": {"counter": counter["value"]}},
            },
            runs=2,
        )
    assert "snapshots.after.state.counter" in str(excinfo.value)
