"""State-indexed strategy registry: views and intents by state path.

Pure functions only: no I/O, timers, clock, random or transition logic.
Strategies describe what the consumer sees and which events it may emit; they
never decide transitions and never touch the transition core.
"""

from __future__ import annotations

import copy
from collections.abc import Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Callable


class StrategyNotFound(Exception):
    def __init__(self, path: str) -> None:
        super().__init__(f"Strategy not found for state path: {path}")
        self.path = path
        self.code = "STRATEGY_NOT_FOUND"


@dataclass(frozen=True, slots=True)
class Strategy:
    view: Callable[[object], dict]
    intents: Mapping[str, Callable[..., dict]]


class Strategies:
    __slots__ = ("_index",)

    def __init__(self, index: dict[str, Strategy]) -> None:
        object.__setattr__(self, "_index", MappingProxyType(dict(index)))

    def __setattr__(self, name: str, value: object) -> None:
        raise AttributeError("Strategies registry is immutable")

    def resolve(self, state_path: str) -> Strategy:
        if not isinstance(state_path, str) or len(state_path) == 0:
            raise TypeError("State path must be a non-empty string")
        current = state_path
        while len(current) > 0:
            strategy = self._index.get(current)
            if strategy is not None:
                return strategy
            dot = current.rfind(".")
            if dot < 0:
                break
            current = current[:dot]
        raise StrategyNotFound(state_path)

    def render(self, state: object) -> dict:
        state_path = _state_value(state)
        strategy = self.resolve(state_path)
        snapshot = _clone_state(state)
        return strategy.view(snapshot)


def _state_value(state: object) -> str:
    if not isinstance(state, Mapping):
        raise TypeError("State must be a mapping with a non-empty string value")
    value = state.get("value")
    if not isinstance(value, str) or len(value) == 0:
        raise TypeError("State must be a mapping with a non-empty string value")
    return value


def _clone_state(value: object) -> object:
    if isinstance(value, Mapping):
        return {key: _clone_state(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_clone_state(item) for item in value]
    return copy.deepcopy(value)


def _clone_payload(payload: object) -> dict:
    raw = {} if payload is None else payload
    if not isinstance(raw, dict):
        raise TypeError("Intent payload must be a dict")
    return copy.deepcopy(raw)


def _make_intent(event_type: str) -> Callable[..., dict]:
    def intent(payload: object = None) -> dict:
        return {"type": event_type, "payload": _clone_payload(payload)}

    intent.__name__ = f"intent_{event_type.lower()}"
    return intent


def _make_intents(spec: dict[str, str]) -> Mapping[str, Callable[..., dict]]:
    return MappingProxyType(
        {name: _make_intent(event_type) for name, event_type in spec.items()}
    )


def _make_view(template: dict, state: object) -> dict:
    return {"state": _state_value(state), **template}


def _create_strategy(template: dict, intent_spec: dict[str, str]) -> Strategy:
    frozen_template = dict(template)

    def view(state: object) -> dict:
        return _make_view(frozen_template, state)

    return Strategy(view=view, intents=_make_intents(intent_spec))


def _normalize_strategy(entry: object, state_path: str) -> Strategy:
    if isinstance(entry, Strategy):
        return Strategy(
            view=entry.view, intents=MappingProxyType(dict(entry.intents))
        )
    if not isinstance(entry, dict):
        raise TypeError(f"Strategy for {state_path} must be a dict")
    if set(entry.keys()) != {"view", "intents"}:
        raise TypeError(f"Strategy for {state_path} must expose only view and intents")
    view = entry["view"]
    intents = entry["intents"]
    if not callable(view):
        raise TypeError(f"Strategy for {state_path} requires a callable view")
    if not isinstance(intents, dict):
        raise TypeError(f"Strategy for {state_path} requires an intents dict")
    normalized_intents: dict[str, Callable[..., dict]] = {}
    for name, intent in intents.items():
        if not isinstance(name, str) or len(name) == 0:
            raise TypeError(f"Strategy for {state_path} has an invalid intent name")
        if not callable(intent):
            raise TypeError(f"Intent {name} for {state_path} must be callable")
        normalized_intents[name] = intent
    return Strategy(view=view, intents=MappingProxyType(normalized_intents))


def create_strategies(table: object) -> Strategies:
    if not isinstance(table, Mapping):
        raise TypeError("Strategies table must be a mapping")
    index: dict[str, Strategy] = {}
    for state_path, entry in table.items():
        if not isinstance(state_path, str) or len(state_path) == 0:
            raise TypeError("Strategy state path must be a non-empty string")
        index[state_path] = _normalize_strategy(entry, state_path)
    return Strategies(index)


def _player_template(status: str, **flags: object) -> dict:
    template = {
        "status": status,
        "spinner": False,
        "controls": False,
        "canPlay": False,
        "canPause": False,
        "canSeek": False,
        "canRetry": False,
        "ended": False,
        "failed": False,
    }
    template.update(flags)
    return template


def _server_template(status: str, **flags: object) -> dict:
    template = {
        "status": status,
        "serving": False,
        "producing": False,
        "throttled": False,
        "cancelled": False,
        "failed": False,
        "canRequest": True,
        "canCancel": False,
    }
    template.update(flags)
    return template


player_strategies: Mapping[str, Strategy] = MappingProxyType(
    {
        "idle": _create_strategy(
            _player_template("idle"), {"load": "LOAD", "dispose": "DISPOSE"}
        ),
        "loading": _create_strategy(
            _player_template("loading", spinner=True), {"dispose": "DISPOSE"}
        ),
        "loading.manifest": _create_strategy(
            _player_template("loading", spinner=True), {"dispose": "DISPOSE"}
        ),
        "loading.buffering": _create_strategy(
            _player_template("buffering", spinner=True), {"dispose": "DISPOSE"}
        ),
        "ready": _create_strategy(
            _player_template(
                "ready",
                controls=True,
                canPlay=True,
                canPause=True,
                canSeek=True,
            ),
            {"play": "PLAY", "pause": "PAUSE", "seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "ready.playing": _create_strategy(
            _player_template("playing", controls=True, canPause=True, canSeek=True),
            {"pause": "PAUSE", "seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "ready.paused": _create_strategy(
            _player_template("paused", controls=True, canPlay=True, canSeek=True),
            {"play": "PLAY", "seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "seeking": _create_strategy(
            _player_template("seeking", spinner=True, controls=True, canSeek=True),
            {"seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "seeking.requesting": _create_strategy(
            _player_template("seeking", spinner=True, controls=True, canSeek=True),
            {"seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "seeking.waiting": _create_strategy(
            _player_template("waiting", spinner=True, controls=True, canSeek=True),
            {"seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "stalled": _create_strategy(
            _player_template("stalled", spinner=True, controls=True, canSeek=True),
            {"seek": "SEEK", "dispose": "DISPOSE"},
        ),
        "ended": _create_strategy(
            _player_template("ended", controls=True, canRetry=True, ended=True),
            {"load": "LOAD", "dispose": "DISPOSE"},
        ),
        "error": _create_strategy(
            _player_template("error", controls=True, canRetry=True, failed=True),
            {"load": "LOAD", "dispose": "DISPOSE"},
        ),
    }
)

server_strategies: Mapping[str, Strategy] = MappingProxyType(
    {
        "idle": _create_strategy(
            _server_template("idle"), {"request": "REQUEST", "reset": "RESET"}
        ),
        "checking": _create_strategy(
            _server_template("checking", canCancel=True),
            {"request": "REQUEST", "cancel": "CANCEL", "reset": "RESET"},
        ),
        "producing": _create_strategy(
            _server_template("producing", producing=True, canCancel=True),
            {
                "request": "REQUEST",
                "cancel": "CANCEL",
                "pause": "THROTTLE_PAUSE",
                "resume": "THROTTLE_RESUME",
                "reset": "RESET",
            },
        ),
        "producing.running": _create_strategy(
            _server_template("producing", producing=True, canCancel=True),
            {
                "request": "REQUEST",
                "cancel": "CANCEL",
                "pause": "THROTTLE_PAUSE",
                "reset": "RESET",
            },
        ),
        "producing.throttled": _create_strategy(
            _server_template(
                "throttled", producing=True, throttled=True, canCancel=True
            ),
            {
                "request": "REQUEST",
                "cancel": "CANCEL",
                "resume": "THROTTLE_RESUME",
                "reset": "RESET",
            },
        ),
        "serving": _create_strategy(
            _server_template("serving", serving=True, canCancel=True),
            {"request": "REQUEST", "cancel": "CANCEL", "reset": "RESET"},
        ),
        "cancelled": _create_strategy(
            _server_template("cancelled", cancelled=True),
            {"request": "REQUEST", "reset": "RESET"},
        ),
        "failed": _create_strategy(
            _server_template("failed", failed=True),
            {"request": "REQUEST", "reset": "RESET"},
        ),
    }
)
