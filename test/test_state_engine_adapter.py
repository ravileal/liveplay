#!/usr/bin/env python3
"""Server state-engine adapter behind LIVEPLAY_STATE_ENGINE (Task 5.1).

    python3 -m pytest test/test_state_engine_adapter.py -q

Covers the minimal server adapter contract before server parity/E2E:

* serverDelivery event -> effect/state mapping through the real ServerBridge;
* throttle pause/resume transitions, including the forbidden transition from
  serving (positive + negative assertions, before/during/after);
* cancellation of an active produce worker (signal set, state cancelled, no
  late emission, stats zero);
* worker failure -> failed/SEGMENT_FAILED and a later retry from failed;
* restart delegates to the real stream implementation under bypass;
* flag `1` connects the adapter and delegates public StreamEngine methods;
* flag `0`/unset keeps the legacy path and creates no adapter;
* `/api/health` still reports version/contract unchanged;
* Dockerfile copies the state-engine Python package and contract into /app.
"""
from __future__ import annotations

import copy
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
APP = os.path.join(ROOT, "app")
sys.path.insert(0, APP)

os.environ.setdefault("SUB_TRANSLATE", "off")
os.environ.setdefault("TRANSLATOR_MODE", "local")

import main  # noqa: E402
import stream as stream_mod  # noqa: E402
from state_engine_adapter import StateEngineAdapter  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"
ZERO_STATS = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}


def wait_event(event: threading.Event, timeout: float = 2.0) -> None:
    assert event.wait(timeout) is True, "timed out waiting for deterministic event"


def wait_until(predicate, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.002)
    return bool(predicate())


def wait_follower(adapter, segment: str, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    with adapter._cond:
        while True:
            shared = adapter._shared_ops.get(segment)
            if shared is not None and shared.get("followers", 0) > 0:
                return
            remaining = deadline - time.monotonic()
            assert remaining > 0, "follower did not join shared operation"
            adapter._cond.wait(remaining)


class _WorkerTable:
    """Deterministic worker table: gates started/release/finished, records signals."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ops: dict[str, dict] = {}
        self._gates: dict[tuple[str, str, int], dict] = {}
        self._counters: dict[tuple[str, str], int] = {}
        self.calls: list[dict] = []

    def register(self, op: str, result=None, *, cancel_only: bool = False,
                 error: BaseException | None = None, gated: bool = True) -> None:
        self._ops[op] = {
            "result": result,
            "cancel_only": cancel_only,
            "error": error,
            "gated": gated,
        }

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

    def workers(self) -> dict:
        return {op: self._make_worker(op) for op in self._ops}

    def _make_worker(self, op: str):
        def worker(effect: dict, signal: threading.Event):
            config = self._ops[op]
            key = effect.get("key")
            with self._lock:
                index = self._counters.get((op, key), 0)
                self._counters[(op, key)] = index + 1
                gate = self._gates.setdefault((op, key, index), self._new_gate())
                gate["signal"] = signal
                self.calls.append(copy.deepcopy(effect))
            gate["started"].set()
            try:
                if config["error"] is not None:
                    raise config["error"]
                if config.get("gated", True):
                    if config["cancel_only"]:
                        assert signal.wait(4.0) is True, "worker was not signalled"
                    else:
                        assert gate["release"].wait(4.0) is True, "gate was not released"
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
                1 for call in self.calls
                if call.get("op") == op
                and (key is None or call.get("key") == key)
            )

    def gate_for(self, op: str, key: str, index: int = 0) -> dict:
        return self.gate(op, key, index)


class MappingTest(unittest.TestCase):
    def test_request_check_ready_serve_maps_state_effects_and_emits(self):
        table = _WorkerTable()
        table.register("check-segment", {"type": "CHECK_READY", "payload": {}})
        table.register(
            "serve-segment",
            {"type": "SEGMENT_READY", "payload": {"path": "/hls/seg1.m4s"}},
        )
        adapter = StateEngineAdapter(engine=None, workers=table.workers())
        self.addCleanup(adapter.close)

        # BEFORE: idle, no emission, zero workers.
        self.assertEqual(adapter.get_state("seg1")["value"], "idle")
        self.assertEqual(adapter.emitted_events(), [])
        self.assertEqual(adapter.stats(), ZERO_STATS)

        decision = adapter.submit_event(
            {"type": "REQUEST", "payload": {"segment": "seg1"}}
        )
        # DURING check: checking epoch 1, check-segment effect, no emission.
        self.assertNotIn("rejected", decision)
        self.assertEqual(decision["state"]["value"], "checking")
        self.assertEqual(decision["state"]["epochId"], 1)
        self.assertEqual(
            [(e["op"], e["channel"], e["key"]) for e in decision["effects"]],
            [("check-segment", "check", "seg1")],
        )
        wait_event(table.gate_for("check-segment", "seg1")["started"])
        self.assertEqual(adapter.emitted_events(), [])
        self.assertEqual(table.call_count("produce-segment"), 0)
        self.assertEqual(table.call_count("serve-segment"), 0)

        # CHECK_READY -> serving, serve effect starts, still no emission.
        table.gate_for("check-segment", "seg1")["release"].set()
        wait_event(table.gate_for("serve-segment", "seg1")["started"])
        self.assertEqual(adapter.get_state("seg1")["value"], "serving")
        self.assertEqual(adapter.emitted_events(), [])

        # Serve completes -> SEGMENT_READY emitted with same key/epoch.
        table.gate_for("serve-segment", "seg1")["release"].set()
        event = adapter.wait_terminal("seg1", timeout=2.0)
        self.assertEqual(event["type"], "SEGMENT_READY")
        self.assertEqual(event["epochId"], 1)
        self.assertEqual(event["payload"]["segment"], "seg1")
        self.assertEqual(event["payload"]["path"], "/hls/seg1.m4s")
        self.assertEqual(adapter.get_state("seg1")["value"], "serving")
        self.assertEqual(adapter.stats(), ZERO_STATS)
        self.assertEqual(table.call_count("check-segment"), 1)
        self.assertEqual(table.call_count("serve-segment"), 1)
        self.assertEqual(table.call_count("produce-segment"), 0)

    def test_check_missing_enters_producing_running(self):
        table = _WorkerTable()
        table.register("check-segment", {"type": "CHECK_MISSING", "payload": {}})
        table.register("produce-segment", None, cancel_only=True)
        adapter = StateEngineAdapter(engine=None, workers=table.workers())
        self.addCleanup(adapter.close)

        adapter.submit_event({"type": "REQUEST", "payload": {"segment": "seg2"}})
        wait_event(table.gate_for("check-segment", "seg2")["started"])
        table.gate_for("check-segment", "seg2")["release"].set()
        wait_event(table.gate_for("produce-segment", "seg2")["started"])
        # DURING produce: producing.running, produce worker active, no emit.
        self.assertEqual(adapter.get_state("seg2")["value"], "producing.running")
        self.assertEqual(adapter.emitted_events(), [])
        self.assertEqual(adapter.stats()["active_work"], 1)
        # Negative: not serving and no serve worker.
        self.assertNotEqual(adapter.get_state("seg2")["value"], "serving")
        self.assertEqual(table.call_count("serve-segment"), 0)
        adapter.cancel("seg2")
        wait_event(table.gate_for("produce-segment", "seg2")["finished"])


class ThrottleTest(unittest.TestCase):
    def test_throttle_pause_resume_and_forbidden_from_serving(self):
        table = _WorkerTable()
        table.register("check-segment", {"type": "CHECK_MISSING", "payload": {}})
        table.register("produce-segment", None, cancel_only=True)
        table.register("pause-worker", None, gated=False)
        table.register("resume-worker", None, gated=False)
        adapter = StateEngineAdapter(engine=None, workers=table.workers())
        self.addCleanup(adapter.close)

        adapter.submit_event({"type": "REQUEST", "payload": {"segment": "seg7"}})
        wait_event(table.gate_for("check-segment", "seg7")["started"])
        table.gate_for("check-segment", "seg7")["release"].set()
        wait_event(table.gate_for("produce-segment", "seg7")["started"])
        self.assertEqual(adapter.get_state("seg7")["value"], "producing.running")

        # Pause: producing.running -> producing.throttled + pause-worker effect.
        paused = adapter.submit_event(
            {"type": "THROTTLE_PAUSE", "payload": {"segment": "seg7"}}
        )
        self.assertEqual(paused["state"]["value"], "producing.throttled")
        self.assertEqual(
            [(e["op"], e["channel"]) for e in paused["effects"]],
            [("pause-worker", "produce")],
        )
        self.assertNotIn("rejected", paused)
        self.assertEqual(adapter.get_state("seg7")["value"], "producing.throttled")

        # Resume: producing.throttled -> producing.running + resume-worker.
        resumed = adapter.submit_event(
            {"type": "THROTTLE_RESUME", "payload": {"segment": "seg7"}}
        )
        self.assertEqual(resumed["state"]["value"], "producing.running")
        self.assertEqual(
            [(e["op"], e["channel"]) for e in resumed["effects"]],
            [("resume-worker", "produce")],
        )
        self.assertEqual(adapter.get_state("seg7")["value"], "producing.running")
        adapter.cancel("seg7")
        wait_event(table.gate_for("produce-segment", "seg7")["finished"])

        # Forbidden transition: serving rejects THROTTLE_RESUME/PAUSE unchanged.
        table2 = _WorkerTable()
        table2.register("check-segment", {"type": "CHECK_READY", "payload": {}})
        table2.register("serve-segment", {"type": "SEGMENT_READY", "payload": {}})
        adapter2 = StateEngineAdapter(engine=None, workers=table2.workers())
        self.addCleanup(adapter2.close)
        adapter2.submit_event({"type": "REQUEST", "payload": {"segment": "seg8"}})
        wait_event(table2.gate_for("check-segment", "seg8")["started"])
        table2.gate_for("check-segment", "seg8")["release"].set()
        wait_event(table2.gate_for("serve-segment", "seg8")["started"])
        table2.gate_for("serve-segment", "seg8")["release"].set()
        adapter2.wait_terminal("seg8", timeout=2.0)
        self.assertEqual(adapter2.get_state("seg8")["value"], "serving")
        rejected = adapter2.submit_event(
            {"type": "THROTTLE_RESUME", "payload": {"segment": "seg8"}}
        )
        self.assertEqual(rejected["rejected"]["code"], "INVALID_TRANSITION")
        self.assertEqual(rejected["effects"], [])
        self.assertEqual(adapter2.get_state("seg8")["value"], "serving")


class RealEngineThrottleMappingTest(unittest.TestCase):
    def test_engine_throttle_pause_resume_maps_chart_state(self):
        class _Proc:
            def __init__(self):
                self.events = []

            def poll(self):
                return None

            def send_signal(self, sig):
                self.events.append(("signal", sig))

            def terminate(self):
                self.events.append(("terminate",))

            def kill(self):
                self.events.append(("kill",))

            def wait(self, timeout=None):
                return 0

        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}), \
                    mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", 3), \
                    mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", 1):
                engine = stream_mod.StreamEngine(
                    None, tmp, tmp, "http://127.0.0.1:8080")
                adapter = engine._state_engine_adapter
                self.addCleanup(adapter.close)
                out_dir = engine._hls_out_dir(HASH, 0)
                os.makedirs(out_dir, exist_ok=True)
                for index in range(6):
                    with open(os.path.join(out_dir, "seg%05d.m4s" % index), "wb") as fh:
                        fh.write(b"x")
                proc = _Proc()
                entry = stream_mod._HlsProc(
                    proc, out_dir, os.path.join(out_dir, "index.m3u8"))
                engine._hls[(HASH, 0)] = entry
                segment = "throttle:" + adapter.session_key(HASH, 0)
                # BEFORE: chart tracking idle, process running/not throttled.
                self.assertEqual(adapter.get_state(segment)["value"], "idle")
                self.assertFalse(entry.throttled)
                # DURING/AFTER: hls_path pauses -> producing.throttled.
                engine.hls_path(HASH, 0, "seg00000.m4s")
                self.assertTrue(entry.throttled)
                self.assertEqual(adapter.get_state(segment)["value"],
                                 "producing.throttled")
                self.assertEqual(proc.events, [("signal", stream_mod.signal.SIGSTOP)])
                # Demand resumes the single owner and the chart follows.
                engine.hls_path(HASH, 0, "seg00006.m4s")
                self.assertFalse(entry.throttled)
                self.assertEqual(adapter.get_state(segment)["value"],
                                 "producing.running")
                self.assertEqual(proc.events[-1],
                                 ("signal", stream_mod.signal.SIGCONT))
                # Stop cancels the tracking key and forgets it (positive idle,
                # negative not producing/cancelled leftovers in _states).
                self.assertTrue(engine.stop_session(HASH, 0))
                self.assertEqual(adapter.get_state(segment)["value"], "idle")
                self.assertNotEqual(adapter.get_state(segment)["value"],
                                    "producing.running")
                self.assertEqual(adapter.resource_counts()["states"], 0)
                adapter.close()
                self.assertEqual(adapter.stats(), ZERO_STATS)


class CancellationTest(unittest.TestCase):
    def test_cancel_producing_signals_worker_suppresses_late_result(self):
        table = _WorkerTable()
        table.register("check-segment", {"type": "CHECK_MISSING", "payload": {}})
        table.register(
            "produce-segment",
            {"type": "SEGMENT_READY", "payload": {"made": True}},
            cancel_only=True,
        )
        adapter = StateEngineAdapter(engine=None, workers=table.workers())
        self.addCleanup(adapter.close)

        adapter.submit_event({"type": "REQUEST", "payload": {"segment": "seg9"}})
        wait_event(table.gate_for("check-segment", "seg9")["started"])
        table.gate_for("check-segment", "seg9")["release"].set()
        produce_gate = table.gate_for("produce-segment", "seg9")
        wait_event(produce_gate["started"])
        # BEFORE cancel: producing, worker alive/not signalled, no emit.
        self.assertEqual(adapter.get_state("seg9")["value"], "producing.running")
        self.assertFalse(produce_gate["signal"].is_set())
        self.assertEqual(adapter.emitted_events(), [])

        decision = adapter.cancel("seg9")
        # DURING/AFTER cancel: cancelled, signal set, worker finished, no emit.
        self.assertEqual(decision["state"]["value"], "cancelled")
        wait_event(produce_gate["finished"])
        self.assertTrue(produce_gate["signal"].is_set())
        self.assertEqual(adapter.get_state("seg9")["value"], "cancelled")
        self.assertEqual(adapter.emitted_events(), [])
        self.assertEqual(adapter.stats(), ZERO_STATS)
        # Negative: late SEGMENT_READY of cancelled work is never emitted.
        self.assertFalse(any(e["type"] == "SEGMENT_READY"
                             for e in adapter.emitted_events()))


class ErrorTest(unittest.TestCase):
    def test_worker_failure_reaches_failed_and_retry_succeeds(self):
        table = _WorkerTable()
        table.register("check-segment", error=RuntimeError("spawn failed"))
        table.register("serve-segment", {"type": "SEGMENT_READY", "payload": {}})
        adapter = StateEngineAdapter(engine=None, workers=table.workers())
        self.addCleanup(adapter.close)

        adapter.submit_event({"type": "REQUEST", "payload": {"segment": "seg10"}})
        failed = adapter.wait_terminal("seg10", timeout=2.0)
        self.assertEqual(failed["type"], "SEGMENT_FAILED")
        self.assertIn("spawn failed", failed["payload"]["error"])
        self.assertEqual(adapter.get_state("seg10")["value"], "failed")
        self.assertEqual(adapter.stats(), ZERO_STATS)

        # Retry from failed: failed -> checking -> serving + SEGMENT_READY.
        table.register("check-segment", {"type": "CHECK_READY", "payload": {}})
        retry = adapter.submit_event(
            {"type": "REQUEST", "payload": {"segment": "seg10"}}
        )
        self.assertNotIn("rejected", retry)
        self.assertEqual(retry["state"]["epochId"], 2)
        wait_event(table.gate_for("check-segment", "seg10", 1)["started"])
        table.gate_for("check-segment", "seg10", 1)["release"].set()
        wait_event(table.gate_for("serve-segment", "seg10")["started"])
        table.gate_for("serve-segment", "seg10")["release"].set()
        ready = adapter.wait_terminal("seg10", timeout=2.0)
        self.assertEqual(ready["type"], "SEGMENT_READY")
        self.assertEqual(ready["epochId"], 2)
        self.assertEqual(adapter.get_state("seg10")["value"], "serving")


class StreamDelegationTest(unittest.TestCase):
    def _engine(self, tmp):
        return stream_mod.StreamEngine(None, tmp, tmp, "http://127.0.0.1:8080")

    def test_restart_is_not_a_separate_adapter_entry(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            self.addCleanup(adapter.close)
            # Seek restarts stay inside the seek worker via
            # _restart_at_locked_impl; there is no concurrent restart machine.
            self.assertFalse(hasattr(adapter, "restart_at_locked"))

    def test_ensure_seek_ready_stop_delegate_to_real_stream_impls(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            calls = []

            def fake_ensure(hash_str, file_index):
                calls.append(("ensure", hash_str, file_index))
                self.assertIsNone(engine._state_engine_active())
                return "/hls/index.m3u8"

            def fake_seek(hash_str, file_index, seconds):
                calls.append(("seek", hash_str, file_index, seconds))
                self.assertIsNone(engine._state_engine_active())
                return True

            def fake_ready(hash_str, file_index, name, timeout=None, wait=True):
                calls.append(("ready", hash_str, file_index, name, timeout, wait))
                self.assertIsNone(engine._state_engine_active())
                if name == "missing.m4s":
                    raise FileNotFoundError(name)
                return "/hls/seg00000.m4s"

            def fake_stop(hash_str, file_index):
                calls.append(("stop", hash_str, file_index))
                self.assertIsNone(engine._state_engine_active())
                return True

            engine._ensure_hls_impl = fake_ensure
            engine._hls_seek_demand_impl = fake_seek
            engine._hls_ready_file_impl = fake_ready
            engine._stop_session_impl = fake_stop

            self.assertEqual(adapter.ensure_hls(HASH, 0), "/hls/index.m3u8")
            self.assertTrue(adapter.hls_seek_demand(HASH, 0, 30.0))
            self.assertEqual(
                adapter.hls_ready_file(HASH, 0, "seg00000.m4s", wait=False),
                "/hls/seg00000.m4s",
            )
            with self.assertRaises(FileNotFoundError):
                adapter.hls_ready_file(HASH, 0, "missing.m4s", wait=False)
            self.assertTrue(adapter.stop_session(HASH, 0))
            self.assertEqual(
                calls,
                [
                    ("ensure", HASH, 0),
                    ("seek", HASH, 0, 30.0),
                    ("ready", HASH, 0, "seg00000.m4s", None, False),
                    ("ready", HASH, 0, "missing.m4s", None, False),
                    ("stop", HASH, 0),
                ],
            )
            # Invalid seconds is rejected before any legacy call / bridge key.
            with self.assertRaises(ValueError):
                adapter.hls_seek_demand(HASH, 0, -1)
            self.assertEqual(len(calls), 5)


class FlagTest(unittest.TestCase):
    def _engine(self, tmp):
        return stream_mod.StreamEngine(None, tmp, tmp, "http://127.0.0.1:8080")

    def test_flag_1_connects_adapter_and_delegates_public_methods(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
                engine = self._engine(tmp)
            adapter = engine._state_engine_adapter
            self.assertIsInstance(adapter, StateEngineAdapter)
            self.addCleanup(adapter.close)

            # If the adapter were not connected these legacy sentinels would fail.
            engine._ensure_hls_impl = mock.Mock(side_effect=AssertionError("legacy used"))
            engine._hls_seek_demand_impl = mock.Mock(
                side_effect=AssertionError("legacy used"))
            engine._stop_session_impl = mock.Mock(
                side_effect=AssertionError("legacy used"))
            engine._hls_ready_file_impl = mock.Mock(
                side_effect=AssertionError("legacy used"))
            engine._update_throttle_locked_impl = mock.Mock()
            entry = mock.Mock(throttled=False)
            with mock.patch.object(adapter, "ensure_hls", return_value="/a/index.m3u8") as ensure, \
                    mock.patch.object(adapter, "hls_seek_demand", return_value=True) as seek, \
                    mock.patch.object(adapter, "hls_ready_file", return_value="/a/s.m4s") as ready, \
                    mock.patch.object(adapter, "stop_session", return_value=True) as stop, \
                    mock.patch.object(adapter, "sync_throttle") as sync:
                self.assertEqual(engine.ensure_hls(HASH, 0), "/a/index.m3u8")
                self.assertTrue(engine.hls_seek_demand(HASH, 0, 12.0))
                self.assertEqual(engine.hls_ready_file(HASH, 0, "s.m4s"), "/a/s.m4s")
                engine._update_throttle_locked((HASH, 0), entry)
                self.assertEqual(sync.call_count, 0)
                engine._sync_state_engine_throttle((HASH, 0), entry)
                self.assertTrue(engine.stop_session(HASH, 0))
            ensure.assert_called_once_with(HASH, 0)
            seek.assert_called_once_with(HASH, 0, 12.0)
            ready.assert_called_once_with(HASH, 0, "s.m4s", timeout=None, wait=True)
            sync.assert_called_once_with((HASH, 0), entry)
            stop.assert_called_once_with(HASH, 0)
            engine._ensure_hls_impl.assert_not_called()
            engine._hls_seek_demand_impl.assert_not_called()
            engine._hls_ready_file_impl.assert_not_called()
            engine._update_throttle_locked_impl.assert_called_once_with((HASH, 0), entry)
            engine._stop_session_impl.assert_not_called()

    def test_flag_1_real_adapter_roundtrip_through_legacy_impl(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
                engine = self._engine(tmp)
            self.addCleanup(engine._state_engine_adapter.close)
            engine._ensure_hls_impl = lambda h, i: "/real/index.m3u8"
            engine._hls_seek_demand_impl = lambda h, i, s: True
            engine._stop_session_impl = lambda h, i: True
            self.assertEqual(engine.ensure_hls(HASH, 0), "/real/index.m3u8")
            self.assertTrue(engine.hls_seek_demand(HASH, 0, 30.0))
            self.assertTrue(engine.stop_session(HASH, 0))
            self.assertEqual(engine._state_engine_adapter.stats(), ZERO_STATS)

    def test_flag_off_or_unset_keeps_legacy_path_without_adapter(self):
        for value in (None, "0", "off", "false"):
            with self.subTest(flag=value):
                with tempfile.TemporaryDirectory() as tmp:
                    env = dict(os.environ)
                    env.pop("LIVEPLAY_STATE_ENGINE", None)
                    if value is not None:
                        env["LIVEPLAY_STATE_ENGINE"] = value
                    with mock.patch.dict(os.environ, env, clear=True):
                        engine = self._engine(tmp)
                    self.assertIsNone(engine._state_engine_adapter)
                    engine._ensure_hls_impl = mock.Mock(return_value="/legacy/index.m3u8")
                    engine._hls_seek_demand_impl = mock.Mock(return_value=True)
                    engine._stop_session_impl = mock.Mock(return_value=True)
                    self.assertEqual(engine.ensure_hls(HASH, 0), "/legacy/index.m3u8")
                    self.assertTrue(engine.hls_seek_demand(HASH, 0, 12.0))
                    self.assertTrue(engine.stop_session(HASH, 0))
                    engine._ensure_hls_impl.assert_called_once_with(HASH, 0)
                    engine._hls_seek_demand_impl.assert_called_once_with(HASH, 0, 12.0)
                    engine._stop_session_impl.assert_called_once_with(HASH, 0)


class _LiveProc:
    """Minimal live process stand-in for real-engine tests."""

    def __init__(self):
        self.events = []

    def poll(self):
        return None

    def send_signal(self, sig):
        self.events.append(("signal", sig))

    def terminate(self):
        self.events.append(("terminate",))

    def kill(self):
        self.events.append(("kill",))

    def wait(self, timeout=None):
        return 0


class RegressionSafetyTest(unittest.TestCase):
    """Regressions for the Task 5.1 review: lock order, epochs, leaks, coalesce,
    restart lock ownership and throttle observation outside StreamEngine._lock.
    """

    def test_await_operation_never_holds_cond_while_calling_bridge(self):
        table = _WorkerTable()
        table.register("check-segment", {"type": "CHECK_READY", "payload": {}})
        table.register("serve-segment",
                       {"type": "SEGMENT_READY", "payload": {"ok": True}})
        adapter = StateEngineAdapter(engine=None, workers=table.workers())
        bridge = adapter._bridge
        original_get_state = bridge.get_state
        original_emit = bridge._emit
        state_entered = threading.Event()
        release_state = threading.Event()
        emit_entered = threading.Event()

        def wrapped_get_state(segment):
            state_entered.set()
            assert release_state.wait(2.0)
            return original_get_state(segment)

        def wrapped_emit(event):
            emit_entered.set()
            return original_emit(event)

        result = []

        def wait_for_operation():
            try:
                result.append(adapter._await_operation("dead", 1, 3.0))
            except BaseException as exc:  # noqa: BLE001 - asserted below
                result.append(exc)

        adapter.submit_event({"type": "REQUEST", "payload": {"segment": "dead"}})
        wait_event(table.gate_for("check-segment", "dead")["started"])
        table.gate_for("check-segment", "dead")["release"].set()
        wait_event(table.gate_for("serve-segment", "dead")["started"])
        bridge.get_state = wrapped_get_state
        bridge._emit = wrapped_emit
        awaiter = threading.Thread(target=wait_for_operation, daemon=True)
        awaiter.start()
        try:
            wait_event(state_entered)
            # Release the serve worker: its _on_ticket_done holds the bridge
            # lock and calls _emit -> _on_emit, which needs adapter._cond.
            table.gate_for("serve-segment", "dead")["release"].set()
            wait_event(emit_entered)
            # Continue wrapped_get_state (needs the bridge lock).
            release_state.set()
            awaiter.join(1.5)
            self.assertFalse(
                awaiter.is_alive(),
                "ABBA deadlock between adapter._cond and ServerBridge._lock",
            )
            self.assertIsInstance(result[0], dict)
            self.assertEqual(result[0]["type"], "SEGMENT_READY")
        finally:
            release_state.set()
            table.gate_for("serve-segment", "dead")["release"].set()
            if not awaiter.is_alive():
                adapter.close()

    def test_await_operation_accepts_only_its_own_epoch(self):
        adapter = StateEngineAdapter(engine=None, workers={})
        self.addCleanup(adapter.close)
        with adapter._cond:
            adapter._terminal["seg"] = {
                "type": "SEGMENT_READY",
                "epochId": 2,
                "payload": {"segment": "seg", "result": "new"},
            }
        # Newer epoch terminal must not satisfy an older epoch waiter.
        with self.assertRaises(TimeoutError):
            adapter._await_operation("seg", 1, 0.0)

    def test_concurrent_same_segment_operations_serialize_by_epoch(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = stream_mod.StreamEngine(
                None, tmp, tmp, "http://127.0.0.1:8080")
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            calls = []
            first_entered = threading.Event()
            second_entered = threading.Event()
            release_first = threading.Event()

            def fake_ensure(hash_str, file_index):
                number = len(calls) + 1
                calls.append((hash_str, file_index, number))
                self.assertIsNone(engine._state_engine_active())
                if number == 1:
                    first_entered.set()
                    assert release_first.wait(2.0)
                else:
                    second_entered.set()
                return "/out/%d" % number

            engine._ensure_hls_impl = fake_ensure
            results = []

            def run_one():
                results.append(adapter.ensure_hls(HASH, 0))

            first = threading.Thread(target=run_one, daemon=True)
            first.start()
            wait_event(first_entered)
            second = threading.Thread(target=run_one, daemon=True)
            second.start()
            # Serialized per segment: the second call cannot enter the legacy
            # implementation while the first still owns the segment.
            self.assertFalse(second_entered.wait(0.1))
            self.assertEqual(len(calls), 1)
            release_first.set()
            first.join(2.0)
            second.join(2.0)
            self.assertFalse(first.is_alive())
            self.assertFalse(second.is_alive())
            self.assertEqual(sorted(results), ["/out/1", "/out/2"])
            self.assertEqual(len(calls), 2)
            counts = adapter.resource_counts()
            self.assertEqual(counts["targets"], 0)
            self.assertEqual(counts["results"], 0)
            self.assertEqual(counts["errors"], 0)
            self.assertEqual(counts["terminal"], 0)
            self.assertEqual(counts["session_keys"], 0)
            self.assertEqual(counts["segment_locks"], 0)

    def test_repeated_operations_are_bounded_and_stop_close_cleanup(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = stream_mod.StreamEngine(
                None, tmp, tmp, "http://127.0.0.1:8080")
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            engine._ensure_hls_impl = lambda h, i: "/out/index.m3u8"
            engine._hls_seek_demand_impl = lambda h, i, s: True
            engine._hls_ready_file_impl = (
                lambda h, i, name, timeout=None, wait=True: "/out/" + name)
            engine._stop_session_impl = lambda h, i: True
            for index in range(150):
                self.assertEqual(adapter.ensure_hls(HASH, 0), "/out/index.m3u8")
                name = "seg%05d.m4s" % index
                self.assertEqual(
                    adapter.hls_ready_file(HASH, 0, name),
                    "/out/" + name,
                )
                self.assertTrue(adapter.hls_seek_demand(HASH, 0, float(index * 4)))
            counts = adapter.resource_counts()
            self.assertEqual(counts["targets"], 0)
            self.assertEqual(counts["results"], 0)
            self.assertEqual(counts["errors"], 0)
            self.assertEqual(counts["terminal"], 0)
            self.assertEqual(counts["session_keys"], 0)
            self.assertEqual(counts["segment_locks"], 0)
            self.assertEqual(counts["states"], 0)
            self.assertLessEqual(counts["emitted"], 128)
            self.assertLessEqual(len(adapter.emitted_events()), 128)
            # The throttle tracking key stays for the live session and is
            # removed by stop_session.
            entry = mock.Mock(throttled=False)
            entry.proc = mock.Mock()
            adapter.sync_throttle((HASH, 0), entry)
            self.assertEqual(adapter.resource_counts()["session_keys"], 1)
            self.assertTrue(adapter.stop_session(HASH, 0))
            counts = adapter.resource_counts()
            self.assertEqual(counts["session_keys"], 0)
            self.assertEqual(counts["sessions"], 0)
            self.assertEqual(counts["targets"], 0)
            self.assertEqual(counts["states"], 0)
            adapter.close()
            counts = adapter.resource_counts()
            self.assertEqual(counts, {
                "targets": 0, "results": 0, "errors": 0, "terminal": 0,
                "emitted": 0, "sessions": 0, "session_keys": 0,
                "segment_locks": 0, "states": 0,
            })

    def test_flag_1_coalesce_delegates_and_stop_cancels_wait(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
                engine = stream_mod.StreamEngine(
                    None, tmp, tmp, "http://127.0.0.1:8080")
            adapter = engine._state_engine_adapter
            self.addCleanup(adapter.close)
            calls = []

            def fake_coalesce_impl(key, probe, timeout, on_lead=None, abort=None):
                calls.append(key)
                self.assertIsNone(engine._state_engine_active())
                return True

            engine._coalesce_impl = fake_coalesce_impl
            key = ("hls", HASH, 0, "seg00000.m4s")
            self.assertTrue(adapter.coalesce(key, lambda: True, 5.0))
            self.assertEqual(calls, [key])
            self.assertEqual(adapter.resource_counts()["session_keys"], 0)

            abort_event = threading.Event()
            started = threading.Event()
            stopped = []

            def blocking_coalesce(key, probe, timeout, on_lead=None, abort=None):
                calls.append(key)
                started.set()
                abort_event.wait(2.0)
                return False

            engine._coalesce_impl = blocking_coalesce
            engine._stop_session_impl = lambda hash_str, file_index: (
                stopped.append((hash_str, file_index)) or abort_event.set() or True
            )
            wait_key = ("hls", HASH, 0, "seg00001.m4s")
            result = []

            def run_wait():
                result.append(adapter.coalesce(
                    wait_key, lambda: False, 5.0,
                    abort=lambda: abort_event.is_set(),
                ))

            waiter = threading.Thread(target=run_wait, daemon=True)
            waiter.start()
            wait_event(started)
            self.assertTrue(engine.stop_session(HASH, 0))
            waiter.join(2.0)
            self.assertFalse(waiter.is_alive())
            self.assertEqual(result, [False])
            self.assertEqual(stopped, [(HASH, 0)])
            # The wait key belonged to the session and was forgotten by stop.
            self.assertEqual(
                adapter.get_state("wait:" + repr(wait_key))["value"],
                "idle",
            )
            self.assertNotEqual(
                adapter.get_state("wait:" + repr(wait_key))["value"],
                "serving",
            )
            self.assertEqual(adapter.resource_counts()["session_keys"], 0)
            self.assertEqual(adapter.resource_counts()["sessions"], 0)
            self.assertEqual(adapter.resource_counts()["states"], 0)

    def test_throttle_sync_runs_outside_engine_lock(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
                engine = stream_mod.StreamEngine(
                    None, tmp, tmp, "http://127.0.0.1:8080")
            adapter = engine._state_engine_adapter
            self.addCleanup(adapter.close)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            for index in range(6):
                with open(os.path.join(out_dir, "seg%05d.m4s" % index), "wb") as fh:
                    fh.write(b"x")
            proc = _LiveProc()
            entry = stream_mod._HlsProc(
                proc, out_dir, os.path.join(out_dir, "index.m3u8"))
            engine._hls[(HASH, 0)] = entry
            entered = threading.Event()
            release = threading.Event()
            original_sync = adapter.sync_throttle

            def blocked_sync(key, entry):
                entered.set()
                assert release.wait(2.0)
                return original_sync(key, entry)

            adapter.sync_throttle = blocked_sync
            path_result = []

            def run_hls_path():
                path_result.append(engine.hls_path(HASH, 0, "seg00000.m4s"))

            path_thread = threading.Thread(target=run_hls_path, daemon=True)
            path_thread.start()
            lock_free = threading.Event()

            def take_engine_lock():
                with engine._lock:
                    lock_free.set()

            lock_thread = threading.Thread(target=take_engine_lock, daemon=True)
            try:
                wait_event(entered)
                lock_thread.start()
                # If sync ran under StreamEngine._lock this would time out.
                wait_event(lock_free, timeout=1.0)
            finally:
                release.set()
                path_thread.join(2.0)
                lock_thread.join(2.0)
            self.assertFalse(path_thread.is_alive())
            self.assertEqual(path_result, [os.path.join(out_dir, "seg00000.m4s")])


class TimeoutAndRaceTest(unittest.TestCase):
    def _engine(self, tmp):
        return stream_mod.StreamEngine(None, tmp, tmp, "http://127.0.0.1:8080")

    def test_seek_timeout_cancels_old_worker_forgets_state_and_next_target_uses_new_worker(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            calls = []
            first_entered = threading.Event()
            release_first = threading.Event()
            second_entered = threading.Event()
            old_cancelled = []

            def fake_seek(hash_str, file_index, seconds):
                number = len(calls) + 1
                calls.append((number, seconds))
                if number == 1:
                    first_entered.set()
                    assert release_first.wait(2.0)
                    old_cancelled.append(
                        engine._state_engine_worker_cancelled())
                    return False
                second_entered.set()
                return seconds == 80.0

            engine._hls_seek_demand_impl = fake_seek
            first_outcome = []
            second_outcome = []

            def run_first():
                try:
                    first_outcome.append(adapter.hls_seek_demand(HASH, 0, 40.0))
                except Exception as exc:  # noqa: BLE001 - asserted below
                    first_outcome.append(type(exc).__name__)

            def run_second():
                second_outcome.append(adapter.hls_seek_demand(HASH, 0, 80.0))

            with mock.patch("state_engine_adapter.DEFAULT_OPERATION_TIMEOUT", 0.05):
                first = threading.Thread(target=run_first, daemon=True)
                first.start()
                wait_event(first_entered)
                first.join(2.0)
                self.assertFalse(first.is_alive())
                self.assertEqual(first_outcome, ["TimeoutError"])
                # AFTER timeout (old worker still blocked): bridge record/ticket
                # canceled, maps/states cleaned, no single-flight waiter left.
                counts = adapter.resource_counts()
                for name in ("targets", "results", "errors", "terminal",
                             "sessions", "session_keys", "segment_locks",
                             "states"):
                    self.assertEqual(counts[name], 0, name)
                self.assertEqual(adapter.stats()["active_keys"], 0)
                self.assertEqual(adapter.stats()["waiters"], 0)
                self.assertEqual(adapter.get_state("seek:" + adapter.session_key(HASH, 0))["value"], "idle")
                # Next target on the same key starts a NEW worker, never joins
                # the canceled ticket still blocked in the old implementation.
                second = threading.Thread(target=run_second, daemon=True)
                second.start()
                wait_event(second_entered)
                second.join(2.0)
                self.assertFalse(second.is_alive())
                self.assertEqual(second_outcome, [True])
                self.assertEqual(calls, [(1, 40.0), (2, 80.0)])
                self.assertEqual(len(adapter.emitted_events()), 1,
                                 "only the new worker emits a terminal event")
                release_first.set()
                self.assertTrue(wait_until(
                    lambda: adapter.stats() == ZERO_STATS, timeout=2.0))
                self.assertEqual(old_cancelled, [True])
                counts = adapter.resource_counts()
                for name in ("targets", "results", "errors", "terminal",
                             "sessions", "session_keys", "segment_locks",
                             "states"):
                    self.assertEqual(counts[name], 0, name)

    def test_ready_timeout_is_forgotten_before_retry_serves_new_result(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            calls = []
            first_entered = threading.Event()
            release_first = threading.Event()
            second_entered = threading.Event()
            old_cancelled = []

            def fake_ready(hash_str, file_index, name, timeout=None, wait=True):
                number = len(calls) + 1
                calls.append((number, name))
                if number == 1:
                    first_entered.set()
                    assert release_first.wait(2.0)
                    old_cancelled.append(
                        engine._state_engine_worker_cancelled())
                    return "/out/old.m4s"
                second_entered.set()
                return "/out/new.m4s"

            engine._hls_ready_file_impl = fake_ready
            first_outcome = []
            second_outcome = []

            def run_first():
                try:
                    first_outcome.append(adapter.hls_ready_file(
                        HASH, 0, "seg00000.m4s", timeout=0.05, wait=False))
                except Exception as exc:  # noqa: BLE001 - asserted below
                    first_outcome.append(type(exc).__name__)

            def run_second():
                second_outcome.append(adapter.hls_ready_file(
                    HASH, 0, "seg00000.m4s", timeout=2.0, wait=False))

            with mock.patch("state_engine_adapter.WAIT_MARGIN", 0.0):
                first = threading.Thread(target=run_first, daemon=True)
                first.start()
                wait_event(first_entered)
                first.join(2.0)
                self.assertFalse(first.is_alive())
                self.assertEqual(first_outcome, ["TimeoutError"])
                self.assertEqual(adapter.resource_counts()["states"], 0)
                self.assertEqual(adapter.stats()["active_keys"], 0)
                second = threading.Thread(target=run_second, daemon=True)
                second.start()
                wait_event(second_entered)
                second.join(2.0)
                self.assertFalse(second.is_alive())
                self.assertEqual(second_outcome, ["/out/new.m4s"])
                self.assertEqual(calls, [(1, "seg00000.m4s"),
                                         (2, "seg00000.m4s")])
                release_first.set()
                self.assertTrue(wait_until(
                    lambda: adapter.stats() == ZERO_STATS, timeout=2.0))
                self.assertEqual(old_cancelled, [True])
                self.assertEqual(adapter.resource_counts()["states"], 0)

    def test_follower_does_not_take_over_or_resubmit_after_stop_session(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
                engine = self._engine(tmp)
            adapter = engine._state_engine_adapter
            self.addCleanup(adapter.close)
            calls = []
            worker_entered = threading.Event()
            worker_release = threading.Event()

            def fake_coalesce(key, probe, timeout, on_lead=None, abort=None):
                calls.append(key)
                worker_entered.set()
                worker_release.wait(2.0)
                return False

            engine._coalesce_impl = fake_coalesce
            engine._stop_session_impl = lambda h, i: True
            key = ("hls", HASH, 0, "seg00000.m4s")
            segment = "wait:" + repr(key)
            leader_result = []
            follower_result = []

            leader = threading.Thread(
                target=lambda: leader_result.append(
                    adapter.coalesce(key, lambda: False, 5.0)),
                daemon=True,
            )
            follower = threading.Thread(
                target=lambda: follower_result.append(
                    adapter.coalesce(key, lambda: False, 5.0)),
                daemon=True,
            )
            leader.start()
            wait_event(worker_entered)
            follower.start()
            wait_follower(adapter, segment)
            self.assertEqual(len(calls), 1)
            self.assertTrue(engine.stop_session(HASH, 0))
            worker_release.set()
            leader.join(2.0)
            follower.join(2.0)
            self.assertFalse(leader.is_alive())
            self.assertFalse(follower.is_alive())
            self.assertEqual(leader_result, [False])
            self.assertEqual(follower_result, [False])
            # Only the original worker ran; no follower takeover after stop.
            self.assertEqual(calls, [key])
            self.assertEqual(adapter.get_state(segment)["value"], "idle")
            self.assertTrue(wait_until(
                lambda: adapter.stats() == ZERO_STATS, timeout=2.0))
            counts = adapter.resource_counts()
            for name in ("targets", "results", "errors", "terminal",
                         "sessions", "session_keys", "segment_locks",
                         "states"):
                self.assertEqual(counts[name], 0, name)

    def test_stop_cancel_prevents_ffmpeg_spawn_in_seek_restart_race(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            for index in range(6):
                with open(os.path.join(out_dir, "seg%05d.m4s" % index),
                          "wb") as fh:
                    fh.write(b"x")
            proc = _LiveProc()
            entry = stream_mod._HlsProc(
                proc, out_dir, os.path.join(out_dir, "index.m3u8"),
                runs=[{"start": 0, "playlist": os.path.join(out_dir, "index.m3u8"),
                       "init": "init.mp4", "generation": 0}],
                frontier=5)
            engine._hls[(HASH, 0)] = entry
            kill_entered = threading.Event()
            release_kill = threading.Event()
            spawns = []
            stop_entered = threading.Event()
            original_kill = engine._kill_locked

            def blocked_kill(target):
                kill_entered.set()
                assert release_kill.wait(2.0)
                original_kill(target)

            def fake_spawn(*args, **kwargs):
                spawns.append((args, kwargs))
                raise AssertionError("spawn after cancel/stop")

            original_stop = engine._stop_session_impl

            def observed_stop(hash_str, file_index):
                stop_entered.set()
                return original_stop(hash_str, file_index)

            engine._kill_locked = blocked_kill
            engine._spawn_locked = fake_spawn
            engine._stop_session_impl = observed_stop
            seek_result = []
            stop_result = []

            seek_thread = threading.Thread(
                target=lambda: seek_result.append(
                    engine.hls_seek_demand(HASH, 0, 80.0)),
                daemon=True,
            )
            stop_thread = threading.Thread(
                target=lambda: stop_result.append(
                    engine.stop_session(HASH, 0)),
                daemon=True,
            )
            seek_thread.start()
            wait_event(kill_entered)
            stop_thread.start()
            wait_event(stop_entered)
            release_kill.set()
            seek_thread.join(2.0)
            stop_thread.join(2.0)
            self.assertFalse(seek_thread.is_alive())
            self.assertFalse(stop_thread.is_alive())
            self.assertEqual(seek_result, [False])
            self.assertTrue(stop_result[0])
            self.assertEqual(spawns, [], "no ffmpeg spawn after stop/cancel")
            self.assertEqual(engine._hls, {})
            self.assertTrue(wait_until(
                lambda: adapter.stats() == ZERO_STATS, timeout=2.0))
            counts = adapter.resource_counts()
            for name in ("targets", "results", "errors", "terminal",
                         "sessions", "session_keys", "segment_locks",
                         "states"):
                self.assertEqual(counts[name], 0, name)

    def test_stop_cancel_prevents_ffmpeg_spawn_in_ensure_lock_release_window(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            playlist = os.path.join(out_dir, "index.m3u8")
            with open(playlist, "w", encoding="utf-8") as fh:
                fh.write("#EXTM3U\n#EXT-X-ENDLIST\n")
            metadata_entered = threading.Event()
            release_metadata = threading.Event()
            spawns = []

            def blocking_torrent(hash_str):
                metadata_entered.set()
                assert release_metadata.wait(2.0)
                return {"id": "blocked"}

            def fake_spawn(*args, **kwargs):
                spawns.append((args, kwargs))
                raise AssertionError("spawn after cancel/stop")

            engine._torrent = blocking_torrent
            engine._file_entry = lambda torrent, index: {
                "length": 10,
                "bytesCompleted": 0,
            }
            engine._spawn_locked = fake_spawn
            original_ensure = engine._ensure_hls_impl
            worker_done = threading.Event()

            def observed_ensure(hash_str, file_index):
                try:
                    return original_ensure(hash_str, file_index)
                finally:
                    worker_done.set()

            engine._ensure_hls_impl = observed_ensure
            ensure_result = []
            stop_result = []

            def run_ensure():
                try:
                    ensure_result.append(engine.ensure_hls(HASH, 0))
                except BaseException as exc:  # noqa: BLE001 - asserted below
                    ensure_result.append(exc)

            ensure_thread = threading.Thread(target=run_ensure, daemon=True)
            stop_thread = threading.Thread(
                target=lambda: stop_result.append(
                    engine.stop_session(HASH, 0)),
                daemon=True,
            )
            ensure_thread.start()
            wait_event(metadata_entered)
            # BEFORE: worker parked outside StreamEngine._lock in metadata RPC,
            # no ffmpeg spawned and no in-memory session registered.
            self.assertEqual(engine._hls, {})
            self.assertEqual(spawns, [])
            stop_thread.start()
            stop_thread.join(2.0)
            self.assertFalse(stop_thread.is_alive())
            # DURING: stop/cancel completed while the ensure worker is parked.
            self.assertTrue(stop_result)
            self.assertTrue(os.path.isfile(playlist))
            self.assertEqual(engine._hls, {})
            self.assertEqual(spawns, [])
            release_metadata.set()
            ensure_thread.join(2.0)
            wait_event(worker_done)
            self.assertFalse(ensure_thread.is_alive())
            # AFTER: cancelled ensure neither spawned nor discarded output nor
            # re-registered the session/emitted a late result.
            self.assertEqual(ensure_result, [None])
            self.assertEqual(stop_result, [False])
            self.assertEqual(spawns, [], "no ffmpeg spawn after stop/cancel")
            self.assertEqual(engine._hls, {})
            self.assertTrue(os.path.isfile(playlist),
                            "cancelled ensure must not discard output")
            self.assertEqual(adapter.emitted_events(), [])
            self.assertTrue(wait_until(
                lambda: adapter.stats() == ZERO_STATS, timeout=2.0))
            counts = adapter.resource_counts()
            for name in ("targets", "results", "errors", "terminal",
                         "sessions", "session_keys", "segment_locks",
                         "states"):
                self.assertEqual(counts[name], 0, name)

    def test_stop_cancel_prevents_hls_entry_rebuild_in_seek_bootstrap_race(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = self._engine(tmp)
            adapter = StateEngineAdapter(engine)
            engine._state_engine_adapter = adapter
            self.addCleanup(adapter.close)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            discovered_entered = threading.Event()
            release_discover = threading.Event()
            spawns = []

            def blocking_discover(path):
                discovered_entered.set()
                assert release_discover.wait(2.0)
                return [{
                    "start": 0,
                    "playlist": os.path.join(out_dir, "index.m3u8"),
                    "init": "init.mp4",
                    "generation": 0,
                }]

            def fake_spawn(*args, **kwargs):
                spawns.append((args, kwargs))
                raise AssertionError("spawn after cancel/stop")

            engine._discover_disk_runs = blocking_discover
            engine._spawn_locked = fake_spawn
            original_seek = engine._hls_seek_demand_impl
            worker_done = threading.Event()

            def observed_seek(hash_str, file_index, seconds):
                try:
                    return original_seek(hash_str, file_index, seconds)
                finally:
                    worker_done.set()

            engine._hls_seek_demand_impl = observed_seek
            seek_result = []
            stop_result = []
            seek_thread = threading.Thread(
                target=lambda: seek_result.append(
                    engine.hls_seek_demand(HASH, 0, 8.0)),
                daemon=True,
            )
            stop_thread = threading.Thread(
                target=lambda: stop_result.append(
                    engine.stop_session(HASH, 0)),
                daemon=True,
            )
            seek_thread.start()
            wait_event(discovered_entered)
            # BEFORE: no in-memory entry while scanning disk outside _lock.
            self.assertEqual(engine._hls, {})
            stop_thread.start()
            stop_thread.join(2.0)
            self.assertFalse(stop_thread.is_alive())
            # DURING: stop/cancel completed while the seek worker is parked.
            self.assertTrue(stop_result)
            self.assertEqual(engine._hls, {})
            release_discover.set()
            seek_thread.join(2.0)
            wait_event(worker_done)
            self.assertFalse(seek_thread.is_alive())
            # AFTER: cancelled bootstrap must not rebuild _hls or spawn.
            self.assertEqual(seek_result, [False])
            self.assertEqual(stop_result, [False])
            self.assertEqual(spawns, [], "no ffmpeg spawn after stop/cancel")
            self.assertEqual(engine._hls, {},
                             "cancelled seek bootstrap must not rebuild _hls")
            self.assertTrue(wait_until(
                lambda: adapter.stats() == ZERO_STATS, timeout=2.0))
            counts = adapter.resource_counts()
            for name in ("targets", "results", "errors", "terminal",
                         "sessions", "session_keys", "segment_locks",
                         "states"):
                self.assertEqual(counts[name], 0, name)

    def test_resource_counts_calls_bridge_state_count_outside_cond_lock_order(self):
        adapter = StateEngineAdapter(engine=None, workers={})
        self.addCleanup(adapter.close)
        bridge = adapter._bridge
        adapter.submit_event({"type": "REQUEST", "payload": {"segment": "probe"}})
        self.assertTrue(wait_until(lambda: bridge.state_count() >= 1, timeout=2.0))
        original_state_count = bridge.state_count
        count_entered = threading.Event()
        release_count = threading.Event()

        def blocked_state_count():
            count_entered.set()
            assert release_count.wait(2.0)
            return original_state_count()

        bridge.state_count = blocked_state_count
        counts_results = []
        counter = threading.Thread(
            target=lambda: counts_results.append(adapter.resource_counts()),
            daemon=True,
        )
        counter.start()
        wait_event(count_entered)
        # Hold the bridge lock (the ABBA partner: ServerBridge._lock -> emit ->
        # adapter._cond) while resource_counts is parked entering state_count.
        bridge_lock_entered = threading.Event()
        release_bridge_lock = threading.Event()

        def hold_bridge_lock():
            bridge._lock.acquire()
            bridge_lock_entered.set()
            try:
                assert release_bridge_lock.wait(2.0)
            finally:
                bridge._lock.release()

        holder = threading.Thread(target=hold_bridge_lock, daemon=True)
        holder.start()
        wait_event(bridge_lock_entered)
        cond_acquired = threading.Event()

        def probe_cond():
            with adapter._cond:
                cond_acquired.set()

        prober = threading.Thread(target=probe_cond, daemon=True)
        prober.start()
        try:
            wait_event(cond_acquired, timeout=1.0)
        finally:
            release_bridge_lock.set()
            holder.join(2.0)
            release_count.set()
            counter.join(2.0)
            prober.join(2.0)
        self.assertFalse(holder.is_alive())
        self.assertFalse(counter.is_alive())
        self.assertFalse(prober.is_alive())
        self.assertTrue(cond_acquired.is_set(),
                        "adapter._cond must stay free while state_count waits")
        self.assertEqual(len(counts_results), 1)
        counts = counts_results[0]
        self.assertEqual(
            set(counts),
            {"targets", "results", "errors", "terminal", "emitted",
             "sessions", "session_keys", "segment_locks", "states"},
        )
        self.assertEqual(counts["states"], original_state_count())
        self.assertGreaterEqual(counts["states"], 1)

    def test_engine_close_kills_session_and_closes_adapter_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
                engine = self._engine(tmp)
            adapter = engine._state_engine_adapter
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            proc = _LiveProc()
            entry = stream_mod._HlsProc(
                proc, out_dir, os.path.join(out_dir, "index.m3u8"))
            engine._hls[(HASH, 0)] = entry
            adapter.sync_throttle((HASH, 0), entry)
            self.assertGreaterEqual(adapter.resource_counts()["states"], 1)
            engine.close()
            self.assertEqual(engine._hls, {})
            self.assertIn(("terminate",), proc.events)
            self.assertTrue(adapter._closed)
            self.assertEqual(adapter.stats(), ZERO_STATS)
            counts = adapter.resource_counts()
            for name in ("targets", "results", "errors", "terminal",
                         "emitted", "sessions", "session_keys",
                         "segment_locks", "states"):
                self.assertEqual(counts[name], 0, name)


class PackagingTest(unittest.TestCase):
    def test_dockerfile_copies_state_engine_python_package_and_contract(self):
        dockerfile = open(os.path.join(ROOT, "app", "Dockerfile"),
                          encoding="utf-8").read()
        lines = [line.strip() for line in dockerfile.splitlines()]
        py_copy = [l for l in lines if l.startswith("COPY ")
                   and "packages/state-engine/python/state_engine" in l
                   and "/app/packages/state-engine/python/state_engine" in l]
        contract_copy = [l for l in lines if l.startswith("COPY ")
                         and "packages/state-engine/contract" in l
                         and "/app/packages/state-engine/contract" in l]
        self.assertEqual(len(py_copy), 1, dockerfile)
        self.assertEqual(len(contract_copy), 1, dockerfile)
        # Positive: source module/contract exist in the build context.
        self.assertTrue(os.path.isfile(os.path.join(
            ROOT, "packages", "state-engine", "python", "state_engine", "__init__.py")))
        self.assertTrue(os.path.isfile(os.path.join(
            ROOT, "packages", "state-engine", "contract", "charts",
            "server-delivery.json")))
        # Negative: no wildcard copy of the whole repository or test fixtures.
        self.assertNotIn("COPY . ", dockerfile)

    def test_health_still_reports_version_and_contract_with_flag_on(self):
        handler = object.__new__(main.Handler)
        handler.path = "/api/health"
        handler.headers = {}
        handler.wfile = io.BytesIO()
        handler.status = None
        handler.sent = []

        def send_response(code, message=None):
            handler.status = int(code)

        def send_header(name, value):
            handler.sent.append((str(name), str(value)))

        def end_headers():
            pass

        handler.send_response = send_response
        handler.send_header = send_header
        handler.end_headers = end_headers
        with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": "1"}):
            handler.do_GET()
        body = json.loads(handler.wfile.getvalue())
        self.assertEqual(handler.status, 200)
        self.assertEqual(list(body), ["ok", "version", "contract"])
        self.assertIs(body["ok"], True)
        with open(os.path.join(ROOT, "VERSION"), encoding="utf-8") as fh:
            self.assertEqual(body["version"], fh.read().strip())
        with open(os.path.join(ROOT, "CONTRACT"), encoding="utf-8") as fh:
            self.assertEqual(body["contract"], int(fh.read().strip()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
