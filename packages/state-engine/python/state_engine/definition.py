"""Declarative statechart validation and definition loading shared with the contract lint.

Pure and synchronous except for the loader's read-only file access: no clock/random,
no mutation of input.
"""

from __future__ import annotations

import copy
import json
import math
from dataclasses import dataclass
from pathlib import Path

CHART_KEYS = {
    "id",
    "version",
    "initial",
    "events",
    "channels",
    "guards",
    "states",
    "transitions",
}
STATE_KEYS = {"initial", "history", "entry", "exit", "substates"}
TRANSITION_KEYS = {"from", "event", "guard", "target", "startsEpoch", "effects"}
EFFECT_KEYS = {"op", "channel", "key", "args"}
GUARD_KEYS = {"op", "path", "value", "values"}
GUARD_OPS = {"eq", "ne", "exists", "in"}
SEGMENT_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_"
)


class StatechartError(Exception):
    def __init__(self, code: str, path: str, message: str | None = None) -> None:
        self.message = message or f"Invalid statechart: {code} at {path}"
        super().__init__(self.message)
        self.code = code
        self.path = path


@dataclass(frozen=True)
class Definition:
    charts: dict
    guards: dict
    contract_version: int = 1


def _is_object(value: object) -> bool:
    return isinstance(value, dict)


def _is_non_empty_string(value: object) -> bool:
    return isinstance(value, str) and len(value) > 0


def _is_payload_path(value: object) -> bool:
    if not _is_non_empty_string(value):
        return False
    parts = value.split(".")
    return (
        len(parts) >= 2
        and parts[0] == "payload"
        and all(part and all(char in SEGMENT_CHARS for char in part) for part in parts[1:])
    )


def _read_path(root: object, path: str) -> object:
    current = root
    for part in path.split("."):
        if not _is_object(current) or part not in current:
            return None
        current = current[part]
    return current


def _format_number(value: int | float) -> str:
    """Format a finite number like ECMAScript Number::toString (JS String(value))."""
    try:
        number = float(value)
    except OverflowError:
        raise ValueError("non-finite number") from None
    if not math.isfinite(number):
        raise ValueError("non-finite number")
    if number == 0:
        return "0"
    sign = "-" if number < 0 else ""
    text = repr(abs(number))
    if "e" in text:
        mantissa, exponent_text = text.split("e", 1)
        exponent = int(exponent_text)
    elif "E" in text:
        mantissa, exponent_text = text.split("E", 1)
        exponent = int(exponent_text)
    else:
        mantissa, exponent = text, 0
    if "." in mantissa:
        int_part, frac_part = mantissa.split(".", 1)
        digits = int_part + frac_part
        point_pos = len(int_part) + exponent
    else:
        digits = mantissa
        point_pos = len(mantissa) + exponent
    leading_zeros = len(digits) - len(digits.lstrip("0"))
    if leading_zeros:
        digits = digits[leading_zeros:]
        point_pos -= leading_zeros
    digits = digits.rstrip("0") or "0"
    k = len(digits)
    n = point_pos
    if k <= n <= 21:
        body = digits + "0" * (n - k)
    elif 0 < n <= 21:
        body = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        body = "0." + "0" * (-n) + digits
    else:
        exponent_value = n - 1
        exp_sign = "+" if exponent_value >= 0 else "-"
        if k == 1:
            body = f"{digits}e{exp_sign}{abs(exponent_value)}"
        else:
            body = f"{digits[0]}.{digits[1:]}e{exp_sign}{abs(exponent_value)}"
    return sign + body


def resolve_effect_key(effect: object, channels: object, event: object) -> str:
    if _is_object(effect) and _is_non_empty_string(effect.get("key")):
        return effect["key"]
    channel = None
    if (
        _is_object(effect)
        and _is_non_empty_string(effect.get("channel"))
        and _is_object(channels)
        and effect["channel"] in channels
    ):
        channel = channels[effect["channel"]]
    if not _is_object(channel) or not _is_non_empty_string(channel.get("keyFrom")):
        raise StatechartError(
            "MISSING_EFFECT_KEY",
            "key",
            "Effect has no key and its channel has no keyFrom",
        )
    value = _read_path(event if _is_object(event) else {}, channel["keyFrom"])
    if isinstance(value, str) and len(value) > 0:
        return value
    if isinstance(value, bool):
        pass
    elif isinstance(value, (int, float)):
        try:
            return _format_number(value)
        except ValueError:
            pass
    raise StatechartError(
        "MISSING_EFFECT_KEY",
        "key",
        f"Effect key could not be derived from {channel['keyFrom']}",
    )


def _check_guard(guard: object, path: str, add) -> None:
    if not _is_object(guard):
        add("INVALID_GUARD", path)
        return
    for key in guard:
        if key not in GUARD_KEYS:
            add("INVALID_GUARD", f"{path}.{key}")
    op = guard.get("op")
    if not _is_non_empty_string(op) or op not in GUARD_OPS:
        add("INVALID_GUARD", f"{path}.op")
        return
    if not _is_non_empty_string(guard.get("path")):
        add("INVALID_GUARD", f"{path}.path")
    if op in ("eq", "ne"):
        if "value" not in guard:
            add("INVALID_GUARD", f"{path}.value")
        if "values" in guard:
            add("INVALID_GUARD", f"{path}.values")
    elif op == "exists":
        if "value" in guard:
            add("INVALID_GUARD", f"{path}.value")
        if "values" in guard:
            add("INVALID_GUARD", f"{path}.values")
    elif op == "in":
        if not isinstance(guard.get("values"), list):
            add("INVALID_GUARD", f"{path}.values")
        if "value" in guard:
            add("INVALID_GUARD", f"{path}.value")


def parse_chart_json(text: str) -> object:
    def object_hook(pairs: list[tuple[str, object]]) -> dict:
        result: dict = {}
        for key, value in pairs:
            if key in result:
                raise StatechartError("DUPLICATE_KEY", key, f"Duplicate key {key}")
            result[key] = value
        return result

    def reject_constant(token: str) -> object:
        raise StatechartError("INVALID_JSON", "$", f"Invalid JSON: {token}")

    if not isinstance(text, str):
        raise StatechartError("INVALID_JSON", "$", "Invalid JSON: source must be a string")
    try:
        return json.loads(
            text,
            object_pairs_hook=object_hook,
            parse_constant=reject_constant,
        )
    except StatechartError:
        raise
    except (json.JSONDecodeError, ValueError) as exc:
        raise StatechartError("INVALID_JSON", "$", f"Invalid JSON: {exc}") from exc


def lint_statechart(chart: object) -> list[dict]:
    issues: list[dict] = []

    def add(code: str, path: str) -> None:
        issues.append({"code": code, "path": path})

    if not _is_object(chart):
        add("INVALID_CHART", "$")
        return issues

    if not _is_non_empty_string(chart.get("id")):
        add("INVALID_CHART", "id")
    version = chart.get("version")
    if (
        isinstance(version, bool)
        or not isinstance(version, (int, float))
        or (isinstance(version, float) and not math.isfinite(version))
        or version != 1
    ):
        add("INVALID_CHART", "version")

    for key in chart:
        if key not in CHART_KEYS:
            add("INVALID_CHART", key)

    events: set[str] = set()
    raw_events = chart.get("events")
    if not isinstance(raw_events, list) or len(raw_events) == 0:
        add("INVALID_CHART", "events")
    else:
        for index, event_name in enumerate(raw_events):
            if not _is_non_empty_string(event_name):
                add("INVALID_CHART", f"events[{index}]")
            elif event_name in events:
                add("DUPLICATE_EVENT", f"events[{index}]")
            else:
                events.add(event_name)

    channels: dict = {}
    raw_channels = chart.get("channels")
    if not _is_object(raw_channels):
        add("INVALID_CHART", "channels")
    else:
        for name, definition in raw_channels.items():
            path = f"channels.{name}"
            if not _is_object(definition):
                add("INVALID_CHART", path)
                continue
            for key in definition:
                if key != "keyFrom":
                    add("INVALID_CHART", f"{path}.{key}")
            if "keyFrom" in definition and not _is_payload_path(definition["keyFrom"]):
                add("INVALID_CHART", f"{path}.keyFrom")
            channels[name] = definition

    guard_names: set[str] = set()
    if "guards" in chart:
        raw_guards = chart.get("guards")
        if not _is_object(raw_guards):
            add("INVALID_CHART", "guards")
        else:
            for name, guard in raw_guards.items():
                guard_names.add(name)
                _check_guard(guard, f"guards.{name}", add)

    state_paths: set[str] = set()
    seen_containers: set[int] = set()

    def validate_effect(effect: object, path: str) -> None:
        if not _is_object(effect):
            add("INVALID_CHART", path)
            return
        for key in effect:
            if key not in EFFECT_KEYS:
                add("INVALID_CHART", f"{path}.{key}")
        if not _is_non_empty_string(effect.get("op")):
            add("MISSING_EFFECT_OP", f"{path}.op")
        channel = effect.get("channel")
        if not _is_non_empty_string(channel) or channel not in channels:
            add("UNKNOWN_CHANNEL", f"{path}.channel")
        elif "key" in effect:
            if not _is_non_empty_string(effect.get("key")):
                add("INVALID_CHART", f"{path}.key")
        elif not _is_non_empty_string(channels[channel].get("keyFrom")):
            add("MISSING_EFFECT_KEY", f"{path}.key")
        if "args" in effect and not _is_object(effect.get("args")):
            add("INVALID_CHART", f"{path}.args")

    def validate_effects(effects: object, path: str) -> None:
        if not isinstance(effects, list):
            add("INVALID_CHART", path)
            return
        for index, effect in enumerate(effects):
            validate_effect(effect, f"{path}[{index}]")

    def walk_states(
        states: object,
        value_prefix: str,
        definition_prefix: str,
        ancestor_names: set[str],
    ) -> None:
        if not _is_object(states) or len(states) == 0:
            add("INVALID_CHART", definition_prefix)
            return
        container_id = id(states)
        if container_id in seen_containers:
            add("HIERARCHY_CYCLE", definition_prefix)
            return
        seen_containers.add(container_id)
        try:
            for name, state in states.items():
                value_path = f"{value_prefix}.{name}" if value_prefix else str(name)
                definition_path = f"{definition_prefix}.{name}"
                if not _is_non_empty_string(name) or "." in name:
                    add("INVALID_CHART", definition_path)
                    continue
                if name in ancestor_names:
                    add("HIERARCHY_CYCLE", definition_path)
                    continue
                state_paths.add(value_path)
                if not _is_object(state):
                    add("INVALID_CHART", definition_path)
                    continue
                for key in state:
                    if key not in STATE_KEYS:
                        add("INVALID_CHART", f"{definition_path}.{key}")
                if "history" in state and not isinstance(state.get("history"), bool):
                    add("INVALID_CHART", f"{definition_path}.history")
                if "entry" in state:
                    validate_effects(state["entry"], f"{definition_path}.entry")
                if "exit" in state:
                    validate_effects(state["exit"], f"{definition_path}.exit")
                if "initial" in state and not _is_non_empty_string(state.get("initial")):
                    add("INVALID_CHART", f"{definition_path}.initial")
                if "substates" in state:
                    substates = state.get("substates")
                    if not _is_object(substates) or len(substates) == 0:
                        add("INVALID_CHART", f"{definition_path}.substates")
                    else:
                        if not _is_non_empty_string(state.get("initial")):
                            add("MISSING_INITIAL", f"{definition_path}.initial")
                        elif state.get("initial") not in substates:
                            add("UNKNOWN_STATE", f"{definition_path}.initial")
                        walk_states(
                            substates,
                            value_path,
                            f"{definition_path}.substates",
                            ancestor_names | {name},
                        )
        finally:
            seen_containers.discard(container_id)

    raw_states = chart.get("states")
    if not _is_object(raw_states) or len(raw_states) == 0:
        add("INVALID_CHART", "states")
    else:
        walk_states(raw_states, "", "states", set())

    if "initial" not in chart or not _is_non_empty_string(chart.get("initial")):
        add("MISSING_INITIAL", "initial")
    elif chart.get("initial") not in state_paths:
        add("UNKNOWN_STATE", "initial")

    raw_transitions = chart.get("transitions")
    if not isinstance(raw_transitions, list) or len(raw_transitions) == 0:
        add("INVALID_CHART", "transitions")
    else:
        seen_transitions: set[tuple[str, str, str]] = set()
        for index, transition in enumerate(raw_transitions):
            path = f"transitions[{index}]"
            if not _is_object(transition):
                add("INVALID_CHART", path)
                continue
            for key in transition:
                if key not in TRANSITION_KEYS:
                    add("INVALID_CHART", f"{path}.{key}")
            source = transition.get("from")
            if not _is_non_empty_string(source):
                add("INVALID_CHART", f"{path}.from")
            elif source not in state_paths:
                add("UNKNOWN_STATE", f"{path}.from")
            event_name = transition.get("event")
            if not _is_non_empty_string(event_name):
                add("INVALID_CHART", f"{path}.event")
            elif event_name not in events:
                add("UNKNOWN_EVENT", f"{path}.event")
            target = transition.get("target")
            if not _is_non_empty_string(target):
                add("INVALID_CHART", f"{path}.target")
            elif target not in state_paths:
                add("UNKNOWN_TARGET", f"{path}.target")
            if "guard" in transition:
                guard_name = transition.get("guard")
                if not _is_non_empty_string(guard_name) or guard_name not in guard_names:
                    add("UNKNOWN_GUARD", f"{path}.guard")
            if _is_non_empty_string(source) and _is_non_empty_string(event_name):
                guard_key = str(transition["guard"]) if "guard" in transition else ""
                transition_key = (source, event_name, guard_key)
                if transition_key in seen_transitions:
                    add("DUPLICATE_TRANSITION", path)
                else:
                    seen_transitions.add(transition_key)
            if "startsEpoch" in transition and not isinstance(
                transition.get("startsEpoch"), bool
            ):
                add("INVALID_CHART", f"{path}.startsEpoch")
            if "effects" in transition:
                validate_effects(transition["effects"], f"{path}.effects")

    return issues


def validate_statechart(chart: object) -> None:
    issues = lint_statechart(chart)
    if issues:
        first = issues[0]
        raise StatechartError(
            first["code"],
            first["path"],
            f"Invalid statechart: {first['code']} at {first['path']}",
        )


def create_definition(charts: object, guards: object | None = None) -> Definition:
    if _is_object(charts):
        raw_charts = list(charts.values())
    elif isinstance(charts, (list, tuple)):
        raw_charts = list(charts)
    else:
        raise StatechartError("INVALID_CHART", "charts", "Definition charts must be a list or map")
    if not raw_charts:
        raise StatechartError(
            "INVALID_CHART", "charts", "Definition requires at least one chart"
        )

    if guards is None:
        guards_map: dict = {}
    elif not _is_object(guards):
        raise StatechartError("INVALID_CHART", "guards", "Definition guards must be an object")
    else:
        issues: list[dict] = []
        for name, guard in guards.items():
            _check_guard(guard, f"guards.{name}", lambda code, path: issues.append({"code": code, "path": path}))
        if issues:
            first = issues[0]
            raise StatechartError(first["code"], first["path"])
        guards_map = copy.deepcopy(guards)

    charts_by_id: dict = {}
    for raw_chart in raw_charts:
        if not _is_object(raw_chart):
            raise StatechartError("INVALID_CHART", "$", "Chart must be an object")
        chart = copy.deepcopy(raw_chart)
        if guards_map:
            if "guards" not in chart:
                chart["guards"] = copy.deepcopy(guards_map)
            elif _is_object(chart["guards"]):
                merged = copy.deepcopy(guards_map)
                merged.update(copy.deepcopy(chart["guards"]))
                chart["guards"] = merged
        validate_statechart(chart)
        chart_id = chart["id"]
        if chart_id in charts_by_id:
            raise StatechartError(
                "DUPLICATE_CHART_ID", "id", f"Duplicate chart id: {chart_id}"
            )
        charts_by_id[chart_id] = chart
    return Definition(charts=charts_by_id, guards=guards_map)


def load_definition(contract_dir: str | Path) -> Definition:
    root = Path(contract_dir)
    charts_dir = root / "charts"
    if not charts_dir.is_dir():
        raise StatechartError(
            "MISSING_CONTRACT_FILE", "charts", f"Missing charts directory: {charts_dir}"
        )
    charts: list[object] = []
    for file in sorted(charts_dir.glob("*.json")):
        try:
            text = file.read_text(encoding="utf-8")
        except OSError as exc:
            raise StatechartError(
                "MISSING_CONTRACT_FILE", file.name, f"Could not read chart file: {file.name}"
            ) from exc
        try:
            chart = parse_chart_json(text)
        except StatechartError as exc:
            raise StatechartError(exc.code, exc.path, f"{exc.message} ({file.name})") from exc
        charts.append(chart)
    return create_definition(charts)


def state_path(definition: object, chart_id: str, path: str) -> dict:
    charts = definition.charts if isinstance(definition, Definition) else (
        definition.get("charts") if _is_object(definition) else None
    )
    if not _is_object(charts) or chart_id not in charts:
        raise StatechartError("UNKNOWN_CHART", str(chart_id), f"Unknown chart: {chart_id}")
    if not _is_non_empty_string(path):
        raise StatechartError("UNKNOWN_STATE", str(path), "State path must be a string")
    chart = charts[chart_id]
    parts = path.split(".")
    states = chart.get("states") if _is_object(chart) else None
    state = None
    for index, name in enumerate(parts):
        if not _is_object(states) or name not in states or not _is_object(states[name]):
            raise StatechartError("UNKNOWN_STATE", path, f"Unknown state: {path}")
        state = states[name]
        if index < len(parts) - 1:
            states = state.get("substates")
    assert _is_object(state)
    parent = ".".join(parts[:-1]) if len(parts) > 1 else None
    substates = state.get("substates")
    children = (
        [f"{path}.{name}" for name in substates] if _is_object(substates) else []
    )
    initial_value = state.get("initial")
    initial = f"{path}.{initial_value}" if _is_non_empty_string(initial_value) else None
    return {
        "chart_id": chart_id,
        "path": path,
        "state": state,
        "parent": parent,
        "initial": initial,
        "children": children,
    }
