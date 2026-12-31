"""Epoch guard and increment helpers for the pure state-engine reducer.

Pure and synchronous: no clock, random source, timers or I/O.
"""

from __future__ import annotations

import copy
import math


def _is_dict(value: object) -> bool:
    return isinstance(value, dict)


def normalize_epoch_id(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer() or value < 0:
            return None
        return int(value)
    return None


def _epochs_equal(left: object, right: object) -> bool:
    left_epoch = normalize_epoch_id(left)
    right_epoch = normalize_epoch_id(right)
    return left_epoch is not None and right_epoch is not None and left_epoch == right_epoch


def is_current_epoch(state: object, event: object) -> bool:
    if not _is_dict(event):
        return True
    if "epochId" not in event:
        return True
    state_epoch = state.get("epochId") if _is_dict(state) else None
    return _epochs_equal(event["epochId"], state_epoch)


def bump_epoch(state: object) -> dict:
    if not _is_dict(state):
        raise TypeError("State must be a dict")
    epoch = normalize_epoch_id(state.get("epochId"))
    if epoch is None:
        raise TypeError("State epochId must be a non-negative integer")
    context = state.get("context")
    return {
        "value": state.get("value"),
        "context": copy.deepcopy(context) if _is_dict(context) else {},
        "epochId": epoch + 1,
    }
