#!/usr/bin/env node
// Deterministic state × event coverage report for the contract vectors.
// Re-derives the expected matrix from the charts, compares the committed
// vectors, and prints a stable counter line:
//   coverage: states=<n> transitions=<n> forbidden=<n> covered=<n> missing=<n>

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadDefinition } from "../js/src/definition.js";
import {
  REQUIRED_JOURNEY_IDS,
  loadCatalog,
  loadScenarios,
} from "../test-harness/js/journey-harness.js";
import { buildMatrixForDefinition, collectStates } from "./generate-vectors.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONTRACT_DIR = path.resolve(SCRIPT_DIR, "../contract");
const DEFAULT_SCENARIOS_DIR = path.resolve(SCRIPT_DIR, "../test-harness/scenarios");

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function transitionId(transition) {
  return `${transition.chart}:${transition.from}:${transition.event}:${transition.target}`;
}

function productionTransitions(definition) {
  const transitions = new Map();
  for (const chartId of Object.keys(definition.charts).sort()) {
    const chart = definition.charts[chartId];
    for (const transition of chart.transitions) {
      const entry = {
        chart: chartId,
        from: transition.from,
        event: transition.event,
        target: transition.target,
      };
      transitions.set(transitionId(entry), entry);
    }
  }
  return transitions;
}

function checkJourneyCoverage(definition, scenariosDir) {
  const errors = [];
  const errorKeys = new Set();
  const addError = (code, id) => {
    const key = `${code}\u0000${id}`;
    if (errorKeys.has(key)) return;
    errorKeys.add(key);
    errors.push({ code, id });
  };
  const counts = {
    scenarios: 0,
    transitions_required: 0,
    transitions_covered: 0,
    missing: 0,
  };

  let catalog;
  let scenarios;
  try {
    catalog = loadCatalog(scenariosDir);
  } catch (error) {
    addError("INVALID_CATALOG", error.message || "catalog.json");
    return { errors, counts };
  }
  try {
    scenarios = loadScenarios(scenariosDir);
  } catch (error) {
    addError("INVALID_SCENARIO", error.message || "scenarios");
    return { errors, counts };
  }

  const production = productionTransitions(definition);
  const productionCharts = new Set(Object.keys(definition.charts));
  const scenarioById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const requiredById = new Map();
  for (const transition of catalog.required_transitions) {
    const id = transitionId(transition);
    requiredById.set(id, transition);
    if (!production.has(id)) addError("UNKNOWN_TRANSITION", id);
  }

  const journeyById = new Map(catalog.journeys.map((journey) => [journey.id, journey]));
  let missing = 0;
  for (const journeyId of REQUIRED_JOURNEY_IDS) {
    if (!journeyById.has(journeyId)) {
      addError("MISSING_JOURNEY", journeyId);
      missing += 1;
    }
  }

  const coveredTransitions = new Set();
  const mappedScenarios = new Set();
  const scenarioOwners = new Map();
  for (const journey of catalog.journeys) {
    if (journey.test_charts) {
      for (const chartId of journey.test_charts) {
        if (productionCharts.has(chartId)) {
          addError("INVALID_TEST_CHART", `${journey.id}:${chartId}`);
        }
      }
    }
    for (const transition of journey.transitions) {
      const id = transitionId(transition);
      if (!production.has(id)) {
        addError("UNKNOWN_TRANSITION", id);
      } else if (!requiredById.has(id)) {
        addError("UNEXPECTED_TRANSITION", id);
      } else {
        coveredTransitions.add(id);
      }
    }
    const sideCovered = new Set();
    for (const scenarioId of journey.scenarios) {
      if (scenarioOwners.has(scenarioId) && scenarioOwners.get(scenarioId) !== journey.id) {
        addError("DUPLICATE_SCENARIO", scenarioId);
      }
      scenarioOwners.set(scenarioId, journey.id);
      const scenario = scenarioById.get(scenarioId);
      if (!scenario) {
        addError("MISSING_SCENARIO", scenarioId);
        missing += 1;
        continue;
      }
      mappedScenarios.add(scenarioId);
      if (scenario.journey !== journey.id) {
        addError("SCENARIO_JOURNEY_MISMATCH", scenarioId);
      }
      if (!journey.sides.includes(scenario.side)) {
        addError("SCENARIO_SIDE_MISMATCH", scenarioId);
      }
      sideCovered.add(scenario.side);
      if (
        Array.isArray(scenario.tags) &&
        scenario.tags.includes("prefetch-chart") &&
        !(Array.isArray(journey.test_charts) && journey.test_charts.length > 0)
      ) {
        addError("MISSING_TEST_CHART", scenarioId);
        missing += 1;
      }
    }
    for (const side of journey.sides) {
      if (!sideCovered.has(side)) {
        addError("MISSING_JOURNEY_SIDE", `${journey.id}:${side}`);
        missing += 1;
      }
    }
  }

  for (const scenario of scenarios) {
    if (typeof scenario.journey !== "string") continue;
    const owner = journeyById.get(scenario.journey);
    if (!owner || !owner.scenarios.includes(scenario.id)) {
      addError("MISSING_SCENARIO", scenario.id);
      missing += 1;
    }
  }

  for (const id of requiredById.keys()) {
    if (!coveredTransitions.has(id)) {
      addError("MISSING_TRANSITION", id);
      missing += 1;
    }
  }

  return {
    errors,
    counts: {
      scenarios: mappedScenarios.size,
      transitions_required: requiredById.size,
      transitions_covered: coveredTransitions.size,
      missing,
    },
  };
}

export function checkCoverage(
  contractDir = DEFAULT_CONTRACT_DIR,
  scenariosDir = DEFAULT_SCENARIOS_DIR,
) {
  const definition = loadDefinition(contractDir);
  const expected = buildMatrixForDefinition(definition);
  const expectedById = new Map(expected.map((vector) => [vector.id, vector]));

  let states = 0;
  for (const chartId of Object.keys(definition.charts).sort()) {
    states += collectStates(definition.charts[chartId]).length;
  }

  const matrixFile = path.join(contractDir, "vectors", "reducer-matrix.json");
  const errors = [];
  const actual = [];
  try {
    const parsed = JSON.parse(readFileSync(matrixFile, "utf8"));
    if (!Array.isArray(parsed)) {
      errors.push({ code: "INVALID_MATRIX", id: "vectors/reducer-matrix.json" });
    } else {
      actual.push(...parsed);
    }
  } catch {
    errors.push({ code: "INVALID_JSON", id: "vectors/reducer-matrix.json" });
  }

  const seen = new Set();
  const validMatches = new Set();
  for (let index = 0; index < actual.length; index += 1) {
    const vector = actual[index];
    if (!isObject(vector) || typeof vector.id !== "string") {
      errors.push({ code: "INVALID_VECTOR", id: `[${index}]` });
      continue;
    }
    if (seen.has(vector.id)) {
      errors.push({ code: "DUPLICATE_VECTOR", id: vector.id });
      continue;
    }
    seen.add(vector.id);
    const expectedVector = expectedById.get(vector.id);
    if (!expectedVector) {
      errors.push({ code: "UNEXPECTED_VECTOR", id: vector.id });
      continue;
    }
    if (canonicalJson(vector) !== canonicalJson(expectedVector)) {
      errors.push({ code: "MISMATCH_VECTOR", id: vector.id });
      continue;
    }
    validMatches.add(vector.id);
  }

  const missingIds = expected
    .map((vector) => vector.id)
    .filter((id) => !validMatches.has(id));
  for (const id of missingIds) errors.push({ code: "MISSING_VECTOR", id });

  const journey = checkJourneyCoverage(definition, scenariosDir);
  errors.push(...journey.errors);
  const compareCodepoint = (left, right) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  };
  errors.sort((left, right) => {
    const idOrder = compareCodepoint(left.id, right.id);
    return idOrder === 0 ? compareCodepoint(left.code, right.code) : idOrder;
  });

  let transitions = 0;
  let forbidden = 0;
  for (const id of validMatches) {
    if (Object.hasOwn(expectedById.get(id).expect, "rejected")) forbidden += 1;
    else transitions += 1;
  }

  return {
    ok: errors.length === 0 && missingIds.length === 0,
    errors,
    counts: {
      states,
      transitions,
      forbidden,
      covered: validMatches.size,
      missing: missingIds.length,
    },
    journeyCounts: journey.counts,
  };
}

function parseArgs(argv) {
  let contractDir = DEFAULT_CONTRACT_DIR;
  let scenariosDir = DEFAULT_SCENARIOS_DIR;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--contract-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--contract-dir requires a path");
      contractDir = path.resolve(value);
      index += 1;
    } else if (argv[index] === "--scenarios-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--scenarios-dir requires a path");
      scenariosDir = path.resolve(value);
      index += 1;
    }
  }
  return { contractDir, scenariosDir };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`coverage: FAIL INVALID_ARGUMENT $ ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  let result;
  try {
    result = checkCoverage(args.contractDir, args.scenariosDir);
  } catch (error) {
    process.stderr.write(`coverage: FAIL ${error.code || "ERROR"} ${error.path || "$"} (${error.message})\n`);
    process.exitCode = 1;
    return;
  }
  const { states, transitions, forbidden, covered, missing } = result.counts;
  const journey = result.journeyCounts;
  process.stdout.write(
    `coverage: states=${states} transitions=${transitions} forbidden=${forbidden} covered=${covered} missing=${missing}\n`,
  );
  process.stdout.write(
    `journeys: scenarios=${journey.scenarios} transitions_required=${journey.transitions_required} transitions_covered=${journey.transitions_covered} missing=${journey.missing}\n`,
  );
  if (!result.ok) {
    for (const error of result.errors) {
      process.stderr.write(`coverage: FAIL ${error.code} ${error.id}\n`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
