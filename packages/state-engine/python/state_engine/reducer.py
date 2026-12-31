"""Pure, synchronous reducer for the declarative statecharts.

No I/O, timers, clock or random source; inputs are never mutated and every
decision carries a fresh state copy.
"""

from __future__ import annotations

import copy
from typing import Callable

from .definition import StatechartError, resolve_effect_key
from .epoch import bump_epoch, is_current_epoch


def _is_dict(value: object) -> bool:
    return isinstance(value, dict)


def _is_non_empty_string(value: object) -> bool:
    return isinstance(value, str) and len(value) > 0


def _charts_of(definition: object) -> dict:
    charts = None
    if hasattr(definition, "charts"):
        charts = definition.charts
    elif _is_dict(definition):
        charts = definition.get("charts")
    if not _is_dict(charts) or len(charts) == 0:
        raise StatechartError("INVALID_CHART", "charts", "Definition charts must be a map")
    return charts


def _state_at(chart: object, state_path: object) -> dict | None:
    if not _is_dict(chart) or not _is_non_empty_string(state_path):
        return None
    states = chart.get("states")
    state = None
    for name in state_path.split("."):
        if not _is_dict(states) or name not in states or not _is_dict(states[name]):
            return None
        state = states[name]
        states = state.get("substates")
    return state


def _resolve_leaf(chart: object, start_path: object) -> str | None:
    if not _is_non_empty_string(start_path):
        return None
    current_path = start_path
    state = _state_at(chart, current_path)
    if state is None:
        return None
    steps = 0
    while _is_dict(state.get("substates")) and len(state["substates"]) > 0:
        initial = state.get("initial")
        if (
            not _is_non_empty_string(initial)
            or initial not in state["substates"]
            or not _is_dict(state["substates"][initial])
        ):
            return None
        current_path = f"{current_path}.{initial}"
        state = state["substates"][initial]
        steps += 1
        if steps > 1024:
            return None
    return current_path


def initial_state(definition: object, chart_id: str) -> dict:
    charts = _charts_of(definition)
    if not _is_non_empty_string(chart_id) or chart_id not in charts:
        raise StatechartError("UNKNOWN_CHART", str(chart_id), f"Unknown chart: {chart_id}")
    chart = charts[chart_id]
    if not _is_dict(chart):
        raise StatechartError("INVALID_CHART", "charts", "Chart must be an object")
    initial = chart.get("initial")
    if not _is_non_empty_string(initial):
        raise StatechartError("MISSING_INITIAL", "initial", "Chart has no initial state")
    leaf = _resolve_leaf(chart, initial)
    if leaf is None:
        raise StatechartError(
            "UNKNOWN_STATE", str(initial), f"Unknown initial state: {initial}"
        )
    return {"value": leaf, "context": {}, "epochId": 0}


def _deep_equal(left: object, right: object) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return isinstance(left, bool) and isinstance(right, bool) and left is right
    if left is None or right is None:
        return left is None and right is None
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return left == right
    if isinstance(left, str) and isinstance(right, str):
        return left == right
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(
            _deep_equal(a, b) for a, b in zip(left, right)
        )
    if isinstance(left, dict) and isinstance(right, dict):
        return set(left) == set(right) and all(
            _deep_equal(left[key], right[key]) for key in left
        )
    return False


def _read_scope_path(event: dict, context: object, dotted_path: object) -> tuple[bool, object]:
    if not _is_non_empty_string(dotted_path):
        return False, None
    payload = event.get("payload")
    scope = {
        "type": event.get("type"),
        "payload": payload if _is_dict(payload) else {},
        "context": context if _is_dict(context) else {},
    }
    if "epochId" in event:
        scope["epochId"] = event["epochId"]
    current: object = scope
    for part in dotted_path.split("."):
        if not _is_dict(current) or part not in current:
            return False, None
        current = current[part]
    return True, current


def _guard_passes(chart: dict, guard_name: object, event: dict, context: object) -> bool:
    guards = chart.get("guards")
    if (
        not _is_dict(guards)
        or not _is_non_empty_string(guard_name)
        or guard_name not in guards
    ):
        return False
    guard = guards[guard_name]
    if not _is_dict(guard) or not _is_non_empty_string(guard.get("path")):
        return False
    found, value = _read_scope_path(event, context, guard["path"])
    op = guard.get("op")
    if op == "exists":
        return found and value is not None
    if op == "eq":
        return found and "value" in guard and _deep_equal(value, guard["value"])
    if op == "ne":
        if "value" not in guard:
            return False
        return (not found) or (not _deep_equal(value, guard["value"]))
    if op == "in":
        values = guard.get("values")
        if not found or not isinstance(values, list):
            return False
        return any(_deep_equal(value, item) for item in values)
    return False


def _ancestors(state_path: str) -> list[str]:
    parts = state_path.split(".")
    return [".".join(parts[:end]) for end in range(len(parts), 0, -1)]


def _find_transition(
    chart: dict, state_path: str, event: dict, context: object
) -> dict | None:
    transitions = chart.get("transitions")
    if not isinstance(transitions, list):
        return None
    for from_path in _ancestors(state_path):
        for transition in transitions:
            if not _is_dict(transition):
                continue
            if transition.get("from") != from_path or transition.get("event") != event["type"]:
                continue
            if "guard" in transition and not _guard_passes(
                chart, transition.get("guard"), event, context
            ):
                continue
            return transition
    return None


def _has_transition_for_event(chart: dict, state_path: str, event_type: str) -> bool:
    transitions = chart.get("transitions")
    if not isinstance(transitions, list):
        return False
    ancestors = _ancestors(state_path)
    return any(
        _is_dict(transition)
        and transition.get("event") == event_type
        and transition.get("from") in ancestors
        for transition in transitions
    )


def _chain_of(state_path: str) -> list[str]:
    parts = state_path.split(".")
    return [".".join(parts[: end + 1]) for end in range(len(parts))]


def _copy_state(state: object) -> dict:
    if not _is_dict(state):
        return {"value": "", "context": {}, "epochId": 0}
    context = state.get("context")
    return {
        "value": state.get("value"),
        "context": copy.deepcopy(context) if _is_dict(context) else {},
        "epochId": state.get("epochId"),
    }


def _clone_event(event: object) -> object:
    return copy.deepcopy(event) if _is_dict(event) else {"type": ""}


def _reject(code: str, from_value: str, state: object, event: object) -> dict:
    return {
        "state": _copy_state(state),
        "effects": [],
        "rejected": {
            "code": code,
            "from": from_value,
            "event": _clone_event(event),
        },
    }


def _build_effect(chart: dict, effect: object, event: dict, epoch_id: int) -> dict:
    if (
        not _is_dict(effect)
        or not _is_non_empty_string(effect.get("op"))
        or not _is_non_empty_string(effect.get("channel"))
    ):
        raise StatechartError("MISSING_EFFECT_OP", "op", "Invalid effect declaration")
    key = resolve_effect_key(effect, chart.get("channels"), event)
    args = effect.get("args")
    return {
        "op": effect["op"],
        "channel": effect["channel"],
        "key": key,
        "args": copy.deepcopy(args) if _is_dict(args) else {},
        "epochId": epoch_id,
    }


def create_reducer(
    definition: object, chart_id: str | None = None
) -> Callable[[dict, dict], dict]:
    charts = _charts_of(definition)
    if chart_id is not None:
        if not _is_non_empty_string(chart_id) or chart_id not in charts:
            raise StatechartError("UNKNOWN_CHART", str(chart_id), f"Unknown chart: {chart_id}")
        allowed_ids = [chart_id]
    else:
        allowed_ids = sorted(charts)

    def reducer(state: dict, event: dict) -> dict:
        state_is_dict = _is_dict(state)
        state_value = (
            state.get("value")
            if state_is_dict and _is_non_empty_string(state.get("value"))
            else ""
        )
        from_value = (
            state.get("value")
            if state_is_dict and isinstance(state.get("value"), str)
            else ""
        )

        if not is_current_epoch(state, event):
            return _reject("STALE_EPOCH", from_value, state, event)
        if not _is_dict(event) or not _is_non_empty_string(event.get("type")):
            return _reject("INVALID_TRANSITION", from_value, state, event)
        epoch = state.get("epochId") if state_is_dict else None
        if (
            not state_is_dict
            or not _is_non_empty_string(state.get("value"))
            or isinstance(epoch, bool)
            or not isinstance(epoch, int)
            or epoch < 0
        ):
            return _reject("INVALID_TRANSITION", from_value, state, event)

        candidates = [cid for cid in allowed_ids if _state_at(charts[cid], state_value) is not None]
        if not candidates:
            return _reject("INVALID_TRANSITION", from_value, state, event)

        selected = None
        for cid in candidates:
            chart = charts[cid]
            transition = _find_transition(chart, state_value, event, state.get("context"))
            any_match = transition is not None or _has_transition_for_event(
                chart, state_value, event["type"]
            )
            declared = isinstance(chart.get("events"), list) and event["type"] in chart["events"]
            score = (8 if transition is not None else 0) + (4 if any_match else 0) + (
                2 if declared else 0
            )
            if selected is None or score > selected["score"]:
                selected = {"chart": chart, "transition": transition, "score": score}
        if selected is None or selected["transition"] is None:
            return _reject("INVALID_TRANSITION", from_value, state, event)

        chart = selected["chart"]
        transition = selected["transition"]
        try:
            if transition.get("startsEpoch") is True:
                new_epoch = bump_epoch(state)["epochId"]
            else:
                new_epoch = epoch
            target = _resolve_leaf(chart, transition.get("target"))
            if target is None:
                return _reject("INVALID_TRANSITION", from_value, state, event)

            source_chain = _chain_of(state_value)
            target_chain = _chain_of(target)
            lca = 0
            while (
                lca < len(source_chain)
                and lca < len(target_chain)
                and source_chain[lca] == target_chain[lca]
            ):
                lca += 1

            effects: list[dict] = []
            for index in range(len(source_chain) - 1, lca - 1, -1):
                state_def = _state_at(chart, source_chain[index])
                if state_def and isinstance(state_def.get("exit"), list):
                    for effect in state_def["exit"]:
                        effects.append(_build_effect(chart, effect, event, new_epoch))
            for index in range(lca, len(target_chain)):
                state_def = _state_at(chart, target_chain[index])
                if state_def and isinstance(state_def.get("entry"), list):
                    for effect in state_def["entry"]:
                        effects.append(_build_effect(chart, effect, event, new_epoch))
            if isinstance(transition.get("effects"), list):
                for effect in transition["effects"]:
                    effects.append(_build_effect(chart, effect, event, new_epoch))

            context = state.get("context")
            next_state = {
                "value": target,
                "context": copy.deepcopy(context) if _is_dict(context) else {},
                "epochId": new_epoch,
            }
            return {"state": next_state, "effects": effects}
        except StatechartError:
            return _reject("INVALID_TRANSITION", from_value, state, event)

    return reducer
