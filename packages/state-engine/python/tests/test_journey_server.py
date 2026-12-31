from __future__ import annotations

import copy
from pathlib import Path

import pytest

from fake_clock import FakeClock
from fake_worker import FakeWorkerTable
from journey_harness import (
    create_server_snapshot,
    load_scenarios,
    run_scenario_repeated,
)
from recording_client import RecordingClient
from state_engine.definition import create_definition, load_definition
from state_engine.server_bridge import ServerBridge

MODULE_ROOT = Path(__file__).resolve().parents[2]
SCENARIOS_DIR = MODULE_ROOT / "test-harness" / "scenarios"
DEFINITION = load_definition(MODULE_ROOT / "contract")
REPETITIONS = 5
ZERO = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}
JOURNEYS = [f"J{index}" for index in range(2, 12)]

PREFETCH_CHART = {
    "id": "serverPrefetch",
    "version": 1,
    "initial": "idle",
    "events": ["PREFETCH", "SEEK"],
    "channels": {
        "prefetch": {"keyFrom": "payload.segment"},
        "serve": {"keyFrom": "payload.segment"},
    },
    "states": {
        "idle": {},
        "serving": {},
    },
    "transitions": [
        {
            "from": "idle",
            "event": "PREFETCH",
            "target": "idle",
            "effects": [
                {"op": "prefetch-segment", "channel": "prefetch", "args": {}}
            ],
        },
        {
            "from": "idle",
            "event": "SEEK",
            "target": "serving",
            "startsEpoch": True,
            "effects": [
                {"op": "cancel", "channel": "prefetch", "args": {}},
                {"op": "serve-segment", "channel": "serve", "args": {}},
            ],
        },
        {
            "from": "serving",
            "event": "PREFETCH",
            "target": "serving",
            "effects": [
                {"op": "prefetch-segment", "channel": "prefetch", "args": {}}
            ],
        },
        {
            "from": "serving",
            "event": "SEEK",
            "target": "serving",
            "startsEpoch": True,
            "effects": [
                {"op": "cancel", "channel": "prefetch", "args": {}},
                {"op": "serve-segment", "channel": "serve", "args": {}},
            ],
        },
    ],
}
PREFETCH_DEFINITION = create_definition([PREFETCH_CHART])

SCENARIO_CONFIG = {
    "server-j2-cached-check-ready": {
        "chart": "serverDelivery",
        "keys": ["seg2"],
        "check": "ready",
    },
    "server-j3-missing-produce-serve": {
        "chart": "serverDelivery",
        "keys": ["seg3"],
        "check": "missing",
    },
    "server-j4-gap-restart-single-flight": {
        "chart": "serverDelivery",
        "keys": ["seg4"],
        "check": "missing",
    },
    "server-j5-storm-one-worker-per-key": {
        "chart": "serverDelivery",
        "keys": ["seg5", "seg6"],
        "check": "ready",
    },
    "server-j6-stale-epoch-not-emitted": {
        "chart": "serverDelivery",
        "keys": ["seg6"],
        "check": "ready",
    },
    "server-j7-throttle-pause-resume": {
        "chart": "serverDelivery",
        "keys": ["seg7"],
        "check": "missing",
    },
    "server-j8-worker-failure-retry": {
        "chart": "serverDelivery",
        "keys": ["seg8"],
        "check": "flaky",
    },
    "server-j9-last-waiter-cancel": {
        "chart": "serverDelivery",
        "keys": ["seg9"],
        "check": "cancel_only",
    },
    "server-j10-close-cancels-all": {
        "chart": "serverDelivery",
        "keys": ["seg10a", "seg10b"],
        "check": "cancel_only",
    },
    "server-j11-prefetch-preempted": {
        "chart": "serverPrefetch",
        "keys": ["seg002"],
        "prefetch": True,
    },
    "server-j9-cancel-produce-serve-retry": {
        "chart": "serverDelivery",
        "keys": ["seg4"],
        "check": "missing_then_ready",
        "produce": "cancel_only",
        "serve": "cancel_only",
    },
    "server-j8-produce-failure": {
        "chart": "serverDelivery",
        "keys": ["seg8p"],
        "check": "missing",
        "produce_error": "produce failed",
    },
    "server-j8-serve-failure": {
        "chart": "serverDelivery",
        "keys": ["seg8s"],
        "check": "ready",
        "serve_error": "serve failed",
    },
}


def _serve_result(_index: int, effect: dict, _signal) -> dict:
    return {
        "type": "SEGMENT_READY",
        "payload": {"path": f"/{effect['key']}.ts"},
    }


def _flaky_check(index: int, _effect: dict, _signal):
    if index == 0:
        raise RuntimeError("disk full")
    return {"type": "CHECK_READY", "payload": {}}


def _missing_then_ready(index: int, _effect: dict, _signal):
    return {
        "type": "CHECK_MISSING" if index == 0 else "CHECK_READY",
        "payload": {},
    }


def _wait_stats(sf, expected: dict, timeout: float = 4.0) -> dict:
    """Deterministic barrier on SingleFlight condition (no real sleep)."""

    def current() -> dict:
        waiters = sum(len(entry.waiters) for entry in sf._entries.values())
        cancelled = sum(entry.cancelled_waiters for entry in sf._entries.values()) + sum(
            entry.cancelled_waiters for entry in sf._draining
        )
        return {
            "active_keys": len(sf._entries),
            "active_work": sf._active_work,
            "waiters": waiters,
            "cancelled": cancelled,
        }

    with sf._cond:
        ok = sf._cond.wait_for(
            lambda: all(current()[key] == value for key, value in expected.items()),
            timeout,
        )
        if not ok:
            raise TimeoutError(
                f"Timed out waiting for single-flight stats {expected}; "
                f"current {current()}"
            )
        return current()


def build_server_journey(scenario: dict, clock: FakeClock) -> dict:
    scenario_id = scenario["id"]
    if scenario_id not in SCENARIO_CONFIG:
        raise AssertionError(f"Unknown server journey scenario {scenario_id}")
    config = SCENARIO_CONFIG[scenario_id]
    table = FakeWorkerTable(timeout=2.0)
    if config["chart"] == "serverPrefetch":
        definition = PREFETCH_DEFINITION
        chart_id = "serverPrefetch"
        table.register("prefetch-segment", None, cancel_only=True)
        table.register("serve-segment", result=_serve_result)
    else:
        definition = DEFINITION
        chart_id = "serverDelivery"
        check = config["check"]
        if check == "ready":
            table.register(
                "check-segment", {"type": "CHECK_READY", "payload": {}}
            )
        elif check == "missing":
            table.register(
                "check-segment", {"type": "CHECK_MISSING", "payload": {}}
            )
        elif check == "flaky":
            table.register("check-segment", result=_flaky_check)
        elif check == "cancel_only":
            table.register("check-segment", None, cancel_only=True)
        elif check == "missing_then_ready":
            table.register("check-segment", result=_missing_then_ready)
        else:
            raise AssertionError(f"Unknown check mode {check}")
        produce_mode = config.get("produce")
        if produce_mode == "cancel_only":
            table.register("produce-segment", None, cancel_only=True)
        elif "produce_error" in config:
            table.register("produce-segment", error=config["produce_error"])
        else:
            table.register(
                "produce-segment",
                {"type": "SEGMENT_READY", "payload": {"path": "/produced.ts"}},
            )
        serve_mode = config.get("serve")
        if serve_mode == "cancel_only":
            table.register("serve-segment", None, cancel_only=True)
        elif "serve_error" in config:
            table.register("serve-segment", error=config["serve_error"])
        else:
            table.register("serve-segment", result=_serve_result)
        table.register("pause-worker", None)
        table.register("resume-worker", None)

    client = RecordingClient()
    bridge = ServerBridge(
        definition, table.workers(), client.emit, clock=clock, chart_id=chart_id
    )
    keys = list(config["keys"])

    def submit(_ctx, args):
        event = copy.deepcopy(args["event"])
        event_type = event.get("type")
        payload = event.get("payload") if isinstance(event, dict) else None
        key = payload.get("segment") if isinstance(payload, dict) else None
        if event_type == "THROTTLE_PAUSE" and isinstance(key, str):
            index = table.call_count("pause-worker", key)
            table.gate("pause-worker", key, index).release.set()
        elif event_type == "THROTTLE_RESUME" and isinstance(key, str):
            index = table.call_count("resume-worker", key)
            table.gate("resume-worker", key, index).release.set()
        return bridge.submit(event)

    def wait_worker(_ctx, args):
        table.wait_started(args["op"], args["key"], args.get("index", 0))
        return True

    def wait_finished(_ctx, args):
        table.wait_finished(args["op"], args["key"], args.get("index", 0))
        return True

    def release_worker(_ctx, args):
        op = args["op"]
        key = args["key"]
        index = args.get("index", 0)
        table.release(op, key, index)
        table.wait_finished(op, key, index)
        return True

    def wait_emitted(_ctx, args):
        return len(client.wait_for_count(args["count"], timeout=2.0))

    def cancel_channel(_ctx, args):
        count = bridge.cancel(args["channel"], args.get("epochId"))
        result = {"cancelled": count}
        if isinstance(args.get("key"), str):
            result["state"] = bridge.get_state(args["key"])
        return result

    def close_bridge(_ctx, _args):
        bridge.close()
        return bridge.stats()

    def wait_stats(_ctx, args):
        expected = args.get("expected", {})
        return _wait_stats(bridge._single_flight, expected, args.get("timeout", 2.0))

    return {
        "actions": {
            "submit": submit,
            "wait_worker": wait_worker,
            "wait_finished": wait_finished,
            "release_worker": release_worker,
            "wait_emitted": wait_emitted,
            "cancel": cancel_channel,
            "close": close_bridge,
            "wait_stats": wait_stats,
        },
        "snapshot": lambda: create_server_snapshot(
            bridge, client, table, keys=keys, clock=clock
        ),
        "dispose": bridge.close,
    }


def _run_repeated(scenario: dict) -> tuple[dict, list[dict]]:
    audits: list[dict] = []

    def build(options, clock):
        env = build_server_journey(options, clock)
        dispose = env["dispose"]

        def audited_dispose():
            dispose()
            audits.append(env["snapshot"]())

        env["dispose"] = audited_dispose
        return env

    repeated = run_scenario_repeated(scenario, build=build, runs=REPETITIONS)
    assert len(audits) == REPETITIONS
    for audit in audits[1:]:
        assert audit == audits[0]
    return repeated, audits


SERVER_SCENARIOS = load_scenarios(SCENARIOS_DIR, prefix="server-")


def _gate(snapshot: dict, op: str, key: str, index: int = 0) -> dict:
    for gate in snapshot["workers"]["gates"]:
        if gate["op"] == op and gate["key"] == key and gate["index"] == index:
            return gate
    raise AssertionError(f"missing gate {op}:{key}[{index}]")
def _count(snapshot: dict, op: str) -> int:
    return snapshot["workers"]["counts"].get(op, 0)


def _calls(snapshot: dict, op: str, key: str | None = None) -> list[dict]:
    return [
        call
        for call in snapshot["workers"]["calls"]
        if call["op"] == op and (key is None or call["key"] == key)
    ]


def _step_results(repeated: dict, action: str) -> list:
    return [
        step["result"]
        for step in repeated["result"]["steps"]
        if step["action"] == action
    ]


def _assert_common(repeated: dict, audits: list[dict], keys: list[str]) -> None:
    snapshots = repeated["snapshots"]
    for phase in ("before", "during", "after"):
        assert snapshots[phase]["clock"]["pending"] == 0
    assert snapshots["after"]["tokens"] == ZERO
    assert snapshots["after"]["state"].keys() == set(keys)
    assert len(audits) == REPETITIONS
    audit = audits[0]
    assert audit["tokens"] == ZERO
    assert audit["clock"] == {
        "now": snapshots["after"]["clock"]["now"],
        "pending": 0,
    }
    for key in keys:
        assert audit["state"][key] == {"value": "idle", "context": {}, "epochId": 0}
    for gate in audit["workers"]["gates"]:
        assert gate["finished"] is True, f"gate not finished after dispose: {gate}"


def test_server_journeys_cover_j2_to_j11_with_before_during_after_and_rules() -> None:
    assert len(SERVER_SCENARIOS) >= len(JOURNEYS)
    ids = [scenario["id"] for scenario in SERVER_SCENARIOS]
    assert len(set(ids)) == len(ids)
    assert {scenario["journey"] for scenario in SERVER_SCENARIOS} == set(JOURNEYS)
    for scenario in SERVER_SCENARIOS:
        assert scenario["side"] == "server", scenario["id"]
        assert scenario["id"] in SCENARIO_CONFIG, scenario["id"]
        for phase in ("before", "during", "after"):
            assert isinstance(scenario["expect"].get(phase), dict), (
                scenario["id"],
                phase,
            )
        assert scenario["expect"].get("positive"), scenario["id"]
        assert scenario["expect"].get("negative"), scenario["id"]
        has_during = any(
            step["action"] in ("checkpoint", "snapshot")
            and (step.get("args", {}).get("label", "during") == "during")
            for step in scenario["steps"]
        )
        assert has_during, f"{scenario['id']} needs a during checkpoint"
    prefetch = next(
        scenario for scenario in SERVER_SCENARIOS if scenario["id"] == "server-j11-prefetch-preempted"
    )
    assert "prefetch-chart" in prefetch.get("tags", [])
    assert "PREFETCH" not in DEFINITION.charts["serverDelivery"]["events"]


def _check_j2(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg2"] == {"value": "checking", "context": {}, "epochId": 1}
    assert during["observer"] == []
    assert during["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    assert _count(during, "check-segment") == 1
    assert _gate(during, "check-segment", "seg2")["started"] is True
    assert _gate(during, "check-segment", "seg2")["signal_set"] is False
    assert _count(during, "serve-segment") == 0
    serving = repeated["snapshots"]["serving_started"]
    assert serving["state"]["seg2"] == {"value": "serving", "context": {}, "epochId": 1}
    assert serving["observer"] == []
    assert _calls(serving, "serve-segment", "seg2") == [
        {"op": "serve-segment", "key": "seg2", "index": 0, "epochId": 1}
    ]
    after = repeated["snapshots"]["after"]
    assert after["observer"] == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg2", "path": "/seg2.ts"},
        }
    ]
    assert _count(after, "check-segment") == 1
    assert _count(after, "serve-segment") == 1
    assert len(after["effects"]) == 2


def _check_j3(repeated: dict) -> None:
    checking = repeated["snapshots"]["checking"]
    assert checking["state"]["seg3"]["value"] == "checking"
    assert _count(checking, "check-segment") == 1
    assert _count(checking, "produce-segment") == 0
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg3"] == {
        "value": "producing.running",
        "context": {},
        "epochId": 1,
    }
    assert during["observer"] == []
    assert during["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    assert _count(during, "produce-segment") == 1
    assert _gate(during, "produce-segment", "seg3")["signal_set"] is False
    assert _count(during, "serve-segment") == 0
    serving = repeated["snapshots"]["serving_started"]
    assert serving["state"]["seg3"] == {"value": "serving", "context": {}, "epochId": 1}
    assert serving["observer"] == []
    assert _count(serving, "serve-segment") == 1
    after = repeated["snapshots"]["after"]
    assert after["observer"] == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg3", "path": "/seg3.ts"},
        }
    ]
    assert _count(after, "check-segment") == 1
    assert _count(after, "produce-segment") == 1
    assert _count(after, "serve-segment") == 1
    assert len(after["effects"]) == 3


def _check_j4(repeated: dict) -> None:
    dedup = repeated["snapshots"]["during"]
    assert dedup["state"]["seg4"] == {"value": "checking", "context": {}, "epochId": 2}
    assert dedup["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 1}
    assert _count(dedup, "check-segment") == 1
    assert dedup["observer"] == []
    restarted = repeated["snapshots"]["restarted"]
    assert restarted["state"]["seg4"] == {"value": "checking", "context": {}, "epochId": 3}
    assert restarted["observer"] == []
    assert restarted["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    assert _count(restarted, "check-segment") == 2
    assert _count(restarted, "produce-segment") == 1
    old_produce = _gate(restarted, "produce-segment", "seg4", 0)
    assert old_produce["signal_set"] is True
    assert old_produce["finished"] is True
    assert _gate(restarted, "check-segment", "seg4", 1)["signal_set"] is False
    assert _count(restarted, "serve-segment") == 0
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg4"] == {"value": "serving", "context": {}, "epochId": 3}
    assert after["observer"] == [
        {
            "type": "SEGMENT_READY",
            "epochId": 3,
            "payload": {"segment": "seg4", "path": "/seg4.ts"},
        }
    ]
    assert _count(after, "check-segment") == 2
    assert _count(after, "produce-segment") == 2
    assert _count(after, "serve-segment") == 1
    assert len(after["effects"]) == 5


def _check_j5(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg5"] == {"value": "checking", "context": {}, "epochId": 5}
    assert during["state"]["seg6"] == {"value": "checking", "context": {}, "epochId": 1}
    assert during["observer"] == []
    assert during["tokens"] == {"active_keys": 2, "active_work": 2, "waiters": 2, "cancelled": 4}
    assert _count(during, "check-segment") == 2
    assert len(_calls(during, "check-segment", "seg5")) == 1
    assert len(_calls(during, "check-segment", "seg6")) == 1
    assert _gate(during, "check-segment", "seg5")["signal_set"] is False
    assert _gate(during, "check-segment", "seg6")["signal_set"] is False
    assert _count(during, "serve-segment") == 0
    submit_results = _step_results(repeated, "submit")[:6]
    assert [result["state"]["epochId"] for result in submit_results[:5]] == [1, 2, 3, 4, 5]
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg5"] == {"value": "serving", "context": {}, "epochId": 5}
    assert after["state"]["seg6"] == {"value": "serving", "context": {}, "epochId": 1}
    assert after["observer"] == [
        {"type": "SEGMENT_READY", "epochId": 5, "payload": {"segment": "seg5", "path": "/seg5.ts"}},
        {"type": "SEGMENT_READY", "epochId": 1, "payload": {"segment": "seg6", "path": "/seg6.ts"}},
    ]
    assert _count(after, "check-segment") == 2
    assert _count(after, "serve-segment") == 2


def _check_j6(repeated: dict) -> None:
    old_serve = repeated["snapshots"]["old_serve_started"]
    assert old_serve["state"]["seg6"] == {"value": "serving", "context": {}, "epochId": 1}
    assert old_serve["observer"] == []
    assert _gate(old_serve, "serve-segment", "seg6", 0)["signal_set"] is False
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg6"] == {"value": "checking", "context": {}, "epochId": 2}
    assert during["observer"] == []
    assert during["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    old_gate = _gate(during, "serve-segment", "seg6", 0)
    assert old_gate["signal_set"] is True
    assert old_gate["finished"] is True
    assert _count(during, "check-segment") == 2
    assert _count(during, "serve-segment") == 1
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg6"] == {"value": "serving", "context": {}, "epochId": 2}
    assert after["observer"] == [
        {
            "type": "SEGMENT_READY",
            "epochId": 2,
            "payload": {"segment": "seg6", "path": "/seg6.ts"},
        }
    ]
    assert _count(after, "serve-segment") == 2


def _check_j7(repeated: dict) -> None:
    running = repeated["snapshots"]["running"]
    assert running["state"]["seg7"] == {
        "value": "producing.running",
        "context": {},
        "epochId": 1,
    }
    assert _gate(running, "produce-segment", "seg7")["signal_set"] is False
    assert _count(running, "pause-worker") == 0
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg7"] == {
        "value": "producing.throttled",
        "context": {},
        "epochId": 1,
    }
    assert during["observer"] == []
    assert during["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    assert _count(during, "produce-segment") == 1
    assert _count(during, "pause-worker") == 1
    assert _count(during, "resume-worker") == 0
    assert _gate(during, "produce-segment", "seg7")["signal_set"] is False
    resumed = repeated["snapshots"]["resumed"]
    assert resumed["state"]["seg7"]["value"] == "producing.running"
    assert _count(resumed, "pause-worker") == 1
    assert _count(resumed, "resume-worker") == 1
    paused_again = repeated["snapshots"]["paused_again"]
    assert paused_again["state"]["seg7"]["value"] == "producing.throttled"
    assert _count(paused_again, "pause-worker") == 2
    resumed_again = repeated["snapshots"]["resumed_again"]
    assert resumed_again["state"]["seg7"]["value"] == "producing.running"
    assert _count(resumed_again, "resume-worker") == 2
    assert _gate(resumed_again, "produce-segment", "seg7")["signal_set"] is False
    after = repeated["snapshots"]["after"]
    assert after["observer"] == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg7", "path": "/seg7.ts"},
        }
    ]
    assert _count(after, "produce-segment") == 1
    assert _count(after, "pause-worker") == 2
    assert _count(after, "resume-worker") == 2


def _check_j8(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg8"] == {"value": "checking", "context": {}, "epochId": 1}
    assert during["observer"] == []
    assert _gate(during, "check-segment", "seg8", 0)["signal_set"] is False
    failed = repeated["snapshots"]["failed"]
    assert failed["state"]["seg8"] == {"value": "failed", "context": {}, "epochId": 1}
    assert failed["observer"] == [
        {
            "type": "SEGMENT_FAILED",
            "epochId": 1,
            "payload": {"segment": "seg8", "error": "disk full"},
        }
    ]
    assert failed["tokens"] == ZERO
    assert _count(failed, "check-segment") == 1
    assert _count(failed, "serve-segment") == 0
    retry = repeated["snapshots"]["retry"]
    assert retry["state"]["seg8"] == {"value": "checking", "context": {}, "epochId": 2}
    assert len(retry["observer"]) == 1
    assert retry["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    assert _count(retry, "check-segment") == 2
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg8"] == {"value": "serving", "context": {}, "epochId": 2}
    assert after["observer"] == [
        {
            "type": "SEGMENT_FAILED",
            "epochId": 1,
            "payload": {"segment": "seg8", "error": "disk full"},
        },
        {
            "type": "SEGMENT_READY",
            "epochId": 2,
            "payload": {"segment": "seg8", "path": "/seg8.ts"},
        },
    ]
    assert _count(after, "check-segment") == 2
    assert _count(after, "serve-segment") == 1


def _check_j9(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg9"] == {"value": "checking", "context": {}, "epochId": 1}
    assert during["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    assert _gate(during, "check-segment", "seg9")["signal_set"] is False
    assert during["observer"] == []
    cancelled = repeated["snapshots"]["cancelled"]
    assert cancelled["state"]["seg9"] == {"value": "cancelled", "context": {}, "epochId": 1}
    assert cancelled["tokens"] == ZERO
    gate = _gate(cancelled, "check-segment", "seg9")
    assert gate["signal_set"] is True
    assert gate["finished"] is True
    assert cancelled["observer"] == []
    cancel_results = _step_results(repeated, "cancel")
    assert cancel_results == [
        {
            "cancelled": 1,
            "state": {"value": "cancelled", "context": {}, "epochId": 1},
        }
    ]
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg9"] == {"value": "idle", "context": {}, "epochId": 0}
    assert after["observer"] == []
    assert after["tokens"] == ZERO


def _check_j10(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg10a"] == {"value": "checking", "context": {}, "epochId": 1}
    assert during["state"]["seg10b"] == {"value": "checking", "context": {}, "epochId": 1}
    assert during["tokens"] == {"active_keys": 2, "active_work": 2, "waiters": 2, "cancelled": 0}
    assert during["observer"] == []
    for key in ("seg10a", "seg10b"):
        gate = _gate(during, "check-segment", key)
        assert gate["signal_set"] is False
    after = repeated["snapshots"]["after"]
    assert after["observer"] == []
    assert after["tokens"] == ZERO
    for key in ("seg10a", "seg10b"):
        assert after["state"][key] == {"value": "idle", "context": {}, "epochId": 0}
        gate = _gate(after, "check-segment", key)
        assert gate["signal_set"] is True
        assert gate["finished"] is True
    assert _count(after, "check-segment") == 2
    close_results = _step_results(repeated, "close")
    assert close_results == [ZERO]
    last_submit = _step_results(repeated, "submit")[-1]
    assert last_submit["rejected"]["code"] == "BRIDGE_CLOSED"
    assert last_submit["effects"] == []


def _check_j11(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg002"] == {"value": "idle", "context": {}, "epochId": 0}
    assert during["observer"] == []
    assert during["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    prefetch_gate = _gate(during, "prefetch-segment", "seg002")
    assert prefetch_gate["started"] is True
    assert prefetch_gate["signal_set"] is False
    assert _calls(during, "prefetch-segment", "seg002") == [
        {"op": "prefetch-segment", "key": "seg002", "index": 0, "epochId": 0}
    ]
    preempted = repeated["snapshots"]["preempted"]
    assert preempted["state"]["seg002"] == {
        "value": "serving",
        "context": {},
        "epochId": 1,
    }
    assert preempted["observer"] == []
    assert preempted["tokens"] == {"active_keys": 1, "active_work": 1, "waiters": 1, "cancelled": 0}
    prefetch_gate = _gate(preempted, "prefetch-segment", "seg002")
    assert prefetch_gate["signal_set"] is True
    assert prefetch_gate["finished"] is True
    assert _gate(preempted, "serve-segment", "seg002")["signal_set"] is False
    assert _calls(preempted, "serve-segment", "seg002") == [
        {"op": "serve-segment", "key": "seg002", "index": 0, "epochId": 1}
    ]
    assert _count(preempted, "prefetch-segment") == 1
    seek_results = _step_results(repeated, "submit")[-1]
    assert [effect["op"] for effect in seek_results["effects"]] == [
        "cancel",
        "serve-segment",
    ]
    assert [effect["key"] for effect in seek_results["effects"]] == ["seg002", "seg002"]
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg002"] == {"value": "serving", "context": {}, "epochId": 1}
    assert after["observer"] == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg002", "path": "/seg002.ts"},
        }
    ]
    assert _count(after, "prefetch-segment") == 1
    assert _count(after, "serve-segment") == 1
    assert len(after["effects"]) == 2


def _check_j9_cancel_produce_serve_retry(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg4"] == {
        "value": "producing.running",
        "context": {},
        "epochId": 1,
    }
    assert during["observer"] == []
    assert _count(during, "produce-segment") == 1
    cancelled = repeated["snapshots"]["cancelled"]
    assert cancelled["state"]["seg4"] == {
        "value": "cancelled",
        "context": {},
        "epochId": 1,
    }
    assert cancelled["observer"] == []
    assert cancelled["tokens"] == ZERO
    produce_gate = _gate(cancelled, "produce-segment", "seg4")
    assert produce_gate["signal_set"] is True
    assert produce_gate["finished"] is True
    retry = repeated["snapshots"]["retry_checking"]
    assert retry["state"]["seg4"] == {
        "value": "checking",
        "context": {},
        "epochId": 2,
    }
    assert retry["observer"] == []
    serving = repeated["snapshots"]["serving_started"]
    assert serving["state"]["seg4"] == {
        "value": "serving",
        "context": {},
        "epochId": 2,
    }
    assert serving["observer"] == []
    assert _count(serving, "serve-segment") == 1
    cancelled_again = repeated["snapshots"]["cancelled_again"]
    assert cancelled_again["state"]["seg4"] == {
        "value": "cancelled",
        "context": {},
        "epochId": 2,
    }
    assert cancelled_again["observer"] == []
    assert cancelled_again["tokens"] == ZERO
    serve_gate = _gate(cancelled_again, "serve-segment", "seg4")
    assert serve_gate["signal_set"] is True
    assert serve_gate["finished"] is True
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg4"] == {
        "value": "cancelled",
        "context": {},
        "epochId": 2,
    }
    assert after["observer"] == []
    assert after["tokens"] == ZERO


def _check_j8_produce_failure(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg8p"] == {
        "value": "producing.running",
        "context": {},
        "epochId": 1,
    }
    assert during["observer"] == []
    assert _count(during, "check-segment") == 1
    assert _count(during, "produce-segment") == 1
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg8p"] == {
        "value": "failed",
        "context": {},
        "epochId": 1,
    }
    assert after["observer"] == [
        {
            "type": "SEGMENT_FAILED",
            "epochId": 1,
            "payload": {"segment": "seg8p", "error": "produce failed"},
        }
    ]
    assert after["tokens"] == ZERO
    produce_gate = _gate(after, "produce-segment", "seg8p")
    assert produce_gate["signal_set"] is False
    assert produce_gate["finished"] is True


def _check_j8_serve_failure(repeated: dict) -> None:
    during = repeated["snapshots"]["during"]
    assert during["state"]["seg8s"] == {
        "value": "serving",
        "context": {},
        "epochId": 1,
    }
    assert during["observer"] == []
    assert _count(during, "check-segment") == 1
    assert _count(during, "serve-segment") == 1
    after = repeated["snapshots"]["after"]
    assert after["state"]["seg8s"] == {
        "value": "failed",
        "context": {},
        "epochId": 1,
    }
    assert after["observer"] == [
        {
            "type": "SEGMENT_FAILED",
            "epochId": 1,
            "payload": {"segment": "seg8s", "error": "serve failed"},
        }
    ]
    assert after["tokens"] == ZERO
    serve_gate = _gate(after, "serve-segment", "seg8s")
    assert serve_gate["signal_set"] is False
    assert serve_gate["finished"] is True


CHECKERS = {
    "server-j2-cached-check-ready": _check_j2,
    "server-j3-missing-produce-serve": _check_j3,
    "server-j4-gap-restart-single-flight": _check_j4,
    "server-j5-storm-one-worker-per-key": _check_j5,
    "server-j6-stale-epoch-not-emitted": _check_j6,
    "server-j7-throttle-pause-resume": _check_j7,
    "server-j8-worker-failure-retry": _check_j8,
    "server-j9-last-waiter-cancel": _check_j9,
    "server-j10-close-cancels-all": _check_j10,
    "server-j11-prefetch-preempted": _check_j11,
    "server-j9-cancel-produce-serve-retry": _check_j9_cancel_produce_serve_retry,
    "server-j8-produce-failure": _check_j8_produce_failure,
    "server-j8-serve-failure": _check_j8_serve_failure,
}


@pytest.mark.parametrize(
    "scenario", SERVER_SCENARIOS, ids=[scenario["id"] for scenario in SERVER_SCENARIOS]
)
def test_server_journey_is_deterministic_and_clean(scenario: dict) -> None:
    assert scenario["id"] in SCENARIO_CONFIG
    repeated, audits = _run_repeated(scenario)
    assert repeated["runs"] == REPETITIONS
    for result in repeated["results"][1:]:
        assert result == repeated["results"][0]
    _assert_common(repeated, audits, SCENARIO_CONFIG[scenario["id"]]["keys"])
    CHECKERS[scenario["id"]](repeated)


def test_server_bridge_explicit_chart_id_selects_chart_and_validates_argument() -> None:
    bridge = ServerBridge(
        PREFETCH_DEFINITION,
        {},
        lambda _event: None,
        chart_id="serverPrefetch",
    )
    assert bridge.get_state("seg002") == {
        "value": "idle",
        "context": {},
        "epochId": 0,
    }
    bridge.close()
    for invalid in ("", None, 3):
        with pytest.raises(ValueError):
            ServerBridge(DEFINITION, {}, lambda _event: None, chart_id=invalid)
