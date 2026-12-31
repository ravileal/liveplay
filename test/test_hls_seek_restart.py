#!/usr/bin/env python3
"""Seek restart at the target: backend contract (spec 51, R1-R6/P1-P4/T1-T2).

    python3 -m pytest test/test_hls_seek_restart.py -q

A seek far beyond the produced prefix used to make ffmpeg walk the whole
intermediate range before reaching the target. The engine now restarts ffmpeg
at the target (``-ss`` before ``-i``, ``-start_number``, run-N playlists/init)
and serves a composed EVENT playlist with ``#EXT-X-GAP`` holes and one
``#EXT-X-MAP`` per run.

Every state transition is measured before/during/after with a positive and a
negative assertion (AGENTS-DEVELOPMENT.md).
"""
import os
import signal
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app"))

import stream as stream_mod  # noqa: E402

HASH = "0123456789abcdef0123456789abcdef01234567"
KEY = (HASH, 0)


class _FakeProc:
    """Live process stand-in recording every signal/terminate/wait in order."""

    def __init__(self, pid=4242):
        self.pid = pid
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
        self.events.append(("wait", timeout))
        return 0

    @property
    def signals(self):
        return [event[1] for event in self.events if event[0] == "signal"]


def _engine(tmp):
    return stream_mod.StreamEngine(None, tmp, tmp, "http://127.0.0.1:8080")


def _touch(out_dir, name, data=b"x"):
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


def _stub_spawn(engine, calls):
    def fake_spawn(hash_str, file_index, out_dir, restarts, complete=False,
                   start_segment=0, run_index=0):
        calls.append({
            "hash": hash_str, "index": file_index, "out_dir": out_dir,
            "restarts": restarts, "complete": complete,
            "start_segment": start_segment, "run_index": run_index,
        })
        proc = _FakeProc(pid=5000 + len(calls))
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


def _parse_playlist(text):
    """Parse the served playlist into entries and map positions."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    entries = []
    maps = []
    pending = None
    gap = False
    current_map = None
    for line in lines:
        if line.startswith("#EXT-X-MAP:"):
            current_map = line.split('URI="', 1)[1].split('"', 1)[0]
            maps.append({"uri": current_map, "position": len(entries)})
        elif line.startswith("#EXTINF:"):
            pending = line
            gap = False
        elif line == "#EXT-X-GAP":
            gap = True
        elif line.startswith("#"):
            continue
        elif pending is not None:
            entries.append({"extinf": pending, "uri": line, "gap": gap,
                            "map": current_map})
            pending = None
            gap = False
    return entries, maps


def _duration(entry):
    return float(entry["extinf"].split(":", 1)[1].split(",", 1)[0])


class RestartConfigTest(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(stream_mod.HLS_RESTART_AHEAD, 4)
        self.assertEqual(stream_mod.HLS_SEGMENT_SECONDS, 4.0)


class SeekDemandGapRebuildTest(unittest.TestCase):
    """Seek demand must restart when the target is a missing gap segment."""

    def test_no_inmemory_session_rebuilds_disk_runs_and_restarts_gap_seek(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            # Disk state: run 0 produced 0-28, run 1 produced 279-355, gap 29-278.
            _touch(out_dir, "init.mp4")
            for index in range(29):
                _touch(out_dir, "seg%05d.m4s" % index)
            _touch(out_dir, "init-1.mp4")
            for index in range(279, 356):
                _touch(out_dir, "seg%05d.m4s" % index)
            _write_playlist(os.path.join(out_dir, "index.m3u8"),
                            start=0, init="init.mp4", segments=range(29))
            _write_playlist(os.path.join(out_dir, "run-1.m3u8"),
                            start=279, init="init-1.mp4", segments=range(279, 356))
            # Before: no in-memory session, target gap segment is missing.
            self.assertNotIn(KEY, engine._hls)
            self.assertFalse(os.path.exists(os.path.join(out_dir, "seg00065.m4s")))
            calls = []
            _stub_spawn(engine, calls)

            with self.assertLogs(stream_mod.log, level="INFO") as captured:
                ok = engine.hls_seek_demand(HASH, 0, 262.0)

            # After: rebuilt session restarted at segment 65 (262s / 4s).
            self.assertTrue(ok)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start_segment"], 65)
            self.assertEqual(calls[0]["run_index"], 2)
            entry = engine._hls[KEY]
            self.assertEqual(entry.run_start, 65)
            self.assertEqual(entry.requested_segment, 65)
            self.assertEqual(entry.playlist, os.path.join(out_dir, "run-2.m3u8"))
            self.assertEqual(len(entry.runs), 3)
            self.assertEqual(entry.runs[-1]["start"], 65)
            # Existing segments remain; missing target was not fabricated.
            self.assertTrue(os.path.exists(os.path.join(out_dir, "seg00000.m4s")))
            self.assertTrue(os.path.exists(os.path.join(out_dir, "seg00280.m4s")))
            self.assertFalse(os.path.exists(os.path.join(out_dir, "seg00065.m4s")))
            self.assertTrue(any("hls seek restart:" in line and "segment 65" in line
                                for line in captured.output))

    def test_stale_inmemory_session_with_mixed_ready_segments_restarts_gap_seek(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            for index in range(29):
                _touch(out_dir, "seg%05d.m4s" % index)
            _touch(out_dir, "init-1.mp4")
            for index in range(279, 356):
                _touch(out_dir, "seg%05d.m4s" % index)
            _write_playlist(os.path.join(out_dir, "index.m3u8"),
                            start=0, init="init.mp4", segments=range(29))
            _write_playlist(os.path.join(out_dir, "run-1.m3u8"),
                            start=279, init="init-1.mp4", segments=range(279, 356))
            # Stale in-memory session: original run 0 only, but disk has run-1 too.
            proc = _FakeProc()
            entry = stream_mod._HlsProc(proc, out_dir,
                                        os.path.join(out_dir, "index.m3u8"))
            engine._hls[KEY] = entry
            calls = []
            _stub_spawn(engine, calls)

            with self.assertLogs(stream_mod.log, level="INFO") as captured:
                ok = engine.hls_seek_demand(HASH, 0, 262.0)

            self.assertTrue(ok)
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start_segment"], 65)
            self.assertIn(("terminate",), proc.events)
            self.assertEqual(entry.run_start, 65)
            self.assertEqual(entry.requested_segment, 65)
            self.assertTrue(any("hls seek restart:" in line and "segment 65" in line
                                for line in captured.output))


class GapTimelineDriftTest(unittest.TestCase):
    """A short real segment must not shift later seek targets off the grid."""

    def test_gap_absorbs_short_segment_so_target_index_keeps_nominal_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            for index in range(12):
                _touch(out_dir, "seg%05d.m4s" % index)
            # Segment 11 was cut short when the throttled remuxer was killed.
            lines = [
                "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:4",
                "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:EVENT",
                '#EXT-X-MAP:URI="init.mp4"',
            ]
            for index in range(11):
                lines += ["#EXTINF:4.000000,", "seg%05d.m4s" % index]
            lines += ["#EXTINF:1.333333,", "seg00011.m4s"]
            with open(os.path.join(out_dir, "index.m3u8"), "w", encoding="utf-8") as fh:
                fh.write("\n".join(lines) + "\n")
            _touch(out_dir, "init-1.mp4")
            for index in range(65, 68):
                _touch(out_dir, "seg%05d.m4s" % index)
            _write_playlist(os.path.join(out_dir, "run-1.m3u8"),
                            start=65, init="init-1.mp4", segments=range(65, 68))
            proc = _FakeProc()
            entry = stream_mod._HlsProc(proc, out_dir,
                                        os.path.join(out_dir, "index.m3u8"))
            entry.runs = [
                {"start": 0, "playlist": os.path.join(out_dir, "index.m3u8"),
                 "init": "init.mp4", "generation": 0},
                {"start": 65, "playlist": os.path.join(out_dir, "run-1.m3u8"),
                 "init": "init-1.mp4", "generation": 1},
            ]
            entry.run_start = 65
            entry.frontier = 100

            runs = engine._collect_runs(out_dir, entry)
            text = engine._compose_playlist(out_dir, runs, entry)
            entries, _maps = _parse_playlist(text)

            self.assertEqual(len(entries), 101)
            self.assertEqual(entries[11]["extinf"], "#EXTINF:1.333333,")
            self.assertFalse(entries[11]["gap"])
            self.assertTrue(entries[12]["gap"])
            self.assertAlmostEqual(_duration(entries[12]), 6.666667, places=5)
            self.assertTrue(all(
                entry["extinf"] == "#EXTINF:4.000000,"
                for entry in entries[13:65]
            ))
            elapsed = sum(_duration(entry) for entry in entries[:65])
            self.assertAlmostEqual(elapsed, 65 * 4.0, places=5)
            start_65 = sum(_duration(entry) for entry in entries[:65])
            self.assertAlmostEqual(start_65, 260.0, places=5)
            self.assertFalse(entries[65]["gap"])
            self.assertIn("#EXT-X-TARGETDURATION:7", text)

    def test_normal_gaps_stay_exactly_four_seconds(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            for index in (0, 1, 10):
                _touch(out_dir, "seg%05d.m4s" % index)
            _write_playlist(os.path.join(out_dir, "index.m3u8"),
                            start=0, init="init.mp4", segments=(0, 1, 10))
            proc = _FakeProc()
            entry = stream_mod._HlsProc(proc, out_dir,
                                        os.path.join(out_dir, "index.m3u8"))
            entry.frontier = 10
            runs = engine._collect_runs(out_dir, entry)
            text = engine._compose_playlist(out_dir, runs, entry)
            entries, _maps = _parse_playlist(text)
            self.assertEqual(len(entries), 11)
            for entry_item in entries[2:10]:
                self.assertTrue(entry_item["gap"])
                self.assertEqual(entry_item["extinf"], "#EXTINF:4.000000,")
            self.assertEqual(entries[10]["extinf"], "#EXTINF:4.000000,")
            self.assertIn("#EXT-X-TARGETDURATION:4", text)


class SeekRestartTest(unittest.TestCase):
    """R1-R6: when hls_seek_demand restarts the remuxer and how it spawns."""

    def _run0_entry(self, engine, produced=6, throttled=False):
        out_dir = engine._hls_out_dir(HASH, 0)
        os.makedirs(out_dir, exist_ok=True)
        _touch(out_dir, "init.mp4")
        for index in range(produced):
            _touch(out_dir, "seg%05d.m4s" % index)
        playlist = os.path.join(out_dir, "index.m3u8")
        _write_playlist(playlist, start=0, init="init.mp4",
                        segments=range(produced))
        proc = _FakeProc()
        entry = stream_mod._HlsProc(proc, out_dir, playlist)
        entry.throttled = throttled
        engine._hls[KEY] = entry
        return out_dir, entry, proc

    def test_r1_seek_far_ahead_restarts_ffmpeg_at_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir, entry, old_proc = self._run0_entry(engine, produced=6)
            # Before: run 0, 0..5 ready, live proc, frontier below 20, no extra run.
            self.assertEqual(len(entry.runs), 1)
            self.assertEqual(entry.run_start, 0)
            self.assertLess(entry.frontier, 20)
            self.assertFalse(os.path.exists(os.path.join(out_dir, "run-1.m3u8")))
            calls = []
            _stub_spawn(engine, calls)

            with self.assertLogs(stream_mod.log, level="INFO") as captured:
                self.assertTrue(engine.hls_seek_demand(HASH, 0, 80.0))

            # After: old proc terminated, new run at start 20, frontier 19,
            # request recorded, 0..5 preserved, runs=2.
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start_segment"], 20)
            self.assertEqual(calls[0]["run_index"], 1)
            self.assertIn(("terminate",), old_proc.events)
            self.assertIsNot(entry.proc, old_proc)
            self.assertEqual(entry.run_start, 20)
            self.assertEqual(entry.init_name, "init-1.mp4")
            self.assertEqual(entry.playlist,
                             os.path.join(out_dir, "run-1.m3u8"))
            self.assertEqual(entry.frontier, 19)
            self.assertEqual(entry.requested_segment, 20)
            self.assertFalse(entry.throttled)
            self.assertEqual(len(entry.runs), 2)
            self.assertEqual(entry.runs[1]["start"], 20)
            for index in range(6):
                self.assertTrue(
                    os.path.exists(os.path.join(out_dir, "seg%05d.m4s" % index)))
            self.assertTrue(any("hls seek restart:" in line and "segment 20" in line
                                for line in captured.output))

    def test_r1b_restart_continues_a_throttled_proc_before_term(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            _out_dir, entry, old_proc = self._run0_entry(
                engine, produced=6, throttled=True)
            calls = []
            _stub_spawn(engine, calls)
            # Before: proc alive and throttled, no signals/spawn yet, initial demand.
            self.assertIsNone(old_proc.poll())
            self.assertTrue(entry.throttled)
            self.assertEqual(old_proc.events, [])
            self.assertEqual(calls, [])
            self.assertEqual(entry.requested_segment, -1)

            self.assertTrue(engine.hls_seek_demand(HASH, 0, 80.0))

            self.assertEqual(old_proc.events[0], ("signal", signal.SIGCONT))
            self.assertIn(("terminate",), old_proc.events)
            cont_at = old_proc.events.index(("signal", signal.SIGCONT))
            term_at = old_proc.events.index(("terminate",))
            self.assertLess(cont_at, term_at)
            self.assertFalse(entry.throttled)
            self.assertEqual(len(calls), 1)

    def test_r2_repeated_same_demand_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            _out_dir, entry, _old_proc = self._run0_entry(engine, produced=6)
            calls = []
            _stub_spawn(engine, calls)
            self.assertTrue(engine.hls_seek_demand(HASH, 0, 80.0))
            new_proc = entry.proc
            new_proc.events.clear()
            # Before: new run at 20, run_next 20 (nothing produced yet), alive.
            self.assertEqual(len(calls), 1)
            self.assertEqual(entry.run_start, 20)
            self.assertIsNone(new_proc.poll())

            for _ in range(3):
                self.assertTrue(engine.hls_seek_demand(HASH, 0, 80.0))
                engine._throttle_tick_locked()

            # After: zero extra kill/spawn, single new proc, request stays 20.
            self.assertEqual(len(calls), 1)
            self.assertEqual(new_proc.events, [])
            self.assertIs(entry.proc, new_proc)
            self.assertEqual(entry.requested_segment, 20)
            self.assertEqual(len(entry.runs), 2)
            self.assertEqual(entry.run_start, 20)

    def test_r3_seek_to_ready_segment_does_not_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            _out_dir, entry, proc = self._run0_entry(engine, produced=6)
            calls = []
            _stub_spawn(engine, calls)
            # Before: 0..5 ready, proc alive, no signals, no spawn yet.
            self.assertEqual(proc.events, [])
            self.assertEqual(calls, [])

            with mock.patch.object(
                    engine, "_update_throttle_locked",
                    wraps=engine._update_throttle_locked) as throttle:
                self.assertTrue(engine.hls_seek_demand(HASH, 0, 8.0))

            # After: same proc, no spawn/kill, request 2, throttle re-evaluated.
            self.assertIs(entry.proc, proc)
            self.assertEqual(calls, [])
            self.assertEqual(proc.events, [])
            self.assertEqual(entry.requested_segment, 2)
            self.assertEqual(len(entry.runs), 1)
            throttle.assert_called_once_with(KEY, entry)

    def test_r4_seek_to_gap_behind_restarts_at_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            _touch(out_dir, "init-1.mp4")
            for index in list(range(6)) + [20, 21]:
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=range(6))
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20, 21])
            runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                    _run_meta(out_dir, 1, 20, "init-1.mp4")]
            proc = _FakeProc()
            entry = stream_mod._HlsProc(
                proc, out_dir, run1_path, run_start=20,
                init_name="init-1.mp4", frontier=19, runs=runs)
            engine._hls[KEY] = entry
            calls = []
            _stub_spawn(engine, calls)
            # Before: two runs, frontier 19, no run-2, segments 0..5/20..21.
            self.assertEqual(len(entry.runs), 2)
            self.assertEqual(entry.frontier, 19)
            self.assertFalse(os.path.exists(os.path.join(out_dir, "run-2.m3u8")))
            self.assertFalse(os.path.exists(os.path.join(out_dir, "seg00010.m4s")))

            self.assertTrue(engine.hls_seek_demand(HASH, 0, 40.0))

            # After: third run at 10, frontier >= 19, old segments preserved.
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start_segment"], 10)
            self.assertEqual(calls[0]["run_index"], 2)
            self.assertIn(("terminate",), proc.events)
            self.assertEqual(entry.run_start, 10)
            self.assertEqual(entry.requested_segment, 10)
            self.assertGreaterEqual(entry.frontier, 19)
            self.assertEqual(len(entry.runs), 3)
            self.assertEqual(entry.runs[-1]["start"], 10)
            for index in list(range(6)) + [20, 21]:
                self.assertTrue(
                    os.path.exists(os.path.join(out_dir, "seg%05d.m4s" % index)))

    def test_r4b_dead_proc_gap_restart_uses_restart_at_locked(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            _touch(out_dir, "init-1.mp4")
            for index in list(range(3)) + [20, 21]:
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=[0, 1, 2])
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20, 21], endlist=True)
            runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                    _run_meta(out_dir, 1, 20, "init-1.mp4")]
            proc = _FakeProc()
            proc.poll = lambda: 0
            proc.returncode = 0
            entry = stream_mod._HlsProc(
                proc, out_dir, run1_path, run_start=20,
                init_name="init-1.mp4", frontier=19, runs=runs)
            engine._hls[KEY] = entry
            calls = []
            _stub_spawn(engine, calls)
            # Before: dead proc, two runs, gap 10 absent, no spawn yet.
            self.assertEqual(proc.poll(), 0)
            self.assertEqual(calls, [])
            self.assertEqual(len(entry.runs), 2)
            self.assertFalse(os.path.exists(os.path.join(out_dir, "run-2.m3u8")))
            self.assertFalse(os.path.exists(os.path.join(out_dir, "seg00010.m4s")))
            engine._torrent = lambda hash_str: {"downloadDir": tmp}
            engine._file_entry = lambda torrent, index: {
                "name": "episode.mkv", "length": 4096, "bytesCompleted": 4096}
            engine._expected_duration = lambda hash_str, index: 100.0
            # ensure_hls reuses the ENDLIST timeline covering expected: no spawn.
            self.assertEqual(engine.ensure_hls(HASH, 0), run1_path)
            self.assertEqual(calls, [])

            # Demand at target 10 (gap) with dead proc restarts at target.
            self.assertTrue(engine.hls_seek_demand(HASH, 0, 40.0))

            # After: one spawn at 10, runs/segments preserved, frontier kept.
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start_segment"], 10)
            self.assertEqual(calls[0]["run_index"], 2)
            self.assertEqual(entry.run_start, 10)
            self.assertEqual(entry.requested_segment, 10)
            self.assertGreaterEqual(entry.frontier, 19)
            self.assertEqual(len(entry.runs), 3)
            self.assertEqual(entry.runs[0]["start"], 0)
            self.assertEqual(entry.runs[1]["start"], 20)
            self.assertEqual(entry.runs[-1]["start"], 10)
            self.assertFalse(os.path.exists(os.path.join(out_dir, "seg00010.m4s")))
            for index in list(range(3)) + [20, 21]:
                self.assertTrue(
                    os.path.exists(os.path.join(out_dir, "seg%05d.m4s" % index)))

    def test_r4c_dead_proc_ready_target_does_not_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            _touch(out_dir, "init-1.mp4")
            for index in list(range(3)) + [10, 20, 21]:
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=[0, 1, 2])
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20, 21], endlist=True)
            runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                    _run_meta(out_dir, 1, 20, "init-1.mp4")]
            proc = _FakeProc()
            proc.poll = lambda: 0
            proc.returncode = 0
            entry = stream_mod._HlsProc(
                proc, out_dir, run1_path, run_start=20,
                init_name="init-1.mp4", frontier=19, runs=runs)
            engine._hls[KEY] = entry
            calls = []
            _stub_spawn(engine, calls)
            # Before: dead proc, target segment 10 already ready on disk.
            self.assertEqual(proc.poll(), 0)
            self.assertEqual(calls, [])
            self.assertTrue(os.path.exists(os.path.join(out_dir, "seg00010.m4s")))
            self.assertEqual(len(entry.runs), 2)

            result = engine.hls_seek_demand(HASH, 0, 40.0)

            # After: no restart, no spawn, run unchanged; False for dead session.
            self.assertFalse(result)
            self.assertEqual(calls, [])
            self.assertIs(entry.proc, proc)
            self.assertEqual(entry.run_start, 20)
            self.assertEqual(entry.requested_segment, 10)
            self.assertEqual(len(entry.runs), 2)

    def test_r7_spawn_failure_on_restart_is_retryable(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            _out_dir, entry, old_proc = self._run0_entry(engine, produced=6)
            attempts = []

            def failing_spawn(*args, **kwargs):
                attempts.append(kwargs)
                raise OSError("spawn failed")

            engine._spawn_locked = failing_spawn
            # Before: live proc, no failed spawn yet, initial demand.
            self.assertIsNone(old_proc.poll())
            self.assertEqual(attempts, [])
            self.assertEqual(entry.requested_segment, -1)
            with self.assertLogs(stream_mod.log, level="WARNING") as captured:
                result = engine.hls_seek_demand(HASH, 0, 80.0)

            # After failure: no exception, entry left retryable, warning logged.
            self.assertFalse(result)
            self.assertIsNone(entry.proc)
            self.assertFalse(entry.throttled)
            self.assertEqual(len(attempts), 1)
            self.assertEqual(attempts[0]["start_segment"], 20)
            self.assertTrue(any("hls seek restart failed" in line
                                for line in captured.output))
            # Next demand retries the spawn and succeeds.
            calls = []
            _stub_spawn(engine, calls)
            self.assertTrue(engine.hls_seek_demand(HASH, 0, 80.0))
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0]["start_segment"], 20)
            self.assertIsNotNone(entry.proc)
            self.assertEqual(entry.run_start, 20)
            self.assertEqual(entry.requested_segment, 20)

    def test_r5_small_forward_seek_does_not_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            _out_dir, entry, proc = self._run0_entry(engine, produced=6)
            calls = []
            _stub_spawn(engine, calls)
            # Before: run 0 alive, no signals/spawn yet, initial demand.
            self.assertIsNone(proc.poll())
            self.assertEqual(calls, [])
            self.assertEqual(proc.events, [])
            self.assertEqual(entry.requested_segment, -1)
            self.assertEqual(len(entry.runs), 1)
            with mock.patch.object(stream_mod, "HLS_RESTART_AHEAD", 4):
                with mock.patch.object(
                        engine, "_update_throttle_locked",
                        wraps=engine._update_throttle_locked) as throttle:
                    # run_next 6, target 10 = 6 + ahead 4 -> no restart.
                    self.assertTrue(engine.hls_seek_demand(HASH, 0, 40.0))
            self.assertIs(entry.proc, proc)
            self.assertEqual(calls, [])
            self.assertEqual(proc.events, [])
            self.assertEqual(entry.requested_segment, 10)
            self.assertEqual(len(entry.runs), 1)
            throttle.assert_called_once_with(KEY, entry)

    def _spawn_argv(self, tmp, mode, start_segment=0, run_index=0):
        engine = _engine(tmp)
        engine._torrent = lambda hash_str: {"downloadDir": tmp}
        engine._file_entry = lambda torrent, index: {"name": "episode.mkv"}
        engine._path_from_entry = (
            lambda entry, torrent, hash_str, index: os.path.join(tmp, "episode.mkv"))
        hls_dir = os.path.join(tmp, "hls")
        proc = mock.Mock(pid=4242)
        proc.poll.return_value = None
        popen = mock.Mock(return_value=proc)
        # Before: no output and no process spawned for this run yet.
        self.assertFalse(os.path.exists(hls_dir))
        self.assertFalse(popen.called)
        with mock.patch.object(stream_mod, "HLS_VIDEO_MODE", mode), \
                mock.patch.object(stream_mod.subprocess, "Popen", popen):
            entry = engine._spawn_locked(
                HASH, 0, hls_dir, 0, complete=False,
                start_segment=start_segment, run_index=run_index)
        self.assertEqual(popen.call_count, 1)
        self.assertIs(entry.proc, proc)
        self.assertIsNone(entry.proc.poll())
        self.assertEqual(entry.requested_segment, -1)
        return popen.call_args[0][0], entry

    def test_r6_restart_argv_transcode_and_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Transcode run N>0: -ss 80.0 before -i (with -re, incomplete),
            # -start_number 20, run-1.m3u8 + init-1.mp4, same seg%05d.m4s.
            argv, entry = self._spawn_argv(tmp, "force", start_segment=20,
                                           run_index=1)
            i_at = argv.index("-i")
            self.assertIn("-ss", argv)
            ss_at = argv.index("-ss")
            self.assertLess(ss_at, i_at)
            self.assertEqual(argv[ss_at + 1], "80.0")
            self.assertIn("-re", argv)
            self.assertLess(argv.index("-re"), i_at)
            self.assertEqual(argv[argv.index("-start_number") + 1], "20")
            self.assertEqual(argv[argv.index("-hls_fmp4_init_filename") + 1],
                             "init-1.mp4")
            self.assertTrue(argv[-1].endswith(os.path.join("hls", "run-1.m3u8")))
            self.assertEqual(
                argv[argv.index("-hls_segment_filename") + 1],
                os.path.join(tmp, "hls", "seg%05d.m4s"))
            self.assertEqual(entry.run_start, 20)
            self.assertEqual(entry.init_name, "init-1.mp4")
            self.assertEqual(entry.runs[-1]["start"], 20)
            self.assertEqual(entry.runs[-1]["generation"], 1)

        with tempfile.TemporaryDirectory() as tmp:
            # Copy run N>0: -ss before -i, no -re, own init/playlist.
            argv, entry = self._spawn_argv(tmp, "off", start_segment=20,
                                           run_index=1)
            i_at = argv.index("-i")
            self.assertLess(argv.index("-ss"), i_at)
            self.assertEqual(argv[argv.index("-ss") + 1], "80.0")
            self.assertNotIn("-re", argv)
            self.assertEqual(argv[argv.index("-c:v") + 1], "copy")
            self.assertEqual(argv[argv.index("-start_number") + 1], "20")
            self.assertEqual(argv[argv.index("-hls_fmp4_init_filename") + 1],
                             "init-1.mp4")
            self.assertTrue(argv[-1].endswith("run-1.m3u8"))
            self.assertEqual(entry.init_name, "init-1.mp4")

        with tempfile.TemporaryDirectory() as tmp:
            # Run 0 keeps the original argv apart from -start_number 0:
            # no -ss, index.m3u8 + init.mp4.
            argv, entry = self._spawn_argv(tmp, "force", start_segment=0,
                                           run_index=0)
            self.assertNotIn("-ss", argv)
            self.assertEqual(argv[argv.index("-start_number") + 1], "0")
            self.assertEqual(argv[argv.index("-hls_fmp4_init_filename") + 1],
                             "init.mp4")
            self.assertTrue(argv[-1].endswith("index.m3u8"))
            self.assertEqual(entry.run_start, 0)
            self.assertEqual(entry.init_name, "init.mp4")
            self.assertEqual(entry.runs[0]["start"], 0)


class ComposedPlaylistTest(unittest.TestCase):
    """P1-P4: gaps, per-run maps, gap->real and reuse after entry expiry."""

    def _setup_p1(self, tmp):
        engine = _engine(tmp)
        out_dir = engine._hls_out_dir(HASH, 0)
        os.makedirs(out_dir, exist_ok=True)
        _touch(out_dir, "init.mp4")
        _touch(out_dir, "init-1.mp4")
        for index in list(range(3)) + [20, 21]:
            _touch(out_dir, "seg%05d.m4s" % index)
        index_path = os.path.join(out_dir, "index.m3u8")
        run1_path = os.path.join(out_dir, "run-1.m3u8")
        _write_playlist(index_path, start=0, init="init.mp4", segments=[0, 1, 2])
        _write_playlist(run1_path, start=20, init="init-1.mp4",
                        segments=[20, 21])
        runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                _run_meta(out_dir, 1, 20, "init-1.mp4")]
        entry = stream_mod._HlsProc(
            _FakeProc(), out_dir, run1_path, run_start=20,
            init_name="init-1.mp4", frontier=21, runs=runs)
        engine._hls[KEY] = entry
        return engine, out_dir, entry

    def test_p1_composed_playlist_gaps_and_map_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, _out_dir, _entry = self._setup_p1(tmp)
            text = engine.served_playlist(HASH, 0)
            entries, maps = _parse_playlist(text)

            self.assertTrue(text.startswith("#EXTM3U\n"))
            self.assertIn("#EXT-X-VERSION:7", text)
            self.assertIn("#EXT-X-MEDIA-SEQUENCE:0", text)
            self.assertIn("#EXT-X-PLAYLIST-TYPE:EVENT", text)
            target = [line for line in text.splitlines()
                      if line.startswith("#EXT-X-TARGETDURATION:")]
            self.assertEqual(len(target), 1)
            self.assertGreaterEqual(int(target[0].split(":", 1)[1]), 4)
            self.assertNotIn("#EXT-X-ENDLIST", text)
            self.assertEqual(text.count("#EXTINF:"), 22)
            self.assertEqual(len(entries), 22)

            for sn in range(3):
                self.assertFalse(entries[sn]["gap"], sn)
                self.assertEqual(entries[sn]["uri"], "seg%05d.m4s" % sn)
                self.assertEqual(entries[sn]["map"], "init.mp4")
            for sn in range(3, 20):
                self.assertTrue(entries[sn]["gap"], sn)
                self.assertEqual(entries[sn]["uri"], "seg%05d.m4s" % sn)
            self.assertEqual(entries[3]["uri"], "seg00003.m4s")
            self.assertEqual(entries[19]["uri"], "seg00019.m4s")
            for sn in (20, 21):
                self.assertFalse(entries[sn]["gap"], sn)
                self.assertEqual(entries[sn]["uri"], "seg%05d.m4s" % sn)
                self.assertEqual(entries[sn]["map"], "init-1.mp4")
            self.assertEqual([m["uri"] for m in maps], ["init.mp4", "init-1.mp4"])
            self.assertEqual(maps[1]["position"], 20)

    def test_p1b_missing_index_playlist_serves_composed_without_waiting(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init-1.mp4")
            _touch(out_dir, "seg00020.m4s")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20])
            runs = [_run_meta(out_dir, 1, 20, "init-1.mp4")]
            entry = stream_mod._HlsProc(
                _FakeProc(), out_dir, run1_path, run_start=20,
                init_name="init-1.mp4", frontier=19, runs=runs)
            engine._hls[KEY] = entry
            # Before: index.m3u8 absent, only run 1 playlist on disk.
            self.assertFalse(os.path.exists(os.path.join(out_dir, "index.m3u8")))
            self.assertTrue(os.path.exists(run1_path))

            started = time.monotonic()
            text = engine.served_playlist(HASH, 0, timeout=0.3)
            elapsed = time.monotonic() - started

            # After: composed playlist served immediately, without waiting.
            self.assertLess(elapsed, 0.2)
            entries, maps = _parse_playlist(text)
            self.assertEqual(len(entries), 21)
            self.assertTrue(entries[19]["gap"])
            self.assertFalse(entries[20]["gap"])
            self.assertEqual(entries[20]["uri"], "seg00020.m4s")
            self.assertEqual(entries[20]["map"], "init-1.mp4")
            self.assertEqual([m["uri"] for m in maps], ["init-1.mp4"])
            self.assertNotIn("#EXT-X-ENDLIST", text)

    def test_p2_trailing_gaps_until_target_then_real_with_new_map(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            for index in range(3):
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=[0, 1, 2])
            _write_playlist(run1_path, start=20, init="init-1.mp4", segments=[])
            runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                    _run_meta(out_dir, 1, 20, "init-1.mp4")]
            entry = stream_mod._HlsProc(
                _FakeProc(), out_dir, run1_path, run_start=20,
                init_name="init-1.mp4", frontier=19, runs=runs)
            engine._hls[KEY] = entry

            text = engine.served_playlist(HASH, 0)
            entries, maps = _parse_playlist(text)
            # Before SN20 exists: 0..2 real + 3..19 gaps, no SN20, 80 s total.
            self.assertEqual(len(entries), 20)
            self.assertEqual(text.count("#EXTINF:"), 20)
            self.assertNotIn("seg00020.m4s", text)
            self.assertAlmostEqual(sum(_duration(e) for e in entries), 80.0,
                                   places=3)
            self.assertEqual([e["uri"] for e in entries[3:]], [
                "seg%05d.m4s" % sn for sn in range(3, 20)])
            self.assertEqual([m["uri"] for m in maps], ["init.mp4"])

            # Publish run 1's init and first real segment: SN20 appears real
            # with the new map.
            _touch(out_dir, "init-1.mp4")
            _touch(out_dir, "seg00020.m4s")
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20])
            text2 = engine.served_playlist(HASH, 0)
            entries2, maps2 = _parse_playlist(text2)
            self.assertEqual(len(entries2), 21)
            self.assertAlmostEqual(sum(_duration(e) for e in entries2), 84.0,
                                   places=3)
            self.assertFalse(entries2[20]["gap"])
            self.assertEqual(entries2[20]["uri"], "seg00020.m4s")
            self.assertEqual(entries2[20]["map"], "init-1.mp4")
            self.assertEqual([m["uri"] for m in maps2], ["init.mp4", "init-1.mp4"])
            self.assertEqual(maps2[1]["position"], 20)

    def test_p3_gap_becomes_real_on_same_sn_without_moving_neighbors(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            _touch(out_dir, "init-1.mp4")
            for index in list(range(3)) + [20, 21]:
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            run2_path = os.path.join(out_dir, "run-2.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=[0, 1, 2])
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20, 21])
            # A later run covers SN10; its init/segment are not ready yet.
            _write_playlist(run2_path, start=10, init="init-2.mp4",
                            segments=[10])
            runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                    _run_meta(out_dir, 1, 20, "init-1.mp4"),
                    _run_meta(out_dir, 2, 10, "init-2.mp4")]
            entry = stream_mod._HlsProc(
                _FakeProc(), out_dir, run1_path, run_start=10,
                init_name="init-2.mp4", frontier=21, runs=runs)
            engine._hls[KEY] = entry

            before = engine.served_playlist(HASH, 0)
            entries_b, maps_b = _parse_playlist(before)
            self.assertTrue(entries_b[10]["gap"])
            self.assertEqual(entries_b[10]["uri"], "seg00010.m4s")
            self.assertEqual(entries_b[9]["uri"], "seg00009.m4s")
            self.assertEqual(entries_b[11]["uri"], "seg00011.m4s")
            self.assertNotIn("init-2.mp4", [m["uri"] for m in maps_b])

            _touch(out_dir, "init-2.mp4")
            _touch(out_dir, "seg00010.m4s")
            after = engine.served_playlist(HASH, 0)
            entries_a, maps_a = _parse_playlist(after)
            self.assertFalse(entries_a[10]["gap"])
            self.assertEqual(entries_a[10]["uri"], "seg00010.m4s")
            self.assertEqual(entries_a[10]["map"], "init-2.mp4")
            # Neighbors keep their exact gap URIs; no SN moved.
            self.assertEqual(len(entries_a), len(entries_b))
            self.assertEqual(entries_a[9]["uri"], entries_b[9]["uri"])
            self.assertEqual(entries_a[11]["uri"], entries_b[11]["uri"])
            self.assertTrue(entries_a[9]["gap"])
            self.assertTrue(entries_a[11]["gap"])
            init2_maps = [m for m in maps_a if m["uri"] == "init-2.mp4"]
            self.assertEqual(len(init2_maps), 1)
            self.assertEqual(init2_maps[0]["position"], 10)
            self.assertEqual([m["uri"] for m in maps_a],
                             ["init.mp4", "init-2.mp4", "init-1.mp4"])

    def test_p4_disk_discovery_reuses_composed_playlist_without_spawn(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            _touch(out_dir, "init-1.mp4")
            for index in list(range(3)) + list(range(20, 25)):
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=[0, 1, 2])
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20, 21, 22, 23, 24], endlist=True)
            engine._torrent = lambda hash_str: {"downloadDir": tmp}
            engine._file_entry = lambda torrent, index: {
                "name": "episode.mkv", "length": 4096, "bytesCompleted": 4096}
            engine._expected_duration = lambda hash_str, index: 100.0
            spawn = mock.Mock()
            engine._spawn_locked = spawn

            # Before: no live entry, composed timeline covers 100 s.
            self.assertNotIn(KEY, engine._hls)
            served = engine.served_playlist(HASH, 0)
            entries, maps = _parse_playlist(served)
            self.assertEqual(len(entries), 25)
            self.assertEqual(sum(1 for e in entries if e["gap"]), 17)
            self.assertEqual([m["uri"] for m in maps], ["init.mp4", "init-1.mp4"])
            self.assertIn("#EXT-X-MEDIA-SEQUENCE:0", served)

            path = engine.ensure_hls(HASH, 0)

            # After: reused in place, no new ffmpeg, nothing discarded.
            self.assertFalse(spawn.called, "a complete composed timeline must be reused")
            self.assertEqual(path, index_path)
            self.assertTrue(os.path.exists(index_path))
            self.assertTrue(os.path.exists(run1_path))
            self.assertTrue(os.path.exists(os.path.join(out_dir, "seg00000.m4s")))
            self.assertTrue(os.path.exists(os.path.join(out_dir, "seg00024.m4s")))
            self.assertNotIn(KEY, engine._hls)


class RestartThrottleTest(unittest.TestCase):
    """T1-T2: throttle counts the current run; legacy fallback stays intact."""

    def test_t1_throttle_with_restart_uses_run_offset(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            _touch(out_dir, "init.mp4")
            _touch(out_dir, "init-1.mp4")
            for index in (20, 21):
                _touch(out_dir, "seg%05d.m4s" % index)
            index_path = os.path.join(out_dir, "index.m3u8")
            run1_path = os.path.join(out_dir, "run-1.m3u8")
            _write_playlist(index_path, start=0, init="init.mp4",
                            segments=[0, 1])
            _write_playlist(run1_path, start=20, init="init-1.mp4",
                            segments=[20, 21])
            runs = [_run_meta(out_dir, 0, 0, "init.mp4"),
                    _run_meta(out_dir, 1, 20, "init-1.mp4")]
            proc = _FakeProc()
            entry = stream_mod._HlsProc(
                proc, out_dir, run1_path, run_start=20,
                init_name="init-1.mp4", frontier=19, runs=runs)
            entry.requested_segment = 20
            engine._hls[KEY] = entry
            with mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", 3), \
                    mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", 1):
                # Before: not throttled, 2 produced -> ahead = (20+2)-(20+1)=1.
                self.assertFalse(entry.throttled)
                self.assertEqual(proc.signals, [])
                engine._throttle_tick_locked()
                self.assertFalse(entry.throttled)
                self.assertEqual(proc.signals, [])

                # 6 produced -> ahead = (20+6)-(20+1)=5 >= 3 -> pause.
                for index in range(22, 26):
                    _touch(out_dir, "seg%05d.m4s" % index)
                _write_playlist(run1_path, start=20, init="init-1.mp4",
                                segments=[20, 21, 22, 23, 24, 25])
                engine._throttle_tick_locked()
                self.assertTrue(entry.throttled)
                self.assertEqual(proc.signals, [signal.SIGSTOP])

                # Asking seg 26 resumes (SIGCONT) with the request recorded.
                engine.hls_path(HASH, 0, "seg00026.m4s")
                self.assertFalse(entry.throttled)
                self.assertEqual(entry.requested_segment, 26)
                self.assertEqual(proc.signals, [signal.SIGSTOP, signal.SIGCONT])

    def test_t2_legacy_entry_without_runs_falls_back_to_ready_segments(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = _engine(tmp)
            out_dir = engine._hls_out_dir(HASH, 0)
            os.makedirs(out_dir, exist_ok=True)
            for index in range(6):
                _touch(out_dir, "seg%05d.m4s" % index)
            proc = _FakeProc()
            entry = stream_mod._HlsProc(proc, out_dir,
                                        os.path.join(out_dir, "index.m3u8"))
            entry.runs = []
            engine._hls[KEY] = entry
            with mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", 3), \
                    mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", 1):
                # Before: legacy entry, 6 ready segments, nothing signalled.
                self.assertFalse(entry.throttled)
                self.assertEqual(proc.signals, [])
                engine.hls_path(HASH, 0, "seg00000.m4s")
                # After: 6 - 1 >= 3 -> pauses exactly like before.
                self.assertTrue(entry.throttled)
                self.assertEqual(entry.requested_segment, 0)
                self.assertEqual(proc.signals, [signal.SIGSTOP])
                self.assertNotIn(signal.SIGCONT, proc.signals)


if __name__ == "__main__":
    unittest.main(verbosity=2)
