"""Strict wire envelopes shared by the client runtime and server bridge.

Envelopes: request ``{channel, key, epochId, event}``, cancel
``{channel, epochId?}`` and response ``{event}``. Pure and synchronous: no
clock, random, timers or I/O.
"""

from __future__ import annotations

import copy
import json

from .definition import StatechartError, _format_number, parse_chart_json
from .epoch import normalize_epoch_id

INVALID_ENVELOPE = "INVALID_ENVELOPE"
MISSING_FIELD = "MISSING_FIELD"
UNKNOWN_FIELD = "UNKNOWN_FIELD"
INVALID_FIELD = "INVALID_FIELD"
INVALID_JSON = "INVALID_JSON"
DUPLICATE_KEY = "DUPLICATE_KEY"

REQUEST_FIELDS = frozenset({"channel", "key", "epochId", "event"})
CANCEL_FIELDS = frozenset({"channel", "epochId"})
RESPONSE_FIELDS = frozenset({"event"})
EVENT_FIELDS = frozenset({"type", "epochId", "payload"})


class ProtocolError(Exception):
    """Stable protocol validation/parsing error with ``code`` and ``path``."""

    def __init__(self, code: str, path: str, message: str | None = None) -> None:
        self.code = code
        self.path = path
        self.message = message or f"Invalid protocol envelope: {code} at {path}"
        super().__init__(self.message)


def _is_object(value: object) -> bool:
    return isinstance(value, dict)


def _is_non_empty_string(value: object) -> bool:
    return isinstance(value, str) and len(value) > 0


def _fail(code: str, path: str, message: str) -> None:
    raise ProtocolError(code, path, message)


def _require_field(obj: dict, field: str, missing_path: str | None = None) -> object:
    if field not in obj:
        path = missing_path if missing_path is not None else field
        _fail(MISSING_FIELD, path, f"Missing required field: {path}")
    return obj[field]


def _require_non_empty_string(obj: dict, field: str, error_path: str) -> str:
    value = _require_field(obj, field, error_path)
    if not _is_non_empty_string(value):
        _fail(INVALID_FIELD, error_path, f"{error_path} must be a non-empty string")
    return value


def _normalize_epoch_value(value: object, error_path: str) -> int:
    normalized = normalize_epoch_id(value)
    if normalized is None:
        _fail(INVALID_FIELD, error_path, f"{error_path} must be a non-negative integer")
    return normalized


def _reject_unknown_fields(obj: dict, allowed: frozenset[str], prefix: str) -> None:
    unknown = sorted(key for key in obj if key not in allowed)
    if unknown:
        field = unknown[0]
        error_path = f"{prefix}.{field}" if prefix else field
        _fail(UNKNOWN_FIELD, error_path, f"Unknown field: {error_path}")


def _validate_event(value: object, error_path: str) -> dict:
    if not _is_object(value):
        _fail(INVALID_FIELD, error_path, f"{error_path} must be an object")
    event_type = _require_non_empty_string(value, "type", f"{error_path}.type")
    event: dict = {"type": event_type}
    if "epochId" in value:
        event["epochId"] = _normalize_epoch_value(
            value["epochId"], f"{error_path}.epochId"
        )
    if "payload" in value:
        if not _is_object(value["payload"]):
            _fail(
                INVALID_FIELD,
                f"{error_path}.payload",
                f"{error_path}.payload must be an object",
            )
        event["payload"] = copy.deepcopy(value["payload"])
    _reject_unknown_fields(value, EVENT_FIELDS, error_path)
    return event


def validate_request(value: object) -> dict:
    if not _is_object(value):
        _fail(INVALID_ENVELOPE, "$", "Request envelope must be an object")
    channel = _require_non_empty_string(value, "channel", "channel")
    key = _require_non_empty_string(value, "key", "key")
    epoch_id = _normalize_epoch_value(_require_field(value, "epochId"), "epochId")
    if "event" not in value:
        _fail(MISSING_FIELD, "event", "Missing required field: event")
    event = _validate_event(value["event"], "event")
    _reject_unknown_fields(value, REQUEST_FIELDS, "")
    return {"channel": channel, "key": key, "epochId": epoch_id, "event": event}


def validate_cancel(value: object) -> dict:
    if not _is_object(value):
        _fail(INVALID_ENVELOPE, "$", "Cancel envelope must be an object")
    channel = _require_non_empty_string(value, "channel", "channel")
    cancel: dict = {"channel": channel}
    if "epochId" in value:
        cancel["epochId"] = _normalize_epoch_value(value["epochId"], "epochId")
    _reject_unknown_fields(value, CANCEL_FIELDS, "")
    return cancel


def validate_response(value: object) -> dict:
    if not _is_object(value):
        _fail(INVALID_ENVELOPE, "$", "Response envelope must be an object")
    if "event" not in value:
        _fail(MISSING_FIELD, "event", "Missing required field: event")
    event = _validate_event(value["event"], "event")
    _reject_unknown_fields(value, RESPONSE_FIELDS, "")
    return {"event": event}


def _parse_protocol_json(text: object) -> object:
    try:
        return parse_chart_json(text)
    except StatechartError as error:
        if error.code in (INVALID_JSON, DUPLICATE_KEY):
            raise ProtocolError(error.code, error.path or "$", error.message) from error
        raise


def _encode_json(value: object) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return _format_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(_encode_json(item) for item in value) + "]"
    if isinstance(value, dict):
        parts: list[str] = []
        for key in sorted(value):
            if not isinstance(key, str):
                raise TypeError("JSON object keys must be strings")
            parts.append(
                f"{json.dumps(key, ensure_ascii=False)}:{_encode_json(value[key])}"
            )
        return "{" + ",".join(parts) + "}"
    raise TypeError(f"Unsupported JSON value type: {type(value).__name__}")


def _canonical_json(value: object) -> str:
    return _encode_json(value)


def parse_request(text: object) -> dict:
    return validate_request(_parse_protocol_json(text))


def parse_cancel(text: object) -> dict:
    return validate_cancel(_parse_protocol_json(text))


def parse_response(text: object) -> dict:
    return validate_response(_parse_protocol_json(text))


def serialize_request(value: object) -> str:
    return _canonical_json(validate_request(value))


def serialize_cancel(value: object) -> str:
    return _canonical_json(validate_cancel(value))


def serialize_response(value: object) -> str:
    return _canonical_json(validate_response(value))
