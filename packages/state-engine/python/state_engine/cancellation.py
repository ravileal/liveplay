"""Cancellation tokens and registry keyed by channel, key and epoch.

Thread-safe stdlib primitives: each token owns a ``threading.Event`` signal and
the registry enforces at most one active token per channel/key scope.
"""

from __future__ import annotations

import threading
from typing import Any, Callable


def _validate_channel(channel: object) -> str:
    if not isinstance(channel, str):
        raise TypeError("Cancellation channel must be a string")
    if len(channel) == 0:
        raise ValueError("Cancellation channel must be a non-empty string")
    return channel


def _validate_key(key: object) -> str | None:
    if key is None:
        return None
    if not isinstance(key, str):
        raise TypeError("Cancellation key must be a string when provided")
    if len(key) == 0:
        raise ValueError("Cancellation key must be a non-empty string")
    return key


def _validate_epoch(epoch_id: object) -> int | None:
    if epoch_id is None:
        return None
    if isinstance(epoch_id, bool) or not isinstance(epoch_id, int):
        raise TypeError("Cancellation epochId must be an integer when provided")
    if epoch_id < 0:
        raise ValueError("Cancellation epochId must be non-negative")
    return epoch_id


def _validate_op(op: object) -> str | None:
    if op is None:
        return None
    if not isinstance(op, str):
        raise TypeError("Cancellation op must be a string when provided")
    if len(op) == 0:
        raise ValueError("Cancellation op must be a non-empty string")
    return op


class CancellationToken:
    """Handle for one active cancellation scope."""

    def __init__(
        self,
        registry: "CancellationRegistry",
        channel: str,
        key: str | None = None,
        epoch_id: int | None = None,
        op: str | None = None,
    ) -> None:
        self._registry = registry
        self.channel = channel
        self.key = key
        self.epoch_id = epoch_id
        self.op = op
        self.signal = threading.Event()

    @property
    def cancelled(self) -> bool:
        return self.signal.is_set()

    def is_set(self) -> bool:
        return self.signal.is_set()

    def wait(self, timeout: float | None = None) -> bool:
        return self.signal.wait(timeout)

    def cancel(self) -> bool:
        return self._registry.cancel_token(self)

    def __repr__(self) -> str:
        return (
            f"CancellationToken(channel={self.channel!r}, op={self.op!r}, "
            f"key={self.key!r}, epoch_id={self.epoch_id!r}, cancelled={self.is_set()})"
        )


class CancellationRegistry:
    """Active cancellation tokens with channel/key/epoch scoping."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._tokens: list[CancellationToken] = []

    def _cancel_locked(self, token: CancellationToken) -> None:
        token.signal.set()

    def register(
        self,
        channel: str,
        key: str | None = None,
        epoch_id: int | None = None,
        op: str | None = None,
    ) -> CancellationToken:
        channel = _validate_channel(channel)
        key = _validate_key(key)
        epoch_id = _validate_epoch(epoch_id)
        op = _validate_op(op)
        with self._lock:
            kept: list[CancellationToken] = []
            for existing in self._tokens:
                same_op = op is None or existing.op is None or existing.op == op
                same_key = key is None or existing.key is None or existing.key == key
                if existing.channel == channel and same_op and same_key:
                    self._cancel_locked(existing)
                else:
                    kept.append(existing)
            token = CancellationToken(self, channel, key, epoch_id, op)
            kept.append(token)
            self._tokens = kept
            return token

    def start(
        self,
        channel: str,
        run: Callable[[dict], Any] | None = None,
        *,
        key: str | None = None,
        epoch_id: int | None = None,
        op: str | None = None,
    ) -> Any:
        if run is not None and not callable(run):
            raise TypeError("Cancellation run must be callable")
        token = self.register(channel, key=key, epoch_id=epoch_id, op=op)
        if run is None:
            return token
        context = {
            "signal": token.signal,
            "token": token,
            "channel": token.channel,
            "op": token.op,
            "key": token.key,
            "epoch_id": token.epoch_id,
        }
        try:
            return run(context)
        finally:
            self.release(token)

    def release(self, token: CancellationToken) -> bool:
        if not isinstance(token, CancellationToken):
            raise TypeError("release requires a CancellationToken")
        with self._lock:
            try:
                self._tokens.remove(token)
            except ValueError:
                return False
            return True

    def cancel_token(self, token: CancellationToken) -> bool:
        if not isinstance(token, CancellationToken):
            raise TypeError("cancel_token requires a CancellationToken")
        with self._lock:
            try:
                self._tokens.remove(token)
            except ValueError:
                return False
            self._cancel_locked(token)
            return True

    def cancel(
        self,
        channel: str,
        epoch_id: int | None = None,
        *,
        key: str | None = None,
        op: str | None = None,
    ) -> bool:
        if not isinstance(channel, str) or len(channel) == 0:
            return False
        if epoch_id is not None and (
            isinstance(epoch_id, bool) or not isinstance(epoch_id, int)
        ):
            return False
        if key is not None and (not isinstance(key, str) or len(key) == 0):
            return False
        if op is not None and (not isinstance(op, str) or len(op) == 0):
            return False
        cancelled = False
        with self._lock:
            kept: list[CancellationToken] = []
            for token in self._tokens:
                matches = token.channel == channel
                if matches and key is not None:
                    matches = token.key == key
                if matches and op is not None:
                    matches = token.op == op
                if matches and epoch_id is not None:
                    matches = token.epoch_id == epoch_id
                if matches:
                    self._cancel_locked(token)
                    cancelled = True
                else:
                    kept.append(token)
            self._tokens = kept
        return cancelled

    def cancel_all(self) -> int:
        with self._lock:
            count = len(self._tokens)
            for token in self._tokens:
                self._cancel_locked(token)
            self._tokens = []
            return count

    def active_channels(self) -> list[str]:
        with self._lock:
            return sorted({token.channel for token in self._tokens})

    def active_tokens(self, channel: str | None = None) -> list[CancellationToken]:
        with self._lock:
            return [
                token
                for token in self._tokens
                if channel is None or token.channel == channel
            ]


def create_cancellation_registry() -> CancellationRegistry:
    return CancellationRegistry()
