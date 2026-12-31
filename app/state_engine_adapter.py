"""Server-side adapter for the isolated state engine (chart ``serverDelivery``).

The adapter maps the existing :class:`stream.StreamEngine` operations to the
``serverDelivery`` events/effects/states and lets the module's ``ServerBridge``
own per-operation single-flight, epoch and cancellation bookkeeping.  Workers
call the real ``StreamEngine`` implementations as the single owner of the
remux/HLS/throttle decisions; the adapter never reimplements ffmpeg argv,
playlist composition or throttle hysteresis.

Enabled only by ``LIVEPLAY_STATE_ENGINE=1`` (default off).  With the flag off
the module is not imported and ``StreamEngine`` keeps its legacy path untouched.
"""

from __future__ import annotations

import copy
import logging
import os
import sys
import threading
import time
from collections import deque
from contextlib import contextmanager

log = logging.getLogger(__name__)

_APP_DIR = os.path.dirname(os.path.abspath(__file__))
_APP_ROOT = os.path.dirname(_APP_DIR)
CHART_ID = "serverDelivery"
DEFAULT_OPERATION_TIMEOUT = 300.0
WAIT_MARGIN = 60.0
EMITTED_HISTORY_MAX = 128
ACTIVE_OPERATION_STATES = frozenset(
    {"checking", "producing", "producing.running", "producing.throttled", "serving"}
)


def default_python_dir(app_root: str | None = None) -> str:
    root = app_root or _APP_ROOT
    return os.path.join(root, "packages", "state-engine", "python")


def default_contract_dir(app_root: str | None = None) -> str:
    root = app_root or _APP_ROOT
    return os.path.join(root, "packages", "state-engine", "contract")


def _python_dir() -> str:
    override = os.environ.get("STATE_ENGINE_PYTHON_DIR", "").strip()
    return os.path.abspath(override) if override else default_python_dir()


def _contract_dir() -> str:
    override = os.environ.get("STATE_ENGINE_CONTRACT_DIR", "").strip()
    return os.path.abspath(override) if override else default_contract_dir()


def _ensure_import_path() -> str:
    directory = _python_dir()
    if os.path.isdir(directory) and directory not in sys.path:
        sys.path.insert(0, directory)
    return directory


_ensure_import_path()
from state_engine import ServerBridge, load_definition  # noqa: E402


class StateEngineAdapter:
    """Translate ``StreamEngine`` operations into ``serverDelivery`` chart work."""

    CHART_ID = CHART_ID

    def __init__(self, engine=None, definition=None, workers=None,
                 contract_dir: str | None = None) -> None:
        if engine is None and workers is None:
            raise ValueError("StateEngineAdapter requires an engine or workers")
        self._engine = engine
        self._definition = definition if definition is not None else load_definition(
            contract_dir or _contract_dir()
        )
        self._workers = workers if workers is not None else self._default_workers()
        self._cond = threading.Condition()
        self._submit_lock = threading.RLock()
        self._segment_gate_lock = threading.Lock()
        self._segment_locks: dict[str, tuple[threading.Lock, int]] = {}
        self._shared_ops: dict[str, dict] = {}
        self._targets: dict[str, dict] = {}
        self._results: dict[str, object] = {}
        self._errors: dict[str, BaseException] = {}
        self._terminal: dict[str, dict] = {}
        self._emitted: deque[dict] = deque(maxlen=EMITTED_HISTORY_MAX)
        self._session_keys: dict[str, set[str]] = {}
        self._session_gen: dict[str, int] = {}
        self._session_refs: dict[str, int] = {}
        self._state_gen = 0
        self._closed = False
        self._bridge = ServerBridge(
            self._definition,
            self._workers,
            self._on_emit,
            chart_id=self.CHART_ID,
        )

    # --------------------------------------------------------------- plumbing
    @staticmethod
    def session_key(hash_str: str, file_index: int) -> str:
        return "%s:%d" % (str(hash_str).lower(), int(file_index))

    @staticmethod
    def _session_from_key(key) -> str:
        if (
            isinstance(key, tuple)
            and len(key) >= 3
            and isinstance(key[1], str)
            and isinstance(key[2], int)
            and not isinstance(key[2], bool)
        ):
            return StateEngineAdapter.session_key(key[1], key[2])
        return ""

    def _register_key_locked(self, session: str, segment: str) -> None:
        if session:
            self._session_keys.setdefault(session, set()).add(segment)

    @contextmanager
    def _session_scope(self, session: str):
        """Capture a session generation and keep it until the caller exits."""
        if not session:
            yield None
            return
        with self._cond:
            self._session_refs[session] = self._session_refs.get(session, 0) + 1
            generation = self._session_gen.get(session, 0)
        try:
            yield generation
        finally:
            with self._cond:
                refs = self._session_refs.get(session, 1) - 1
                if refs <= 0:
                    self._session_refs.pop(session, None)
                    self._session_gen.pop(session, None)
                else:
                    self._session_refs[session] = refs

    def _session_stopped(self, session: str, generation: int | None) -> bool:
        if session:
            with self._cond:
                if self._closed:
                    return True
                if generation is not None:
                    return self._session_gen.get(session, 0) != generation
                return False
        return self._closed

    def _default_workers(self) -> dict:
        return {
            "check-segment": self._worker_check,
            "produce-segment": self._worker_produce,
            "serve-segment": self._worker_serve,
            "pause-worker": self._worker_control,
            "resume-worker": self._worker_control,
        }

    # Lock order: bridge -> adapter._cond is allowed (ServerBridge callbacks
    # call _on_emit).  Never call any bridge method while holding _cond.
    def _on_emit(self, event: dict) -> None:
        copied = copy.deepcopy(event)
        segment = copied.get("payload", {}).get("segment")
        with self._cond:
            self._emitted.append(copied)
            if (
                isinstance(segment, str)
                and copied.get("type") in ("SEGMENT_READY", "SEGMENT_FAILED")
            ):
                self._terminal[segment] = copied
            self._state_gen += 1
            self._cond.notify_all()

    def _call_legacy(self, method_name: str, *args, signal=None, **kwargs):
        method = getattr(self._engine, method_name)
        with self._engine._state_engine_bypass_scope(signal=signal):
            return method(*args, **kwargs)

    def _target(self, segment: str) -> dict | None:
        with self._cond:
            return self._targets.get(segment)

    @contextmanager
    def _segment_serialized(self, segment: str):
        """Serialize high-level operations on one segment key without growing locks."""
        with self._segment_gate_lock:
            entry = self._segment_locks.get(segment)
            if entry is None:
                lock = threading.Lock()
                self._segment_locks[segment] = (lock, 1)
            else:
                lock, count = entry
                self._segment_locks[segment] = (lock, count + 1)
        lock.acquire()
        try:
            yield
        finally:
            lock.release()
            with self._segment_gate_lock:
                entry = self._segment_locks.get(segment)
                if entry is not None:
                    current_lock, count = entry
                    if count <= 1:
                        self._segment_locks.pop(segment, None)
                    else:
                        self._segment_locks[segment] = (current_lock, count - 1)

    def _cleanup_segment(self, session: str, segment: str) -> None:
        with self._cond:
            self._targets.pop(segment, None)
            self._results.pop(segment, None)
            self._errors.pop(segment, None)
            self._terminal.pop(segment, None)
            if session:
                keys = self._session_keys.get(session)
                if keys is not None:
                    keys.discard(segment)
                    if not keys:
                        self._session_keys.pop(session, None)
            self._state_gen += 1
            self._cond.notify_all()

    def _state_value(self, segment: str) -> str | None:
        # Always called with _cond NOT held.
        return self._bridge.get_state(segment).get("value")

    def _wait_for_state(self, segment: str, wanted: frozenset[str],
                        deadline: float) -> str | None:
        while True:
            with self._cond:
                gen = self._state_gen
            state = self._state_value(segment)  # bridge lock outside _cond
            if state in wanted:
                return state
            if state in ("failed", "cancelled"):
                return state
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return state
            with self._cond:
                if self._state_gen != gen:
                    continue
                self._cond.wait(remaining)

    # ---------------------------------------------------------- bridge workers
    def _worker_check(self, effect: dict, signal: threading.Event) -> dict:
        segment = effect["key"]
        target = self._target(segment)
        if target is None:
            return {
                "type": "FAIL",
                "payload": {"segment": segment, "error": "missing operation target"},
            }
        kind = target["kind"]
        try:
            if kind == "throttle":
                # Control-state key only: no engine work is re-run here; the
                # throttle decision stays in StreamEngine._update_throttle_locked.
                result = None
            elif kind == "ensure":
                result = self._call_legacy(
                    "_ensure_hls_impl", target["hash"], target["index"],
                    signal=signal,
                )
            elif kind == "seek":
                result = self._call_legacy(
                    "_hls_seek_demand_impl",
                    target["hash"], target["index"], target["seconds"],
                    signal=signal,
                )
            elif kind == "ready":
                result = self._call_legacy(
                    "_hls_ready_file_impl",
                    target["hash"], target["index"], target["name"],
                    timeout=target["timeout"], wait=target["wait"],
                    signal=signal,
                )
            elif kind == "coalesce":
                result = self._call_legacy(
                    "_coalesce_impl",
                    target["key"], target["probe"], target["timeout"],
                    on_lead=target["on_lead"], abort=target["abort"],
                    signal=signal,
                )
            else:  # pragma: no cover - internal invariant
                raise RuntimeError("unknown operation kind %r" % (kind,))
        except Exception as exc:  # noqa: BLE001 - returned as FAIL event
            with self._cond:
                if self._targets.get(segment) is target:
                    self._errors[segment] = exc
                    self._results.pop(segment, None)
                    self._state_gen += 1
                    self._cond.notify_all()
            return {
                "type": "FAIL",
                "payload": {
                    "segment": segment,
                    "error": str(exc) or exc.__class__.__name__,
                },
            }
        with self._cond:
            if self._targets.get(segment) is target:
                self._results[segment] = result
                self._errors.pop(segment, None)
                self._state_gen += 1
                self._cond.notify_all()
        if kind == "throttle":
            return {"type": "CHECK_MISSING", "payload": {"segment": segment}}
        return {"type": "CHECK_READY", "payload": {"segment": segment}}

    def _worker_produce(self, effect: dict, signal: threading.Event):
        segment = effect["key"]
        target = self._target(segment)
        if target is not None and target.get("kind") == "throttle":
            # Enter producing.running and stay there: a None result leaves the
            # chart state untouched (pause/resume events move it later).
            with self._cond:
                self._state_gen += 1
                self._cond.notify_all()
            return None
        return {"type": "SEGMENT_READY", "payload": {"segment": segment}}

    def _worker_serve(self, effect: dict, signal: threading.Event) -> dict:
        segment = effect["key"]
        with self._cond:
            result = self._results.get(segment)
            error = self._errors.get(segment)
        if error is not None:
            return {
                "type": "FAIL",
                "payload": {
                    "segment": segment,
                    "error": str(error) or error.__class__.__name__,
                },
            }
        return {
            "type": "SEGMENT_READY",
            "payload": {"segment": segment, "result": result},
        }

    def _worker_control(self, effect: dict, signal: threading.Event):
        # pause-worker/resume-worker are notifications: the throttle decision
        # and SIGSTOP/SIGCONT remain in StreamEngine._update_throttle_locked.
        return None

    # ------------------------------------------------------------ low-level API
    def submit_event(self, event: dict) -> dict:
        if (
            isinstance(event, dict)
            and event.get("type") == "REQUEST"
            and isinstance(event.get("payload"), dict)
            and isinstance(event["payload"].get("segment"), str)
        ):
            with self._cond:
                self._terminal.pop(event["payload"]["segment"], None)
                self._state_gen += 1
                self._cond.notify_all()
        return self._bridge.submit(event)

    def get_state(self, segment: str) -> dict:
        return self._bridge.get_state(segment)

    def stats(self) -> dict:
        return self._bridge.stats()

    def resource_counts(self) -> dict[str, int]:
        """Bounded-state test hook: adapter-owned maps must not grow forever."""
        # Lock order is bridge -> _cond (emit callbacks take _cond under the
        # bridge lock), so snapshot bridge state before taking _cond.
        states = self._bridge.state_count()
        with self._cond:
            counts = {
                "targets": len(self._targets),
                "results": len(self._results),
                "errors": len(self._errors),
                "terminal": len(self._terminal),
                "emitted": len(self._emitted),
                "sessions": len(self._session_keys),
                "session_keys": sum(len(keys) for keys in self._session_keys.values()),
                "segment_locks": len(self._segment_locks),
            }
        counts["states"] = states
        return counts

    def emitted_events(self) -> list[dict]:
        with self._cond:
            return [copy.deepcopy(event) for event in self._emitted]

    def wait_terminal(self, segment: str, timeout: float | None = None) -> dict:
        deadline = None if timeout is None else time.monotonic() + max(0.0, float(timeout))
        with self._cond:
            while True:
                event = self._terminal.get(segment)
                if event is not None:
                    return copy.deepcopy(event)
                remaining = None if deadline is None else deadline - time.monotonic()
                if remaining is not None and remaining <= 0:
                    raise TimeoutError("no terminal event for %s" % segment)
                self._cond.wait(remaining)

    def _await_operation(self, segment: str, epoch: int, timeout: float,
                         session: str | None = None,
                         generation: int | None = None) -> dict | None:
        deadline = time.monotonic() + max(0.0, float(timeout))
        while True:
            if self._session_stopped(session or "", generation):
                return None
            with self._cond:
                if self._closed:
                    return None
                event = self._terminal.get(segment)
                if event is not None and int(event.get("epochId") or 0) == epoch:
                    return copy.deepcopy(event)
                gen = self._state_gen
            # Lock order: snapshot bridge state only while _cond is released.
            state = self._bridge.get_state(segment)
            state_value = state.get("value")
            state_epoch = int(state.get("epochId") or 0)
            if session and state_value == "idle" and state_epoch == 0:
                # The key was forgotten by stop/cleanup while waiting.
                return None
            if state_value == "cancelled" and state_epoch == epoch:
                return None
            if state_epoch > epoch:
                with self._cond:
                    event = self._terminal.get(segment)
                    if (
                        event is not None
                        and int(event.get("epochId") or 0) == epoch
                    ):
                        return copy.deepcopy(event)
                return None
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    "state-engine operation timed out for %s" % segment
                )
            with self._cond:
                if self._closed:
                    return None
                if session and generation is not None and (
                        self._session_gen.get(session, 0) != generation):
                    return None
                event = self._terminal.get(segment)
                if event is not None and int(event.get("epochId") or 0) == epoch:
                    return copy.deepcopy(event)
                if self._state_gen != gen:
                    continue
                self._cond.wait(remaining)

    @staticmethod
    def _copy_error(error: BaseException) -> BaseException:
        try:
            return type(error)(*error.args)
        except Exception:  # noqa: BLE001 - fall back to the original instance
            return error

    @staticmethod
    def _shared_result_success(target: dict, result) -> bool:
        kind = target.get("kind") if isinstance(target, dict) else None
        if kind == "ready":
            return isinstance(result, str)
        if kind == "coalesce":
            return bool(result)
        return result is not None

    def _run_shared_operation(self, session: str, segment: str, target: dict,
                              timeout: float, timeout_probe=None,
                              generation: int | None = None):
        """Coalesce concurrent waits on one key onto the leader operation.

        ``_coalesce`` in ``StreamEngine`` shares one poll loop among waiters
        for the same key: each follower keeps its own deadline and, when the
        leader finishes/times out before it, re-probes and takes over the loop
        with its remaining budget.  Followers here mirror that: wait only up
        to their own deadline, re-probe the legacy condition, then either
        join a new leader or become the leader for the remaining budget.
        """
        timeout = max(0.0, float(timeout))
        deadline = time.monotonic() + timeout
        while True:
            if self._session_stopped(session, generation):
                return None
            with self._cond:
                shared = self._shared_ops.get(segment)
                if shared is not None:
                    follower = True
                    shared["followers"] += 1
                    self._cond.notify_all()
                else:
                    shared = {
                        "event": threading.Event(),
                        "result": None,
                        "error": None,
                        "followers": 0,
                    }
                    self._shared_ops[segment] = shared
                    follower = False
            if follower:
                try:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        if self._session_stopped(session, generation):
                            return None
                        if timeout_probe is None:
                            return None
                        result = timeout_probe()
                        if self._session_stopped(session, generation):
                            return None
                        return result or None
                    if not shared["event"].wait(remaining):
                        if self._session_stopped(session, generation):
                            return None
                        if timeout_probe is None:
                            return None
                        result = timeout_probe()
                        if self._session_stopped(session, generation):
                            return None
                        return result or None
                    result = shared["result"]
                    error = shared["error"]
                    if self._session_stopped(session, generation):
                        return None
                    if error is None and self._shared_result_success(
                            target, result):
                        return result
                    if error is not None and not isinstance(
                            error, FileNotFoundError):
                        raise self._copy_error(error)
                    # Leader failed/timed out (or ready raised FileNotFound):
                    # the legacy follower re-probes with its own condition.
                    probe_result = timeout_probe() if timeout_probe else None
                    if self._session_stopped(session, generation):
                        return None
                    if probe_result:
                        return probe_result
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        return None
                    # Loop to join a new leader or take over for what is left
                    # of this follower's own budget.
                    if isinstance(target, dict):
                        target = dict(target)
                        target["timeout"] = remaining
                    continue
                finally:
                    with self._cond:
                        shared["followers"] = max(0, shared["followers"] - 1)
                        self._cond.notify_all()
            operation_timeout = (
                max(0.0, deadline - time.monotonic()) + WAIT_MARGIN
            )
            try:
                result = self._run_operation(
                    session, segment, target, operation_timeout,
                    generation=generation)
            except BaseException as exc:
                with self._cond:
                    if self._shared_ops.get(segment) is shared:
                        self._shared_ops.pop(segment, None)
                    shared["error"] = exc
                    shared["event"].set()
                    self._state_gen += 1
                    self._cond.notify_all()
                raise
            with self._cond:
                if self._shared_ops.get(segment) is shared:
                    self._shared_ops.pop(segment, None)
                shared["result"] = result
                shared["event"].set()
                self._state_gen += 1
                self._cond.notify_all()
            if self._session_stopped(session, generation):
                return None
            return result

    def _run_operation(self, session: str, segment: str, target: dict,
                       timeout: float, generation: int | None = None):
        with self._segment_serialized(segment):
            try:
                if self._session_stopped(session, generation):
                    return None
                with self._cond:
                    self._targets[segment] = target
                    self._errors.pop(segment, None)
                    self._results.pop(segment, None)
                    self._terminal.pop(segment, None)
                    self._register_key_locked(session, segment)
                    self._state_gen += 1
                    self._cond.notify_all()
                with self._submit_lock:
                    if self._session_stopped(session, generation):
                        return None
                    decision = self._bridge.submit(
                        {"type": "REQUEST", "payload": {"segment": segment}}
                    )
                if decision.get("rejected"):
                    raise RuntimeError(
                        "state-engine rejected REQUEST: %s"
                        % decision["rejected"].get("code")
                    )
                epoch = int(decision["state"]["epochId"])
                event = self._await_operation(
                    segment, epoch, timeout,
                    session=session, generation=generation,
                )
                if event is None:
                    return None
                if event.get("type") == "SEGMENT_FAILED":
                    with self._cond:
                        error = self._errors.pop(segment, None)
                    if isinstance(error, BaseException):
                        raise error
                    raise RuntimeError(
                        event.get("payload", {}).get("error", "state-engine operation failed")
                    )
                return event.get("payload", {}).get("result")
            finally:
                # Drop the bridge record/ticket before the adapter maps: the
                # state map is bounded and a timed-out/cancelled worker can
                # never leak into the next REQUEST on this key.
                with self._submit_lock:
                    self._bridge.forget(segment)
                self._cleanup_segment(session, segment)

    def cancel(self, segment: str) -> dict:
        with self._submit_lock:
            state = self._bridge.get_state(segment)
            value = state.get("value")
            if value in ACTIVE_OPERATION_STATES or (
                isinstance(value, str) and value.startswith("producing")
            ):
                decision = self._bridge.submit(
                    {"type": "CANCEL", "payload": {"segment": segment}}
                )
            else:
                decision = {
                    "state": copy.deepcopy(state),
                    "effects": [],
                    "rejected": {
                        "code": "INVALID_TRANSITION",
                        "from": value,
                        "event": {"type": "CANCEL", "payload": {"segment": segment}},
                    },
                }
        with self._cond:
            self._state_gen += 1
            self._cond.notify_all()
        return decision

    # ----------------------------------------------------------- engine calls
    def ensure_hls(self, hash_str: str, file_index: int) -> str:
        session = self.session_key(hash_str, file_index)
        segment = "ensure:" + session
        target = {
            "kind": "ensure",
            "hash": hash_str,
            "index": int(file_index),
        }
        with self._session_scope(session) as generation:
            return self._run_operation(
                session, segment, target, DEFAULT_OPERATION_TIMEOUT,
                generation=generation,
            )

    def hls_seek_demand(self, hash_str: str, file_index: int, seconds) -> bool:
        value = self._engine._validate_seek_seconds(seconds)
        session = self.session_key(hash_str, file_index)
        # Stable per-session key keeps ServerBridge states bounded; the
        # per-segment operation lock serializes overlapping seek demands.
        segment = "seek:" + session
        target = {
            "kind": "seek",
            "hash": hash_str,
            "index": int(file_index),
            "seconds": value,
        }
        with self._session_scope(session) as generation:
            result = self._run_operation(
                session, segment, target, DEFAULT_OPERATION_TIMEOUT,
                generation=generation,
            )
        return bool(result)

    def hls_ready_file(self, hash_str: str, file_index: int, name: str,
                       timeout: float | None = None, wait: bool = True) -> str:
        session = self.session_key(hash_str, file_index)
        basename = os.path.basename(str(name))
        # wait=False is a non-blocking probe in the legacy path: it must not
        # queue behind an in-flight wait on the same artefact.
        segment = "ready:%s:%s" % (session, basename)
        if not wait:
            segment = "ready-now:%s:%s" % (session, basename)
        target = {
            "kind": "ready",
            "hash": hash_str,
            "index": int(file_index),
            "name": name,
            "timeout": timeout,
            "wait": wait,
        }
        if timeout is None:
            # Resolve the same default the legacy _hls_ready_file_impl uses
            # (patching SEGMENT_WAIT_TIMEOUT in tests/runtime must match).
            impl = getattr(self._engine, "_hls_ready_file_impl", None)
            func = getattr(impl, "__func__", impl)
            globals_ = getattr(func, "__globals__", {})
            default_timeout = globals_.get(
                "SEGMENT_WAIT_TIMEOUT", DEFAULT_OPERATION_TIMEOUT)
            try:
                base_timeout = max(0.0, float(default_timeout))
            except (TypeError, ValueError):
                base_timeout = DEFAULT_OPERATION_TIMEOUT
        else:
            base_timeout = max(0.0, float(timeout))
        out_dir = (
            self._engine._hls_out_dir(hash_str, file_index)
            if self._engine is not None
            else ""
        )
        ready_path = os.path.join(out_dir, basename)

        def ready_probe():
            try:
                if os.path.getsize(ready_path) > 0:
                    return ready_path
            except OSError:
                pass
            return None

        with self._session_scope(session) as generation:
            if wait:
                result = self._run_shared_operation(
                    session, segment, target, base_timeout,
                    timeout_probe=ready_probe, generation=generation,
                )
            else:
                result = self._run_operation(
                    session, segment, target, base_timeout + WAIT_MARGIN,
                    generation=generation,
                )
        if result is None:
            # Cancelled/timeout while waiting: the legacy path raises
            # FileNotFoundError so the route answers 503/404, never an empty
            # success with no path.
            raise FileNotFoundError(ready_path)
        return result

    def coalesce(self, key, probe, timeout: float, on_lead=None, abort=None) -> bool:
        segment = "wait:" + repr(key)
        target = {
            "kind": "coalesce",
            "key": key,
            "probe": probe,
            "timeout": timeout,
            "on_lead": on_lead,
            "abort": abort,
        }
        base_timeout = max(0.0, float(timeout))
        session = self._session_from_key(key)

        def probe_once():
            try:
                return bool(probe())
            except Exception:  # noqa: BLE001 - probe-only hook like legacy
                return False

        with self._session_scope(session) as generation:
            result = self._run_shared_operation(
                session, segment, target, base_timeout,
                timeout_probe=probe_once, generation=generation,
            )
        return bool(result)

    def sync_throttle(self, key, entry) -> dict | None:
        """Map an already-decided throttle state to THROTTLE_PAUSE/RESUME.

        The decision itself stays in ``StreamEngine._update_throttle_locked``;
        this only translates an observed transition into the chart.  The first
        observation with a live producer opens the tracking key in
        ``producing.running`` (REQUEST -> CHECK_MISSING -> produce holds the
        state); later observations submit only the pause/resume transition.
        Callers invoke this outside StreamEngine._lock so bridge waits never
        block the remux/HLS lock.
        """
        if getattr(entry, "proc", None) is None:
            return None
        if isinstance(key, tuple) and len(key) >= 2:
            session = self.session_key(key[0], key[1])
        else:
            session = str(key)
        segment = "throttle:" + session
        with self._session_scope(session) as generation:
            if self._session_stopped(session, generation):
                return None
            wait_for_state = False
            with self._submit_lock:
                if self._session_stopped(session, generation):
                    return None
                with self._cond:
                    self._register_key_locked(session, segment)
                    self._state_gen += 1
                    self._cond.notify_all()
                state = self._bridge.get_state(segment).get("value")
                if state in ("idle", "cancelled", "failed"):
                    with self._cond:
                        self._targets[segment] = {"kind": "throttle"}
                        self._state_gen += 1
                        self._cond.notify_all()
                    self._bridge.submit(
                        {"type": "REQUEST", "payload": {"segment": segment}}
                    )
                    wait_for_state = True
            if wait_for_state:
                state = self._wait_for_state(
                    segment,
                    frozenset({"producing.running", "producing.throttled"}),
                    time.monotonic() + 1.0,
                )
                if state not in ("producing.running", "producing.throttled"):
                    return None
            if self._session_stopped(session, generation):
                return None
            paused = bool(getattr(entry, "throttled", False))
            if not ((state == "producing.running" and paused) or
                    (state == "producing.throttled" and not paused)):
                return None
            with self._submit_lock:
                if self._session_stopped(session, generation):
                    return None
                if state == "producing.running":
                    return self._bridge.submit(
                        {"type": "THROTTLE_PAUSE", "payload": {"segment": segment}}
                    )
                return self._bridge.submit(
                    {"type": "THROTTLE_RESUME", "payload": {"segment": segment}}
                )

    def stop_session(self, hash_str: str, file_index: int) -> bool:
        session = self.session_key(hash_str, file_index)
        with self._submit_lock:
            with self._cond:
                if self._session_refs.get(session, 0) > 0:
                    self._session_gen[session] = (
                        self._session_gen.get(session, 0) + 1)
                keys = sorted(self._session_keys.get(session, ()))
                self._state_gen += 1
                self._cond.notify_all()
            for segment in keys:
                state = self._bridge.get_state(segment).get("value")
                if state in ACTIVE_OPERATION_STATES or (
                    isinstance(state, str) and state.startswith("producing")
                ):
                    self.cancel(segment)
                self._bridge.forget(segment)
                self._cleanup_segment(session, segment)
            with self._cond:
                self._session_keys.pop(session, None)
                self._state_gen += 1
                self._cond.notify_all()
        if self._engine is None:
            return False
        return bool(self._call_legacy("_stop_session_impl", hash_str, int(file_index)))

    def close(self) -> None:
        with self._cond:
            if self._closed:
                return
            self._closed = True
        self._bridge.close()
        with self._cond:
            for shared in self._shared_ops.values():
                shared["result"] = None
                shared["error"] = None
                shared["event"].set()
            self._shared_ops.clear()
            self._targets.clear()
            self._results.clear()
            self._errors.clear()
            self._terminal.clear()
            self._emitted.clear()
            self._session_keys.clear()
            self._session_gen.clear()
            self._session_refs.clear()
            self._state_gen += 1
            self._cond.notify_all()
