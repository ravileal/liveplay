"""Deterministic barrier-driven fake workers for the server bridge harness.

Every worker call blocks on a per-(op, key, index) ``WorkerGate`` so tests
release results explicitly with ``threading.Event`` barriers instead of sleeps.
``cancel_only`` workers block until their cancellation signal is set, matching
single-flight cancellation semantics.
"""

from __future__ import annotations

import copy
import threading
from dataclasses import dataclass, field
from typing import Any, Callable


def wait_event(event: threading.Event, timeout: float = 4.0, label: str = "event") -> None:
    """Block on a barrier event; raise TimeoutError instead of hanging."""

    if not event.wait(timeout):
        raise TimeoutError(f"Timed out waiting for {label}")


@dataclass
class WorkerGate:
    started: threading.Event = field(default_factory=threading.Event)
    release: threading.Event = field(default_factory=threading.Event)
    finished: threading.Event = field(default_factory=threading.Event)
    signal: threading.Event | None = None


class FakeWorkerTable:
    """Worker table for ``ServerBridge`` with deterministic gates per call."""

    def __init__(self, timeout: float = 4.0) -> None:
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or timeout <= 0:
            raise ValueError("timeout must be a positive number")
        self.timeout = float(timeout)
        self._lock = threading.RLock()
        self._ops: dict[str, dict[str, Any]] = {}
        self._gates: dict[tuple[str, str, int], WorkerGate] = {}
        self._counters: dict[tuple[str, str], int] = {}
        self._calls: list[dict[str, Any]] = []

    def register(
        self,
        op: str,
        result: Any = None,
        *,
        error: BaseException | str | None = None,
        cancel_only: bool = False,
    ) -> None:
        if not isinstance(op, str) or len(op) == 0:
            raise ValueError("worker op must be a non-empty string")
        if result is not None and error is not None:
            raise ValueError("worker cannot declare both result and error")
        if isinstance(error, str):
            error = RuntimeError(error)
        if error is not None and not isinstance(error, BaseException):
            raise TypeError("worker error must be an exception or string")
        with self._lock:
            self._ops[op] = {
                "result": result,
                "error": error,
                "cancel_only": bool(cancel_only),
            }

    def gate(self, op: str, key: str, index: int = 0) -> WorkerGate:
        if isinstance(index, bool) or not isinstance(index, int) or index < 0:
            raise ValueError("gate index must be a non-negative integer")
        with self._lock:
            return self._gates.setdefault((op, key, index), WorkerGate())

    def _make_worker(self, op: str, config: dict[str, Any]) -> Callable[[dict, threading.Event], Any]:
        def worker(effect: dict, signal: threading.Event) -> Any:
            effect_copy = copy.deepcopy(effect) if isinstance(effect, dict) else {}
            key = effect_copy.get("key")
            if not isinstance(key, str):
                key = str(key)
            with self._lock:
                index = self._counters.get((op, key), 0)
                self._counters[(op, key)] = index + 1
                gate = self._gates.setdefault((op, key, index), WorkerGate())
                gate.signal = signal
                self._calls.append(
                    {
                        "op": op,
                        "key": key,
                        "index": index,
                        "epochId": effect_copy.get("epochId"),
                        "effect": copy.deepcopy(effect_copy),
                    }
                )
            gate.started.set()
            try:
                if config["cancel_only"]:
                    if not signal.wait(self.timeout):
                        raise TimeoutError(
                            f"Fake worker {op}:{key}[{index}] was not cancelled"
                        )
                    return None
                if not gate.release.wait(self.timeout):
                    raise TimeoutError(
                        f"Fake worker {op}:{key}[{index}] was not released"
                    )
                if config["error"] is not None:
                    raise config["error"]
                result = config["result"]
                if callable(result):
                    result = result(index, copy.deepcopy(effect_copy), signal)
                return copy.deepcopy(result)
            finally:
                gate.finished.set()

        return worker

    def workers(self) -> dict[str, Callable[[dict, threading.Event], Any]]:
        with self._lock:
            ops = {op: dict(config) for op, config in self._ops.items()}
        return {op: self._make_worker(op, config) for op, config in ops.items()}

    def wait_started(self, op: str, key: str, index: int = 0) -> WorkerGate:
        gate = self.gate(op, key, index)
        wait_event(gate.started, timeout=self.timeout, label=f"{op}:{key}[{index}] started")
        return gate

    def wait_finished(self, op: str, key: str, index: int = 0) -> WorkerGate:
        gate = self.gate(op, key, index)
        wait_event(gate.finished, timeout=self.timeout, label=f"{op}:{key}[{index}] finished")
        return gate

    def release(self, op: str, key: str, index: int = 0) -> WorkerGate:
        gate = self.gate(op, key, index)
        gate.release.set()
        return gate

    def release_and_wait(self, op: str, key: str, index: int = 0) -> WorkerGate:
        gate = self.release(op, key, index)
        wait_event(gate.finished, timeout=self.timeout, label=f"{op}:{key}[{index}] finished")
        return gate

    @property
    def calls(self) -> list[dict[str, Any]]:
        with self._lock:
            return copy.deepcopy(self._calls)

    def call_count(self, op: str, key: str | None = None) -> int:
        with self._lock:
            return sum(
                1
                for call in self._calls
                if call["op"] == op and (key is None or call["key"] == key)
            )

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            calls = [
                {
                    "op": call["op"],
                    "key": call["key"],
                    "index": call["index"],
                    "epochId": call["epochId"],
                }
                for call in self._calls
            ]
            counts: dict[str, int] = {}
            for call in self._calls:
                op = call["op"]
                counts[op] = counts.get(op, 0) + 1
            gates = []
            for (op, key, index), gate in sorted(self._gates.items()):
                gates.append(
                    {
                        "op": op,
                        "key": key,
                        "index": index,
                        "started": gate.started.is_set(),
                        "released": gate.release.is_set(),
                        "finished": gate.finished.is_set(),
                        "signal_set": None
                        if gate.signal is None
                        else gate.signal.is_set(),
                    }
                )
            return {
                "calls": calls,
                "counts": {op: counts[op] for op in sorted(counts)},
                "gates": gates,
            }
