"""Server bridge: chart reducer + single-flight workers + active cancellation.

Per-key delivery state is driven by the ``serverDelivery`` chart. Effects run
in workers tracked by single-flight and active per-waiter records; responses
are emitted only while the originating key/epoch is still current.
"""

from __future__ import annotations

import copy
import threading
from typing import Any, Callable

from .definition import StatechartError, resolve_effect_key
from .reducer import create_reducer, initial_state
from .single_flight import SingleFlight, SingleFlightClosed

CHART_ID = "serverDelivery"
CONTROL_CANCEL_OPS = frozenset({"cancel", "cancel-worker"})


class _ActiveRecord:
    __slots__ = ("channel", "key", "op", "epoch_id", "ticket")

    def __init__(self, channel: str, key: str, op: str, epoch_id: int) -> None:
        self.channel = channel
        self.key = key
        self.op = op
        self.epoch_id = epoch_id
        self.ticket: Any = None


class ServerBridge:
    """Bridge between the chart reducer, workers and response emission."""

    def __init__(
        self,
        definition: Any,
        workers: dict[str, Callable[[dict, threading.Event], Any]],
        emit: Callable[[dict], None],
        clock: Any = None,
        chart_id: str = CHART_ID,
    ) -> None:
        if not isinstance(workers, dict):
            raise TypeError("Bridge workers must be a mapping of op to callable")
        for op, worker in workers.items():
            if not isinstance(op, str) or len(op) == 0:
                raise TypeError("Bridge worker op must be a non-empty string")
            if not callable(worker):
                raise TypeError(f"Bridge worker for {op} must be callable")
        if not callable(emit):
            raise TypeError("Bridge emit must be callable")
        if clock is not None and isinstance(
            clock, (bool, int, float, str, bytes, list, tuple, set)
        ):
            raise TypeError("Bridge clock must be an object when provided")
        if not isinstance(chart_id, str) or len(chart_id) == 0:
            raise ValueError("Bridge chart_id must be a non-empty string")

        self._definition = definition
        self._chart_id = chart_id
        self._reducer = create_reducer(definition, chart_id)
        self._workers = dict(workers)
        self._emit = emit
        self._clock = clock
        self._channels = self._resolve_channels(definition, chart_id)
        self._key_channel = self._pick_key_channel(self._channels)
        self._lock = threading.RLock()
        self._single_flight = SingleFlight()
        self._states: dict[str, dict] = {}
        self._active: set[_ActiveRecord] = set()
        self._closed = False

    @staticmethod
    def _resolve_channels(definition: Any, chart_id: str) -> dict:
        charts = None
        if hasattr(definition, "charts"):
            charts = definition.charts
        elif isinstance(definition, dict):
            charts = definition.get("charts")
        if not isinstance(charts, dict) or chart_id not in charts:
            return {}
        chart = charts[chart_id]
        channels = chart.get("channels") if isinstance(chart, dict) else None
        return channels if isinstance(channels, dict) else {}

    @staticmethod
    def _pick_key_channel(channels: dict) -> str | None:
        for name, spec in channels.items():
            if (
                isinstance(name, str)
                and isinstance(spec, dict)
                and isinstance(spec.get("keyFrom"), str)
                and len(spec["keyFrom"]) > 0
            ):
                return name
        return None

    def _initial_state(self) -> dict:
        return initial_state(self._definition, self._chart_id)

    def _event_key(self, event: object) -> str | None:
        if self._key_channel is None or not isinstance(event, dict):
            return None
        probe = {"op": "key-probe", "channel": self._key_channel}
        try:
            return resolve_effect_key(probe, self._channels, event)
        except StatechartError:
            return None

    @staticmethod
    def _rejected_result(code: str, event: object, state: dict) -> dict:
        return {
            "state": copy.deepcopy(state),
            "effects": [],
            "rejected": {
                "code": code,
                "from": "",
                "event": copy.deepcopy(event),
            },
        }

    def get_state(self, key: str) -> dict:
        with self._lock:
            state = self._states.get(key)
            if state is None:
                state = self._initial_state()
            return copy.deepcopy(state)

    def state_count(self) -> int:
        with self._lock:
            return len(self._states)

    def forget(self, key: str) -> dict | None:
        """Cancel active work for *key*, RESET the chart and drop its state.

        Operations and throttles are transient keys: keeping every key in
        ``_states`` until ``close()`` would grow without bound over a long
        session.  RESET cancels the state's exit channels under the bridge
        lock and the state entry is removed afterwards, so a later REQUEST
        starts from the initial state/epoch.
        """
        with self._lock:
            if self._closed:
                self._states.pop(key, None)
                return None
            state = self._states.get(key)
            has_active = any(record.key == key for record in self._active)
            if state is None and not has_active:
                return None
            self._cancel_records_locked(key=key)
            decision = None
            if state is not None:
                decision = self._reduce_event_locked(
                    key,
                    {"type": "RESET", "payload": {"segment": key}},
                )
            self._states.pop(key, None)
            return copy.deepcopy(decision) if decision is not None else None

    def submit(self, event: dict) -> dict:
        with self._lock:
            if self._closed:
                return self._rejected_result("BRIDGE_CLOSED", event, self._initial_state())
            if (
                not isinstance(event, dict)
                or not isinstance(event.get("type"), str)
                or len(event["type"]) == 0
            ):
                return self._rejected_result(
                    "INVALID_TRANSITION", event, self._initial_state()
                )
            key = self._event_key(event)
            if key is None:
                return self._rejected_result(
                    "INVALID_TRANSITION", event, self._initial_state()
                )
            decision = self._reduce_event_locked(key, event)
            return copy.deepcopy(decision)

    def _reduce_event_locked(self, key: str, event: dict) -> dict:
        current = self._states.get(key)
        if current is None:
            current = self._initial_state()
        decision = self._reducer(current, event)
        if decision.get("rejected"):
            return decision
        self._states[key] = decision["state"]
        self._run_effects_locked(decision["effects"])
        return decision

    def _run_effects_locked(self, effects: list[dict]) -> None:
        for index, effect in enumerate(effects):
            if not isinstance(effect, dict):
                continue
            op = effect.get("op")
            channel = effect.get("channel")
            key = effect.get("key")
            if op in CONTROL_CANCEL_OPS:
                later_start_same_scope = any(
                    isinstance(later, dict)
                    and later.get("op") not in CONTROL_CANCEL_OPS
                    and later.get("channel") == channel
                    and later.get("key") == key
                    for later in effects[index + 1 :]
                )
                if later_start_same_scope:
                    # The following start joins single-flight before old
                    # waiters are cancelled, keeping the shared worker alive.
                    continue
                self._cancel_records_locked(channel=channel, key=key)
                continue
            self._start_effect_locked(effect)

    def _start_effect_locked(self, effect: dict) -> None:
        op = effect["op"]
        channel = effect["channel"]
        key = effect["key"]
        epoch_id = effect["epochId"]
        worker = self._workers.get(op)
        if worker is None:
            self._cancel_records_locked(channel=channel, key=key, op=op)
            self._fail_request_locked(
                key, epoch_id, RuntimeError(f"missing worker for op {op}")
            )
            return

        sf_key = (channel, op, key)
        old_records = [
            record
            for record in list(self._active)
            if record.channel == channel and record.op == op and record.key == key
        ]
        record = _ActiveRecord(channel, key, op, epoch_id)
        frozen_effect = copy.deepcopy(effect)

        def factory(signal: threading.Event, _effect: dict = frozen_effect, _worker=worker):
            return _worker(_effect, signal)

        try:
            ticket = self._single_flight.submit(sf_key, record, factory)
        except SingleFlightClosed:
            return
        record.ticket = ticket

        # New ticket joined the shared key first; cancel older waiters now.
        for old_record in old_records:
            if old_record is not record:
                self._cancel_record_locked(old_record)

        self._active.add(record)
        ticket.add_done_callback(
            lambda finished, _record=record: self._on_ticket_done(_record, finished)
        )

    def _cancel_record_locked(self, record: _ActiveRecord) -> bool:
        if record not in self._active:
            return False
        self._active.discard(record)
        if record.ticket is not None:
            self._single_flight.cancel(record.ticket)
        return True

    def _cancel_records_locked(
        self,
        *,
        channel: str | None = None,
        key: str | None = None,
        op: str | None = None,
        epoch_id: int | None = None,
    ) -> int:
        targets = [
            record
            for record in list(self._active)
            if (channel is None or record.channel == channel)
            and (key is None or record.key == key)
            and (op is None or record.op == op)
            and (epoch_id is None or record.epoch_id == epoch_id)
        ]
        for record in targets:
            self._cancel_record_locked(record)
        return len(targets)

    def cancel(self, channel: str, epoch_id: int | None = None) -> int:
        """Cancel active waiters on ``channel``; exact epoch filter when given."""
        if self._closed or not isinstance(channel, str) or len(channel) == 0:
            return 0
        if epoch_id is not None and (
            isinstance(epoch_id, bool) or not isinstance(epoch_id, int)
        ):
            return 0
        with self._lock:
            targets = [
                record
                for record in list(self._active)
                if record.channel == channel
                and (epoch_id is None or record.epoch_id == epoch_id)
            ]
            if not targets:
                return 0
            affected = {(record.key, record.epoch_id) for record in targets}
            for record in targets:
                self._cancel_record_locked(record)
            for key, epoch in sorted(affected):
                state = self._states.get(key)
                if state is None or state.get("epochId") != epoch:
                    continue
                self._reduce_event_locked(
                    key,
                    {
                        "type": "CANCEL",
                        "epochId": epoch,
                        "payload": {"segment": key},
                    },
                )
            return len(targets)

    def _on_ticket_done(self, record: _ActiveRecord, ticket: Any) -> None:
        with self._lock:
            if ticket.cancelled:
                return
            if self._closed:
                return
            if record not in self._active:
                return
            self._active.discard(record)

            state = self._states.get(record.key)
            if state is None or state.get("epochId") != record.epoch_id:
                return

            if ticket.error is not None:
                self._fail_request_locked(record.key, record.epoch_id, ticket.error)
                return

            result = ticket.result
            if result is None:
                return
            if (
                not isinstance(result, dict)
                or not isinstance(result.get("type"), str)
                or len(result["type"]) == 0
            ):
                self._fail_request_locked(
                    record.key,
                    record.epoch_id,
                    ValueError(f"invalid worker event from {record.op}"),
                )
                return

            event = copy.deepcopy(result)
            event_type = event["type"]
            event["epochId"] = record.epoch_id
            payload = event.get("payload")
            payload = copy.deepcopy(payload) if isinstance(payload, dict) else {}
            payload["segment"] = record.key
            event["payload"] = payload

            if event_type in ("FAIL", "SEGMENT_FAILED"):
                message = payload.get("error")
                if not isinstance(message, str) or len(message) == 0:
                    message = "segment failed"
                self._fail_request_locked(
                    record.key, record.epoch_id, RuntimeError(message)
                )
                return

            if event_type == "SEGMENT_READY" and record.channel == "serve":
                if state.get("value") != "serving":
                    return
                self._emit_locked(event)
                return

            decision = self._reduce_event_locked(record.key, event)
            if decision.get("rejected"):
                code = decision["rejected"].get("code")
                if code == "STALE_EPOCH":
                    return
                self._fail_request_locked(
                    record.key,
                    record.epoch_id,
                    ValueError(f"worker event {event_type} rejected: {code}"),
                )

    def _fail_request_locked(self, key: str, epoch_id: int, error: BaseException) -> dict:
        message = str(error)
        if len(message) == 0:
            message = error.__class__.__name__
        fail_event = {
            "type": "FAIL",
            "epochId": epoch_id,
            "payload": {"segment": key, "error": message},
        }
        decision = self._reduce_event_locked(key, fail_event)
        if decision.get("rejected"):
            return decision
        self._emit_locked(
            {
                "type": "SEGMENT_FAILED",
                "epochId": epoch_id,
                "payload": {"segment": key, "error": message},
            }
        )
        return decision

    def _emit_locked(self, event: dict) -> None:
        try:
            self._emit(copy.deepcopy(event))
        except Exception:
            # A failing sink must not break worker completion or state cleanup.
            pass

    def close(self) -> None:
        """Cancel all waiters, clear state maps and join workers outside the lock."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            records = list(self._active)
            self._active.clear()
            for record in records:
                if record.ticket is not None:
                    self._single_flight.cancel(record.ticket)
            self._states.clear()
            flight = self._single_flight
        flight.close()

    def stats(self) -> dict[str, int]:
        with self._lock:
            return self._single_flight.stats()


def create_server_bridge(
    definition: Any,
    workers: dict[str, Callable[[dict, threading.Event], Any]],
    emit: Callable[[dict], None],
    clock: Any = None,
    chart_id: str = CHART_ID,
) -> ServerBridge:
    return ServerBridge(definition, workers, emit, clock, chart_id)
