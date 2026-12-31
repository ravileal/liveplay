from __future__ import annotations

import threading

import pytest

from state_engine.single_flight import (
    SingleFlight,
    SingleFlightCancelled,
    SingleFlightClosed,
)

ZERO = {"active_keys": 0, "active_work": 0, "waiters": 0, "cancelled": 0}


def wait_event(event: threading.Event, timeout: float = 2.0) -> None:
    assert event.wait(timeout) is True, "timed out waiting for deterministic event"


def test_five_waiters_same_key_share_one_worker_and_different_key_runs_parallel() -> None:
    flight = SingleFlight()
    release = threading.Event()
    started_a = threading.Event()
    started_b = threading.Event()
    calls: list[str] = []
    calls_lock = threading.Lock()

    def factory(name: str, started: threading.Event):
        def run(signal: threading.Event) -> dict:
            with calls_lock:
                calls.append(name)
            started.set()
            assert release.wait(2.0) is True
            return {"name": name}

        return run

    # BEFORE: no active key, work or waiter.
    assert flight.stats() == ZERO

    tickets_a = [
        flight.submit("segA", f"w{index}", factory("A", started_a))
        for index in range(5)
    ]
    wait_event(started_a)
    ticket_b = flight.submit("segB", "b0", factory("B", started_b))
    wait_event(started_b)

    # DURING: two active keys, two workers, six waiters; A ran exactly once.
    assert flight.stats() == {
        "active_keys": 2,
        "active_work": 2,
        "waiters": 6,
        "cancelled": 0,
    }
    assert calls.count("A") == 1
    assert calls.count("B") == 1

    release.set()
    results_a = [ticket.wait(2.0) for ticket in tickets_a]
    result_b = ticket_b.wait(2.0)

    # AFTER: all waiters share identical results and stats return to zero.
    assert results_a == [{"name": "A"}] * 5
    assert result_b == {"name": "B"}
    assert calls.count("A") == 1
    assert calls.count("B") == 1
    assert flight.stats() == ZERO


def test_cancel_one_waiter_keeps_work_alive_for_the_remaining_waiters() -> None:
    flight = SingleFlight()
    release = threading.Event()
    started = threading.Event()
    calls: list[str] = []
    signals: list[threading.Event] = []

    def factory(signal: threading.Event) -> str:
        calls.append("run")
        signals.append(signal)
        started.set()
        assert release.wait(2.0) is True
        return "shared"

    tickets = [flight.submit("seg1", f"w{index}", factory) for index in range(5)]
    wait_event(started)
    assert len(calls) == 1

    # Cancel one waiter: the worker signal stays clear while four remain.
    assert flight.cancel(tickets[0]) is True
    assert flight.cancel(tickets[0]) is False
    assert signals[0].is_set() is False
    assert flight.stats() == {
        "active_keys": 1,
        "active_work": 1,
        "waiters": 4,
        "cancelled": 1,
    }
    with pytest.raises(SingleFlightCancelled):
        tickets[0].wait(1.0)

    # The remaining four still receive the shared result.
    release.set()
    assert [ticket.wait(2.0) for ticket in tickets[1:]] == ["shared"] * 4
    assert len(calls) == 1
    assert signals[0].is_set() is False
    assert flight.stats() == ZERO


def test_last_cancel_signals_worker_suppresses_late_result_and_new_request_is_fresh() -> None:
    flight = SingleFlight()
    started_old = threading.Event()
    draining_old = threading.Event()
    finish_old = threading.Event()
    started_new = threading.Event()
    calls: list[str] = []
    old_signal: list[threading.Event] = []

    def old_factory(signal: threading.Event) -> str:
        calls.append("old")
        old_signal.append(signal)
        started_old.set()
        assert signal.wait(2.0) is True
        draining_old.set()
        assert finish_old.wait(2.0) is True
        return "late-old"

    def new_factory(_signal: threading.Event) -> str:
        calls.append("new")
        started_new.set()
        return "fresh"

    old_ticket = flight.submit("seg1", "old", old_factory)
    wait_event(started_old)
    assert flight.cancel(old_ticket) is True
    wait_event(draining_old)
    assert old_signal[0].is_set() is True
    # Last waiter is gone: no active key/waiter, worker draining as cancelled.
    assert flight.stats() == {
        "active_keys": 0,
        "active_work": 1,
        "waiters": 0,
        "cancelled": 1,
    }
    with pytest.raises(SingleFlightCancelled):
        old_ticket.wait(1.0)

    # A new request for the same key starts a fresh worker while old drains.
    new_ticket = flight.submit("seg1", "new", new_factory)
    wait_event(started_new)
    assert new_ticket.wait(2.0) == "fresh"
    assert calls == ["old", "new"]

    # Old worker finishes late; its result is never delivered and close joins it.
    finish_old.set()
    flight.close()
    assert calls == ["old", "new"]
    assert flight.stats() == ZERO


def test_worker_error_is_shared_by_all_waiters_cleans_entry_and_retry_runs_new() -> None:
    flight = SingleFlight()
    release = threading.Event()
    started = threading.Event()
    calls: list[str] = []
    failure = RuntimeError("worker exploded")

    def bad_factory(_signal: threading.Event) -> str:
        calls.append("bad")
        started.set()
        assert release.wait(2.0) is True
        raise failure

    first = flight.submit("seg1", "w1", bad_factory)
    second = flight.submit("seg1", "w2", bad_factory)
    wait_event(started)
    assert calls == ["bad"]
    release.set()

    for ticket in (first, second):
        with pytest.raises(RuntimeError, match="worker exploded") as excinfo:
            ticket.wait(2.0)
        assert excinfo.value is failure

    assert calls == ["bad"]
    assert flight.stats() == ZERO

    # Entry was cleaned: a new request executes a new worker and succeeds.
    retry = flight.submit("seg1", "w3", lambda _signal: "recovered")
    assert retry.wait(2.0) == "recovered"
    assert calls == ["bad"]
    assert flight.stats() == ZERO


def test_ticket_wait_timeout_does_not_deadlock_or_cancel_the_waiter() -> None:
    flight = SingleFlight()
    started = threading.Event()
    release = threading.Event()

    def factory(_signal: threading.Event) -> str:
        started.set()
        assert release.wait(2.0) is True
        return "ok"

    ticket = flight.submit("seg1", "w", factory)
    wait_event(started)
    with pytest.raises(TimeoutError):
        ticket.wait(0.02)
    # Timeout does not hang and does not consume/cancel the waiter.
    assert flight.stats()["waiters"] == 1
    release.set()
    assert ticket.wait(2.0) == "ok"
    assert flight.stats() == ZERO


def test_close_atomically_cancels_before_worker_can_commit_result() -> None:
    flight = SingleFlight()
    started = threading.Event()
    allow_result = threading.Event()
    cancel_entered = threading.Event()
    allow_cancel = threading.Event()

    def factory(_signal: threading.Event) -> str:
        started.set()
        assert allow_result.wait(2.0) is True
        return "late-result"

    ticket = flight.submit("seg1", "w", factory)
    wait_event(started)
    original_cancel = flight.cancel

    def delayed_cancel(target):
        cancel_entered.set()
        assert allow_cancel.wait(2.0) is True
        return original_cancel(target)

    flight.cancel = delayed_cancel  # type: ignore[method-assign]
    closer = threading.Thread(target=lambda: flight.close(timeout=0.2))
    closer.start()

    if cancel_entered.wait(0.1):
        # The unlocked check-then-cancel path lets the worker commit first.
        allow_result.set()
        assert ticket.wait(2.0) == "late-result"
        allow_cancel.set()
    else:
        # Atomic close already cancelled the ticket under the lock.
        allow_result.set()

    closer.join(2.0)
    assert closer.is_alive() is False
    assert ticket.cancelled is True
    assert ticket.result is None
    assert ticket.error is None
    with pytest.raises(SingleFlightCancelled):
        ticket.wait(1.0)
    assert flight.stats() == ZERO
    flight.close()


def test_close_cancels_every_key_joins_workers_and_rejects_new_submit() -> None:
    flight = SingleFlight()
    started_a = threading.Event()
    started_b = threading.Event()
    signals: dict[str, threading.Event] = {}

    def factory(name: str, started: threading.Event):
        def run(signal: threading.Event) -> str:
            signals[name] = signal
            started.set()
            assert signal.wait(2.0) is True
            return f"{name}-late"

        return run

    ticket_a = flight.submit("a", "wa", factory("a", started_a))
    ticket_b = flight.submit("b", "wb", factory("b", started_b))
    wait_event(started_a)
    wait_event(started_b)
    assert flight.stats() == {
        "active_keys": 2,
        "active_work": 2,
        "waiters": 2,
        "cancelled": 0,
    }

    flight.close()

    assert signals["a"].is_set() is True
    assert signals["b"].is_set() is True
    assert flight.stats() == ZERO
    for ticket in (ticket_a, ticket_b):
        with pytest.raises(SingleFlightCancelled):
            ticket.wait(1.0)
    with pytest.raises(SingleFlightClosed):
        flight.submit("a", "new", lambda _signal: "never")
    flight.close()


def test_submit_and_cancel_validate_arguments_explicitly() -> None:
    flight = SingleFlight()
    with pytest.raises(ValueError):
        flight.submit("", "w", lambda _signal: None)
    with pytest.raises((TypeError, ValueError)):
        flight.submit(None, "w", lambda _signal: None)
    with pytest.raises(TypeError):
        flight.submit("k", "w", None)  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        flight.cancel("not-a-ticket")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        flight.cancel(None)  # type: ignore[arg-type]
    assert flight.stats() == ZERO
