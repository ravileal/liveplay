from __future__ import annotations

import copy
import threading
from pathlib import Path
from typing import Callable

import pytest

from state_engine.definition import load_definition
from state_engine.server_bridge import ServerBridge

MODULE_ROOT = Path(__file__).resolve().parents[2]
DEFINITION = load_definition(MODULE_ROOT / "contract")
ZERO = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}


def wait_event(event: threading.Event, timeout: float = 2.0) -> None:
    assert event.wait(timeout) is True, "timed out waiting for deterministic event"


class WorkerTable:
    """Deterministic worker table: every call has started/release events by op/key/index."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ops: dict[str, dict] = {}
        self._gates: dict[tuple[str, str, int], dict] = {}
        self._counters: dict[tuple[str, str], int] = {}
        self.calls: list[dict] = []

    def register(
        self,
        op: str,
        result: object = None,
        *,
        cancel_only: bool = False,
    ) -> None:
        self._ops[op] = {"result": result, "cancel_only": cancel_only}

    def gate(self, op: str, key: str, index: int = 0) -> dict:
        with self._lock:
            return self._gates.setdefault((op, key, index), self._new_gate())

    @staticmethod
    def _new_gate() -> dict:
        return {
            "started": threading.Event(),
            "release": threading.Event(),
            "finished": threading.Event(),
            "signal": None,
        }

    def workers(self) -> dict[str, Callable]:
        return {op: self._make_worker(op, config) for op, config in self._ops.items()}

    def _make_worker(self, op: str, config: dict) -> Callable:
        def worker(effect: dict, signal: threading.Event):
            key = effect.get("key")
            with self._lock:
                index = self._counters.get((op, key), 0)
                self._counters[(op, key)] = index + 1
                gate = self._gates.setdefault((op, key, index), self._new_gate())
                gate["signal"] = signal
                self.calls.append({"op": op, "effect": copy.deepcopy(effect), "index": index})
            gate["started"].set()
            try:
                if config["cancel_only"]:
                    assert signal.wait(4.0) is True
                else:
                    assert gate["release"].wait(4.0) is True
                result = config["result"]
                if callable(result):
                    return result(index, effect, signal)
                return copy.deepcopy(result)
            finally:
                gate["finished"].set()

        return worker

    def call_count(self, op: str, key: str | None = None) -> int:
        with self._lock:
            return sum(
                1
                for call in self.calls
                if call["op"] == op
                and (key is None or call["effect"].get("key") == key)
            )


def make_emitter() -> tuple[list[dict], threading.Event, Callable[[dict], None]]:
    emitted: list[dict] = []
    event = threading.Event()

    def emit(payload: dict) -> None:
        emitted.append(payload)
        event.set()

    return emitted, event, emit


def test_request_check_ready_serve_flow_emits_segment_ready_only_after_serve() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_READY", "payload": {"segment": "seg1"}})
    table.register(
        "serve-segment",
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/seg1.ts"}},
    )
    check_gate = table.gate("check-segment", "seg1")
    serve_gate = table.gate("serve-segment", "seg1")
    emitted, emitted_event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    # BEFORE: idle state, no worker, no emission, zero stats.
    assert bridge.get_state("seg1") == {"value": "idle", "context": {}, "epochId": 0}
    assert emitted == []
    assert bridge.stats() == ZERO

    decision = bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})

    # DURING check: checking epoch 1, one active check worker, no emission.
    assert "rejected" not in decision
    assert decision["state"] == {"value": "checking", "context": {}, "epochId": 1}
    assert [effect["op"] for effect in decision["effects"]] == ["check-segment"]
    wait_event(check_gate["started"])
    assert bridge.get_state("seg1")["value"] == "checking"
    assert check_gate["signal"].is_set() is False
    assert table.calls[0]["effect"] == {
        "op": "check-segment",
        "channel": "check",
        "key": "seg1",
        "args": {},
        "epochId": 1,
    }
    assert emitted == []
    assert bridge.stats() == {
        "active_keys": 1,
        "active_work": 1,
        "waiters": 1,
        "cancelled": 0,
    }

    # CHECK_READY moves to serving and starts the serve worker, still no emission.
    check_gate["release"].set()
    wait_event(serve_gate["started"])
    assert bridge.get_state("seg1") == {"value": "serving", "context": {}, "epochId": 1}
    assert emitted == []
    assert bridge.stats()["active_work"] == 1
    assert table.call_count("produce-segment") == 0

    # Serve completion emits SEGMENT_READY and clears stats.
    serve_gate["release"].set()
    wait_event(emitted_event)
    assert emitted == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg1", "path": "/seg1.ts"},
        }
    ]
    assert bridge.get_state("seg1") == {"value": "serving", "context": {}, "epochId": 1}
    assert bridge.stats() == ZERO
    assert table.call_count("check-segment") == 1
    assert table.call_count("serve-segment") == 1


def test_request_check_missing_produces_then_serves_before_emitting() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_MISSING", "payload": {"segment": "seg1"}})
    table.register("produce-segment", {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    table.register(
        "serve-segment",
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/made.ts"}},
    )
    check_gate = table.gate("check-segment", "seg1")
    produce_gate = table.gate("produce-segment", "seg1")
    serve_gate = table.gate("serve-segment", "seg1")
    emitted, emitted_event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(check_gate["started"])
    check_gate["release"].set()
    wait_event(produce_gate["started"])

    # DURING produce: producing.running, produce worker active, no emission.
    assert bridge.get_state("seg1") == {
        "value": "producing.running",
        "context": {},
        "epochId": 1,
    }
    assert emitted == []

    produce_gate["release"].set()
    wait_event(serve_gate["started"])
    assert bridge.get_state("seg1") == {"value": "serving", "context": {}, "epochId": 1}
    assert emitted == []

    serve_gate["release"].set()
    wait_event(emitted_event)
    assert emitted == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg1", "path": "/made.ts"},
        }
    ]
    assert bridge.stats() == ZERO
    assert table.call_count("check-segment") == 1
    assert table.call_count("produce-segment") == 1
    assert table.call_count("serve-segment") == 1


def test_burst_same_key_shares_one_worker_and_only_current_epoch_emits() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_READY", "payload": {"segment": "seg1"}})
    table.register(
        "serve-segment",
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/seg1.ts"}},
    )
    check_gate = table.gate("check-segment", "seg1")
    serve_gate = table.gate("serve-segment", "seg1")
    emitted, emitted_event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    decisions = [
        bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
        for _ in range(5)
    ]
    assert [decision["state"]["epochId"] for decision in decisions] == [1, 2, 3, 4, 5]
    wait_event(check_gate["started"])

    # DURING burst: one check worker, only the latest epoch is an active waiter.
    assert table.call_count("check-segment") == 1
    assert bridge.get_state("seg1") == {"value": "checking", "context": {}, "epochId": 5}
    assert bridge.stats() == {
        "active_keys": 1,
        "active_work": 1,
        "waiters": 1,
        "cancelled": 4,
    }
    assert emitted == []

    check_gate["release"].set()
    wait_event(serve_gate["started"])
    assert bridge.get_state("seg1")["value"] == "serving"
    assert bridge.get_state("seg1")["epochId"] == 5
    assert table.call_count("check-segment") == 1
    assert emitted == []

    serve_gate["release"].set()
    wait_event(emitted_event)
    assert emitted == [
        {
            "type": "SEGMENT_READY",
            "epochId": 5,
            "payload": {"segment": "seg1", "path": "/seg1.ts"},
        }
    ]
    assert table.call_count("check-segment") == 1
    assert table.call_count("serve-segment") == 1
    assert bridge.stats() == ZERO


def test_cancel_channel_epoch_signals_worker_suppresses_late_result_and_transitions() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_READY", "payload": {"segment": "seg1"}})
    table.register("serve-segment", {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    gate = table.gate("check-segment", "seg1")
    emitted, _event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(gate["started"])

    # Wrong epoch/channel does not touch the in-flight request.
    assert bridge.cancel("check", epoch_id=99) == 0
    assert bridge.cancel("produce") == 0
    assert gate["signal"].is_set() is False
    assert bridge.get_state("seg1")["value"] == "checking"
    assert bridge.stats()["waiters"] == 1

    assert bridge.cancel("check", epoch_id=1) == 1
    assert gate["signal"].is_set() is True
    assert bridge.get_state("seg1") == {"value": "cancelled", "context": {}, "epochId": 1}
    assert bridge.stats() == {
        "active_keys": 0,
        "active_work": 1,
        "waiters": 0,
        "cancelled": 1,
    }
    assert bridge.cancel("check", epoch_id=1) == 0

    # Late worker result is suppressed; close joins the draining worker.
    gate["release"].set()
    bridge.close()
    assert emitted == []
    assert bridge.stats() == ZERO


def test_cancel_event_uses_chart_transition_and_cancels_worker() -> None:
    table = WorkerTable()
    table.register("produce-segment", {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    check_gate = table.gate("check-segment", "seg1")
    table.register("check-segment", {"type": "CHECK_MISSING", "payload": {"segment": "seg1"}})
    produce_gate = table.gate("produce-segment", "seg1")
    emitted, _event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(check_gate["started"])
    check_gate["release"].set()
    wait_event(produce_gate["started"])
    assert bridge.get_state("seg1")["value"] == "producing.running"

    cancelled = bridge.submit({"type": "CANCEL", "payload": {"segment": "seg1"}})

    assert "rejected" not in cancelled
    assert cancelled["state"] == {"value": "cancelled", "context": {}, "epochId": 1}
    assert produce_gate["signal"].is_set() is True
    assert bridge.stats()["active_keys"] == 0
    assert emitted == []

    produce_gate["release"].set()
    bridge.close()
    assert emitted == []
    assert bridge.stats() == ZERO


def test_worker_error_emits_segment_failed_once_and_retry_runs_fresh_worker() -> None:
    table = WorkerTable()

    def flaky(index: int, _effect: dict, _signal: threading.Event) -> dict:
        if index == 0:
            raise RuntimeError("disk full")
        return {"type": "CHECK_READY", "payload": {"segment": "seg1"}}

    table.register("check-segment", flaky)
    table.register(
        "serve-segment",
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/ok.ts"}},
    )
    check_gate_0 = table.gate("check-segment", "seg1", 0)
    check_gate_1 = table.gate("check-segment", "seg1", 1)
    serve_gate = table.gate("serve-segment", "seg1")
    emitted, emitted_event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(check_gate_0["started"])
    check_gate_0["release"].set()
    wait_event(emitted_event)

    assert emitted == [
        {
            "type": "SEGMENT_FAILED",
            "epochId": 1,
            "payload": {"segment": "seg1", "error": "disk full"},
        }
    ]
    assert bridge.get_state("seg1") == {"value": "failed", "context": {}, "epochId": 1}
    assert bridge.stats() == ZERO

    # Retry after failure starts a new worker and succeeds.
    emitted_event.clear()
    retry = bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    assert retry["state"] == {"value": "checking", "context": {}, "epochId": 2}
    wait_event(check_gate_1["started"])
    assert table.call_count("check-segment") == 2
    check_gate_1["release"].set()
    wait_event(serve_gate["started"])
    assert bridge.get_state("seg1")["value"] == "serving"
    serve_gate["release"].set()
    wait_event(emitted_event)
    assert emitted[1] == {
        "type": "SEGMENT_READY",
        "epochId": 2,
        "payload": {"segment": "seg1", "path": "/ok.ts"},
    }
    assert len(emitted) == 2
    assert bridge.stats() == ZERO


def test_invalid_worker_event_and_missing_worker_fail_explicitly_without_deadlock() -> None:
    table = WorkerTable()
    table.register("check-segment", "not-an-event")
    gate = table.gate("check-segment", "seg1")
    emitted, emitted_event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(gate["started"])
    gate["release"].set()
    wait_event(emitted_event)
    assert emitted[0]["type"] == "SEGMENT_FAILED"
    assert emitted[0]["payload"]["segment"] == "seg1"
    assert "invalid worker event" in emitted[0]["payload"]["error"]
    assert bridge.get_state("seg1")["value"] == "failed"
    assert bridge.stats() == ZERO

    # Missing worker op is an explicit failure, not a crash or hang.
    emitted2, emitted2_event, emit2 = make_emitter()
    missing = ServerBridge(DEFINITION, {}, emit2)
    decision = missing.submit({"type": "REQUEST", "payload": {"segment": "seg2"}})
    assert "rejected" not in decision
    wait_event(emitted2_event)
    assert emitted2[0]["type"] == "SEGMENT_FAILED"
    assert missing.get_state("seg2")["value"] == "failed"
    assert "missing worker" in emitted2[0]["payload"]["error"]
    assert missing.stats() == ZERO
    bridge.close()
    missing.close()


def test_forbidden_transitions_and_malformed_events_are_rejected_atomically() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_READY", "payload": {"segment": "seg1"}})
    gate = table.gate("check-segment", "seg1")
    emitted, _event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    # CHECK_READY on idle is forbidden: no state change, effect, worker or emit.
    rejected = bridge.submit({"type": "CHECK_READY", "payload": {"segment": "seg1"}})
    assert rejected["rejected"]["code"] == "INVALID_TRANSITION"
    assert rejected["effects"] == []
    assert bridge.get_state("seg1")["value"] == "idle"
    assert emitted == []
    assert bridge.stats() == ZERO
    assert table.call_count("check-segment") == 0

    # Malformed events reject explicitly without touching any state.
    for malformed in (None, "REQUEST", {}, {"type": "REQUEST"}, {"type": "REQUEST", "payload": {"segment": ""}}):
        result = bridge.submit(malformed)  # type: ignore[arg-type]
        assert "rejected" in result
        assert result["rejected"]["code"] == "INVALID_TRANSITION"
    assert bridge.get_state("seg1")["value"] == "idle"
    assert bridge.stats() == ZERO

    # Forbidden transition mid-flight leaves the active worker/state untouched.
    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(gate["started"])
    mid_rejected = bridge.submit({"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    assert mid_rejected["rejected"]["code"] == "INVALID_TRANSITION"
    assert bridge.get_state("seg1") == {"value": "checking", "context": {}, "epochId": 1}
    assert gate["signal"].is_set() is False
    assert bridge.stats()["waiters"] == 1
    assert emitted == []

    bridge.cancel("check")
    gate["release"].set()
    bridge.close()
    assert emitted == []
    assert bridge.stats() == ZERO


def test_per_key_state_isolation_and_throttle_pause_resume_flow() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_MISSING", "payload": {"segment": "seg1"}})
    table.register("produce-segment", {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    table.register(
        "serve-segment",
        {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/throttled.ts"}},
    )
    table.register("pause-worker", None)
    table.register("resume-worker", None)
    check_gate = table.gate("check-segment", "seg1")
    produce_gate = table.gate("produce-segment", "seg1")
    serve_gate = table.gate("serve-segment", "seg1")
    for op in ("pause-worker", "resume-worker"):
        table.gate(op, "seg1")["release"].set()
    emitted, emitted_event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    # A second key stays independent in its own initial state.
    assert bridge.get_state("seg2") == {"value": "idle", "context": {}, "epochId": 0}
    wait_event(check_gate["started"])
    check_gate["release"].set()
    wait_event(produce_gate["started"])
    assert bridge.get_state("seg1")["value"] == "producing.running"
    assert bridge.get_state("seg2")["value"] == "idle"

    paused = bridge.submit({"type": "THROTTLE_PAUSE", "payload": {"segment": "seg1"}})
    assert paused["state"]["value"] == "producing.throttled"
    # THROTTLE_PAUSE neither cancels nor replaces the produce worker.
    assert produced_signal_still_clear(produce_gate) is True
    assert table.call_count("produce-segment") == 1
    resumed = bridge.submit({"type": "THROTTLE_RESUME", "payload": {"segment": "seg1"}})
    assert resumed["state"]["value"] == "producing.running"
    assert produced_signal_still_clear(produce_gate) is True
    assert table.call_count("produce-segment") == 1
    assert emitted == []

    produce_gate["release"].set()
    wait_event(serve_gate["started"])
    assert bridge.get_state("seg1")["value"] == "serving"
    serve_gate["release"].set()
    wait_event(emitted_event)
    assert emitted == [
        {
            "type": "SEGMENT_READY",
            "epochId": 1,
            "payload": {"segment": "seg1", "path": "/throttled.ts"},
        }
    ]
    assert bridge.get_state("seg1")["value"] == "serving"
    # Close joins side-effect workers so stats are deterministically zero.
    bridge.close()
    assert bridge.stats() == ZERO
    assert table.call_count("pause-worker") == 1
    assert table.call_count("resume-worker") == 1


def produced_signal_still_clear(gate: dict) -> bool:
    signal = gate.get("signal")
    return signal is not None and signal.is_set() is False


def test_throttle_pause_resume_keeps_produce_worker_and_real_produce_cancel_signals_it() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_MISSING", "payload": {"segment": "seg1"}})
    table.register("produce-segment", {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    table.register("serve-segment", {"type": "SEGMENT_READY", "payload": {"segment": "seg1"}})
    table.register("pause-worker", None)
    table.register("resume-worker", None)
    check_gate = table.gate("check-segment", "seg1")
    produce_gate = table.gate("produce-segment", "seg1")
    pause_gate = table.gate("pause-worker", "seg1")
    resume_gate = table.gate("resume-worker", "seg1")
    for gate in (pause_gate, resume_gate):
        gate["release"].set()
    emitted, _event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    wait_event(check_gate["started"])
    check_gate["release"].set()
    wait_event(produce_gate["started"])
    assert bridge.get_state("seg1")["value"] == "producing.running"
    assert produced_signal_still_clear(produce_gate) is True

    # BEFORE cancel: pause/resume run as separate side-effect records only.
    pause = bridge.submit({"type": "THROTTLE_PAUSE", "payload": {"segment": "seg1"}})
    assert pause["state"]["value"] == "producing.throttled"
    wait_event(pause_gate["started"])
    assert produce_gate["signal"].is_set() is False
    assert table.call_count("produce-segment") == 1

    resume = bridge.submit({"type": "THROTTLE_RESUME", "payload": {"segment": "seg1"}})
    assert resume["state"]["value"] == "producing.running"
    wait_event(resume_gate["started"])
    assert produce_gate["signal"].is_set() is False
    assert table.call_count("produce-segment") == 1
    assert bridge.get_state("seg1")["value"] == "producing.running"
    assert emitted == []

    # DURING real produce cancel: worker signal is set and state becomes cancelled.
    cancelled = bridge.cancel("produce")
    assert cancelled >= 1
    assert produce_gate["signal"].is_set() is True
    assert bridge.get_state("seg1") == {"value": "cancelled", "context": {}, "epochId": 1}
    assert bridge.stats()["active_keys"] == 0
    assert bridge.stats()["waiters"] == 0

    # AFTER: late produce result is suppressed; close joins and stats clear.
    produce_gate["release"].set()
    bridge.close()
    assert emitted == []
    assert bridge.stats() == ZERO
    assert table.call_count("produce-segment") == 1
    assert table.call_count("serve-segment") == 0


def test_close_cancels_all_keys_clears_maps_and_rejects_further_work() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_READY"}, cancel_only=True)
    gates = {
        "seg1": table.gate("check-segment", "seg1"),
        "seg2": table.gate("check-segment", "seg2"),
    }
    emitted, _event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    bridge.submit({"type": "REQUEST", "payload": {"segment": "seg2"}})
    wait_event(gates["seg1"]["started"])
    wait_event(gates["seg2"]["started"])
    assert bridge.stats() == {
        "active_keys": 2,
        "active_work": 2,
        "waiters": 2,
        "cancelled": 0,
    }

    bridge.close()

    assert emitted == []
    assert bridge.stats() == ZERO
    assert gates["seg1"]["signal"].is_set() is True
    assert gates["seg2"]["signal"].is_set() is True
    # Maps were cleared: keys read back as the chart initial state.
    assert bridge.get_state("seg1") == {"value": "idle", "context": {}, "epochId": 0}
    assert bridge.get_state("seg2") == {"value": "idle", "context": {}, "epochId": 0}

    after = bridge.submit({"type": "REQUEST", "payload": {"segment": "seg3"}})
    assert after["rejected"]["code"] == "BRIDGE_CLOSED"
    assert bridge.cancel("check") == 0
    bridge.close()
    assert table.call_count("check-segment") == 2
    assert bridge.stats() == ZERO


def test_bridge_repeated_runs_are_deterministic() -> None:
    def run_once() -> dict:
        table = WorkerTable()
        table.register("check-segment", {"type": "CHECK_READY", "payload": {"segment": "seg1"}})
        table.register(
            "serve-segment",
            {"type": "SEGMENT_READY", "payload": {"segment": "seg1", "path": "/seg1.ts"}},
        )
        check_gate = table.gate("check-segment", "seg1")
        serve_gate = table.gate("serve-segment", "seg1")
        emitted, emitted_event, emit = make_emitter()
        bridge = ServerBridge(DEFINITION, table.workers(), emit)
        first = bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
        wait_event(check_gate["started"])
        check_gate["release"].set()
        wait_event(serve_gate["started"])
        serve_gate["release"].set()
        wait_event(emitted_event)
        snapshot = {
            "first": copy.deepcopy(first),
            "emitted": copy.deepcopy(emitted),
            "state": bridge.get_state("seg1"),
            "stats": bridge.stats(),
        }
        bridge.close()
        snapshot["closed_stats"] = bridge.stats()
        return snapshot

    baseline = run_once()
    for _ in range(3):
        assert run_once() == baseline


def test_forget_cancels_worker_drops_state_and_next_request_starts_fresh_worker() -> None:
    table = WorkerTable()
    table.register("check-segment", {"type": "CHECK_READY"}, cancel_only=True)
    first_gate = table.gate("check-segment", "seg1", 0)
    second_gate = table.gate("check-segment", "seg1", 1)
    emitted, _event, emit = make_emitter()
    bridge = ServerBridge(DEFINITION, table.workers(), emit)

    # BEFORE: no state key, forget unknown is a no-op.
    assert bridge.state_count() == 0
    assert bridge.forget("missing") is None
    assert bridge.state_count() == 0

    first = bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    assert not first.get("rejected")
    assert first["state"]["value"] == "checking"
    wait_event(first_gate["started"])
    assert bridge.state_count() == 1

    # forget: cancels the active waiter/worker, RESETs and removes the state.
    decision = bridge.forget("seg1")
    assert decision is not None
    assert decision["state"]["value"] == "idle"
    assert first_gate["signal"].is_set() is True
    assert bridge.get_state("seg1") == {"value": "idle", "context": {}, "epochId": 0}
    assert bridge.state_count() == 0
    assert bridge.stats()["active_keys"] == 0
    assert bridge.stats()["waiters"] == 0
    wait_event(first_gate["finished"])
    flight = bridge._single_flight
    with flight._cond:
        assert flight._cond.wait_for(lambda: flight._active_work == 0, 2.0)
    assert bridge.stats()["active_work"] == 0
    assert emitted == []

    # Next REQUEST creates a new worker/state instead of joining the old ticket.
    second = bridge.submit({"type": "REQUEST", "payload": {"segment": "seg1"}})
    assert not second.get("rejected")
    assert second["state"]["value"] == "checking"
    assert second["state"]["epochId"] == 1
    wait_event(second_gate["started"])
    assert table.call_count("check-segment") == 2
    assert bridge.state_count() == 1

    bridge.close()
    assert bridge.state_count() == 0
    assert bridge.stats() == ZERO
    assert bridge.forget("seg1") is None
    assert table.call_count("check-segment") == 2
    assert emitted == []
