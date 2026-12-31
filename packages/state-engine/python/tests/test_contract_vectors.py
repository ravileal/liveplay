from __future__ import annotations

import copy
import json
import subprocess
from pathlib import Path

import pytest

from state_engine.definition import load_definition
from state_engine.reducer import create_reducer

MODULE_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = MODULE_ROOT / "contract"
MATRIX_FILE = CONTRACT_DIR / "vectors" / "reducer-matrix.json"

DEFINITION = load_definition(CONTRACT_DIR)
REDUCER = create_reducer(DEFINITION)
VECTORS = json.loads(MATRIX_FILE.read_text(encoding="utf-8"))


def canonical_json(value: object) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def collect_states(chart: dict) -> list[str]:
    states: list[str] = []

    def walk(entries: dict, prefix: str) -> None:
        for name, state in entries.items():
            full = f"{prefix}.{name}" if prefix else name
            states.append(full)
            if "substates" in state:
                walk(state["substates"], full)

    walk(chart["states"], "")
    return states


def expected_pairs() -> list[str]:
    pairs: list[str] = []
    for chart_id in sorted(DEFINITION.charts):
        chart = DEFINITION.charts[chart_id]
        states = collect_states(chart)
        for state in states:
            for event in chart["events"]:
                pairs.append(f"{chart_id}:{state}:{event}")
    return pairs


def test_reducer_matrix_is_complete_for_both_reference_charts() -> None:
    assert isinstance(VECTORS, list)
    assert len(VECTORS) == 228

    ids = [vector["id"] for vector in VECTORS]
    assert len(set(ids)) == len(ids)
    assert sorted(ids) == sorted(expected_pairs())

    by_chart = {"clientPlayer": 0, "serverDelivery": 0}
    for vector in VECTORS:
        assert vector["chart"] in by_chart
        by_chart[vector["chart"]] += 1
        assert_matrix_vector_shape(vector)
    assert by_chart == {"clientPlayer": 156, "serverDelivery": 72}
    valid = [vector for vector in VECTORS if "rejected" not in vector["expect"]]
    forbidden = [vector for vector in VECTORS if "rejected" in vector["expect"]]
    assert valid and forbidden
    assert len(valid) + len(forbidden) == len(VECTORS)


def assert_matrix_vector_shape(vector: dict) -> None:
    assert sorted(vector) == ["chart", "event", "expect", "id", "state"]
    assert isinstance(vector["state"]["value"], str)
    assert isinstance(vector["event"]["type"], str)
    assert type(vector["state"]["epochId"]) is int
    assert isinstance(vector["expect"], dict)
    if "rejected" in vector["expect"]:
        assert vector["expect"]["rejected"]["code"] == "INVALID_TRANSITION"
        assert vector["expect"]["rejected"]["from"] == vector["state"]["value"]
        assert vector["expect"]["rejected"]["event"] == vector["event"]
        assert vector["expect"]["effects"] == []
        assert vector["expect"]["state"] == vector["state"]


def test_matrix_vector_shape_rejects_boolean_epoch_id() -> None:
    vector = copy.deepcopy(VECTORS[0])
    vector["state"]["epochId"] = True
    with pytest.raises(AssertionError):
        assert_matrix_vector_shape(vector)


def test_python_reducer_matches_every_vector_without_mutating_inputs() -> None:
    executed = 0
    for vector in VECTORS:
        state = copy.deepcopy(vector["state"])
        event = copy.deepcopy(vector["event"])
        before = (copy.deepcopy(state), copy.deepcopy(event))

        decision = REDUCER(state, event)
        assert decision == vector["expect"], vector["id"]
        assert decision["state"] is not state, vector["id"]
        assert decision["state"]["context"] is not state["context"], vector["id"]
        assert state == before[0], vector["id"]
        assert event == before[1], vector["id"]
        executed += 1
    assert executed == 228


def test_explicit_per_chart_reducers_match_their_slice_of_the_matrix() -> None:
    reducers = {
        "clientPlayer": create_reducer(DEFINITION, "clientPlayer"),
        "serverDelivery": create_reducer(DEFINITION, "serverDelivery"),
    }
    for vector in VECTORS:
        decision = reducers[vector["chart"]](
            copy.deepcopy(vector["state"]), copy.deepcopy(vector["event"])
        )
        assert decision == vector["expect"], vector["id"]


def test_canonical_decision_serialization_is_key_sorted_and_matches_every_vector() -> None:
    assert canonical_json({"b": 1, "a": {"d": 2, "c": 3}}) == '{"a":{"c":3,"d":2},"b":1}'

    first = [
        (
            vector["id"],
            canonical_json(
                REDUCER(copy.deepcopy(vector["state"]), copy.deepcopy(vector["event"]))
            ),
        )
        for vector in VECTORS
    ]
    second = [
        (
            vector["id"],
            canonical_json(
                REDUCER(copy.deepcopy(vector["state"]), copy.deepcopy(vector["event"]))
            ),
        )
        for vector in VECTORS
    ]
    assert first == second
    assert len(first) == 228
    for (vector_id, canonical), vector in zip(first, VECTORS):
        assert vector_id == vector["id"]
        assert canonical == canonical_json(vector["expect"]), vector_id


def test_python_and_js_reducers_produce_identical_canonical_decision_json() -> None:
    js_script = """
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.argv[1];
const contract = path.join(root, "contract");
const { loadDefinition } = await import(pathToFileURL(path.join(root, "js/src/definition.js")).href);
const { createReducer } = await import(pathToFileURL(path.join(root, "js/src/reducer.js")).href);
const definition = loadDefinition(contract);
const vectors = JSON.parse(
  readFileSync(path.join(contract, "vectors", "reducer-matrix.json"), "utf8"),
);
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}
const reducers = {};
for (const chartId of Object.keys(definition.charts).sort()) {
  reducers[chartId] = createReducer(definition, chartId);
}
const result = vectors.map((vector) => [
  vector.id,
  JSON.stringify(canonicalize(reducers[vector.chart](
    structuredClone(vector.state),
    structuredClone(vector.event),
  ))),
]);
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

    js_decisions = json.loads(child.stdout)
    python_decisions = [
        [
            vector["id"],
            canonical_json(
                REDUCER(copy.deepcopy(vector["state"]), copy.deepcopy(vector["event"]))
            ),
        ]
        for vector in VECTORS
    ]
    assert len(js_decisions) == 228
    assert js_decisions == python_decisions
