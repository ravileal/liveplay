from __future__ import annotations

import copy
import json
import subprocess
from pathlib import Path

import pytest

from state_engine.protocol import (
    ProtocolError,
    parse_cancel,
    parse_request,
    parse_response,
    serialize_cancel,
    serialize_request,
    serialize_response,
    validate_cancel,
    validate_request,
    validate_response,
)

MODULE_ROOT = Path(__file__).resolve().parents[2]
VECTORS_FILE = MODULE_ROOT / "contract" / "vectors" / "protocol.json"
VECTORS = json.loads(VECTORS_FILE.read_text(encoding="utf-8"))

OPERATIONS = {
    "request": (validate_request, parse_request, serialize_request),
    "cancel": (validate_cancel, parse_cancel, serialize_cancel),
    "response": (validate_response, parse_response, serialize_response),
}


def canonical_json(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def assert_protocol_error(callable_, code: str, error_path: str, label: str) -> None:
    with pytest.raises(ProtocolError) as excinfo:
        callable_()
    error = excinfo.value
    assert error.code == code, label
    assert error.path == error_path, label
    assert error.message, label
    assert str(error) == error.message


def test_protocol_vector_catalog_covers_all_kinds() -> None:
    assert isinstance(VECTORS, list)
    assert len(VECTORS) >= 45
    ids = [vector["id"] for vector in VECTORS]
    assert len(set(ids)) == len(ids)
    counts = {
        kind: {"valid": 0, "invalid": 0}
        for kind in ("request", "cancel", "response")
    }
    for vector in VECTORS:
        assert vector["kind"] in OPERATIONS
        expect = vector["expect"]
        if expect["valid"]:
            assert sorted(expect) == ["valid", "value"]
            assert "envelope" in vector and "raw" not in vector
            counts[vector["kind"]]["valid"] += 1
        else:
            assert sorted(expect) == ["code", "path", "valid"]
            assert ("envelope" in vector) or ("raw" in vector)
            counts[vector["kind"]]["invalid"] += 1
    for kind in counts:
        assert counts[kind]["valid"] > 0
        assert counts[kind]["invalid"] > 0


@pytest.mark.parametrize("vector", VECTORS, ids=[vector["id"] for vector in VECTORS])
def test_protocol_vector_matches_validator_parser_and_serializer(vector: dict) -> None:
    validate, parse, serialize = OPERATIONS[vector["kind"]]
    expect = vector["expect"]
    if "raw" in vector:
        assert_protocol_error(
            lambda: parse(vector["raw"]), expect["code"], expect["path"], vector["id"]
        )
        return
    envelope = copy.deepcopy(vector["envelope"])
    before = copy.deepcopy(envelope)
    if expect["valid"]:
        value = validate(envelope)
        assert value == expect["value"], vector["id"]
        assert value is not envelope, vector["id"]
        assert envelope == before, vector["id"]
        serialized = serialize(envelope)
        if "serialized" in vector:
            assert serialized == vector["serialized"], vector["id"]
            parsed = parse(serialized)
            assert parsed == json.loads(vector["serialized"]), vector["id"]
            assert serialize(parsed) == vector["serialized"], vector["id"]
            return
        assert serialized == canonical_json(expect["value"]), vector["id"]
        parsed = parse(serialized)
        assert parsed == expect["value"], vector["id"]
        assert serialize(parsed) == serialized, vector["id"]
        return
    assert_protocol_error(
        lambda: validate(envelope), expect["code"], expect["path"], vector["id"]
    )
    assert_protocol_error(
        lambda: parse(json.dumps(envelope)),
        expect["code"],
        expect["path"],
        f"{vector['id']}:parse",
    )
    assert envelope == before, vector["id"]


def test_parse_rejects_malformed_and_non_string_json() -> None:
    assert_protocol_error(lambda: parse_request("{"), "INVALID_JSON", "$", "request")
    assert_protocol_error(
        lambda: parse_cancel('{"channel":"a","channel":"b"}'),
        "DUPLICATE_KEY",
        "channel",
        "duplicate",
    )
    assert_protocol_error(
        lambda: parse_response('{"event":{"type":"DONE"}} trailing'),
        "INVALID_JSON",
        "$",
        "trailing",
    )
    assert_protocol_error(lambda: parse_cancel(42), "INVALID_JSON", "$", "non-string")


def test_python_and_js_protocol_validators_and_serializers_agree_on_every_vector() -> None:
    js_script = """
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[1];
const vectors = JSON.parse(
  readFileSync(path.join(root, "contract", "vectors", "protocol.json"), "utf8"),
);
const protocol = await import(pathToFileURL(path.join(root, "js/src/protocol.js")).href);
const operations = {
  request: [protocol.validateRequest, protocol.parseRequest, protocol.serializeRequest],
  cancel: [protocol.validateCancel, protocol.parseCancel, protocol.serializeCancel],
  response: [protocol.validateResponse, protocol.parseResponse, protocol.serializeResponse],
};
const result = [];
for (const vector of vectors) {
  const [validate, parse, serialize] = operations[vector.kind];
  try {
    if ("raw" in vector) {
      parse(vector.raw);
      result.push([vector.id, "unexpected-valid"]);
      continue;
    }
    if (vector.expect.valid) {
      const clone = () => structuredClone(vector.envelope);
      const value = validate(clone());
      const serialized = serialize(clone());
      const parsed = parse(serialized);
      result.push([vector.id, "valid", value, serialized, parsed]);
    } else {
      validate(structuredClone(vector.envelope));
      result.push([vector.id, "unexpected-valid"]);
    }
  } catch (error) {
    if (!error || error.name !== "ProtocolError") throw error;
    result.push([vector.id, "error", error.code, error.path]);
  }
}
process.stdout.write(JSON.stringify(result));
"""
    child = subprocess.run(
        ["node", "--input-type=module", "-e", js_script, str(MODULE_ROOT)],
        cwd=MODULE_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert child.returncode == 0, child.stderr or child.stdout
    js_results = json.loads(child.stdout)

    python_results = []
    for vector in VECTORS:
        validate, parse, serialize = OPERATIONS[vector["kind"]]
        try:
            if "raw" in vector:
                parse(vector["raw"])
                python_results.append([vector["id"], "unexpected-valid"])
                continue
            if vector["expect"]["valid"]:
                value = validate(copy.deepcopy(vector["envelope"]))
                serialized = serialize(copy.deepcopy(vector["envelope"]))
                parsed = parse(serialized)
                python_results.append([vector["id"], "valid", value, serialized, parsed])
            else:
                validate(copy.deepcopy(vector["envelope"]))
                python_results.append([vector["id"], "unexpected-valid"])
        except ProtocolError as error:
            python_results.append([vector["id"], "error", error.code, error.path])

    assert len(python_results) == len(VECTORS)
    assert python_results == js_results


def test_serializer_numbers_are_byte_identical_to_js_for_fractional_large_and_negative_zero() -> None:
    payload = {
        "m6": 0.000001,
        "e20": 1e20,
        "m7": 1e-7,
        "e21": 1e21,
        "negZero": -0.0,
        "largeInt": 9007199254740993,
        "safeInt": 9007199254740991,
        "fraction": 1 / 3,
        "negativeSmall": -0.000001,
        "negativeBig": -1e21,
        "nested": [0.000001, 1e20, 1e-7, 1e21, -0.0, 9007199254740993],
        "zero": 0,
        "whole": 1.5,
    }
    python_serialized = [
        serialize_response({"event": {"type": "NUM", "payload": payload}}),
        serialize_request(
            {
                "channel": "seek",
                "key": "42",
                "epochId": 1,
                "event": {"type": "send-seek-demand", "payload": payload},
            }
        ),
    ]
    js_script = """
import { pathToFileURL } from "node:url";
import path from "node:path";

const root = process.argv[1];
const protocol = await import(pathToFileURL(path.join(root, "js/src/protocol.js")).href);
const payload = {
  m6: 0.000001,
  e20: 1e20,
  m7: 1e-7,
  e21: 1e21,
  negZero: -0.0,
  largeInt: 9007199254740993,
  safeInt: 9007199254740991,
  fraction: 1 / 3,
  negativeSmall: -0.000001,
  negativeBig: -1e21,
  nested: [0.000001, 1e20, 1e-7, 1e21, -0.0, 9007199254740993],
  zero: 0,
  whole: 1.5,
};
const response = protocol.serializeResponse({ event: { type: "NUM", payload } });
const request = protocol.serializeRequest({
  channel: "seek",
  key: "42",
  epochId: 1,
  event: { type: "send-seek-demand", payload },
});
process.stdout.write(JSON.stringify([response, request]));
"""
    child = subprocess.run(
        ["node", "--input-type=module", "-e", js_script, str(MODULE_ROOT)],
        cwd=MODULE_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert child.returncode == 0, child.stderr or child.stdout
    assert json.loads(child.stdout) == python_serialized
    assert '"m6":0.000001' in python_serialized[0]
    assert '"e20":100000000000000000000' in python_serialized[0]
    assert '"m7":1e-7' in python_serialized[0]
    assert '"e21":1e+21' in python_serialized[0]
    assert '"negZero":0' in python_serialized[0]
    assert '"largeInt":9007199254740992' in python_serialized[0]
