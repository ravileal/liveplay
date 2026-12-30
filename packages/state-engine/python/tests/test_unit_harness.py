from __future__ import annotations

import time

import pytest

import state_engine
from fake_clock import FakeClock


def _run_clock_scenario() -> dict:
    clock = FakeClock()
    fired: list[tuple[str, int]] = []
    clock.set_timeout(lambda: fired.append(("late", clock.now())), 100)
    clock.set_timeout(lambda: fired.append(("tie-a", clock.now())), 40)
    clock.set_timeout(lambda: fired.append(("tie-b", clock.now())), 40)
    cancelled = clock.set_timeout(lambda: fired.append(("cancelled", clock.now())), 50)
    assert clock.cancel_timeout(cancelled) is True
    assert clock.cancel_timeout(cancelled) is False

    assert clock.now() == 0
    assert clock.pending() == 3
    assert fired == []

    clock.advance(99)
    assert fired == [("tie-a", 40), ("tie-b", 40)]
    assert clock.pending() == 1
    assert clock.now() == 99

    clock.advance(1)
    assert fired == [("tie-a", 40), ("tie-b", 40), ("late", 100)]
    assert clock.pending() == 0
    assert clock.now() == 100
    return {"fired": fired, "pending": clock.pending(), "now": clock.now()}


def test_fake_clock_delivers_same_timestamps_on_two_runs() -> None:
    first = _run_clock_scenario()
    second = _run_clock_scenario()
    assert first == second
    assert first["fired"] == [("tie-a", 40), ("tie-b", 40), ("late", 100)]


def test_fake_clock_advances_virtual_time_without_real_sleep() -> None:
    clock = FakeClock(start_ms=5)
    fired: list[int] = []
    clock.set_timeout(lambda: fired.append(clock.now()), 1_000_000)
    started = time.monotonic()
    clock.advance(1_000_000)
    elapsed = time.monotonic() - started
    assert fired == [1_000_005]
    assert clock.now() == 1_000_005
    assert clock.pending() == 0
    assert elapsed < 0.25


@pytest.mark.parametrize("bad_delay", [-1, True, 1.5, "10"])
def test_fake_clock_rejects_invalid_delays(bad_delay: object) -> None:
    clock = FakeClock()
    with pytest.raises(ValueError):
        clock.set_timeout(lambda: None, bad_delay)  # type: ignore[arg-type]
    assert clock.pending() == 0


@pytest.mark.parametrize("bad_start", [-1, True, 1.5, "0"])
def test_fake_clock_rejects_invalid_start(bad_start: object) -> None:
    with pytest.raises(ValueError):
        FakeClock(start_ms=bad_start)  # type: ignore[arg-type]


def test_state_engine_package_imports() -> None:
    assert state_engine is not None
