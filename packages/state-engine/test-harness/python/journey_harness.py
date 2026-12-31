"""Deterministic journey harness: scenario validation, virtual-time steps,
JSON snapshots with before/during/after checkpoints and declarative
positive/negative expectations. No real sleeps, clock or random sources.
"""

from __future__ import annotations

import copy
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from fake_clock import FakeClock

SIDES = frozenset({"client", "server", "loopback"})
PHASES = ("before", "during", "after")
REQUIRED_JOURNEY_IDS = tuple(f"J{index}" for index in range(1, 12))
CATALOG_KEYS = frozenset({"version", "journeys", "required_transitions"})
JOURNEY_KEYS = frozenset(
    {"id", "title", "sides", "scenarios", "transitions", "test_charts"}
)
TRANSITION_KEYS = frozenset({"chart", "from", "event", "target"})
SCENARIO_KEYS = frozenset(
    {
        "id",
        "side",
        "domain",
        "steps",
        "expect",
        "title",
        "description",
        "journey",
        "tags",
    }
)
STEP_KEYS = frozenset({"action", "at", "args"})
EXPECT_KEYS = frozenset({"before", "during", "after", "positive", "negative"})
RULE_KEYS = frozenset({"phase", "path", "equals", "contains", "length", "exists"})
MATCHER_KEYS = ("equals", "contains", "length", "exists")
CHECKPOINT_KEYS = frozenset({"label", "name", "phase"})
ADVANCE_KEYS = frozenset({"ms"})
JOURNEY_RE = re.compile(r"J([1-9]|1[01])")
INDEX_RE = re.compile(r"0|[1-9][0-9]*")
_MISSING = object()


class JourneyValidationError(ValueError):
    pass


class JourneyExpectationError(AssertionError):
    def __init__(self, message: str, failures: list[dict] | None = None) -> None:
        super().__init__(message)
        self.failures = list(failures or [])


class JourneyDeterminismError(AssertionError):
    pass


class JourneyExecutionError(RuntimeError):
    pass


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _clone_json(value: Any, location: str, error_cls: type[Exception]) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if _is_int(value):
        return value
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            raise error_cls(f"Non-finite number at {location}")
        return value
    if isinstance(value, list):
        return [
            _clone_json(item, f"{location}[{index}]", error_cls)
            for index, item in enumerate(value)
        ]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for key in sorted(value):
            if not isinstance(key, str):
                raise error_cls(f"Non-string object key at {location}: {key!r}")
            out[key] = _clone_json(value[key], f"{location}.{key}", error_cls)
        return out
    raise error_cls(f"Unsupported JSON value type {type(value).__name__} at {location}")


def _validate_object_keys(
    value: dict, allowed: frozenset[str], location: str, error_cls: type[Exception]
) -> None:
    for key in value:
        if key not in allowed:
            raise error_cls(f"Unknown field {location}.{key}")


def _validate_rule(rule: Any, location: str) -> None:
    if not isinstance(rule, dict):
        raise JourneyValidationError(f"{location} must be an object")
    _validate_object_keys(rule, RULE_KEYS, location, JourneyValidationError)
    path_value = rule.get("path")
    if not isinstance(path_value, str) or len(path_value) == 0:
        raise JourneyValidationError(f"{location}.path must be a non-empty string")
    if any(len(segment) == 0 for segment in path_value.split(".")):
        raise JourneyValidationError(f"{location}.path has an empty segment")
    if "phase" in rule:
        phase = rule["phase"]
        if not isinstance(phase, str) or phase not in PHASES:
            raise JourneyValidationError(
                f"{location}.phase must be one of before|during|after"
            )
    matchers = [key for key in MATCHER_KEYS if key in rule]
    if len(matchers) != 1:
        raise JourneyValidationError(
            f"{location} must declare exactly one matcher ({','.join(MATCHER_KEYS)})"
        )
    matcher = matchers[0]
    if matcher == "length":
        if not _is_int(rule["length"]) or rule["length"] < 0:
            raise JourneyValidationError(f"{location}.length must be an integer >= 0")
    elif matcher == "exists":
        if not isinstance(rule["exists"], bool):
            raise JourneyValidationError(f"{location}.exists must be a boolean")
    else:
        _clone_json(rule[matcher], f"{location}.{matcher}", JourneyValidationError)


def validate_scenario(scenario: Any) -> dict:
    if not isinstance(scenario, dict):
        raise JourneyValidationError("Scenario must be an object")
    _validate_object_keys(scenario, SCENARIO_KEYS, "scenario", JourneyValidationError)
    if not isinstance(scenario.get("id"), str) or len(scenario["id"]) == 0:
        raise JourneyValidationError("scenario.id must be a non-empty string")
    if not isinstance(scenario.get("side"), str) or scenario["side"] not in SIDES:
        raise JourneyValidationError(
            "scenario.side must be one of client|server|loopback"
        )
    if not isinstance(scenario.get("domain"), str) or len(scenario["domain"]) == 0:
        raise JourneyValidationError("scenario.domain must be a non-empty string")
    if "title" in scenario:
        if not isinstance(scenario["title"], str) or len(scenario["title"]) == 0:
            raise JourneyValidationError("scenario.title must be a non-empty string")
    if "description" in scenario and not isinstance(scenario["description"], str):
        raise JourneyValidationError("scenario.description must be a string")
    if "journey" in scenario:
        journey = scenario["journey"]
        if not isinstance(journey, str) or JOURNEY_RE.fullmatch(journey) is None:
            raise JourneyValidationError("scenario.journey must be J1..J11")
    if "tags" in scenario:
        tags = scenario["tags"]
        if not isinstance(tags, list) or any(
            not isinstance(tag, str) or len(tag) == 0 for tag in tags
        ):
            raise JourneyValidationError(
                "scenario.tags must be an array of non-empty strings"
            )
    steps = scenario.get("steps")
    if not isinstance(steps, list):
        raise JourneyValidationError("scenario.steps must be an array")
    last_at: int | None = None
    for index, step in enumerate(steps):
        location = f"scenario.steps[{index}]"
        if not isinstance(step, dict):
            raise JourneyValidationError(f"{location} must be an object")
        _validate_object_keys(step, STEP_KEYS, location, JourneyValidationError)
        action = step.get("action")
        if not isinstance(action, str) or len(action) == 0:
            raise JourneyValidationError(f"{location}.action must be a non-empty string")
        at = step.get("at")
        if not _is_int(at) or at < 0:
            raise JourneyValidationError(f"{location}.at must be an integer >= 0")
        if last_at is not None and at < last_at:
            raise JourneyValidationError(
                f"{location}.at must be non-decreasing ({at} < {last_at})"
            )
        last_at = at
        if "args" in step and not isinstance(step["args"], dict):
            raise JourneyValidationError(f"{location}.args must be an object")
    expect = scenario.get("expect")
    if not isinstance(expect, dict):
        raise JourneyValidationError("scenario.expect must be an object")
    checkpoint_labels = set(PHASES)
    for step in steps:
        if step.get("action") not in ("checkpoint", "snapshot"):
            continue
        args = step.get("args") or {}
        if not isinstance(args, dict):
            continue
        label = args.get("label", args.get("name", args.get("phase", "during")))
        if (
            isinstance(label, str)
            and len(label) > 0
            and label not in ("before", "after")
        ):
            checkpoint_labels.add(label)
    for key in expect:
        if key in EXPECT_KEYS:
            continue
        if key not in checkpoint_labels:
            raise JourneyValidationError(f"Unknown field scenario.expect.{key}")
    for phase in PHASES:
        if phase in expect and not isinstance(expect[phase], dict):
            raise JourneyValidationError(f"scenario.expect.{phase} must be an object")
    for key, value in expect.items():
        if key in EXPECT_KEYS:
            continue
        if not isinstance(value, dict):
            raise JourneyValidationError(f"scenario.expect.{key} must be an object")
    for kind in ("positive", "negative"):
        if kind not in expect:
            continue
        rules = expect[kind]
        if not isinstance(rules, list):
            raise JourneyValidationError(f"scenario.expect.{kind} must be an array")
        for index, rule in enumerate(rules):
            _validate_rule(rule, f"scenario.expect.{kind}[{index}]")
    return scenario


def _resolve_path(root: Any, path_value: str) -> tuple[bool, Any]:
    current = root
    for segment in path_value.split("."):
        if isinstance(current, list):
            if INDEX_RE.fullmatch(segment) is None:
                return False, None
            index = int(segment)
            if index >= len(current):
                return False, None
            current = current[index]
            continue
        if isinstance(current, dict):
            if segment not in current:
                return False, None
            current = current[segment]
            continue
        return False, None
    return True, current


def _json_equal(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left == right
    if _is_number(left) and _is_number(right):
        return left == right
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            _json_equal(a, b) for a, b in zip(left, right)
        )
    if isinstance(left, dict) and isinstance(right, dict):
        return set(left) == set(right) and all(
            _json_equal(left[key], right[key]) for key in left
        )
    if type(left) is not type(right):
        return False
    return left == right


def _display(value: Any) -> str:
    if value is _MISSING:
        return "<missing>"
    try:
        return json.dumps(value, sort_keys=True, ensure_ascii=False)
    except (TypeError, ValueError):
        return repr(value)


def _match_partial(expected: Any, actual: Any, location: str, mismatches: list[dict]) -> None:
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            mismatches.append(
                {"path": location, "expected": expected, "actual": actual, "detail": "expected object"}
            )
            return
        for key in sorted(expected):
            path_value = f"{location}.{key}"
            if key not in actual:
                mismatches.append(
                    {
                        "path": path_value,
                        "expected": expected[key],
                        "actual": _MISSING,
                        "detail": "missing key",
                    }
                )
                continue
            _match_partial(expected[key], actual[key], path_value, mismatches)
        return
    if isinstance(expected, list):
        if not isinstance(actual, list):
            mismatches.append(
                {"path": location, "expected": expected, "actual": actual, "detail": "expected array"}
            )
            return
        if len(expected) != len(actual):
            mismatches.append(
                {
                    "path": location,
                    "expected": len(expected),
                    "actual": len(actual),
                    "detail": "array length mismatch",
                }
            )
        for index in range(min(len(expected), len(actual))):
            _match_partial(expected[index], actual[index], f"{location}[{index}]", mismatches)
        return
    if not _json_equal(expected, actual):
        mismatches.append(
            {"path": location, "expected": expected, "actual": actual, "detail": "value mismatch"}
        )


def _evaluate_rule(snapshot: dict, rule: dict) -> dict:
    found, value = _resolve_path(snapshot, rule["path"])
    matcher = next(key for key in MATCHER_KEYS if key in rule)
    if matcher == "exists":
        return {
            "matcher": matcher,
            "ok": found == rule["exists"],
            "actual": found,
            "expected": rule["exists"],
        }
    if matcher == "equals":
        return {
            "matcher": matcher,
            "ok": found and _json_equal(value, rule["equals"]),
            "actual": value if found else _MISSING,
            "expected": rule["equals"],
        }
    if matcher == "contains":
        ok = False
        if found:
            if isinstance(value, list):
                ok = any(_json_equal(item, rule["contains"]) for item in value)
            elif isinstance(value, str) and isinstance(rule["contains"], str):
                ok = rule["contains"] in value
        return {
            "matcher": matcher,
            "ok": ok,
            "actual": value if found else _MISSING,
            "expected": {"contains": rule["contains"]},
        }
    size: int | None = None
    if found:
        if isinstance(value, (str, list)):
            size = len(value)
        elif isinstance(value, dict):
            size = len(value)
    return {
        "matcher": matcher,
        "ok": size is not None and size == rule["length"],
        "actual": size if size is not None else (value if found else _MISSING),
        "expected": rule["length"],
    }


def check_scenario_expectations(scenario: dict, result: dict) -> None:
    validate_scenario(scenario)
    if not isinstance(result, dict) or not isinstance(result.get("snapshots"), dict):
        raise JourneyValidationError(
            "check_scenario_expectations requires result.snapshots"
        )
    snapshots = result["snapshots"]
    failures: list[dict] = []
    extra_phases = sorted(
        key
        for key in scenario["expect"]
        if key not in EXPECT_KEYS and key not in PHASES
    )
    for phase in (*PHASES, *extra_phases):
        expected = scenario["expect"].get(phase)
        if expected is None:
            continue
        actual = snapshots.get(phase)
        if actual is None:
            failures.append(
                {"kind": f"snapshot.{phase}", "path": phase, "message": f"missing snapshot {phase}"}
            )
            continue
        mismatches: list[dict] = []
        _match_partial(expected, actual, phase, mismatches)
        for mismatch in mismatches:
            failures.append(
                {
                    "kind": f"snapshot.{phase}",
                    "path": mismatch["path"],
                    "message": (
                        f"snapshot {phase} mismatch at {mismatch['path']}: "
                        f"expected {_display(mismatch['expected'])}, "
                        f"actual {_display(mismatch['actual'])} ({mismatch['detail']})"
                    ),
                }
            )
    for kind in ("positive", "negative"):
        rules = scenario["expect"].get(kind, [])
        for index, rule in enumerate(rules):
            phase = rule.get("phase", "after")
            snapshot = snapshots.get(phase)
            if snapshot is None:
                failures.append(
                    {
                        "kind": kind,
                        "path": f"{phase}.{rule['path']}",
                        "message": f"missing snapshot {phase} for {kind} rule {index}",
                    }
                )
                continue
            evaluated = _evaluate_rule(snapshot, rule)
            passed = evaluated["ok"] if kind == "positive" else not evaluated["ok"]
            if not passed:
                failures.append(
                    {
                        "kind": kind,
                        "path": f"{phase}.{rule['path']}",
                        "message": (
                            f"{kind} rule {index} failed at {phase}.{rule['path']} "
                            f"({evaluated['matcher']}): expected "
                            f"{_display(evaluated['expected'])}, actual "
                            f"{_display(evaluated['actual'])}"
                        ),
                    }
                )
    if failures:
        message = (
            f"Scenario {scenario['id']} expectation failed: "
            + "; ".join(failure["message"] for failure in failures)
        )
        raise JourneyExpectationError(message, failures)


@dataclass
class ActionContext:
    scenario: dict
    clock: FakeClock
    env: Any
    snapshots: dict
    steps: list
    step: dict
    index: int
    _capture_fn: Callable[[str], dict]

    def capture(self, name: str) -> dict:
        return self._capture_fn(name)


def _env_value(env: Any, name: str, default: Any = _MISSING) -> Any:
    if isinstance(env, dict):
        return env.get(name, default)
    return getattr(env, name, default)


def _builtin_actions() -> dict[str, Callable[[ActionContext, dict], Any]]:
    def checkpoint(ctx: ActionContext, args: dict, action_name: str) -> str:
        if not isinstance(args, dict):
            raise JourneyExecutionError(f"{action_name} args must be an object")
        for key in args:
            if key not in CHECKPOINT_KEYS:
                raise JourneyExecutionError(
                    f"{action_name} unknown args field {key}"
                )
        values = [args[key] for key in ("label", "name", "phase") if key in args]
        if len({json.dumps(value, sort_keys=True) for value in values}) > 1:
            raise JourneyExecutionError(
                f"{action_name} label/name/phase must agree when multiple are set"
            )
        label = values[0] if values else "during"
        if not isinstance(label, str) or len(label) == 0:
            raise JourneyExecutionError(
                f"{action_name} label must be a non-empty string"
            )
        if label in ("before", "after"):
            raise JourneyExecutionError(f"{action_name} label {label} is reserved")
        ctx.capture(label)
        return label

    def advance(ctx: ActionContext, args: dict) -> int:
        if not isinstance(args, dict):
            raise JourneyExecutionError("advance args must be an object")
        for key in args:
            if key not in ADVANCE_KEYS:
                raise JourneyExecutionError(f"advance unknown args field {key}")
        ms = args.get("ms")
        if not _is_int(ms) or ms < 0:
            raise JourneyExecutionError("advance.ms must be an integer >= 0")
        return ctx.clock.advance(ms)

    return {
        "advance": advance,
        "checkpoint": lambda ctx, args: checkpoint(ctx, args, "checkpoint"),
        "snapshot": lambda ctx, args: checkpoint(ctx, args, "snapshot"),
    }


def run_scenario(
    scenario: dict,
    build: Callable[[dict, FakeClock], Any] | None = None,
    *,
    clock: FakeClock | None = None,
) -> dict:
    validate_scenario(scenario)
    if not callable(build):
        raise JourneyValidationError("run_scenario requires a build callable")
    active_clock = clock if clock is not None else FakeClock(0)
    try:
        env = build(scenario, active_clock)
    except Exception as exc:
        raise JourneyExecutionError(
            f"Scenario {scenario['id']}: build failed: {exc}"
        ) from exc
    snapshot_fn = _env_value(env, "snapshot")
    if not callable(snapshot_fn):
        raise JourneyExecutionError(
            f"Scenario {scenario['id']}: build must provide snapshot()"
        )
    adapter_actions = _env_value(env, "actions", {})
    if adapter_actions is _MISSING or adapter_actions is None:
        adapter_actions = {}
    if not isinstance(adapter_actions, dict):
        raise JourneyExecutionError(f"Scenario {scenario['id']}: actions must be an object")
    builtins = _builtin_actions()
    for name, action in adapter_actions.items():
        if name in builtins:
            raise JourneyValidationError(
                f"Scenario {scenario['id']}: action {name} is reserved by the harness"
            )
        if not callable(action):
            raise JourneyExecutionError(
                f"Scenario {scenario['id']}: action {name} must be callable"
            )
    actions = {**builtins, **adapter_actions}
    snapshots: dict[str, dict] = {}
    step_results: list[dict] = []

    def capture(name: str) -> dict:
        if not isinstance(name, str) or len(name) == 0:
            raise JourneyExecutionError(
                f"Scenario {scenario['id']}: checkpoint name is required"
            )
        if name in snapshots:
            raise JourneyExecutionError(
                f"Scenario {scenario['id']}: duplicate checkpoint {name}"
            )
        try:
            raw = snapshot_fn()
        except Exception as exc:
            raise JourneyExecutionError(
                f"Scenario {scenario['id']}: snapshot {name} failed: {exc}"
            ) from exc
        cloned = _clone_json(raw, f"snapshot.{name}", JourneyExecutionError)
        if not isinstance(cloned, dict):
            raise JourneyExecutionError(
                f"Scenario {scenario['id']}: snapshot {name} must be a JSON object"
            )
        snapshots[name] = cloned
        return cloned

    failure: BaseException | None = None
    try:
        capture("before")
        for index, step in enumerate(scenario["steps"]):
            now = active_clock.now()
            if step["at"] < now:
                raise JourneyExecutionError(
                    f"Scenario {scenario['id']}: step {index} ({step['action']}) "
                    f"at {step['at']} is in the past (clock now {now})"
                )
            if step["at"] > now:
                active_clock.advance(step["at"] - now)
            action_name = step["action"]
            if action_name not in actions:
                raise JourneyExecutionError(
                    f"Scenario {scenario['id']}: unknown action \"{action_name}\" "
                    f"at step {index}"
                )
            args = step.get("args", {})
            ctx = ActionContext(
                scenario=scenario,
                clock=active_clock,
                env=env,
                snapshots=snapshots,
                steps=step_results,
                step=step,
                index=index,
                _capture_fn=capture,
            )
            try:
                value = actions[action_name](ctx, args)
            except Exception as exc:
                raise JourneyExecutionError(
                    f"Scenario {scenario['id']}: action \"{action_name}\" failed "
                    f"at step {index}: {exc}"
                ) from exc
            result_value = (
                None
                if value is None
                else _clone_json(value, f"steps[{index}].result", JourneyExecutionError)
            )
            step_results.append(
                {
                    "index": index,
                    "action": action_name,
                    "at": step["at"],
                    "now": active_clock.now(),
                    "result": result_value,
                }
            )
        capture("after")
    except BaseException as exc:  # noqa: BLE001 - re-raised below after dispose
        failure = exc
    finally:
        dispose = _env_value(env, "dispose", None)
        if callable(dispose):
            try:
                dispose()
            except Exception as exc:
                if failure is None:
                    failure = JourneyExecutionError(
                        f"Scenario {scenario['id']}: dispose failed: {exc}"
                    )
    if failure is not None:
        raise failure

    result = _clone_json(
        {
            "id": scenario["id"],
            "side": scenario["side"],
            "domain": scenario["domain"],
            "snapshots": snapshots,
            "steps": step_results,
        },
        "result",
        JourneyExecutionError,
    )
    check_scenario_expectations(scenario, result)
    return result


def _first_difference(left: Any, right: Any, location: str = "$") -> tuple[str, str] | None:
    if _json_equal(left, right):
        return None
    if isinstance(left, list) or isinstance(right, list):
        if not isinstance(left, list) or not isinstance(right, list):
            return location, f"{_display(left)} != {_display(right)}"
        if len(left) != len(right):
            return location, f"array length {len(left)} != {len(right)}"
        for index, (a, b) in enumerate(zip(left, right)):
            diff = _first_difference(a, b, f"{location}[{index}]")
            if diff is not None:
                return diff
        return None
    if isinstance(left, dict) or isinstance(right, dict):
        if not isinstance(left, dict) or not isinstance(right, dict):
            return location, f"{_display(left)} != {_display(right)}"
        keys = sorted(set(left) | set(right))
        for key in keys:
            if (key in left) != (key in right):
                return f"{location}.{key}", "missing on right" if key in left else "missing on left"
            diff = _first_difference(left[key], right[key], f"{location}.{key}")
            if diff is not None:
                return diff
        return None
    return location, f"{_display(left)} != {_display(right)}"


def run_scenario_repeated(
    scenario: dict,
    build: Callable[[dict, FakeClock], Any] | None = None,
    *,
    runs: int = 2,
) -> dict:
    validate_scenario(scenario)
    if not _is_int(runs) or runs < 2:
        raise JourneyValidationError(
            "run_scenario_repeated runs must be an integer >= 2"
        )
    results: list[dict] = []
    for _ in range(runs):
        results.append(run_scenario(scenario, build=build))
    baseline = results[0]
    for index in range(1, len(results)):
        diff = _first_difference(baseline, results[index])
        if diff is not None:
            path, detail = diff
            raise JourneyDeterminismError(
                f"Scenario {scenario['id']}: run {index + 1} diverged from run 1 "
                f"at {path} ({detail})"
            )
    return {
        "runs": runs,
        "result": baseline,
        "results": results,
        "snapshots": baseline["snapshots"],
    }


def create_server_snapshot(
    bridge: Any,
    client: Any,
    worker_table: Any = None,
    keys: list[str] | str | None = None,
    clock: FakeClock | None = None,
) -> dict:
    if keys is None:
        key_list: list[str] = []
    elif isinstance(keys, str):
        key_list = [keys]
    else:
        key_list = list(keys)
    for key in key_list:
        if not isinstance(key, str) or len(key) == 0:
            raise ValueError("snapshot keys must be non-empty strings")
    state = {key: bridge.get_state(key) for key in sorted(set(key_list))}
    if worker_table is not None:
        effects = [copy.deepcopy(call["effect"]) for call in worker_table.calls]
        workers = worker_table.snapshot()
    else:
        effects = []
        workers = {"calls": [], "counts": {}, "gates": []}
    snapshot: dict[str, Any] = {
        "state": state,
        "effects": effects,
        "observer": client.snapshot(),
        "tokens": copy.deepcopy(bridge.stats()),
        "workers": workers,
    }
    if clock is not None:
        snapshot["clock"] = {"now": clock.now(), "pending": clock.pending()}
    return snapshot


def _validate_catalog_transition(transition: Any, location: str) -> None:
    if not isinstance(transition, dict):
        raise JourneyValidationError(f"{location} must be an object")
    _validate_object_keys(
        transition, TRANSITION_KEYS, location, JourneyValidationError
    )
    for field in ("chart", "from", "event", "target"):
        value = transition.get(field)
        if not isinstance(value, str) or len(value) == 0:
            raise JourneyValidationError(
                f"{location}.{field} must be a non-empty string"
            )


def _validate_non_empty_string_list(
    value: Any, location: str, *, unique: bool = False
) -> None:
    if not isinstance(value, list) or len(value) == 0:
        raise JourneyValidationError(f"{location} must be a non-empty array")
    seen: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, str) or len(item) == 0:
            raise JourneyValidationError(
                f"{location}[{index}] must be a non-empty string"
            )
        if unique and item in seen:
            raise JourneyValidationError(f"{location} duplicates {item}")
        seen.add(item)


def validate_catalog(catalog: Any) -> dict:
    if not isinstance(catalog, dict):
        raise JourneyValidationError("Catalog must be an object")
    _validate_object_keys(catalog, CATALOG_KEYS, "catalog", JourneyValidationError)
    if not _is_number(catalog.get("version")) or catalog["version"] != 1:
        raise JourneyValidationError("catalog.version must be 1")
    journeys = catalog.get("journeys")
    if not isinstance(journeys, list) or len(journeys) == 0:
        raise JourneyValidationError(
            "catalog.journeys must be a non-empty array"
        )
    required = catalog.get("required_transitions")
    if not isinstance(required, list) or len(required) == 0:
        raise JourneyValidationError(
            "catalog.required_transitions must be a non-empty array"
        )
    seen_required: set[str] = set()
    for index, transition in enumerate(required):
        location = f"catalog.required_transitions[{index}]"
        _validate_catalog_transition(transition, location)
        transition_id = ":".join(
            [
                transition["chart"],
                transition["from"],
                transition["event"],
                transition["target"],
            ]
        )
        if transition_id in seen_required:
            raise JourneyValidationError(f"{location} duplicates {transition_id}")
        seen_required.add(transition_id)

    seen_journeys: set[str] = set()
    for index, journey in enumerate(journeys):
        location = f"catalog.journeys[{index}]"
        if not isinstance(journey, dict):
            raise JourneyValidationError(f"{location} must be an object")
        _validate_object_keys(
            journey, JOURNEY_KEYS, location, JourneyValidationError
        )
        journey_id = journey.get("id")
        if not isinstance(journey_id, str) or JOURNEY_RE.fullmatch(journey_id) is None:
            raise JourneyValidationError(f"{location}.id must be J1..J11")
        if journey_id in seen_journeys:
            raise JourneyValidationError(
                f"{location}.id duplicates {journey_id}"
            )
        seen_journeys.add(journey_id)
        if not isinstance(journey.get("title"), str) or len(journey["title"]) == 0:
            raise JourneyValidationError(
                f"{location}.title must be a non-empty string"
            )
        _validate_non_empty_string_list(
            journey.get("sides"), f"{location}.sides", unique=True
        )
        for side_index, side in enumerate(journey["sides"]):
            if side not in SIDES:
                raise JourneyValidationError(
                    f"{location}.sides[{side_index}] must be one of client|server|loopback"
                )
        _validate_non_empty_string_list(
            journey.get("scenarios"), f"{location}.scenarios", unique=True
        )
        transitions = journey.get("transitions")
        if not isinstance(transitions, list):
            raise JourneyValidationError(
                f"{location}.transitions must be an array"
            )
        seen_transitions: set[str] = set()
        for transition_index, transition in enumerate(transitions):
            transition_location = (
                f"{location}.transitions[{transition_index}]"
            )
            _validate_catalog_transition(transition, transition_location)
            transition_id = ":".join(
                [
                    transition["chart"],
                    transition["from"],
                    transition["event"],
                    transition["target"],
                ]
            )
            if transition_id in seen_transitions:
                raise JourneyValidationError(
                    f"{transition_location} duplicates {transition_id}"
                )
            seen_transitions.add(transition_id)
        if "test_charts" in journey:
            _validate_non_empty_string_list(
                journey["test_charts"], f"{location}.test_charts", unique=True
            )
    return catalog


def load_catalog(directory: str | Path) -> dict:
    root = Path(directory)
    file_path = root / "catalog.json"
    try:
        parsed = json.loads(file_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise JourneyValidationError(
            f"Catalog file catalog.json is not valid JSON: {exc}"
        ) from exc
    try:
        validate_catalog(parsed)
    except JourneyValidationError as exc:
        raise JourneyValidationError(f"Catalog file catalog.json: {exc}") from exc
    return parsed


def load_scenarios(directory: str | Path, prefix: str | None = None) -> list[dict]:
    if prefix is not None and (not isinstance(prefix, str) or len(prefix) == 0):
        raise JourneyValidationError(
            "load_scenarios prefix must be a non-empty string"
        )
    root = Path(directory)
    if not root.is_dir():
        raise JourneyValidationError(
            f"load_scenarios cannot read directory {root}"
        )
    scenarios: list[dict] = []
    seen_ids: set[str] = set()
    for path in sorted(root.glob("*.json")):
        name = path.name
        if name == "catalog.json":
            continue
        if prefix is not None and not name.startswith(prefix):
            continue
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise JourneyValidationError(
                f"Scenario file {name} is not valid JSON: {exc}"
            ) from exc
        try:
            validate_scenario(parsed)
        except JourneyValidationError as exc:
            raise JourneyValidationError(f"Scenario file {name}: {exc}") from exc
        scenario_id = parsed["id"]
        if scenario_id in seen_ids:
            raise JourneyValidationError(
                f"Scenario file {name}: duplicate scenario id {scenario_id}"
            )
        seen_ids.add(scenario_id)
        scenarios.append(parsed)
    return scenarios
