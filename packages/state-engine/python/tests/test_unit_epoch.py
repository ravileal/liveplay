from __future__ import annotations

import ast
import copy
import math
from pathlib import Path

import pytest

from state_engine.epoch import bump_epoch, is_current_epoch

PYTHON_ROOT = Path(__file__).resolve().parents[1]
EPOCH_FILE = PYTHON_ROOT / "state_engine" / "epoch.py"


def state(value: str = "ready.playing", epoch_id: int = 2, context: dict | None = None) -> dict:
    return {
        "value": value,
        "context": {"nested": {"count": 1}} if context is None else context,
        "epochId": epoch_id,
    }


def test_is_current_epoch_accepts_equal_epochs_and_intention_events() -> None:
    current = state()
    before = copy.deepcopy(current)

    assert is_current_epoch(current, {"type": "SEEK", "payload": {"position": 1}}) is True
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": 2}) is True
    assert is_current_epoch(current, {"type": "SEEK", "epochId": 2, "payload": {"position": 1}}) is True

    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": 0}) is False
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": 1}) is False
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": 3}) is False
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": "2"}) is False
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": None}) is False
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": 2.5}) is False
    assert is_current_epoch(current, {"type": "MANIFEST_READY", "epochId": True}) is False
    assert current == before


def test_is_current_epoch_tolerates_malformed_events_without_throwing() -> None:
    current = state("idle", 0, {})
    assert is_current_epoch(current, None) is True
    assert is_current_epoch(current, "SEEK") is True
    assert is_current_epoch(current, {}) is True
    assert is_current_epoch(current, {"type": "X", "epochId": 0}) is True
    assert is_current_epoch(current, {"type": "X", "epochId": 1}) is False


def test_bump_epoch_returns_fresh_state_with_incremented_epoch_and_copied_context() -> None:
    original = state("seeking.requesting", 0)
    before = copy.deepcopy(original)

    bumped = bump_epoch(original)
    assert bumped == {
        "value": "seeking.requesting",
        "context": {"nested": {"count": 1}},
        "epochId": 1,
    }
    assert bumped is not original
    assert bumped["context"] is not original["context"]
    assert bumped["context"]["nested"] is not original["context"]["nested"]

    assert original == before
    bumped["context"]["nested"]["count"] = 99
    assert original["context"]["nested"]["count"] == 1

    second = bump_epoch(bumped)
    assert second["epochId"] == 2
    assert bumped["epochId"] == 1
    assert bump_epoch(bump_epoch(original)) == bump_epoch(bump_epoch(before))


def test_is_current_epoch_compares_only_valid_integral_numeric_epochs() -> None:
    def with_epoch(epoch_id: object) -> dict:
        return {"value": "idle", "context": {}, "epochId": epoch_id}

    assert is_current_epoch(with_epoch(2), {"type": "X", "epochId": 2.0}) is True
    assert is_current_epoch(with_epoch(2.0), {"type": "X", "epochId": 2}) is True
    assert is_current_epoch(with_epoch(2.0), {"type": "X", "epochId": 2.0}) is True
    assert is_current_epoch(with_epoch(0.0), {"type": "X", "epochId": 0}) is True

    for bad in (2.5, -1, -2.5, math.nan, math.inf, -math.inf, True, False, "2", None):
        assert (
            is_current_epoch(with_epoch(bad), {"type": "X", "epochId": bad}) is False
        ), f"state/event epochId {bad!r} must not match"
    assert is_current_epoch(with_epoch(2), {"type": "X", "epochId": 2.5}) is False
    assert is_current_epoch(with_epoch(2), {"type": "X", "epochId": -2}) is False
    assert is_current_epoch(with_epoch(2), {"type": "X", "epochId": math.nan}) is False
    assert is_current_epoch(with_epoch(2), {"type": "X", "epochId": True}) is False


def test_bump_epoch_normalizes_integral_numeric_epochs_and_rejects_invalid() -> None:
    original = {"value": "idle", "context": {"nested": {"count": 1}}, "epochId": 2.0}
    bumped = bump_epoch(original)
    assert bumped == {
        "value": "idle",
        "context": {"nested": {"count": 1}},
        "epochId": 3,
    }
    assert type(bumped["epochId"]) is int
    assert bumped is not original
    assert bumped["context"] is not original["context"]
    assert original["epochId"] == 2.0

    for bad in (-1, 2.5, math.nan, math.inf, -math.inf, True, False, "2", None, {}, []):
        malformed = {"value": "idle", "context": {"keep": True}, "epochId": bad}
        before_repr = repr(malformed)
        with pytest.raises(TypeError):
            bump_epoch(malformed)
        assert repr(malformed) == before_repr


def test_epoch_source_stays_free_of_clock_random_timers_and_io() -> None:
    source = EPOCH_FILE.read_text(encoding="utf-8")
    tree = ast.parse(source)
    allowed_modules = {"copy", "math", "definition", "epoch", "__future__"}
    forbidden_names = {
        "open",
        "eval",
        "exec",
        "compile",
        "__import__",
        "threading",
        "socket",
        "random",
        "time",
        "datetime",
        "setTimeout",
        "setInterval",
    }
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert alias.name.split(".")[0] in allowed_modules, alias.name
        if isinstance(node, ast.ImportFrom):
            assert (node.module or "").split(".")[0] in allowed_modules, node.module
        if isinstance(node, ast.Name):
            assert node.id not in forbidden_names, node.id
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
            assert node.value.id not in forbidden_names, node.value.id

    for token in ("Math.random", "setTimeout", "threading", "socket", "open("):
        assert token not in source
