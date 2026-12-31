#!/usr/bin/env python3
"""Deterministic stdio harness driving the real Python ServerBridge.

Reads JSON-line commands (``submit``, ``cancel``, ``advance``, ``close``,
``snapshot``) and replies with JSON lines. Protocol envelopes travel as
canonical JSON strings produced/parsed by ``state_engine.protocol``. Workers
are barrier-driven and only become due on the shared virtual clock, so tests
never sleep. EOF closes the bridge cleanly and exits with status 0.
"""

from __future__ import annotations

import copy
import json
import sys
import threading
from pathlib import Path
from typing import Any

MODULE_ROOT = Path(__file__).resolve().parents[2]
for _entry in (
    str(MODULE_ROOT / "python"),
    str(Path(__file__).resolve().parent),
):
    if _entry not in sys.path:
        sys.path.insert(0, _entry)

from fake_clock import FakeClock  # noqa: E402
from journey_harness import create_server_snapshot  # noqa: E402
from recording_client import RecordingClient  # noqa: E402
from state_engine.definition import load_definition  # noqa: E402
from state_engine.protocol import (  # noqa: E402
    ProtocolError,
    parse_cancel,
    parse_request,
    serialize_response,
)
from state_engine.server_bridge import ServerBridge  # noqa: E402
from state_engine.single_flight import SingleFlight  # noqa: E402

DELAYS_MS = {
    "check-segment": 100,
    "produce-segment": 100,
    "serve-segment": 100,
    "pause-worker": 100,
    "resume-worker": 100,
}
FORWARDED_OPS = frozenset({"load-source", "send-seek-demand", "stop-session"})
CHECK_READY_KEYS = frozenset({"manifest", "session"})
WAIT_TIMEOUT = 4.0


class LineWriter:
    def __init__(self) -> None:
        self._lock = threading.Lock()

    def write(self, payload: dict) -> None:
        text = json.dumps(
            payload,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        )
        with self._lock:
            sys.stdout.write(text + "\n")
            sys.stdout.flush()


class Gate:
    __slots__ = ("op", "key", "index", "due", "started", "released", "finished", "signal")

    def __init__(self, op: str, key: str, index: int, due: int) -> None:
        self.op = op
        self.key = key
        self.index = index
        self.due = due
        self.started = False
        self.released = False
        self.finished = False
        self.signal: threading.Event | None = None


class TimedWorkerTable:
    """Deterministic fake worker table whose gates become due on ``FakeClock``."""

    def __init__(self, clock: FakeClock) -> None:
        self.clock = clock
        self.bridge: ObservedServerBridge | None = None
        self._cond = threading.Condition()
        self._ops: dict[str, dict[str, Any]] = {}
        self._gates: dict[tuple[str, str, int], Gate] = {}
        self._counters: dict[tuple[str, str], int] = {}
        self._calls: list[dict[str, Any]] = []
        self._worker_returns = 0
        self._callback_dones = 0
        self._wake = threading.Event()

    def attach_bridge(self, bridge: "ObservedServerBridge") -> None:
        self.bridge = bridge

    def register(
        self,
        op: str,
        result: Any = None,
        *,
        error: BaseException | str | None = None,
    ) -> None:
        if isinstance(error, str):
            error = RuntimeError(error)
        with self._cond:
            self._ops[op] = {"result": result, "error": error}

    def notify(self) -> None:
        self._wake.set()
        with self._cond:
            self._cond.notify_all()

    def callback_done(self) -> None:
        with self._cond:
            self._callback_dones += 1
        self.notify()

    def _make_worker(self, op: str, config: dict[str, Any]):
        delay = DELAYS_MS.get(op, 100)

        def worker(effect: dict, signal: threading.Event) -> Any:
            effect_copy = copy.deepcopy(effect) if isinstance(effect, dict) else {}
            key = effect_copy.get("key")
            if not isinstance(key, str):
                key = str(key)
            with self._cond:
                index = self._counters.get((op, key), 0)
                self._counters[(op, key)] = index + 1
                gate = self._gates.get((op, key, index))
                if gate is None:
                    gate = Gate(op, key, index, self.clock.now() + delay)
                    self._gates[(op, key, index)] = gate
                gate.signal = signal
                gate.started = True
                self._calls.append(
                    {
                        "op": op,
                        "key": key,
                        "index": index,
                        "epochId": effect_copy.get("epochId"),
                        "effect": copy.deepcopy(effect_copy),
                    }
                )
                self._cond.notify_all()
                self._wake.set()
            try:
                with self._cond:
                    while not gate.released and not signal.is_set():
                        if not self._cond.wait(WAIT_TIMEOUT):
                            raise TimeoutError(
                                f"Worker {op}:{key}[{index}] was neither released nor cancelled"
                            )
                    if signal.is_set():
                        return None
                if config["error"] is not None:
                    raise config["error"]
                result = config["result"]
                if callable(result):
                    result = result(index, copy.deepcopy(effect_copy), signal)
                return copy.deepcopy(result)
            finally:
                with self._cond:
                    gate.finished = True
                    self._worker_returns += 1
                self.notify()

        return worker

    def workers(self) -> dict[str, Any]:
        with self._cond:
            ops = {op: dict(config) for op, config in self._ops.items()}
        return {op: self._make_worker(op, config) for op, config in ops.items()}

    @property
    def calls(self) -> list[dict[str, Any]]:
        with self._cond:
            return copy.deepcopy(self._calls)

    def snapshot(self) -> dict[str, Any]:
        with self._cond:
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
                        "started": gate.started,
                        "released": gate.released,
                        "finished": gate.finished,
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

    def settle(self) -> None:
        while True:
            with self._cond:
                started_unfinished = sum(
                    1
                    for gate in self._gates.values()
                    if gate.started and not gate.finished
                )
                busy_released = any(
                    gate.started
                    and not gate.finished
                    and (
                        gate.released
                        or (gate.signal is not None and gate.signal.is_set())
                    )
                    for gate in self._gates.values()
                )
                returns_eq = self._worker_returns == self._callback_dones
            if self.bridge is None:
                raise RuntimeError("Worker table has no bridge attached")
            stats = self.bridge.stats()
            with self._cond:
                started_unfinished_after = sum(
                    1
                    for gate in self._gates.values()
                    if gate.started and not gate.finished
                )
                busy_released_after = any(
                    gate.started
                    and not gate.finished
                    and (
                        gate.released
                        or (gate.signal is not None and gate.signal.is_set())
                    )
                    for gate in self._gates.values()
                )
                returns_eq_after = self._worker_returns == self._callback_dones
            if (
                returns_eq_after
                and not busy_released
                and not busy_released_after
                and stats["active_work"] == started_unfinished
                and stats["active_work"] == started_unfinished_after
            ):
                return
            if not self._wake.wait(WAIT_TIMEOUT):
                raise TimeoutError(
                    "Timed out settling deterministic workers: "
                    f"returns={self._worker_returns} callbacks={self._callback_dones} "
                    f"busy_released={busy_released_after} stats={stats} "
                    f"started_unfinished={started_unfinished_after}"
                )
            self._wake.clear()

    def advance(self, ms: int) -> int:
        if isinstance(ms, bool) or not isinstance(ms, int) or ms < 0:
            raise ValueError("advance.ms must be a non-negative integer")
        with self._cond:
            target = self.clock.now() + ms
        while True:
            with self._cond:
                candidates = [
                    gate
                    for gate in self._gates.values()
                    if gate.started
                    and not gate.released
                    and gate.signal is not None
                    and not gate.signal.is_set()
                    and gate.due <= target
                ]
                if not candidates:
                    if self.clock.now() < target:
                        self.clock.advance(target - self.clock.now())
                        self._cond.notify_all()
                        self._wake.set()
                    break
                next_due = min(gate.due for gate in candidates)
                if next_due > self.clock.now():
                    self.clock.advance(next_due - self.clock.now())
                now = self.clock.now()
                for gate in self._gates.values():
                    if (
                        gate.started
                        and not gate.released
                        and gate.signal is not None
                        and not gate.signal.is_set()
                        and gate.due <= now
                    ):
                        gate.released = True
                self._cond.notify_all()
                self._wake.set()
            self.settle()
        self.settle()
        with self._cond:
            return self.clock.now()


class ObservedSingleFlight(SingleFlight):
    def __init__(self, on_change) -> None:
        super().__init__()
        self._on_change = on_change

    def _change(self) -> None:
        self._on_change()

    def submit(self, key, waiter, factory):
        try:
            return super().submit(key, waiter, factory)
        finally:
            self._change()

    def cancel(self, ticket):
        try:
            return super().cancel(ticket)
        finally:
            self._change()

    def _run_entry(self, entry):
        try:
            super()._run_entry(entry)
        finally:
            self._change()

    def close(self, timeout: float = 1.0) -> None:
        self._change()
        try:
            super().close(timeout)
        finally:
            self._change()


class ObservedServerBridge(ServerBridge):
    def __init__(self, *args, on_callback_done=None, **kwargs) -> None:
        if not callable(on_callback_done):
            raise TypeError("on_callback_done must be callable")
        self._on_callback_done = on_callback_done
        super().__init__(*args, **kwargs)

    def _on_ticket_done(self, record, ticket) -> None:
        try:
            return super()._on_ticket_done(record, ticket)
        finally:
            self._on_callback_done()


class ServerStdioHarness:
    def __init__(self, definition: Any, writer: LineWriter) -> None:
        self.writer = writer
        self.clock = FakeClock(0)
        self.client = RecordingClient()
        self.protocol_requests: list[dict[str, Any]] = []
        self.protocol_cancels: list[dict[str, Any]] = []
        self.protocol_responses: list[dict[str, Any]] = []
        self.active: dict[str, dict[str, Any]] = {}
        self.keys: set[str] = set()
        self.closed = False
        self._lock = threading.RLock()

        self.table = TimedWorkerTable(self.clock)
        self._register_workers()
        self.bridge = ObservedServerBridge(
            definition,
            self.table.workers(),
            self._emit,
            clock=self.clock,
            chart_id="serverDelivery",
            on_callback_done=self._on_callback_done,
        )
        self.table.attach_bridge(self.bridge)
        self.bridge._single_flight = ObservedSingleFlight(self.table.notify)

    def _register_workers(self) -> None:
        def check_result(_index: int, effect: dict, _signal) -> dict:
            key = effect.get("key")
            if key in CHECK_READY_KEYS:
                return {"type": "CHECK_READY", "payload": {}}
            return {"type": "CHECK_MISSING", "payload": {}}

        def produced_result(_index: int, effect: dict, _signal) -> dict:
            key = effect.get("key")
            return {
                "type": "SEGMENT_READY",
                "payload": {"path": f"/{key}.ts"},
            }

        def served_result(_index: int, effect: dict, _signal) -> dict:
            key = effect.get("key")
            return {
                "type": "SEGMENT_READY",
                "payload": {"path": f"/{key}.ts"},
            }

        self.table.register("check-segment", result=check_result)
        self.table.register("produce-segment", result=produced_result)
        self.table.register("serve-segment", result=served_result)
        self.table.register("pause-worker", None)
        self.table.register("resume-worker", None)

    def _on_callback_done(self) -> None:
        self.table.callback_done()

    def _emit(self, raw_event: dict) -> None:
        raw = copy.deepcopy(raw_event)
        self.client.emit(raw)
        payload = raw.get("payload") if isinstance(raw, dict) else None
        key = payload.get("segment") if isinstance(payload, dict) else None
        with self._lock:
            info = self.active.pop(key, None) if isinstance(key, str) else None
        if info is None:
            return
        event_type = raw.get("type", "")
        if event_type == "SEGMENT_READY":
            client_type = (
                "MANIFEST_READY" if info["channel"] == "manifest" else "SEGMENT_READY"
            )
        elif event_type == "SEGMENT_FAILED":
            client_type = "SEGMENT_FAILED"
        else:
            client_type = event_type
        event_payload = copy.deepcopy(payload) if isinstance(payload, dict) else {}
        event_payload["segment"] = key
        if info["channel"] == "seek":
            event_payload["position"] = (
                int(key) if isinstance(key, str) and key.isdigit() else key
            )
        event = {
            "type": client_type,
            "epochId": info["epochId"],
            "payload": event_payload,
        }
        response_text = serialize_response({"event": event})
        with self._lock:
            self.protocol_responses.append(copy.deepcopy(event))
        self.writer.write(
            {
                "kind": "response",
                "requestId": info["requestId"],
                "channel": info["channel"],
                "key": info["key"],
                "epochId": info["epochId"],
                "response": response_text,
            }
        )

    def submit(self, request_text: str, request_id: int) -> dict:
        request = parse_request(request_text)
        with self._lock:
            self.protocol_requests.append(copy.deepcopy(request))
        event = request["event"]
        op = event["type"]
        if op not in FORWARDED_OPS:
            return {"id": request_id, "ok": True, "forwarded": False}
        channel = request["channel"]
        key = request["key"]
        epoch_id = request["epochId"]
        with self._lock:
            self.keys.add(key)
        decision = self.bridge.submit(
            {"type": "REQUEST", "payload": {"segment": key}}
        )
        if decision.get("rejected"):
            return {
                "id": request_id,
                "ok": True,
                "forwarded": True,
                "rejected": decision["rejected"].get("code"),
            }
        state = self.bridge.get_state(key)
        with self._lock:
            self.active[key] = {
                "channel": channel,
                "key": key,
                "epochId": epoch_id,
                "op": op,
                "requestId": request_id,
                "serverEpoch": state.get("epochId"),
            }
        self.table.settle()
        return {"id": request_id, "ok": True, "forwarded": True}

    def cancel(self, cancel_text: str, command_id: int) -> dict:
        cancel = parse_cancel(cancel_text)
        with self._lock:
            self.protocol_cancels.append(copy.deepcopy(cancel))
            channel = cancel["channel"]
            epoch_id = cancel.get("epochId")
            keys = sorted(
                key
                for key, info in self.active.items()
                if info["channel"] == channel
                and (epoch_id is None or info["epochId"] == epoch_id)
            )
            removed = []
            for key in keys:
                removed.append(self.active.pop(key))
        for key in keys:
            self.bridge.submit({"type": "CANCEL", "payload": {"segment": key}})
        self.table.settle()
        return {"id": command_id, "ok": True, "cancelled": len(removed)}

    def advance(self, ms: int, command_id: int) -> dict:
        now = self.table.advance(ms)
        return {"id": command_id, "ok": True, "now": now}

    def close(self, command_id: int) -> dict:
        self.bridge.close()
        self.closed = True
        with self._lock:
            self.active.clear()
        self.table.settle()
        return {
            "id": command_id,
            "ok": True,
            "stats": copy.deepcopy(self.bridge.stats()),
        }

    def snapshot(self, command_id: int) -> dict:
        self.table.settle()
        with self._lock:
            keys = sorted(self.keys)
            protocol_requests = copy.deepcopy(self.protocol_requests)
            protocol_cancels = copy.deepcopy(self.protocol_cancels)
            protocol_responses = copy.deepcopy(self.protocol_responses)
            closed = self.closed
        snapshot = create_server_snapshot(
            self.bridge,
            self.client,
            self.table,
            keys=keys,
            clock=self.clock,
        )
        snapshot["protocol"] = {
            "requests": protocol_requests,
            "cancels": protocol_cancels,
            "responses": protocol_responses,
        }
        snapshot["closed"] = closed
        return {"id": command_id, "ok": True, "snapshot": snapshot}


def _error_reply(command_id: Any, code: str, message: str) -> dict:
    reply: dict[str, Any] = {
        "ok": False,
        "error": {"code": code, "message": message},
    }
    if isinstance(command_id, int) and not isinstance(command_id, bool):
        reply["id"] = command_id
    return reply


def main() -> int:
    definition = load_definition(MODULE_ROOT / "contract")
    writer = LineWriter()
    harness = ServerStdioHarness(definition, writer)
    try:
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            command_id = None
            try:
                command = json.loads(line)
                if not isinstance(command, dict):
                    raise ValueError("Command must be a JSON object")
                command_id = command.get("id")
                if isinstance(command_id, bool) or not isinstance(command_id, int):
                    raise ValueError("Command id must be an integer")
                name = command.get("command")
                if name == "submit":
                    request_text = command.get("request")
                    if not isinstance(request_text, str):
                        raise ValueError("submit.request must be a serialized string")
                    writer.write(harness.submit(request_text, command_id))
                elif name == "cancel":
                    cancel_text = command.get("cancel")
                    if not isinstance(cancel_text, str):
                        raise ValueError("cancel.cancel must be a serialized string")
                    writer.write(harness.cancel(cancel_text, command_id))
                elif name == "advance":
                    writer.write(harness.advance(command.get("ms"), command_id))
                elif name == "close":
                    writer.write(harness.close(command_id))
                elif name == "snapshot":
                    writer.write(harness.snapshot(command_id))
                else:
                    raise ValueError(f"Unknown command: {name}")
            except ProtocolError as error:
                writer.write(_error_reply(command_id, error.code, error.message))
            except Exception as error:  # noqa: BLE001 - reported to the caller
                writer.write(
                    _error_reply(
                        command_id,
                        error.__class__.__name__,
                        str(error) or error.__class__.__name__,
                    )
                )
    finally:
        try:
            if not harness.closed:
                harness.bridge.close()
                harness.closed = True
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
