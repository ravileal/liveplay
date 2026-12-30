"""Deterministic virtual clock for the state-engine test harness."""

from __future__ import annotations

from typing import Callable


def _check_non_negative_int(value: object, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{name} must be a non-negative integer")
    return value


class FakeClock:
    """Virtual millisecond clock: advance(ms) fires due callbacks in time, then id order."""

    def __init__(self, start_ms: int = 0) -> None:
        self._now = _check_non_negative_int(start_ms, "start_ms")
        self._sequence = 0
        self._timers: dict[int, tuple[int, Callable[[], None]]] = {}

    def now(self) -> int:
        return self._now

    def pending(self) -> int:
        return len(self._timers)

    def set_timeout(self, callback: Callable[[], None], delay_ms: int = 0) -> int:
        if not callable(callback):
            raise TypeError("callback must be callable")
        delay = _check_non_negative_int(delay_ms, "delay_ms")
        self._sequence += 1
        timer_id = self._sequence
        self._timers[timer_id] = (self._now + delay, callback)
        return timer_id

    def cancel_timeout(self, timer_id: int) -> bool:
        return self._timers.pop(timer_id, None) is not None

    def advance(self, ms: int) -> int:
        delta = _check_non_negative_int(ms, "ms")
        target = self._now + delta
        while True:
            due: tuple[int, int, Callable[[], None]] | None = None
            for timer_id, (at, callback) in self._timers.items():
                if at <= target and (due is None or (at, timer_id) < (due[0], due[1])):
                    due = (at, timer_id, callback)
            if due is None:
                break
            at, timer_id, callback = due
            del self._timers[timer_id]
            self._now = at
            callback()
        self._now = target
        return self._now
