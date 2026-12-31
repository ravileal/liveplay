from __future__ import annotations

import copy
import hashlib
import json
import threading
import time
from pathlib import Path
from typing import Any, Callable

import pytest

from fake_clock import FakeClock
from fake_worker import FakeWorkerTable
from journey_harness import (
    create_server_snapshot,
    load_scenarios,
    run_scenario_repeated,
)
from recording_client import RecordingClient
from state_engine import (
    ServerBridge,
    SingleFlight,
    SingleFlightCancelled,
    SingleFlightClosed,
    create_cancellation_registry,
    load_definition,
)

MODULE_ROOT = Path(__file__).resolve().parents[2]
SCENARIOS_DIR = MODULE_ROOT / "test-harness" / "scenarios"
DEFINITION = load_definition(MODULE_ROOT / "contract")
ZERO = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}
JOURNEY_REPETITIONS = 20
TIME_LIMIT_SECONDS = 15.0


def _current_stats(flight: SingleFlight) -> dict[str, int]:
    waiters = sum(len(entry.waiters) for entry in flight._entries.values())
    cancelled = sum(entry.cancelled_waiters for entry in flight._entries.values()) + sum(
        entry.cancelled_waiters for entry in flight._draining
    )
    return {
        "active_keys": len(flight._entries),
        "active_work": flight._active_work,
        "waiters": waiters,
        "cancelled": cancelled,
    }


def wait_bridge_stats(
    bridge: ServerBridge, expected: dict[str, int] = ZERO, timeout: float = 4.0
) -> dict[str, int]:
    """Deterministic barrier on the SingleFlight condition (no sleeps)."""
    flight = bridge._single_flight
    with flight._cond:
        ok = flight._cond.wait_for(lambda: _current_stats(flight) == expected, timeout)
        if not ok:
            raise AssertionError(
                f"Timed out waiting for single-flight stats {expected}; "
                f"current {_current_stats(flight)}"
            )
        return _current_stats(flight)


def hash_json(value: Any) -> str:
    payload = json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def test_single_flight_two_500_waiter_bursts_cancel_cleanly_with_zero_stats() -> None:
    started_at = time.monotonic()
    total_requests = 0
    for burst in range(2):
        flight = SingleFlight()
        release = threading.Event()
        started = threading.Event()
        active_factories = 0
        active_lock = threading.RLock()
        release_cond = threading.Condition(active_lock)
        calls: list[str] = []
        signals: list[threading.Event] = []

        def factory(
            signal: threading.Event,
            _burst: int = burst,
            _release: threading.Event = release,
            _started: threading.Event = started,
            _calls: list[str] = calls,
            _signals: list[threading.Event] = signals,
            _cond: threading.Condition = release_cond,
        ) -> dict:
            nonlocal active_factories
            with active_lock:
                active_factories += 1
                _calls.append("run")
                _signals.append(signal)
            _started.set()
            try:
                assert _release.wait(4.0) is True, "worker release timed out"
                return {"burst": _burst, "status": "ok"}
            finally:
                with _cond:
                    active_factories -= 1
                    _cond.notify_all()

        # BEFORE: no keys, work, waiters or cancellation accounting.
        assert flight.stats() == ZERO
        assert active_factories == 0

        tickets = [flight.submit("seg", f"w{index}", factory) for index in range(500)]
        total_requests += 500
        assert started.wait(4.0) is True, "worker did not start"
        assert calls == ["run"]
        assert flight.stats() == {
            "active_keys": 1,
            "active_work": 1,
            "waiters": 500,
            "cancelled": 0,
        }

        # DURING: cancel 499 waiters; worker remains alive for the last waiter.
        assert all(flight.cancel(ticket) for ticket in tickets[:-1])
        assert flight.stats() == {
            "active_keys": 1,
            "active_work": 1,
            "waiters": 1,
            "cancelled": 499,
        }
        with pytest.raises(SingleFlightCancelled):
            tickets[0].wait(1.0)

        release.set()
        assert tickets[-1].wait(4.0) == {"burst": burst, "status": "ok"}
        assert calls == ["run"]
        assert signals[0].is_set() is False

        # AFTER: zero stats and no active factory worker; close joins and seals.
        assert flight.stats() == ZERO
        with release_cond:
            assert release_cond.wait_for(lambda: active_factories == 0, 2.0)
        flight.close()
        assert flight.stats() == ZERO
        with pytest.raises(SingleFlightClosed):
            flight.submit("seg", "late", lambda _signal: "never")

    assert total_requests == 1000
    assert time.monotonic() - started_at < TIME_LIMIT_SECONDS


def test_single_flight_500_distinct_keys_release_entries_with_zero_stats() -> None:
    started_at = time.monotonic()
    flight = SingleFlight()
    active_factories = 0
    cond = threading.Condition()
    calls = 0

    def make_factory(key: str) -> Callable[[threading.Event], dict]:
        def factory(_signal: threading.Event) -> dict:
            nonlocal active_factories, calls
            with cond:
                calls += 1
                active_factories += 1
            try:
                return {"key": key}
            finally:
                with cond:
                    active_factories -= 1
                    cond.notify_all()

        return factory

    assert flight.stats() == ZERO
    for index in range(500):
        key = f"seg-{index:04d}"
        ticket = flight.submit(key, f"w-{index}", make_factory(key))
        assert ticket.wait(4.0) == {"key": key}
        assert flight.stats() == ZERO
    assert calls == 500
    with cond:
        assert cond.wait_for(lambda: active_factories == 0, 2.0)
    flight.close()
    assert flight.stats() == ZERO
    assert time.monotonic() - started_at < TIME_LIMIT_SECONDS


def test_cancellation_registry_1000_tokens_leave_no_active_channel_or_timer() -> None:
    started_at = time.monotonic()
    registry = create_cancellation_registry()
    clock = FakeClock()
    total = 0

    # BEFORE: no active channels/tokens and no timers.
    assert registry.active_channels() == []
    assert registry.active_tokens() == []
    assert clock.pending() == 0

    for burst in range(2):
        tokens = [
            registry.register("seek", key=f"seg-{burst}-{index}", epoch_id=index)
            for index in range(500)
        ]
        total += len(tokens)

        # DURING: 500 active tokens on one channel; signals still clear.
        assert registry.active_channels() == ["seek"]
        assert len(registry.active_tokens()) == 500
        assert all(token.is_set() is False for token in tokens)
        assert clock.pending() == 0

        # Cancel one key explicitly, then the burst as a whole.
        assert registry.cancel("seek", key=f"seg-{burst}-0") is True
        assert tokens[0].is_set() is True
        assert len(registry.active_tokens()) == 499
        assert registry.cancel("seek", key=f"seg-{burst}-0") is False
        assert registry.cancel_all() == 499

        # AFTER: all tokens signalled and registry empty.
        assert all(token.is_set() is True for token in tokens)
        assert registry.active_channels() == []
        assert registry.active_tokens() == []
        assert clock.pending() == 0

    assert total == 1000
    assert time.monotonic() - started_at < TIME_LIMIT_SECONDS


class StormWorkers:
    """Barrier-driven workers for the server bridge burst stress test."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._release = threading.Event()
        self.check_started = 0
        self.active = 0
        self.started = 0
        self.finished = 0
        self.total_check = 0
        self.total_serve = 0
        self.calls: list[dict[str, Any]] = []

    def new_round(self) -> None:
        with self._lock:
            assert self.active == 0
            assert self.finished == self.started
            self._release = threading.Event()
            self.check_started = 0
            self.started = 0
            self.finished = 0

    def check(self, effect: dict, signal: threading.Event) -> dict:
        with self._lock:
            release = self._release
            self.check_started += 1
            self.total_check += 1
            self.started += 1
            self.active += 1
            self.calls.append(
                {
                    "op": "check-segment",
                    "key": effect.get("key"),
                    "epochId": effect.get("epochId"),
                }
            )
            self._cond.notify_all()
        try:
            if not release.wait(4.0):
                raise TimeoutError(f"check worker {effect.get('key')} release timed out")
            return {"type": "CHECK_READY", "payload": {"segment": effect["key"]}}
        finally:
            with self._lock:
                self.active -= 1
                self.finished += 1
                self._cond.notify_all()

    def serve(self, effect: dict, signal: threading.Event) -> dict:
        with self._lock:
            self.total_serve += 1
            self.started += 1
            self.active += 1
            self.calls.append(
                {
                    "op": "serve-segment",
                    "key": effect.get("key"),
                    "epochId": effect.get("epochId"),
                }
            )
            self._cond.notify_all()
        try:
            key = effect["key"]
            return {
                "type": "SEGMENT_READY",
                "payload": {"segment": key, "path": f"/{key}.ts"},
            }
        finally:
            with self._lock:
                self.active -= 1
                self.finished += 1
                self._cond.notify_all()

    def release_round(self) -> None:
        with self._lock:
            self._release.set()

    def wait_check_started(self, count: int, timeout: float = 4.0) -> None:
        with self._cond:
            ok = self._cond.wait_for(lambda: self.check_started >= count, timeout)
            if not ok:
                raise AssertionError(
                    f"Timed out waiting for {count} check workers; "
                    f"started={self.check_started}"
                )

    def wait_idle(self, timeout: float = 4.0) -> None:
        with self._cond:
            ok = self._cond.wait_for(
                lambda: self.active == 0 and self.finished == self.started, timeout
            )
            if not ok:
                raise AssertionError(
                    f"Timed out waiting for workers idle; active={self.active} "
                    f"started={self.started} finished={self.finished}"
                )


def run_bridge_storm(
    *, rounds: int = 2, keys: int = 25, per_key: int = 20
) -> dict[str, Any]:
    workers = StormWorkers()
    client = RecordingClient()
    clock = FakeClock()
    bridge = ServerBridge(
        DEFINITION,
        {"check-segment": workers.check, "serve-segment": workers.serve},
        client.emit,
        clock=clock,
        chart_id="serverDelivery",
    )
    key_names = [f"seg-{index:03d}" for index in range(keys)]
    submissions = 0
    per_round_counts: list[dict[str, Any]] = []

    # BEFORE: zero states/events/stats/workers/timers.
    assert bridge.stats() == ZERO
    assert len(bridge._active) == 0
    assert client.snapshot() == []
    assert clock.pending() == 0
    assert workers.active == 0
    for key in key_names:
        assert bridge.get_state(key) == {"value": "idle", "context": {}, "epochId": 0}

    for round_index in range(rounds):
        workers.new_round()
        emitted_before = len(client.snapshot())
        calls_before = len(workers.calls)

        for key in key_names:
            for request_index in range(per_key):
                expected_epoch = round_index * per_key + request_index + 1
                decision = bridge.submit(
                    {"type": "REQUEST", "payload": {"segment": key}}
                )
                assert "rejected" not in decision
                assert decision["state"] == {
                    "value": "checking",
                    "context": {},
                    "epochId": expected_epoch,
                }
                submissions += 1

        workers.wait_check_started(keys)
        # DURING burst: one shared check worker and one waiter per key; old epochs cancelled.
        assert workers.check_started == keys
        assert len(workers.calls) - calls_before == keys
        assert bridge.stats() == {
            "active_keys": keys,
            "active_work": keys,
            "waiters": keys,
            "cancelled": keys * (per_key - 1),
        }
        assert len(bridge._active) == keys
        assert len(client.snapshot()) == emitted_before
        assert clock.pending() == 0
        latest_epoch = round_index * per_key + per_key
        for key in key_names:
            assert bridge.get_state(key) == {
                "value": "checking",
                "context": {},
                "epochId": latest_epoch,
            }

        workers.release_round()
        events = client.wait_for_count(emitted_before + keys, timeout=4.0)
        wait_bridge_stats(bridge, ZERO)
        workers.wait_idle()

        # AFTER burst: stats zero, no active records, no live worker, only latest epoch emitted.
        assert bridge.stats() == ZERO
        assert len(bridge._active) == 0
        assert workers.active == 0
        assert workers.finished == workers.started
        assert clock.pending() == 0
        assert len(events) == emitted_before + keys
        new_events = events[emitted_before:]
        assert all(event["type"] == "SEGMENT_READY" for event in new_events)
        assert sorted(event["payload"]["segment"] for event in new_events) == sorted(
            key_names
        )
        assert all(event["epochId"] == latest_epoch for event in new_events)
        assert all(
            event["payload"]["path"] == f"/{event['payload']['segment']}.ts"
            for event in new_events
        )
        for key in key_names:
            assert bridge.get_state(key) == {
                "value": "serving",
                "context": {},
                "epochId": latest_epoch,
            }
        assert workers.total_check == (round_index + 1) * keys
        assert workers.total_serve == (round_index + 1) * keys
        per_round_counts.append(
            {
                "round": round_index,
                "submitted": keys * per_key,
                "check_calls": workers.check_started,
                "emitted": len(new_events),
                "latest_epoch": latest_epoch,
            }
        )

    # Close cancels/closes cleanly, joins workers and rejects new requests.
    bridge.close()
    assert bridge.stats() == ZERO
    assert len(bridge._active) == 0
    assert clock.pending() == 0
    assert workers.active == 0
    assert workers.finished == workers.started
    assert len(client.snapshot()) == rounds * keys
    rejected = bridge.submit({"type": "REQUEST", "payload": {"segment": key_names[0]}})
    assert rejected["rejected"]["code"] == "BRIDGE_CLOSED"
    assert rejected["effects"] == []
    assert len(client.snapshot()) == rounds * keys
    for key in key_names:
        assert bridge.get_state(key) == {"value": "idle", "context": {}, "epochId": 0}

    final_states = {
        key: bridge.get_state(key) for key in key_names
    }
    emitted_sorted = sorted(
        client.snapshot(), key=lambda event: (event["epochId"], event["payload"]["segment"])
    )
    return {
        "rounds": rounds,
        "keys": keys,
        "per_key": per_key,
        "submissions": submissions,
        "per_round": per_round_counts,
        "emitted_count": len(emitted_sorted),
        "emitted_sorted": emitted_sorted,
        "final_states": final_states,
        "stats": bridge.stats(),
    }


def test_server_bridge_1000_request_storm_leaks_nothing_and_is_deterministic() -> None:
    started_at = time.monotonic()
    first = run_bridge_storm()
    second = run_bridge_storm()
    elapsed = time.monotonic() - started_at

    assert first == second
    assert first["submissions"] == 1000
    assert first["rounds"] == 2
    assert first["emitted_count"] == 50
    assert [entry["submitted"] for entry in first["per_round"]] == [500, 500]
    assert [entry["check_calls"] for entry in first["per_round"]] == [25, 25]
    assert [entry["emitted"] for entry in first["per_round"]] == [25, 25]
    assert [entry["latest_epoch"] for entry in first["per_round"]] == [20, 40]
    assert all(
        state == {"value": "idle", "context": {}, "epochId": 0}
        for state in first["final_states"].values()
    )
    assert first["stats"] == ZERO
    assert elapsed < TIME_LIMIT_SECONDS


def _serve_result(_index: int, effect: dict, _signal: threading.Event) -> dict:
    return {
        "type": "SEGMENT_READY",
        "payload": {"path": f"/{effect['key']}.ts"},
    }


def build_server_journey(scenario: dict, clock: FakeClock) -> dict[str, Any]:
    journey = scenario["journey"]
    table = FakeWorkerTable(timeout=2.0)
    if journey == "J4":
        table.register("check-segment", {"type": "CHECK_MISSING", "payload": {}})
        table.register("produce-segment", {"type": "SEGMENT_READY", "payload": {}})
        table.register("serve-segment", result=_serve_result)
        keys = ["seg4"]
    elif journey == "J5":
        table.register("check-segment", {"type": "CHECK_READY", "payload": {}})
        table.register("serve-segment", result=_serve_result)
        keys = ["seg5", "seg6"]
    else:
        raise AssertionError(f"Unsupported stress journey {journey}")

    client = RecordingClient()
    bridge = ServerBridge(
        DEFINITION, table.workers(), client.emit, clock=clock, chart_id="serverDelivery"
    )

    def submit(_ctx, args):
        return bridge.submit(copy.deepcopy(args["event"]))

    def wait_worker(_ctx, args):
        table.wait_started(args["op"], args["key"], args.get("index", 0))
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

    def wait_stats(_ctx, args):
        return wait_bridge_stats(
            bridge, args.get("expected", ZERO), args.get("timeout", 4.0)
        )

    def close_bridge(_ctx, _args):
        bridge.close()
        return bridge.stats()

    return {
        "actions": {
            "submit": submit,
            "wait_worker": wait_worker,
            "release_worker": release_worker,
            "wait_emitted": wait_emitted,
            "wait_stats": wait_stats,
            "close": close_bridge,
        },
        "snapshot": lambda: create_server_snapshot(
            bridge, client, table, keys=keys, clock=clock
        ),
        "dispose": bridge.close,
    }


def test_server_journeys_j4_j5_repeat_20_times_with_identical_snapshot_hashes() -> None:
    scenarios = [
        scenario
        for scenario in load_scenarios(SCENARIOS_DIR, prefix="server-")
        if scenario.get("journey") in ("J4", "J5")
    ]
    assert sorted(scenario["journey"] for scenario in scenarios) == ["J4", "J5"]
    started_at = time.monotonic()

    for scenario in scenarios:
        audits: list[dict] = []

        def build(options, clock, _audits=audits):
            env = build_server_journey(options, clock)
            original_dispose = env["dispose"]

            def audited_dispose():
                original_dispose()
                _audits.append(env["snapshot"]())

            env["dispose"] = audited_dispose
            return env

        repeated = run_scenario_repeated(scenario, build=build, runs=JOURNEY_REPETITIONS)
        assert repeated["runs"] == JOURNEY_REPETITIONS
        results = repeated["results"]
        assert len(results) == JOURNEY_REPETITIONS
        hashes = [hash_json(result["snapshots"]) for result in results]
        assert len(set(hashes)) == 1, f"{scenario['id']}: snapshot hashes diverged"
        assert len(hashes[0]) == 64
        for result in results[1:]:
            assert result == results[0], f"{scenario['id']}: result diverged"
        assert len(audits) == JOURNEY_REPETITIONS
        audit_hashes = [hash_json(audit) for audit in audits]
        assert len(set(audit_hashes)) == 1, f"{scenario['id']}: audit hashes diverged"
        for audit in audits:
            assert audit["tokens"] == ZERO
            assert audit["clock"]["pending"] == 0
            for state in audit["state"].values():
                assert state == {"value": "idle", "context": {}, "epochId": 0}
            for gate in audit["workers"]["gates"]:
                assert gate["finished"] is True, f"{scenario['id']}: gate {gate} unfinished"

    assert time.monotonic() - started_at < 2 * TIME_LIMIT_SECONDS
