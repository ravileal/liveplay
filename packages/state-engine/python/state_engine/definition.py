"""Minimal declarative statechart validation shared with the contract lint.

Pure and synchronous: no I/O, no global clock/random, no mutation of input.
"""

from __future__ import annotations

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


class StatechartError(Exception):
    def __init__(self, code: str, path: str, message: str | None = None) -> None:
        super().__init__(message or f"Invalid statechart: {code} at {path}")
        self.code = code
        self.path = path


def _is_object(value: object) -> bool:
    return isinstance(value, dict)


def _is_non_empty_string(value: object) -> bool:
    return isinstance(value, str) and len(value) > 0


def _is_payload_path(value: object) -> bool:
    if not _is_non_empty_string(value):
        return False
    parts = value.split(".")
    return len(parts) >= 2 and parts[0] == "payload" and all(parts[1:])


def _read_path(root: object, path: str) -> object:
    current = root
    for part in path.split("."):
        if not _is_object(current) or part not in current:
            return None
        current = current[part]
    return current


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
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    raise StatechartError(
        "MISSING_EFFECT_KEY",
        "key",
        f"Effect key could not be derived from {channel['keyFrom']}",
    )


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
    if isinstance(version, bool) or not isinstance(version, int) or version != 1:
        add("INVALID_CHART", "version")

    for key in chart:
        if key not in CHART_KEYS:
            add("INVALID_CHART", key)

    events: set[str] = set()
    raw_events = chart.get("events")
    if not isinstance(raw_events, list):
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
                path = f"guards.{name}"
                guard_names.add(name)
                if not _is_object(guard):
                    add("INVALID_GUARD", path)
                    continue
                for key in guard:
                    if key not in GUARD_KEYS:
                        add("INVALID_GUARD", f"{path}.{key}")
                op = guard.get("op")
                if not _is_non_empty_string(op) or op not in GUARD_OPS:
                    add("INVALID_GUARD", f"{path}.op")
                    continue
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

    state_paths: set[str] = set()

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

    def walk_states(states: dict, value_prefix: str, definition_prefix: str) -> None:
        if not _is_object(states) or len(states) == 0:
            add("INVALID_CHART", definition_prefix)
            return
        for name, state in states.items():
            value_path = f"{value_prefix}.{name}" if value_prefix else name
            definition_path = f"{definition_prefix}.{name}"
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
                    )

    raw_states = chart.get("states")
    if not _is_object(raw_states) or len(raw_states) == 0:
        add("INVALID_CHART", "states")
    else:
        walk_states(raw_states, "", "states")

    if "initial" not in chart or not _is_non_empty_string(chart.get("initial")):
        add("MISSING_INITIAL", "initial")
    elif chart.get("initial") not in state_paths:
        add("UNKNOWN_STATE", "initial")

    raw_transitions = chart.get("transitions")
    if not isinstance(raw_transitions, list):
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
