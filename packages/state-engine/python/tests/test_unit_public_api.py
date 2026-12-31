from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import tomllib
import types
from pathlib import Path

import pytest

import state_engine

TESTS_DIR = Path(__file__).resolve().parent
PYTHON_DIR = TESTS_DIR.parent
MODULE_ROOT = PYTHON_DIR.parent
PYPROJECT = PYTHON_DIR / "pyproject.toml"
README = MODULE_ROOT / "README.md"

ALLOWED_EXPORTS = (
    "CancellationRegistry",
    "CancellationToken",
    "Definition",
    "ProtocolError",
    "ServerBridge",
    "SingleFlight",
    "SingleFlightCancelled",
    "SingleFlightClosed",
    "StatechartError",
    "Strategies",
    "Strategy",
    "StrategyNotFound",
    "Ticket",
    "bump_epoch",
    "create_cancellation_registry",
    "create_definition",
    "create_reducer",
    "create_server_bridge",
    "create_single_flight",
    "create_strategies",
    "initial_state",
    "is_current_epoch",
    "load_definition",
    "parse_cancel",
    "parse_request",
    "parse_response",
    "player_strategies",
    "serialize_cancel",
    "serialize_request",
    "serialize_response",
    "server_strategies",
    "state_path",
    "validate_cancel",
    "validate_request",
    "validate_response",
    "validate_statechart",
)


def assert_public_surface(exported_names: object, allowed: tuple[str, ...]) -> None:
    names = list(exported_names)  # type: ignore[arg-type]
    allowed_set = set(allowed)
    unexpected = sorted({name for name in names if name not in allowed_set})
    if unexpected:
        raise AssertionError("UNDOCUMENTED_EXPORT: " + ", ".join(unexpected))
    missing = sorted(allowed_set - set(names))
    if missing:
        raise AssertionError("MISSING_EXPORT: " + ", ".join(missing))
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        raise AssertionError("DUPLICATE_EXPORT: " + ", ".join(duplicates))


def test_public_api_exposes_exactly_the_frozen_export_list() -> None:
    assert tuple(state_engine.__all__) == ALLOWED_EXPORTS
    assert_public_surface(state_engine.__all__, ALLOWED_EXPORTS)
    public_symbols = sorted(
        name
        for name, value in vars(state_engine).items()
        if not name.startswith("_") and not isinstance(value, types.ModuleType)
    )
    assert public_symbols == list(ALLOWED_EXPORTS)
    for name in ALLOWED_EXPORTS:
        assert hasattr(state_engine, name), name


def test_public_api_surface_check_rejects_accidental_and_missing_exports() -> None:
    with pytest.raises(AssertionError, match="UNDOCUMENTED_EXPORT: accidental_helper"):
        assert_public_surface(ALLOWED_EXPORTS + ("accidental_helper",), ALLOWED_EXPORTS)
    with pytest.raises(AssertionError, match="MISSING_EXPORT: CancellationRegistry"):
        assert_public_surface(ALLOWED_EXPORTS[1:], ALLOWED_EXPORTS)
    with pytest.raises(AssertionError, match="DUPLICATE_EXPORT: Ticket"):
        assert_public_surface(ALLOWED_EXPORTS + ("Ticket",), ALLOWED_EXPORTS)


def test_every_public_export_is_documented_in_module_readme() -> None:
    readme = README.read_text(encoding="utf-8")
    for name in ALLOWED_EXPORTS:
        assert f"`{name}`" in readme, f"README.md must document public export: {name}"


def test_package_metadata_freezes_name_version_contract_version_and_deps() -> None:
    data = tomllib.loads(PYPROJECT.read_text(encoding="utf-8"))
    assert data["project"]["name"] == "state-engine"
    assert data["project"]["version"] == "0.1.0"
    assert data["project"]["requires-python"] == ">=3.12"
    assert data["project"]["dependencies"] == []
    assert data["build-system"]["requires"] == ["setuptools>=61"]
    assert data["build-system"]["build-backend"] == "setuptools.build_meta"
    assert data["tool"]["state-engine"]["contractVersion"] == 1


def test_clean_process_imports_package_with_pythonpath_outside_repository() -> None:
    script = (
        "import json, state_engine\n"
        "bumped = state_engine.bump_epoch("
        "{'value': 'idle', 'context': {}, 'epochId': 0})\n"
        "registry = state_engine.create_strategies({})\n"
        "print(json.dumps({"
        "'all': list(state_engine.__all__), "
        "'epoch': bumped['epochId'], "
        "'has_render': callable(getattr(registry, 'render', None))"
        "}))\n"
    )
    with tempfile.TemporaryDirectory(prefix="state-engine-py-import-") as temp_dir:
        env = dict(os.environ)
        env["PYTHONPATH"] = str(PYTHON_DIR)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        result = subprocess.run(
            [sys.executable, "-c", script],
            cwd=temp_dir,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
    parsed = json.loads(result.stdout)
    assert parsed == {
        "all": list(ALLOWED_EXPORTS),
        "epoch": 1,
        "has_render": True,
    }
