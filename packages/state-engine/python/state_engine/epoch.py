"""Epoch guard and increment helpers for the pure state-engine reducer.

Pure and synchronous: no clock, random source, timers or I/O.
"""

from __future__ import annotations

import copy


def _is_dict(value: object) -> bool:
    return isinstance(value, dict)


def _epochs_equal(left: object, right: object) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return False
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    return False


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
    epoch = state.get("epochId")
    if isinstance(epoch, bool) or not isinstance(epoch, int) or epoch < 0:
        raise TypeError("State epochId must be a non-negative integer")
    context = state.get("context")
    return {
        "value": state.get("value"),
        "context": copy.deepcopy(context) if _is_dict(context) else {},
        "epochId": epoch + 1,
    }
