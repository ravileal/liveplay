"""Single-flight keyed work sharing with waiter-level cancellation.

Each key has at most one running worker. Simultaneous waiters share its result
or error; cancelling a waiter only removes that waiter, and cancelling the last
waiter signals the worker and suppresses any late result.
"""

from __future__ import annotations

import threading
from typing import Any, Callable


class SingleFlightCancelled(Exception):
    def __init__(self, key: Any, waiter: Any = None) -> None:
        self.key = key
        self.waiter = waiter
        super().__init__(f"Single-flight request cancelled for key {key!r}")


class SingleFlightClosed(RuntimeError):
    pass


class Ticket:
    """Handle for one waiter registered on a single-flight key."""

    def __init__(
        self,
        flight: "SingleFlight",
        ticket_id: int,
        entry: "_Entry",
        waiter: Any,
    ) -> None:
        self._flight = flight
        self._entry = entry
        self.id = ticket_id
        self.key = entry.key
        self.waiter = waiter
        self.result: Any = None
        self.error: BaseException | None = None
        self.cancelled = False
        self._done = False
        self._done_event = threading.Event()
        self._callbacks: list[Callable[["Ticket"], None]] = []

    @property
    def done(self) -> bool:
        return self._done_event.is_set()

    def cancel(self) -> bool:
        return self._flight.cancel(self)

    def add_done_callback(self, callback: Callable[["Ticket"], None]) -> None:
        if not callable(callback):
            raise TypeError("Done callback must be callable")
        invoke_now = False
        with self._flight._lock:
            if self._done:
                invoke_now = True
            else:
                self._callbacks.append(callback)
        if invoke_now:
            callback(self)

    def wait(self, timeout: float | None = None) -> Any:
        if not self._done_event.wait(timeout):
            raise TimeoutError(f"Single-flight ticket timed out for key {self.key!r}")
        if self.cancelled:
            raise SingleFlightCancelled(self.key, self.waiter)
        if self.error is not None:
            raise self.error
        return self.result

    def __repr__(self) -> str:
        return (
            f"Ticket(id={self.id}, key={self.key!r}, waiter={self.waiter!r}, "
            f"done={self._done_event.is_set()}, cancelled={self.cancelled})"
        )


class _Entry:
    def __init__(self, key: Any, factory: Callable[[threading.Event], Any]) -> None:
        self.key = key
        self.factory = factory
        self.signal = threading.Event()
        self.waiters: dict[int, Ticket] = {}
        self.cancelled_waiters = 0
        self.cancelled = False
        self.done = False
        self.result: Any = None
        self.error: BaseException | None = None
        self.thread: threading.Thread | None = None


class SingleFlight:
    """Thread-safe single-flight map keyed by an arbitrary hashable key."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._entries: dict[Any, _Entry] = {}
        self._draining: set[_Entry] = set()
        self._active_work = 0
        self._next_ticket_id = 0
        self._closed = False

    @staticmethod
    def _validate_key(key: Any) -> None:
        if key is None:
            raise ValueError("Single-flight key is required")
        if isinstance(key, str) and len(key) == 0:
            raise ValueError("Single-flight key must be a non-empty string")
        try:
            hash(key)
        except TypeError as exc:
            raise TypeError("Single-flight key must be hashable") from exc

    def submit(
        self,
        key: Any,
        waiter: Any,
        factory: Callable[[threading.Event], Any],
    ) -> Ticket:
        self._validate_key(key)
        if not callable(factory):
            raise TypeError("Single-flight factory must be callable")

        with self._lock:
            if self._closed:
                raise SingleFlightClosed("SingleFlight is closed")
            entry = self._entries.get(key)
            if entry is None:
                entry = _Entry(key, factory)
                self._next_ticket_id += 1
                ticket = Ticket(self, self._next_ticket_id, entry, waiter)
                entry.waiters[ticket.id] = ticket
                self._entries[key] = entry
                self._active_work += 1
                thread = threading.Thread(
                    target=self._run_entry,
                    args=(entry,),
                    name=f"single-flight-{self._next_ticket_id}",
                    daemon=True,
                )
                entry.thread = thread
                try:
                    thread.start()
                except BaseException:
                    entry.waiters.clear()
                    self._entries.pop(key, None)
                    self._active_work -= 1
                    ticket._done = True
                    ticket._done_event.set()
                    raise
                return ticket

            self._next_ticket_id += 1
            ticket = Ticket(self, self._next_ticket_id, entry, waiter)
            entry.waiters[ticket.id] = ticket
            return ticket

    def cancel(self, ticket: Ticket) -> bool:
        if not isinstance(ticket, Ticket):
            raise TypeError("cancel requires a Ticket")
        if ticket._flight is not self:
            return False
        callbacks: list[Callable[[Ticket], None]] = []
        with self._lock:
            if ticket._done:
                return False
            entry = ticket._entry
            if entry.key not in self._entries or self._entries.get(entry.key) is not entry:
                # A draining entry cannot accept new waiter cancellations.
                if ticket.id not in entry.waiters:
                    return False
            entry.waiters.pop(ticket.id, None)
            ticket.cancelled = True
            ticket._done = True
            ticket._done_event.set()
            callbacks = ticket._callbacks
            ticket._callbacks = []
            entry.cancelled_waiters += 1
            if not entry.waiters and not entry.done:
                entry.cancelled = True
                if self._entries.get(entry.key) is entry:
                    del self._entries[entry.key]
                self._draining.add(entry)
                entry.signal.set()
            self._cond.notify_all()
        for callback in callbacks:
            try:
                callback(ticket)
            except Exception:
                pass
        return True

    def _run_entry(self, entry: _Entry) -> None:
        result: Any = None
        error: BaseException | None = None
        try:
            result = entry.factory(entry.signal)
        except BaseException as exc:  # noqa: BLE001 - shared with waiters
            error = exc

        callbacks: list[tuple[Callable[[Ticket], None], Ticket]] = []
        with self._lock:
            self._active_work -= 1
            self._draining.discard(entry)
            if self._entries.get(entry.key) is entry:
                del self._entries[entry.key]
            entry.done = True
            if not entry.cancelled and not self._closed:
                entry.result = result
                entry.error = error
                for ticket in entry.waiters.values():
                    ticket.result = result
                    ticket.error = error
                    ticket._done = True
                    ticket._done_event.set()
                    for callback in ticket._callbacks:
                        callbacks.append((callback, ticket))
                    ticket._callbacks = []
                entry.waiters.clear()
            self._cond.notify_all()

        for callback, ticket in callbacks:
            try:
                callback(ticket)
            except Exception:
                pass

    def stats(self) -> dict[str, int]:
        """Return live counts; ``cancelled`` counts cancelled waiters of unfinished work."""
        with self._lock:
            waiters = sum(len(entry.waiters) for entry in self._entries.values())
            cancelled = sum(
                entry.cancelled_waiters for entry in self._entries.values()
            ) + sum(entry.cancelled_waiters for entry in self._draining)
            return {
                "active_keys": len(self._entries),
                "active_work": self._active_work,
                "waiters": waiters,
                "cancelled": cancelled,
            }

    def close(self, timeout: float = 1.0) -> None:
        callbacks: list[tuple[Callable[[Ticket], None], Ticket]] = []
        with self._lock:
            if self._closed:
                return
            self._closed = True
            entries = list(self._entries.values())
            threads = [
                entry.thread
                for entry in entries + list(self._draining)
                if entry.thread is not None
            ]
            for entry in entries:
                if self._entries.get(entry.key) is entry:
                    del self._entries[entry.key]
                for ticket in list(entry.waiters.values()):
                    entry.waiters.pop(ticket.id, None)
                    ticket.cancelled = True
                    ticket._done = True
                    ticket._done_event.set()
                    entry.cancelled_waiters += 1
                    for callback in ticket._callbacks:
                        callbacks.append((callback, ticket))
                    ticket._callbacks = []
                if not entry.done:
                    entry.cancelled = True
                    self._draining.add(entry)
                entry.signal.set()
            self._cond.notify_all()

        for callback, ticket in callbacks:
            try:
                callback(ticket)
            except Exception:
                pass
        current = threading.current_thread()
        for thread in threads:
            if thread is not current:
                thread.join(timeout)


def create_single_flight() -> SingleFlight:
    return SingleFlight()
