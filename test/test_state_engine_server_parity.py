#!/usr/bin/env python3
"""Server parity: legacy path (LIVEPLAY_STATE_ENGINE=0) vs state engine (=1).

    python3 -m pytest test/test_state_engine_server_parity.py -q

Task 5.2 compares the two server paths by running the same scenario with the
flag off and on, then comparing the observable state: return values / HTTP
status / headers / body, generated segment and playlist paths, requested
segment, current run, live workers and no duplicate effects. Engine-only
assertions also pin chart state, adapter stats and cleanup.

Every scenario measures before/during/after with positive and negative checks
(AGENTS-DEVELOPMENT.md). No real ffmpeg: processes are deterministic fakes and
waits use events / tiny poll intervals.
"""
from __future__ import annotations

import io
import json
import os
import shutil
import signal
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

HASH = "0123456789abcdef0123456789abcdef01234567"
KEY = (HASH, 0)
OTHER_HASH = "b" * 40
ZERO_STATS = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}
ZERO_RESOURCES = {
    "targets": 0, "results": 0, "errors": 0, "terminal": 0,
    "emitted": 0, "sessions": 0, "session_keys": 0, "segment_locks": 0,
    "states": 0,
}


def wait_event(event: threading.Event, timeout: float = 2.0) -> None:
    assert event.wait(timeout) is True, "timed out waiting for deterministic event"


def wait_until(predicate, timeout: float = 2.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return bool(predicate())


class _FakeProc:
    def __init__(self, pid=4242, alive=True, returncode=None):
        self.pid = pid
        self.events = []
        self.alive = alive
        self.returncode = returncode

    def poll(self):
        return None if self.alive else (self.returncode if self.returncode is not None else 0)

    def send_signal(self, sig):
        self.events.append(("signal", sig))

    def terminate(self):
        self.events.append(("terminate",))
        self.alive = False

    def kill(self):
        self.events.append(("kill",))
        self.alive = False

    def wait(self, timeout=None):
        self.events.append(("wait", timeout))
        return 0

    @property
    def signals(self):
        return [event[1] for event in self.events if event[0] == "signal"]


def _make_engine(tmp: str, mode: str):
    flag = "0" if mode == "legacy" else "1"
    with mock.patch.dict(os.environ, {"LIVEPLAY_STATE_ENGINE": flag}):
        return stream_mod.StreamEngine(None, tmp, tmp, "http://127.0.0.1:8080")


def _touch(out_dir: str, name: str, data: bytes = b"x") -> None:
    with open(os.path.join(out_dir, name), "wb") as fh:
        fh.write(data)


def _write_playlist(path, start=0, init="init.mp4", segments=(), endlist=False):
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:4",
        "#EXT-X-MEDIA-SEQUENCE:%d" % start,
        "#EXT-X-PLAYLIST-TYPE:EVENT",
        '#EXT-X-MAP:URI="%s"' % init,
    ]
    for sn in segments:
        lines.append("#EXTINF:4.000000,")
        lines.append("seg%05d.m4s" % sn)
    if endlist:
        lines.append("#EXT-X-ENDLIST")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def _run_meta(out_dir, generation, start, init):
    playlist = os.path.join(
        out_dir, "index.m3u8" if generation == 0 else "run-%d.m3u8" % generation)
    return {"start": start, "playlist": playlist, "init": init,
            "generation": generation}


def _seed_run(engine, *, produced=6, proc=None, throttled=False):
    out_dir = engine._hls_out_dir(HASH, 0)
    os.makedirs(out_dir, exist_ok=True)
    _touch(out_dir, "init.mp4")
    for index in range(produced):
        _touch(out_dir, "seg%05d.m4s" % index)
    playlist = os.path.join(out_dir, "index.m3u8")
    _write_playlist(playlist, start=0, init="init.mp4",
                    segments=range(produced))
    proc = proc or _FakeProc()
    entry = stream_mod._HlsProc(proc, out_dir, playlist)
    entry.throttled = throttled
    engine._hls[KEY] = entry
    return out_dir, entry, proc


def _seed_two_runs(engine):
    out_dir = engine._hls_out_dir(HASH, 0)
    os.makedirs(out_dir, exist_ok=True)
    _touch(out_dir, "init.mp4")
    _touch(out_dir, "init-1.mp4")
    for index in list(range(6)) + [20, 21]:
        _touch(out_dir, "seg%05d.m4s" % index)
    index_path = os.path.join(out_dir, "index.m3u8")
    run1_path = os.path.join(out_dir, "run-1.m3u8")
    _write_playlist(index_path, start=0, init="init.mp4", segments=range(6))
    _write_playlist(run1_path, start=20, init="init-1.mp4", segments=[20, 21])
    runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
            _run_meta(out_dir, 1, 20, "init-1.mp4")]
    proc = _FakeProc()
    entry = stream_mod._HlsProc(
        proc, out_dir, run1_path, run_start=20,
        init_name="init-1.mp4", frontier=19, runs=runs)
    engine._hls[KEY] = entry
    return out_dir, entry, proc


def _spawn_recorder(engine, fail=False):
    calls = []

    def fake_spawn(hash_str, file_index, out_dir, restarts, complete=False,
                   start_segment=0, run_index=0):
        record = {
            "hash": hash_str, "index": file_index,
            "out_dir": os.path.basename(out_dir), "restarts": restarts,
            "complete": complete, "start_segment": start_segment,
            "run_index": run_index,
        }
        calls.append(record)
        if fail:
            raise OSError("spawn failed")
        proc = _FakeProc(pid=5000 + len(calls))
        record["proc"] = proc
        playlist = os.path.join(
            out_dir, "index.m3u8" if run_index == 0 else "run-%d.m3u8" % run_index)
        init = "init.mp4" if run_index == 0 else "init-%d.mp4" % run_index
        return stream_mod._HlsProc(
            proc, out_dir, playlist, restarts=restarts,
            run_start=start_segment, init_name=init,
            frontier=(start_segment - 1 if start_segment > 0 else 0),
            runs=[{"start": start_segment, "playlist": playlist,
                   "init": init, "generation": run_index}])

    engine._spawn_locked = fake_spawn
    return calls


def _spawn_snapshot(calls):
    return [
        {key: value for key, value in call.items() if key != "proc"}
        for call in calls
    ]


def _proc_events(proc):
    if proc is None:
        return []
    out = []
    for event in proc.events:
        if event[0] == "signal":
            try:
                name = signal.Signals(event[1]).name
            except (ValueError, TypeError):
                name = str(event[1])
            out.append(("signal", name))
        elif event[0] == "wait":
            out.append(("wait",))
        else:
            out.append((event[0],))
    return out


def _entry_snapshot(entry, old_proc):
    proc = entry.proc
    return {
        "run_start": entry.run_start,
        "playlist": os.path.basename(entry.playlist),
        "init_name": entry.init_name,
        "requested_segment": entry.requested_segment,
        "frontier": entry.frontier,
        "throttled": entry.throttled,
        "restarts": entry.restarts,
        "runs": [
            [run["start"], os.path.basename(run["playlist"]),
             run["init"], run["generation"]]
            for run in entry.runs
        ],
        "proc_is_old": proc is old_proc,
        "proc_is_none": proc is None,
        "old_proc_events": _proc_events(old_proc),
        "current_proc_events": _proc_events(proc),
    }


def _files(out_dir):
    try:
        return sorted(os.listdir(out_dir))
    except OSError:
        return []


def _handler(path):
    handler = object.__new__(main.Handler)
    handler.path = path
    handler.headers = {}
    handler.rfile = io.BytesIO()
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
    return handler


def _reply(handler):
    headers = {name.lower(): value for name, value in handler.sent}
    return handler.status, headers, handler.wfile.getvalue()


def _hls_http(engine, name, timeout_override=None):
    handler = _handler("/hls/%s/0/%s" % (HASH, name))
    patches = [
        mock.patch.object(main, "ENGINE", engine),
        mock.patch.object(main, "RPC", None),
        mock.patch.object(main, "PLAYER_TOKEN", ""),
    ]
    if timeout_override is not None:
        patches.append(mock.patch.object(
            stream_mod, "SEGMENT_WAIT_TIMEOUT", timeout_override))
    patches.append(mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01))
    for patcher in patches:
        patcher.start()
    try:
        handler._hls(HASH, 0, name)
    finally:
        for patcher in reversed(patches):
            patcher.stop()
    return _reply(handler)


def _adapter_cleanup(adapter, *, include_emitted=False):
    counts = adapter.resource_counts()
    if not include_emitted:
        counts = {key: value for key, value in counts.items()
                  if key != "emitted"}
    stats = adapter.stats()
    resources_ok = all(value == 0 for value in counts.values())
    shared = getattr(adapter, "_shared_ops", {})
    return {
        "stats": stats,
        "resources_zero": resources_ok,
        "resources": counts,
        "shared_zero": not shared,
    }


def _observe_legacy_waiters():
    """Patch _WaitSlot so a follower's Event.wait signals waiter-entered."""
    entered = threading.Event()

    class _ObservedEvent(threading.Event):
        def wait(self, timeout=None):
            entered.set()
            return super().wait(timeout)

    class _ObservedSlot(stream_mod._WaitSlot):
        __slots__ = ()

        def __init__(self):
            super().__init__()
            self.event = _ObservedEvent()

    return entered, mock.patch.object(stream_mod, "_WaitSlot", _ObservedSlot)


def _wait_shared_follower(adapter, segment, timeout=2.0):
    """Block until the adapter has a follower waiting on *segment*."""
    deadline = time.monotonic() + timeout
    with adapter._cond:
        while True:
            shared = adapter._shared_ops.get(segment)
            if shared is not None and shared.get("followers", 0) > 0:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise AssertionError(
                    "follower did not join shared operation %s" % segment
                )
            adapter._cond.wait(remaining)


class ParityBase(unittest.TestCase):
    maxDiff = None

    def run_both(self, scenario):
        common = {}
        extras = {}
        for mode in ("legacy", "engine"):
            with tempfile.TemporaryDirectory() as tmp:
                engine = _make_engine(tmp, mode)
                adapter = getattr(engine, "_state_engine_adapter", None)
                try:
                    result, extra = scenario(tmp, engine, mode)
                finally:
                    if adapter is not None:
                        adapter.close()
                common[mode] = result
                extras[mode] = extra
        self.assertEqual(
            common["legacy"], common["engine"],
            "server parity mismatch between flag 0 and flag 1",
        )
        return common, extras

    @staticmethod
    def session(engine):
        adapter = getattr(engine, "_state_engine_adapter", None)
        if adapter is None:
            return None
        return adapter.session_key(HASH, 0)

    def assert_clean(self, extra):
        cleanup = extra["cleanup"]
        self.assertEqual(cleanup["stats"], ZERO_STATS, cleanup)
        self.assertTrue(cleanup["resources_zero"], cleanup)
        self.assertTrue(cleanup["shared_zero"], cleanup)


class SeekDemandParityTest(ParityBase):
    def test_ready_target_keeps_proc_and_updates_marker(self):
        def scenario(_tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=6)
            calls = _spawn_recorder(engine)
            before = _entry_snapshot(entry, proc)
            result = engine.hls_seek_demand(HASH, 0, 12.0)
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "result": result,
                "after": after,
                "spawns": _spawn_snapshot(calls),
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertTrue(result["result"])
        self.assertEqual(result["before"]["requested_segment"], -1)
        self.assertEqual(result["after"]["requested_segment"], 3)
        # Positive: same live process, no signal/spawn, run kept.
        self.assertTrue(result["after"]["proc_is_old"])
        self.assertEqual(result["spawns"], [])
        self.assertEqual(result["after"]["current_proc_events"], [])
        self.assertEqual(result["after"]["runs"], result["before"]["runs"])
        # Negative: never paused/resumed or restarted.
        self.assertFalse(result["after"]["throttled"])
        self.assertNotIn(("signal", "SIGCONT"), result["after"]["current_proc_events"])
        self.assert_clean(extras["engine"])

    def test_gap_behind_restarts_at_target_preserving_runs(self):
        def scenario(_tmp, engine, _mode):
            out_dir, entry, proc = _seed_two_runs(engine)
            calls = _spawn_recorder(engine)
            before = _entry_snapshot(entry, proc)
            result = engine.hls_seek_demand(HASH, 0, 40.0)
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "result": result,
                "after": after,
                "spawns": _spawn_snapshot(calls),
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertTrue(result["result"])
        self.assertEqual(result["spawns"][0]["start_segment"], 10)
        self.assertEqual(result["spawns"][0]["run_index"], 2)
        self.assertEqual(result["after"]["run_start"], 10)
        self.assertEqual(result["after"]["requested_segment"], 10)
        self.assertEqual(result["after"]["playlist"], "run-2.m3u8")
        self.assertEqual([run[0] for run in result["after"]["runs"]], [0, 20, 10])
        self.assertIn(("terminate",), result["after"]["old_proc_events"])
        self.assertFalse(result["after"]["proc_is_old"])
        # Negative: the prior runs' segments were kept, target not fabricated.
        self.assertIn("seg00000.m4s", result["files"])
        self.assertIn("seg00020.m4s", result["files"])
        self.assertNotIn("seg00010.m4s", result["files"])
        for index in (0, 5, 20, 21):
            self.assertIn("seg%05d.m4s" % index, result["files"])
        self.assert_clean(extras["engine"])

    def test_beyond_frontier_restarts_throttled_proc_with_sigcont_first(self):
        def scenario(_tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=6, throttled=True)
            calls = _spawn_recorder(engine)
            before = _entry_snapshot(entry, proc)
            result = engine.hls_seek_demand(HASH, 0, 80.0)
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "result": result,
                "after": after,
                "spawns": _spawn_snapshot(calls),
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertTrue(result["before"]["throttled"])
        self.assertTrue(result["result"])
        self.assertEqual(result["spawns"][0]["start_segment"], 20)
        self.assertEqual(result["spawns"][0]["run_index"], 1)
        self.assertEqual(result["after"]["run_start"], 20)
        self.assertEqual(result["after"]["requested_segment"], 20)
        self.assertEqual(result["after"]["playlist"], "run-1.m3u8")
        self.assertEqual(result["after"]["init_name"], "init-1.mp4")
        self.assertEqual(result["after"]["frontier"], 19)
        self.assertEqual(result["after"]["runs"][-1][0], 20)
        self.assertFalse(result["after"]["throttled"])
        events = result["after"]["old_proc_events"]
        self.assertEqual(events[0], ("signal", "SIGCONT"))
        self.assertIn(("terminate",), events)
        self.assertLess(events.index(("signal", "SIGCONT")),
                        events.index(("terminate",)))
        # Negative: no duplicate spawn/kill effect.
        self.assertEqual(len(result["spawns"]), 1)
        self.assertEqual(result["after"]["old_proc_events"].count(
            ("terminate",)), 1)
        self.assert_clean(extras["engine"])

    def test_invalid_seconds_and_missing_session(self):
        invalid = (-1, -0.5, float("nan"), float("inf"), True, "30", None)

        def scenario(_tmp, engine, _mode):
            _out_dir, entry, proc = _seed_run(engine, produced=6)
            before = _entry_snapshot(entry, proc)
            errors = []
            for bad in invalid:
                try:
                    engine.hls_seek_demand(HASH, 0, bad)
                    errors.append(("no-error", repr(bad)))
                except Exception as exc:  # noqa: BLE001 - parity assertion
                    errors.append((type(exc).__name__, str(exc)))
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "after": after,
                "errors": errors,
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["before"], result["after"])
        self.assertTrue(all(kind == "ValueError" for kind, _msg in result["errors"]))
        self.assert_clean(extras["engine"])

        def missing(_tmp, engine, _mode):
            result = engine.hls_seek_demand(HASH, 0, 30.0)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "result": result,
                "sessions": sorted(engine._hls),
                "files": _files(engine._hls_out_dir(HASH, 0)),
            }, extra

        common_missing, extras_missing = self.run_both(missing)
        self.assertFalse(common_missing["legacy"]["result"])
        self.assertEqual(common_missing["legacy"]["sessions"], [])
        self.assertEqual(common_missing["legacy"]["files"], [])
        self.assert_clean(extras_missing["engine"])


class ThrottleParityTest(ParityBase):
    def test_pause_stay_paused_and_resume_on_demand(self):
        def scenario(_tmp, engine, mode):
            _out_dir, entry, proc = _seed_run(engine, produced=6)
            adapter = getattr(engine, "_state_engine_adapter", None)
            track = "throttle:" + self.session(engine) if adapter else None
            before = _entry_snapshot(entry, proc)
            chart = {}
            with mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", 3), \
                    mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", 1):
                # BEFORE: idle process, chart (engine mode) not yet observing.
                if adapter:
                    chart["before"] = adapter.get_state(track)["value"]
                engine.hls_path(HASH, 0, "seg00000.m4s")
                paused = _entry_snapshot(entry, proc)
                if adapter:
                    chart["paused"] = adapter.get_state(track)["value"]
                engine._throttle_tick_locked()
                engine.hls_path(HASH, 0, "index.m3u8")
                stayed = _entry_snapshot(entry, proc)
                if adapter:
                    chart["stayed"] = adapter.get_state(track)["value"]
                engine.hls_path(HASH, 0, "seg00006.m4s")
                resumed = _entry_snapshot(entry, proc)
                if adapter:
                    chart["resumed"] = adapter.get_state(track)["value"]
                stopped = engine.stop_session(HASH, 0)
                after_stop = _entry_snapshot(entry, proc)
                if adapter:
                    chart["stopped"] = adapter.get_state(track)["value"]
                    wait_until(lambda: adapter.stats() == ZERO_STATS,
                               timeout=2.0)
            extra = {}
            if adapter:
                extra["chart"] = chart
                extra["cleanup"] = _adapter_cleanup(adapter, include_emitted=True)
            return {
                "before": before,
                "paused": paused,
                "stayed": stayed,
                "resumed": resumed,
                "stopped": stopped,
                "after_stop": after_stop,
                "proc_events": _proc_events(proc),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertFalse(result["before"]["throttled"])
        self.assertEqual(result["before"]["requested_segment"], -1)
        # PAUSE: one SIGSTOP, marker 0, chart producing.throttled.
        self.assertTrue(result["paused"]["throttled"])
        self.assertEqual(result["paused"]["requested_segment"], 0)
        self.assertEqual(result["paused"]["current_proc_events"],
                         [("signal", "SIGSTOP")])
        # STAY: tick/playlist do not duplicate the pause signal.
        self.assertTrue(result["stayed"]["throttled"])
        self.assertEqual(result["stayed"]["current_proc_events"],
                         [("signal", "SIGSTOP")])
        # RESUME: one SIGCONT on demand, marker 6, no second SIGSTOP.
        self.assertFalse(result["resumed"]["throttled"])
        self.assertEqual(result["resumed"]["requested_segment"], 6)
        self.assertEqual(result["resumed"]["current_proc_events"],
                         [("signal", "SIGSTOP"), ("signal", "SIGCONT")])
        self.assertTrue(result["stopped"])
        self.assertEqual(result["proc_events"][0], ("signal", "SIGSTOP"))
        self.assertEqual(result["proc_events"][1], ("signal", "SIGCONT"))
        self.assertIn(("terminate",), result["proc_events"])
        self.assertEqual(extras["engine"]["chart"], {
            "before": "idle",
            "paused": "producing.throttled",
            "stayed": "producing.throttled",
            "resumed": "producing.running",
            "stopped": "idle",
        })
        self.assert_clean(extras["engine"])

    def test_kill_paused_proc_sends_sigcont_before_terminate(self):
        def scenario(_tmp, engine, _mode):
            _out_dir, entry, proc = _seed_run(engine, produced=6)
            with mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", 3), \
                    mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", 1):
                engine.hls_path(HASH, 0, "seg00000.m4s")
                before = _entry_snapshot(entry, proc)
                stopped = engine.stop_session(HASH, 0)
                after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                wait_until(lambda: adapter.stats() == ZERO_STATS, timeout=2.0)
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "stopped": stopped,
                "after": after,
                "in_memory": list(engine._hls),
                "proc_events": _proc_events(proc),
                "throttled_after": entry.throttled,
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertTrue(result["before"]["throttled"])
        self.assertTrue(result["stopped"])
        self.assertEqual(result["in_memory"], [])
        self.assertFalse(result["throttled_after"])
        events = result["proc_events"]
        self.assertEqual(events[0], ("signal", "SIGSTOP"))
        self.assertEqual(events[1], ("signal", "SIGCONT"))
        self.assertLess(events.index(("signal", "SIGCONT")),
                        events.index(("terminate",)))
        self.assertNotIn(("signal", "SIGCONT"),
                         events[:events.index(("signal", "SIGCONT"))])
        self.assert_clean(extras["engine"])


class WaitParityTest(ParityBase):
    def test_missing_segment_answers_503_without_duplicate_effects(self):
        def scenario(_tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=1)
            before = _entry_snapshot(entry, proc)
            during = []
            original_gone = engine._remuxer_gone

            def wrapped_gone(hash_str, index):
                if not during:
                    during.append(_entry_snapshot(entry, proc))
                return original_gone(hash_str, index)

            engine._remuxer_gone = wrapped_gone
            started = time.monotonic()
            status, headers, body = _hls_http(
                engine, "seg00042.m4s", timeout_override=0.15)
            elapsed = time.monotonic() - started
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "during": during[0] if during else None,
                "status": status,
                "headers": headers,
                "body": body,
                "after": after,
                "waited": elapsed >= 0.10,
                "bounded": elapsed < 1.5,
                "files": _files(out_dir),
                "target_exists": os.path.exists(
                    os.path.join(out_dir, "seg00042.m4s")),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["status"], 503)
        self.assertEqual(result["headers"].get("retry-after"), "2")
        self.assertIn(b"segment not ready", result["body"])
        self.assertTrue(result["waited"])
        self.assertTrue(result["bounded"])
        # DURING: wait active, marker set, process alive and untouched.
        self.assertIsNotNone(result["during"])
        self.assertEqual(result["during"]["requested_segment"], 42)
        self.assertTrue(result["during"]["proc_is_old"])
        self.assertEqual(result["during"]["current_proc_events"], [])
        # The request marker advances to the requested segment; the process
        # stays alive and untouched (no restart/kill/throttle side effect).
        self.assertEqual(result["after"]["requested_segment"], 42)
        self.assertTrue(result["after"]["proc_is_old"])
        self.assertFalse(result["after"]["throttled"])
        self.assertEqual(result["after"]["current_proc_events"], [])
        self.assertEqual(result["before"]["runs"], result["after"]["runs"])
        self.assertFalse(result["target_exists"])
        self.assert_clean(extras["engine"])

    def test_segment_appearing_while_waiting_answers_200(self):
        def scenario(_tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=1)
            before = _entry_snapshot(entry, proc)
            before_files = _files(out_dir)
            started = threading.Event()
            wrote = threading.Event()
            during = []
            original_gone = engine._remuxer_gone

            def wrapped_gone(hash_str, index):
                if not during:
                    during.append(_entry_snapshot(entry, proc))
                started.set()
                return original_gone(hash_str, index)

            engine._remuxer_gone = wrapped_gone

            def produce():
                wait_event(started)
                _touch(out_dir, "seg00042.m4s", b"segment-body")
                wrote.set()

            worker = threading.Thread(target=produce, daemon=True)
            worker.start()
            status, headers, body = _hls_http(
                engine, "seg00042.m4s", timeout_override=0.5)
            worker.join(2.0)
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "before_files": before_files,
                "during": during[0] if during else None,
                "status": status,
                "headers": headers,
                "body": body,
                "after": after,
                "wrote": wrote.is_set(),
                "worker_alive": worker.is_alive(),
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["status"], 200)
        self.assertEqual(result["body"], b"segment-body")
        self.assertIn("video/mp4", result["headers"].get("content-type", ""))
        self.assertTrue(result["wrote"])
        self.assertFalse(result["worker_alive"])
        # DURING: wait active with no segment yet; AFTER: segment present.
        self.assertIsNotNone(result["during"])
        self.assertEqual(result["during"]["requested_segment"], 42)
        self.assertNotIn("seg00042.m4s", result["before_files"])
        self.assertEqual(result["after"]["requested_segment"], 42)
        self.assertTrue(result["after"]["proc_is_old"])
        self.assertFalse(result["after"]["throttled"])
        self.assertEqual(result["after"]["current_proc_events"], [])
        self.assertIn("seg00042.m4s", result["files"])
        self.assert_clean(extras["engine"])

    def test_nowait_request_is_not_blocked_by_active_wait(self):
        def scenario(tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=1)
            before = _entry_snapshot(entry, proc)
            started = threading.Event()
            original_nudge = engine._nudge_for_hls

            def wrapped_nudge(hash_str, index):
                started.set()
                return original_nudge(hash_str, index)

            engine._nudge_for_hls = wrapped_nudge
            wait_outcome = []

            def run_wait():
                try:
                    path = engine.hls_ready_file(
                        HASH, 0, "seg00042.m4s", timeout=2.0)
                    wait_outcome.append(("ok", os.path.basename(path)))
                except Exception as exc:  # noqa: BLE001 - parity observation
                    wait_outcome.append(("error", type(exc).__name__))

            with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01):
                waiter = threading.Thread(target=run_wait, daemon=True)
                waiter.start()
                wait_event(started)
                during = _entry_snapshot(entry, proc)
                started_at = time.monotonic()
                try:
                    engine.hls_ready_file(HASH, 0, "seg00042.m4s", wait=False)
                    nowait = ("ok", None)
                except Exception as exc:  # noqa: BLE001 - parity observation
                    nowait = (
                        "error", type(exc).__name__,
                        str(exc).replace(tmp, "<tmp>"),
                    )
                elapsed = time.monotonic() - started_at
                _touch(out_dir, "seg00042.m4s", b"late")
                waiter.join(2.0)
                alive = waiter.is_alive()
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "during": during,
                "after": after,
                "nowait": nowait,
                "nowait_fast": elapsed < 0.5,
                "wait_outcome": wait_outcome,
                "alive": alive,
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["before"]["requested_segment"], -1)
        self.assertEqual(result["during"]["requested_segment"], 42)
        self.assertTrue(result["during"]["proc_is_old"])
        self.assertEqual(result["during"]["current_proc_events"], [])
        self.assertEqual(result["after"]["requested_segment"], 42)
        self.assertTrue(result["after"]["proc_is_old"])
        self.assertEqual(result["nowait"][0], "error")
        self.assertEqual(result["nowait"][1], "FileNotFoundError")
        self.assertTrue(result["nowait"][2].endswith(
            "/0123456789abcdef0123456789abcdef01234567_0/seg00042.m4s"))
        # wait=False answers immediately even while a wait on the same path is
        # still polling; it must not queue behind that wait's segment lock.
        self.assertTrue(result["nowait_fast"])
        self.assertEqual(result["wait_outcome"], [("ok", "seg00042.m4s")])
        self.assertFalse(result["alive"])
        self.assertIn("seg00042.m4s", result["files"])
        self.assert_clean(extras["engine"])

    def test_concurrent_waiters_share_one_poll_loop_and_lead_hook(self):
        def scenario(_tmp, engine, _mode):
            key = ("hls", HASH, 0, "seg00042.m4s")
            entered = threading.Event()
            release = threading.Event()
            probe_calls = []
            lead_calls = []
            results = []
            errors = []
            adapter = getattr(engine, "_state_engine_adapter", None)
            legacy_entered = None
            slot_patch = None
            if adapter is None:
                legacy_entered, slot_patch = _observe_legacy_waiters()

            def probe():
                probe_calls.append(1)
                entered.set()
                return release.wait(2.0)

            def on_lead():
                lead_calls.append(1)

            def run_wait():
                try:
                    results.append(engine._coalesce(
                        key, probe, 5.0, on_lead=on_lead))
                except Exception as exc:  # noqa: BLE001 - parity observation
                    errors.append(type(exc).__name__ + ":" + str(exc))

            first = threading.Thread(target=run_wait, daemon=True)
            second = threading.Thread(target=run_wait, daemon=True)
            if slot_patch is not None:
                slot_patch.start()
            try:
                first.start()
                wait_event(entered)
                second.start()
                # Deterministic waiter-entered signal: legacy follower waits
                # on the observed _WaitSlot event; engine follower joins the
                # adapter shared operation.
                if adapter is None:
                    wait_event(legacy_entered)
                else:
                    _wait_shared_follower(adapter, "wait:" + repr(key))
                during_wait_slots = len(engine._waits)
                release.set()
                first.join(2.0)
                second.join(2.0)
            finally:
                if slot_patch is not None:
                    slot_patch.stop()
            extra = {}
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "results": sorted(results),
                "errors": errors,
                "probe_calls": len(probe_calls),
                "lead_calls": len(lead_calls),
                "during_wait_slots": during_wait_slots,
                "alive": [first.is_alive(), second.is_alive()],
                "wait_slots": len(engine._waits),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["results"], [True, True])
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["probe_calls"], 1)
        self.assertEqual(result["lead_calls"], 1)
        self.assertEqual(result["during_wait_slots"], 1)
        self.assertEqual(result["alive"], [False, False])
        self.assertEqual(result["wait_slots"], 0)
        self.assert_clean(extras["engine"])

    def test_follower_takes_over_after_leader_timeout_with_own_budget(self):
        def scenario(_tmp, engine, _mode):
            key = ("hls", HASH, 0, "seg00042.m4s")
            leader_timeout = 0.25
            follower_timeout = 0.6
            leader_entered = threading.Event()
            leader_probe_calls = []
            follower_probe_calls = []
            adapter = getattr(engine, "_state_engine_adapter", None)
            legacy_entered = None
            slot_patch = None
            if adapter is None:
                legacy_entered, slot_patch = _observe_legacy_waiters()

            def leader_probe():
                leader_probe_calls.append(1)
                leader_entered.set()
                return False

            def follower_probe():
                follower_probe_calls.append(1)
                return False

            results = {}
            elapsed = {}

            def run(name, probe, timeout):
                started_at = time.monotonic()
                results[name] = engine._coalesce(key, probe, timeout)
                elapsed[name] = time.monotonic() - started_at

            with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.02):
                if slot_patch is not None:
                    slot_patch.start()
                try:
                    leader = threading.Thread(
                        target=run,
                        args=("leader", leader_probe, leader_timeout),
                        daemon=True,
                    )
                    follower = threading.Thread(
                        target=run,
                        args=("follower", follower_probe, follower_timeout),
                        daemon=True,
                    )
                    leader.start()
                    wait_event(leader_entered)
                    follower.start()
                    if adapter is None:
                        wait_event(legacy_entered)
                    else:
                        _wait_shared_follower(adapter, "wait:" + repr(key))
                    during_wait_slots = len(engine._waits)
                    leader.join(2.0)
                    follower.join(2.0)
                finally:
                    if slot_patch is not None:
                        slot_patch.stop()
            extra = {}
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "results": results,
                "alive": [leader.is_alive(), follower.is_alive()],
                "during_wait_slots": during_wait_slots,
                "leader_band": 0.15 <= elapsed["leader"] < 0.5,
                "follower_band": 0.45 <= elapsed["follower"] < 1.5,
                "leader_probe_positive": len(leader_probe_calls) >= 1,
                "follower_probe_positive": len(follower_probe_calls) >= 1,
                "wait_slots": len(engine._waits),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["results"], {"leader": False, "follower": False})
        self.assertEqual(result["alive"], [False, False])
        self.assertEqual(result["during_wait_slots"], 1)
        self.assertTrue(result["leader_band"])
        # Follower keeps its own budget: not the leader's early timeout.
        self.assertTrue(result["follower_band"])
        self.assertTrue(result["leader_probe_positive"])
        self.assertTrue(result["follower_probe_positive"])
        self.assertEqual(result["wait_slots"], 0)
        self.assert_clean(extras["engine"])

    def test_ready_follower_reprobes_after_leader_timeout(self):
        def scenario(tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=1)
            started = threading.Event()
            original_nudge = engine._nudge_for_hls

            def wrapped_nudge(hash_str, index):
                started.set()
                return original_nudge(hash_str, index)

            engine._nudge_for_hls = wrapped_nudge
            outcomes = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            legacy_entered = None
            slot_patch = None
            if adapter is None:
                legacy_entered, slot_patch = _observe_legacy_waiters()

            def run(name, timeout):
                try:
                    path = engine.hls_ready_file(
                        HASH, 0, "seg00042.m4s", timeout=timeout)
                    outcomes[name] = ("ok", os.path.basename(path))
                except Exception as exc:  # noqa: BLE001 - parity observation
                    outcomes[name] = (
                        "error", type(exc).__name__,
                        str(exc).replace(tmp, "<tmp>"),
                    )

            with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.02):
                if slot_patch is not None:
                    slot_patch.start()
                try:
                    leader = threading.Thread(
                        target=run, args=("leader", 0.25), daemon=True)
                    follower = threading.Thread(
                        target=run, args=("follower", 0.8), daemon=True)
                    leader.start()
                    wait_event(started)
                    follower.start()
                    if adapter is None:
                        wait_event(legacy_entered)
                    else:
                        _wait_shared_follower(
                            adapter,
                            "ready:%s:seg00042.m4s" % self.session(engine),
                        )
                    leader.join(2.0)
                    leader_finished = not leader.is_alive()
                    follower_alive_at_leader_done = follower.is_alive()
                    _touch(out_dir, "seg00042.m4s", b"late")
                    follower.join(2.0)
                finally:
                    if slot_patch is not None:
                        slot_patch.stop()
            extra = {}
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "outcomes": outcomes,
                "leader_finished": leader_finished,
                "follower_alive_at_leader_done": follower_alive_at_leader_done,
                "alive": [leader.is_alive(), follower.is_alive()],
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["outcomes"]["leader"][0], "error")
        self.assertEqual(result["outcomes"]["leader"][1], "FileNotFoundError")
        self.assertEqual(result["outcomes"]["follower"],
                         ("ok", "seg00042.m4s"))
        self.assertTrue(result["leader_finished"])
        # POSITIVE: follower was still alive after leader timed out and
        # re-probed/took over until the segment appeared.
        self.assertTrue(result["follower_alive_at_leader_done"])
        self.assertEqual(result["alive"], [False, False])
        self.assertIn("seg00042.m4s", result["files"])
        self.assert_clean(extras["engine"])

    def test_ready_follower_short_timeout_errors_before_leader(self):
        def scenario(tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=1)
            started = threading.Event()
            original_nudge = engine._nudge_for_hls

            def wrapped_nudge(hash_str, index):
                started.set()
                return original_nudge(hash_str, index)

            engine._nudge_for_hls = wrapped_nudge
            outcomes = {}
            follower_elapsed = []
            adapter = getattr(engine, "_state_engine_adapter", None)
            legacy_entered = None
            slot_patch = None
            if adapter is None:
                legacy_entered, slot_patch = _observe_legacy_waiters()

            def run(name, timeout):
                try:
                    path = engine.hls_ready_file(
                        HASH, 0, "seg00042.m4s", timeout=timeout)
                    outcomes[name] = ("ok", os.path.basename(path))
                except Exception as exc:  # noqa: BLE001 - parity observation
                    outcomes[name] = (
                        "error", type(exc).__name__,
                        str(exc).replace(tmp, "<tmp>"),
                    )

            with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.02):
                if slot_patch is not None:
                    slot_patch.start()
                try:
                    leader = threading.Thread(
                        target=run, args=("leader", 0.8), daemon=True)
                    leader.start()
                    wait_event(started)
                    follower_started = time.monotonic()

                    def run_follower():
                        run("follower", 0.2)
                        follower_elapsed.append(
                            time.monotonic() - follower_started)

                    follower = threading.Thread(
                        target=run_follower, daemon=True)
                    follower.start()
                    if adapter is None:
                        wait_event(legacy_entered)
                    else:
                        _wait_shared_follower(
                            adapter,
                            "ready:%s:seg00042.m4s" % self.session(engine),
                        )
                    follower.join(2.0)
                    leader_alive_when_follower_done = leader.is_alive()
                    _touch(out_dir, "seg00042.m4s", b"late")
                    leader.join(2.0)
                finally:
                    if slot_patch is not None:
                        slot_patch.stop()
            extra = {}
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "outcomes": outcomes,
                "follower_band": (bool(follower_elapsed)
                                  and 0.12 <= follower_elapsed[0] < 0.5),
                "leader_alive_when_follower_done":
                    leader_alive_when_follower_done,
                "alive": [leader.is_alive(), follower.is_alive()],
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["outcomes"]["follower"][0], "error")
        self.assertEqual(result["outcomes"]["follower"][1], "FileNotFoundError")
        self.assertEqual(result["outcomes"]["leader"],
                         ("ok", "seg00042.m4s"))
        # Shorter follower times out at its own bound, not the leader's.
        self.assertTrue(result["follower_band"])
        self.assertTrue(result["leader_alive_when_follower_done"])
        self.assertEqual(result["alive"], [False, False])
        self.assertIn("seg00042.m4s", result["files"])
        self.assert_clean(extras["engine"])


class SessionStopParityTest(ParityBase):
    def test_stop_cancels_active_wait_and_kills_only_its_session(self):
        def scenario(tmp, engine, _mode):
            out_dir, entry, proc = _seed_run(engine, produced=1)
            before = _entry_snapshot(entry, proc)
            started = threading.Event()
            original_nudge = engine._nudge_for_hls

            def wrapped_nudge(hash_str, index):
                started.set()
                return original_nudge(hash_str, index)

            engine._nudge_for_hls = wrapped_nudge
            outcome = []

            def run_wait():
                try:
                    outcome.append(("ok", engine.hls_ready_file(
                        HASH, 0, "seg00042.m4s", timeout=5.0)))
                except Exception as exc:  # noqa: BLE001 - parity observation
                    message = str(exc).replace(tmp, "<tmp>")
                    outcome.append(("error", type(exc).__name__, message))

            with mock.patch.object(stream_mod, "SEGMENT_POLL_INTERVAL", 0.01):
                waiter = threading.Thread(target=run_wait, daemon=True)
                waiter.start()
                wait_event(started)
                during = _entry_snapshot(entry, proc)
                during_wait_slots = len(engine._waits)
                started_at = time.monotonic()
                stopped = engine.stop_session(HASH, 0)
                elapsed = time.monotonic() - started_at
                waiter.join(2.0)
                waiter_alive = waiter.is_alive()
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                wait_until(lambda: adapter.stats() == ZERO_STATS, timeout=2.0)
                segment = "ready:%s:seg00042.m4s" % self.session(engine)
                extra["wait_state"] = adapter.get_state(segment)["value"]
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "during": during,
                "during_wait_slots": during_wait_slots,
                "stopped": stopped,
                "elapsed_under_1s": elapsed < 1.0,
                "outcome": outcome,
                "waiter_alive": waiter_alive,
                "after": after,
                "in_memory": list(engine._hls),
                "files": _files(out_dir),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["before"]["requested_segment"], -1)
        # DURING: the wait started, process still alive, no kill yet.
        self.assertEqual(result["during"]["requested_segment"], 42)
        self.assertTrue(result["during"]["proc_is_old"])
        self.assertEqual(result["during"]["current_proc_events"], [])
        self.assertGreaterEqual(result["during_wait_slots"], 1)
        self.assertTrue(result["stopped"])
        self.assertTrue(result["elapsed_under_1s"])
        self.assertFalse(result["waiter_alive"])
        self.assertEqual(result["outcome"][0][0], "error")
        self.assertEqual(result["outcome"][0][1], "FileNotFoundError")
        self.assertTrue(result["outcome"][0][2].endswith(
            "/0123456789abcdef0123456789abcdef01234567_0/seg00042.m4s"))
        self.assertEqual(result["in_memory"], [])
        self.assertIn(("terminate",),
                      result["after"]["current_proc_events"])
        # Negative: stop is not purge — the generated output stays.
        self.assertIn("index.m3u8", result["files"])
        self.assertIn("seg00000.m4s", result["files"])
        self.assertEqual(extras["engine"]["wait_state"], "idle")
        self.assert_clean(extras["engine"])

    def test_unknown_session_stop_touches_nothing(self):
        def scenario(_tmp, engine, _mode):
            _out_dir, entry, proc = _seed_run(engine, produced=1)
            before = _entry_snapshot(entry, proc)
            result = engine.stop_session(OTHER_HASH, 0)
            after = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "result": result,
                "before": before,
                "after": after,
                "in_memory": list(engine._hls),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertFalse(result["result"])
        self.assertEqual(result["before"], result["after"])
        self.assertEqual(result["in_memory"], [KEY])
        self.assertEqual(result["after"]["current_proc_events"], [])
        self.assert_clean(extras["engine"])


class RestartBackoffParityTest(ParityBase):
    def test_backoff_window_skips_spawn(self):
        def scenario(tmp, engine, _mode):
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            dead = _FakeProc(pid=4300, alive=False, returncode=1)
            entry = stream_mod._HlsProc(
                dead, out_dir, os.path.join(out_dir, "index.m3u8"),
                restarts=2)
            entry.next_try = time.monotonic() + 60.0
            engine._hls[KEY] = entry
            engine._torrent = lambda hash_str: {"downloadDir": tmp}
            engine._file_entry = lambda torrent, index: {
                "name": "episode.mkv", "length": 4096, "bytesCompleted": 0}
            calls = _spawn_recorder(engine)
            before = _entry_snapshot(entry, dead)
            playlist = engine.ensure_hls(HASH, 0)
            after = _entry_snapshot(entry, dead)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "playlist": os.path.basename(playlist),
                "before": before,
                "after": after,
                "spawns": _spawn_snapshot(calls),
                "still_in_memory": list(engine._hls),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["before"], result["after"])
        self.assertEqual(result["spawns"], [])
        self.assertEqual(result["still_in_memory"], [KEY])
        self.assertFalse(result["after"]["proc_is_none"])
        self.assertNotIn(("terminate",), result["after"]["current_proc_events"])
        self.assert_clean(extras["engine"])

    def test_backoff_elapsed_spawns_new_run_with_expected_delay(self):
        def scenario(tmp, engine, _mode):
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            dead = _FakeProc(pid=4301, alive=False, returncode=1)
            entry = stream_mod._HlsProc(
                dead, out_dir, os.path.join(out_dir, "index.m3u8"),
                restarts=2)
            entry.next_try = time.monotonic() - 1.0
            engine._hls[KEY] = entry
            engine._torrent = lambda hash_str: {"downloadDir": tmp}
            engine._file_entry = lambda torrent, index: {
                "name": "episode.mkv", "length": 4096, "bytesCompleted": 0}
            calls = _spawn_recorder(engine)
            now = time.monotonic()
            before = _entry_snapshot(entry, dead)
            playlist = engine.ensure_hls(HASH, 0)
            fresh = engine._hls[KEY]
            after = _entry_snapshot(fresh, dead)
            delay = round(fresh.next_try - now, 1)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "playlist": os.path.basename(playlist),
                "before": before,
                "after": after,
                "spawns": _spawn_snapshot(calls),
                "delay": delay,
                "fresh_proc_alive": fresh.proc.poll() is None,
                "fresh_restarts": fresh.restarts,
                "entry_replaced": fresh is not entry,
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(len(result["spawns"]), 1)
        self.assertEqual(result["spawns"][0]["start_segment"], 0)
        self.assertEqual(result["spawns"][0]["run_index"], 0)
        self.assertEqual(result["spawns"][0]["restarts"], 3)
        self.assertTrue(result["fresh_proc_alive"])
        self.assertTrue(result["entry_replaced"])
        self.assertAlmostEqual(result["delay"], 12.0, delta=0.5)
        self.assertFalse(result["before"]["proc_is_none"])
        self.assertFalse(result["after"]["proc_is_old"])
        self.assert_clean(extras["engine"])


class SpawnErrorParityTest(ParityBase):
    def test_seek_restart_spawn_failure_is_retryable(self):
        def scenario(_tmp, engine, _mode):
            _out_dir, entry, proc = _seed_run(engine, produced=6)
            calls = _spawn_recorder(engine, fail=True)
            before = _entry_snapshot(entry, proc)
            result = engine.hls_seek_demand(HASH, 0, 80.0)
            failed = _entry_snapshot(entry, proc)
            ok_calls = _spawn_recorder(engine)
            retried = engine.hls_seek_demand(HASH, 0, 80.0)
            after_retry = _entry_snapshot(entry, proc)
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "before": before,
                "failed_state": failed,
                "result": result,
                "attempts": len(calls),
                "retried": retried,
                "ok_spawns": _spawn_snapshot(ok_calls),
                "after_retry": after_retry,
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertFalse(result["result"])
        self.assertEqual(result["attempts"], 1)
        self.assertTrue(result["failed_state"]["proc_is_none"])
        self.assertFalse(result["failed_state"]["throttled"])
        self.assertEqual(result["failed_state"]["requested_segment"], -1)
        self.assertEqual(len(result["failed_state"]["runs"]), 1)
        self.assertIn(("terminate",), result["failed_state"]["old_proc_events"])
        self.assertEqual(result["failed_state"]["frontier"], 19)
        # Retry succeeds: one new spawn at target, old failed attempt not repeated.
        self.assertTrue(result["retried"])
        self.assertEqual(len(result["ok_spawns"]), 1)
        self.assertEqual(result["ok_spawns"][0]["start_segment"], 20)
        self.assertEqual(result["ok_spawns"][0]["run_index"], 1)
        self.assertEqual(result["after_retry"]["run_start"], 20)
        self.assertEqual(result["after_retry"]["requested_segment"], 20)
        self.assertEqual(len(result["after_retry"]["runs"]), 2)
        self.assert_clean(extras["engine"])

    def test_ensure_spawn_failure_raises_same_error_and_cleans_up(self):
        def scenario(tmp, engine, _mode):
            engine._torrent = lambda hash_str: {"downloadDir": tmp}
            engine._file_entry = lambda torrent, index: {
                "name": "episode.mkv", "length": 4096, "bytesCompleted": 0}
            calls = _spawn_recorder(engine, fail=True)
            error = None
            try:
                engine.ensure_hls(HASH, 0)
            except Exception as exc:  # noqa: BLE001 - parity assertion
                error = (type(exc).__name__, str(exc))
            extra = {}
            adapter = getattr(engine, "_state_engine_adapter", None)
            if adapter is not None:
                segment = "ensure:" + self.session(engine)
                extra["state"] = adapter.get_state(segment)["value"]
                extra["cleanup"] = _adapter_cleanup(adapter)
            return {
                "error": error,
                "attempts": len(calls),
                "spawns": _spawn_snapshot(calls),
                "in_memory": list(engine._hls),
            }, extra

        common, extras = self.run_both(scenario)
        result = common["legacy"]
        self.assertEqual(result["error"], ("OSError", "spawn failed"))
        self.assertEqual(result["attempts"], 1)
        self.assertEqual(result["in_memory"], [])
        self.assertEqual(extras["engine"]["state"], "idle")
        self.assert_clean(extras["engine"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
