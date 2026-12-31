import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ProtocolError,
  parseCancel,
  parseRequest,
  parseResponse,
  serializeCancel,
  serializeRequest,
  serializeResponse,
  validateCancel,
  validateRequest,
  validateResponse,
} from "../src/protocol.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const VECTORS_FILE = path.join(MODULE_ROOT, "contract", "vectors", "protocol.json");
const vectors = JSON.parse(readFileSync(VECTORS_FILE, "utf8"));

const OPERATIONS = {
  request: {
    validate: validateRequest,
    parse: parseRequest,
    serialize: serializeRequest,
  },
  cancel: {
    validate: validateCancel,
    parse: parseCancel,
    serialize: serializeCancel,
  },
  response: {
    validate: validateResponse,
    parse: parseResponse,
    serialize: serializeResponse,
  },
};

function clone(value) {
  return structuredClone(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function assertProtocolError(fn, code, errorPath, label) {
  assert.throws(
    fn,
    (error) => {
      assert.ok(error instanceof ProtocolError, `${label}: ProtocolError`);
      assert.equal(error.code, code, `${label}: code`);
      assert.equal(error.path, errorPath, `${label}: path`);
      assert.equal(error.name, "ProtocolError", `${label}: name`);
      assert.ok(error.message.length > 0, `${label}: message`);
      return true;
    },
    label,
  );
}

function runVector(vector) {
  const operations = OPERATIONS[vector.kind];
  assert.ok(operations, `unknown kind ${vector.kind}`);
  if ("raw" in vector) {
    assertProtocolError(
      () => operations.parse(vector.raw),
      vector.expect.code,
      vector.expect.path,
      vector.id,
    );
    return;
  }
  const before = clone(vector.envelope);
  if (vector.expect.valid) {
    const value = operations.validate(vector.envelope);
    assert.deepEqual(value, vector.expect.value, `${vector.id}: value`);
    assert.notEqual(value, vector.envelope, `${vector.id}: fresh object`);
    assert.deepEqual(vector.envelope, before, `${vector.id}: input not mutated`);
    const serialized = operations.serialize(vector.envelope);
    if (Object.hasOwn(vector, "serialized")) {
      assert.equal(serialized, vector.serialized, `${vector.id}: serialized`);
      const parsed = operations.parse(serialized);
      assert.deepEqual(parsed, JSON.parse(vector.serialized), `${vector.id}: parsed`);
      assert.equal(operations.serialize(parsed), vector.serialized, `${vector.id}: stable`);
      return;
    }
    assert.equal(serialized, canonicalJson(vector.expect.value), `${vector.id}: serialized`);
    const parsed = operations.parse(serialized);
    assert.deepEqual(parsed, vector.expect.value, `${vector.id}: parsed`);
    assert.equal(operations.serialize(parsed), serialized, `${vector.id}: stable`);
    return;
  }
  assertProtocolError(
    () => operations.validate(vector.envelope),
    vector.expect.code,
    vector.expect.path,
    `${vector.id}: validate`,
  );
  assertProtocolError(
    () => operations.parse(JSON.stringify(vector.envelope)),
    vector.expect.code,
    vector.expect.path,
    `${vector.id}: parse`,
  );
  assert.deepEqual(vector.envelope, before, `${vector.id}: invalid input not mutated`);
}

test("protocol vector catalog covers request, cancel and response valid and invalid cases", () => {
  assert.ok(Array.isArray(vectors));
  assert.ok(vectors.length >= 45);
  const ids = new Set();
  const counts = {
    request: { valid: 0, invalid: 0 },
    cancel: { valid: 0, invalid: 0 },
    response: { valid: 0, invalid: 0 },
  };
  for (const vector of vectors) {
    assert.equal(typeof vector.id, "string");
    assert.ok(vector.id.length > 0);
    assert.equal(ids.has(vector.id), false, `duplicate id ${vector.id}`);
    ids.add(vector.id);
    assert.ok(Object.hasOwn(OPERATIONS, vector.kind), `unknown kind ${vector.kind}`);
    assert.equal(typeof vector.expect, "object");
    assert.equal(typeof vector.expect.valid, "boolean");
    if (vector.expect.valid) {
      assert.deepEqual(Object.keys(vector.expect).sort(), ["valid", "value"]);
      assert.ok(Object.hasOwn(vector, "envelope"));
      assert.equal(Object.hasOwn(vector, "raw"), false);
      counts[vector.kind].valid += 1;
    } else {
      assert.deepEqual(Object.keys(vector.expect).sort(), ["code", "path", "valid"]);
      assert.equal(typeof vector.expect.code, "string");
      assert.equal(typeof vector.expect.path, "string");
      assert.equal(
        Object.hasOwn(vector, "envelope") || Object.hasOwn(vector, "raw"),
        true,
        `${vector.id}: envelope or raw`,
      );
      counts[vector.kind].invalid += 1;
    }
  }
  for (const kind of Object.keys(counts)) {
    assert.ok(counts[kind].valid > 0, `${kind} has valid vectors`);
    assert.ok(counts[kind].invalid > 0, `${kind} has invalid vectors`);
  }
});

for (const vector of vectors) {
  test(`protocol vector ${vector.id} (${vector.kind})`, () => {
    runVector(vector);
  });
}

test("parse rejects malformed JSON without mutating the input string", () => {
  const json = "{";
  assertProtocolError(() => parseRequest(json), "INVALID_JSON", "$", "parseRequest");
  assert.equal(json, "{");
  assertProtocolError(() => parseCancel("{\"channel\":\"a\",\"channel\":\"b\"}"), "DUPLICATE_KEY", "channel", "duplicate");
  assertProtocolError(() => parseResponse("{\"event\":{\"type\":\"DONE\"}} trailing"), "INVALID_JSON", "$", "trailing");
});

test("JS and Python protocol validators and serializers agree on every vector", () => {
  const pythonScript = `
import copy
import json
import sys
from pathlib import Path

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

root = Path(sys.argv[1])
vectors = json.loads((root / "contract" / "vectors" / "protocol.json").read_text(encoding="utf-8"))
operations = {
    "request": (validate_request, parse_request, serialize_request),
    "cancel": (validate_cancel, parse_cancel, serialize_cancel),
    "response": (validate_response, parse_response, serialize_response),
}
result = []
for vector in vectors:
    validate, parse, serialize = operations[vector["kind"]]
    try:
        if "raw" in vector:
            parse(vector["raw"])
            result.append([vector["id"], "unexpected-valid"])
            continue
        if vector["expect"]["valid"]:
            value = validate(copy.deepcopy(vector["envelope"]))
            serialized = serialize(copy.deepcopy(vector["envelope"]))
            parsed = parse(serialized)
            result.append([vector["id"], "valid", value, serialized, parsed])
        else:
            validate(copy.deepcopy(vector["envelope"]))
            result.append([vector["id"], "unexpected-valid"])
    except ProtocolError as error:
        result.append([vector["id"], "error", error.code, error.path])
sys.stdout.write(json.dumps(result, separators=(",", ":"), ensure_ascii=False))
`;
  const child = spawnSync("python3", ["-c", pythonScript, MODULE_ROOT], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      PYTHONPATH: path.join(MODULE_ROOT, "python"),
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);

  const pythonResults = JSON.parse(child.stdout);
  const jsResults = vectors.map((vector) => {
    const operations = OPERATIONS[vector.kind];
    try {
      if ("raw" in vector) {
        operations.parse(vector.raw);
        return [vector.id, "unexpected-valid"];
      }
      if (vector.expect.valid) {
        const value = operations.validate(clone(vector.envelope));
        const serialized = operations.serialize(clone(vector.envelope));
        const parsed = operations.parse(serialized);
        return [vector.id, "valid", value, serialized, parsed];
      }
      operations.validate(clone(vector.envelope));
      return [vector.id, "unexpected-valid"];
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      return [vector.id, "error", error.code, error.path];
    }
  });
  assert.equal(pythonResults.length, vectors.length);
  assert.deepEqual(pythonResults, jsResults);
});

test("serializer numbers are byte-identical to Python for fractional, large and negative-zero cases", () => {
  const pythonScript = `
import json
import sys

from state_engine.protocol import serialize_request, serialize_response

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
response = serialize_response({"event": {"type": "NUM", "payload": payload}})
request = serialize_request({
    "channel": "seek",
    "key": "42",
    "epochId": 1,
    "event": {"type": "send-seek-demand", "payload": payload},
})
sys.stdout.write(json.dumps([response, request], separators=(",", ":"), ensure_ascii=False))
`;
  const child = spawnSync("python3", ["-c", pythonScript], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      PYTHONPATH: path.join(MODULE_ROOT, "python"),
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const payload = {
    m6: 0.000001,
    e20: 1e20,
    m7: 1e-7,
    e21: 1e21,
    negZero: -0,
    largeInt: 9007199254740993,
    safeInt: 9007199254740991,
    fraction: 1 / 3,
    negativeSmall: -0.000001,
    negativeBig: -1e21,
    nested: [0.000001, 1e20, 1e-7, 1e21, -0, 9007199254740993],
    zero: 0,
    whole: 1.5,
  };
  const jsSerialized = [
    serializeResponse({ event: { type: "NUM", payload } }),
    serializeRequest({
      channel: "seek",
      key: "42",
      epochId: 1,
      event: { type: "send-seek-demand", payload },
    }),
  ];
  assert.deepEqual(JSON.parse(child.stdout), jsSerialized);
  assert.match(jsSerialized[0], /"m6":0\.000001/);
  assert.match(jsSerialized[0], /"e20":100000000000000000000/);
  assert.match(jsSerialized[0], /"m7":1e-7/);
  assert.match(jsSerialized[0], /"e21":1e\+21/);
  assert.match(jsSerialized[0], /"negZero":0/);
  assert.match(jsSerialized[0], /"largeInt":9007199254740992/);
});
