#!/usr/bin/env python3
"""Unit tests for the HLS transcode throttle (media-stack ffmpeg item 5).

Run from the checkout:

    python3 -m pytest test/test_hls_throttle.py -q

The remuxer used to transcode a complete file at full speed to the end of the
episode: with no ``-re`` pacing, ``buffer cheio`` (produced segments far ahead
of what the client asked for) still burned CPU. The throttle freezes the
remuxer (SIGSTOP) once the produced buffer is ahead of the requested segment
by ``HLS_THROTTLE_AHEAD`` segments and resumes it (SIGCONT) when the client
asks for a segment that was not produced yet, or once the lead falls to
``HLS_THROTTLE_RESUME`` — hysteresis, so it does not flap.

Every transition is asserted before/during/after with a positive and a
negative check (the shared state-machine rule in AGENTS-DEVELOPMENT.md):
T1 running -> paused, T2 paused -> paused, T3 paused -> running on demand,
T4 paused -> running at the resume lead, T5 running -> running below the
limit, T6 paused -> dead (SIGCONT before SIGTERM), T7 non-segment request
does not resume, T8 disabled throttle never signals.
"""
import os
import signal
import subprocess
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
AHEAD = 3    # patched HLS_THROTTLE_AHEAD for these tests
RESUME = 1   # patched HLS_THROTTLE_RESUME for these tests


class _FakeProc:
    """A live process stand-in recording every signal in call order."""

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


def _engine(tmpdir, produced, proc=None):
    """StreamEngine with one registered remuxer and `produced` ready segments."""
    engine = stream_mod.StreamEngine(None, tmpdir, tmpdir, "http://127.0.0.1:8080")
    out_dir = os.path.join(tmpdir, "hls")
    os.makedirs(out_dir, exist_ok=True)
    for index in range(produced):
        with open(os.path.join(out_dir, "seg%05d.m4s" % index), "wb") as fh:
            fh.write(b"x")
    entry = stream_mod._HlsProc(proc or _FakeProc(), out_dir,
                                 os.path.join(out_dir, "index.m3u8"))
    engine._hls[KEY] = entry
    return engine, entry


class ThrottleDefaultsTest(unittest.TestCase):
    def test_defaults_match_spec(self):
        """30 segments (~120 s) ahead to pause, 10 (~40 s) to resume."""
        self.assertEqual(stream_mod.HLS_THROTTLE_AHEAD, 30)
        self.assertEqual(stream_mod.HLS_THROTTLE_RESUME, 10)
        self.assertTrue(stream_mod.HLS_THROTTLE)
        self.assertEqual(stream_mod.HLS_SEGMENT_SECONDS, 4.0)


class ThrottleTransitionTest(unittest.TestCase):
    """T1-T8, each stepping before/during/after through the real request path."""

    def setUp(self):
        self._patchers = [
            mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", AHEAD),
            mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", RESUME),
        ]
        for patcher in self._patchers:
            patcher.start()
            self.addCleanup(patcher.stop)

    def _paused(self, tmp, produced=6):
        """Drive an entry to paused: client asked seg0, buffer is AHEAD+ ahead."""
        engine, entry = _engine(tmp, produced)
        engine.hls_path(HASH, 0, "seg00000.m4s")
        self.assertTrue(entry.throttled, "setup must reach the paused state")
        self.assertEqual(entry.proc.signals, [signal.SIGSTOP])
        entry.proc.events.clear()
        return engine, entry

    def test_t1_running_to_paused_when_buffer_is_full(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = _engine(tmp, produced=6)
            # Before: running, nothing signalled, nothing requested yet.
            self.assertFalse(entry.throttled)
            self.assertEqual(entry.proc.signals, [])
            self.assertEqual(entry.requested_segment, -1)
            # During: the client asks for seg0 while 6 segments already exist.
            engine.hls_path(HASH, 0, "seg00000.m4s")
            # After: frozen exactly once; never continued.
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.requested_segment, 0)
            self.assertEqual(entry.proc.signals, [signal.SIGSTOP])
            self.assertNotIn(signal.SIGCONT, entry.proc.signals)

    def test_t2_paused_stays_paused_while_ahead_is_high(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = self._paused(tmp)
            # During: reaper ticks and a playlist reload must not re-stop it.
            engine._throttle_tick_locked()
            engine.hls_path(HASH, 0, "index.m3u8")
            engine._throttle_tick_locked()
            # After: still exactly the paused state, no second signal.
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.proc.signals, [])

    def test_t3_segment_request_resumes_on_demand(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = self._paused(tmp, produced=6)
            # During: the client asks for seg6, which was never produced.
            engine.hls_path(HASH, 0, "seg00006.m4s")
            # After: resumed exactly once, and the request is recorded.
            self.assertFalse(entry.throttled)
            self.assertEqual(entry.requested_segment, 6)
            self.assertEqual(entry.proc.signals, [signal.SIGCONT])
            self.assertNotIn(signal.SIGSTOP, entry.proc.signals)

    def test_t4_paused_resumes_when_lead_falls_to_resume(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = self._paused(tmp, produced=10)
            # During (still ahead): consuming up to seg6 leaves a lead of 3.
            engine.hls_path(HASH, 0, "seg00006.m4s")
            self.assertTrue(entry.throttled, "lead 3 > resume 1 must stay paused")
            self.assertEqual(entry.proc.signals, [])
            # During (at resume): seg8 leaves a lead of 1.
            engine.hls_path(HASH, 0, "seg00008.m4s")
            # After: resumed exactly once.
            self.assertFalse(entry.throttled)
            self.assertEqual(entry.proc.signals, [signal.SIGCONT])
            self.assertNotIn(signal.SIGSTOP, entry.proc.signals)

    def test_t5_running_stays_running_below_the_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = _engine(tmp, produced=2)
            engine.hls_path(HASH, 0, "seg00000.m4s")
            engine._throttle_tick_locked()
            self.assertFalse(entry.throttled)
            self.assertEqual(entry.proc.signals, [])

    def test_t6_killing_a_paused_remuxer_continues_it_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = self._paused(tmp)
            engine._kill_locked(entry)
            # A stopped process cannot act on SIGTERM until continued: the
            # SIGCONT must come strictly before the terminate.
            self.assertEqual(entry.proc.events[0], ("signal", signal.SIGCONT))
            self.assertIn(("terminate",), entry.proc.events)
            cont_at = entry.proc.events.index(("signal", signal.SIGCONT))
            term_at = entry.proc.events.index(("terminate",))
            self.assertLess(cont_at, term_at)
            self.assertFalse(entry.throttled)

    def test_t7_non_segment_request_neither_resumes_nor_moves_the_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = self._paused(tmp)
            engine.hls_path(HASH, 0, "init.mp4")
            engine.hls_path(HASH, 0, "index.m3u8")
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.requested_segment, 0)
            self.assertEqual(entry.proc.signals, [])

    def test_t8_disabled_throttle_never_signals(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(stream_mod, "HLS_THROTTLE", False):
                engine, entry = _engine(tmp, produced=10)
                engine.hls_path(HASH, 0, "seg00000.m4s")
                engine._throttle_tick_locked()
                self.assertFalse(entry.throttled)
                self.assertEqual(entry.proc.signals, [])

    # D1-D4: seek demand beyond the produced prefix (spec 47).
    def test_d1_seek_beyond_produced_resumes_paused_remuxer(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = _engine(tmp, produced=6)
            engine.hls_path(HASH, 0, "seg00000.m4s")
            # Before: paused by one SIGSTOP, marker on seg0, target absent.
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.requested_segment, 0)
            self.assertEqual(entry.proc.signals, [signal.SIGSTOP])
            self.assertFalse(os.path.exists(
                os.path.join(entry.out_dir, "seg00007.m4s")))
            before_access = time.monotonic() - 50.0
            entry.last_access = before_access
            # During: seek to 30 s with 6 produced -> target seg7 (not produced).
            self.assertTrue(engine.hls_seek_demand(HASH, 0, 30.0))
            # After: single owner resumed it exactly once, marker exact,
            # session touched, no new SIGSTOP.
            self.assertEqual(entry.requested_segment, 7)
            self.assertFalse(entry.throttled)
            self.assertEqual(entry.proc.signals, [signal.SIGSTOP, signal.SIGCONT])
            self.assertEqual(entry.proc.signals.count(signal.SIGCONT), 1)
            self.assertNotIn(signal.SIGSTOP, entry.proc.signals[1:])
            self.assertGreater(entry.last_access, before_access)

    def test_d2_seek_behind_produced_stays_paused_with_exact_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine, entry = self._paused(tmp, produced=10)
            # Before: paused, earlier demand was seg5 (ahead 4 > resume 1).
            engine.hls_path(HASH, 0, "seg00005.m4s")
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.requested_segment, 5)
            entry.proc.events.clear()
            # During: seek to 4 s -> target seg1, ahead = 10 - 2 = 8 > resume.
            self.assertTrue(engine.hls_seek_demand(HASH, 0, 4.0))
            # After: stays paused, zero signals, exact marker (not max(5, 1)).
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.requested_segment, 1)
            self.assertEqual(entry.proc.signals, [])
            self.assertNotIn(signal.SIGCONT, entry.proc.signals)

    def test_d3_disabled_throttle_records_demand_without_signals(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(stream_mod, "HLS_THROTTLE", False):
                engine, entry = _engine(tmp, produced=10)
                engine.hls_path(HASH, 0, "seg00000.m4s")
                # Before: disabled, never paused, no signals.
                self.assertFalse(entry.throttled)
                self.assertEqual(entry.proc.signals, [])
                # During: seek to 40 s -> target seg10, then a reaper tick.
                self.assertTrue(engine.hls_seek_demand(HASH, 0, 40.0))
                engine._throttle_tick_locked()
                # After: marker updated, still running, zero signals.
                self.assertEqual(entry.requested_segment, 10)
                self.assertFalse(entry.throttled)
                self.assertEqual(entry.proc.signals, [])
                self.assertNotIn(signal.SIGSTOP, entry.proc.signals)

    def test_d4_missing_session_and_invalid_seconds(self):
        with tempfile.TemporaryDirectory() as tmp:
            engine = stream_mod.StreamEngine(None, tmp, tmp, "http://127.0.0.1:8080")
            # Before: no session registered for the key.
            self.assertNotIn(KEY, engine._hls)
            # During: demand on an absent session is a silent no-op.
            self.assertFalse(engine.hls_seek_demand(HASH, 0, 30.0))
            # After: no entry created, nothing signalled.
            self.assertNotIn(KEY, engine._hls)
            self.assertEqual(engine._hls, {})
            # Invalid seconds raise ValueError and touch nothing.
            for bad in (-1, -0.5, float("nan"), float("inf"), float("-inf"), True, "30", "x", None):
                with self.assertRaises(ValueError, msg=repr(bad)):
                    engine.hls_seek_demand(HASH, 0, bad)
            self.assertNotIn(KEY, engine._hls)
            # A live paused entry is untouched by an invalid demand too.
            engine2, entry = _engine(tmp, produced=6)
            engine2.hls_path(HASH, 0, "seg00000.m4s")
            entry.proc.events.clear()
            for bad in (-1, float("nan"), True, "30", "x"):
                with self.assertRaises(ValueError):
                    engine2.hls_seek_demand(HASH, 0, bad)
            self.assertTrue(entry.throttled)
            self.assertEqual(entry.requested_segment, 0)
            self.assertEqual(entry.proc.signals, [])


def _proc_cpu_and_state(pid):
    """(state, utime+stime in ticks) for a Linux process, from /proc."""
    with open("/proc/%d/stat" % pid, "r", encoding="utf-8") as fh:
        raw = fh.read()
    fields = raw[raw.rindex(")") + 2:].split()
    # fields[0] is state (field 3 overall); utime/stime are fields 14/15.
    return fields[0], int(fields[11]) + int(fields[12])


@unittest.skipUnless(os.path.exists("/proc/self/status") and hasattr(signal, "SIGSTOP"),
                     "needs Linux /proc and SIGSTOP")
class ThrottleRealProcessTest(unittest.TestCase):
    """The measured proof: a real CPU-burning process, frozen then resumed."""

    def test_paused_process_burns_no_cpu_and_resumes_on_segment_request(self):
        proc = subprocess.Popen(
            [sys.executable, "-c", "while True:\n    pass\n"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            with tempfile.TemporaryDirectory() as tmp:
                engine, entry = _engine(tmp, produced=6, proc=proc)
                with mock.patch.object(stream_mod, "HLS_THROTTLE_AHEAD", AHEAD), \
                        mock.patch.object(stream_mod, "HLS_THROTTLE_RESUME", RESUME):
                    engine.hls_path(HASH, 0, "seg00000.m4s")
                    self.assertTrue(entry.throttled)
                    # Buffer full: state T and CPU time frozen over a window
                    # in which the running loop would have burned ~all of it.
                    state, cpu_before = _proc_cpu_and_state(proc.pid)
                    time.sleep(0.35)
                    state_after, cpu_after = _proc_cpu_and_state(proc.pid)
                    self.assertEqual(state, "T")
                    self.assertEqual(state_after, "T")
                    self.assertLessEqual(cpu_after - cpu_before, 1,
                                         "paused process advanced %d CPU ticks" % (cpu_after - cpu_before))
                    # A new segment is requested: the encode resumes.
                    engine.hls_path(HASH, 0, "seg00006.m4s")
                    self.assertFalse(entry.throttled)
                    deadline = time.monotonic() + 3.0
                    cpu_resumed = cpu_after
                    while time.monotonic() < deadline:
                        time.sleep(0.05)
                        state_now, cpu_resumed = _proc_cpu_and_state(proc.pid)
                        if state_now != "T" and cpu_resumed > cpu_after:
                            break
                    self.assertNotEqual(state_now, "T")
                    self.assertGreater(cpu_resumed, cpu_after,
                                       "resumed process burned no CPU in 3 s")
        finally:
            try:
                proc.send_signal(signal.SIGCONT)
            except OSError:
                pass
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
