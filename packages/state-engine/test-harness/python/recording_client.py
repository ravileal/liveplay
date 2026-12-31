"""Thread-safe recording client sink for emitted server events."""

from __future__ import annotations

import copy
import threading
from typing import Any


class RecordingClient:
    """Records deep copies of emitted events and exposes barrier waits."""

    def __init__(self) -> None:
        self._cond = threading.Condition(threading.Lock())
        self._events: list[Any] = []

    def emit(self, event: Any) -> None:
        with self._cond:
            self._events.append(copy.deepcopy(event))
            self._cond.notify_all()

    def snapshot(self) -> list[Any]:
        with self._cond:
            return copy.deepcopy(self._events)

    @property
    def events(self) -> list[Any]:
        return self.snapshot()

    def __len__(self) -> int:
        with self._cond:
            return len(self._events)

    def clear(self) -> None:
        with self._cond:
            self._events.clear()

    def types(self) -> list[str]:
        with self._cond:
            return [event.get("type") for event in self._events if isinstance(event, dict)]

    def wait_for_count(self, count: int, timeout: float = 4.0) -> list[Any]:
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise ValueError("count must be a non-negative integer")
        with self._cond:
            received = self._cond.wait_for(lambda: len(self._events) >= count, timeout)
            if not received:
                raise TimeoutError(
                    f"Timed out waiting for {count} emitted event(s); "
                    f"received {len(self._events)}"
                )
            return copy.deepcopy(self._events)

    def wait_for_event(self, event_type: str, timeout: float = 4.0) -> Any:
        if not isinstance(event_type, str) or len(event_type) == 0:
            raise ValueError("event_type must be a non-empty string")
        with self._cond:
            found = self._cond.wait_for(
                lambda: any(
                    isinstance(event, dict) and event.get("type") == event_type
                    for event in self._events
                ),
                timeout,
            )
            if not found:
                raise TimeoutError(
                    f"Timed out waiting for event {event_type}; "
                    f"received {len(self._events)} event(s)"
                )
            for event in self._events:
                if isinstance(event, dict) and event.get("type") == event_type:
                    return copy.deepcopy(event)
        raise TimeoutError(f"Timed out waiting for event {event_type}")
