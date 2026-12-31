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

const CRITICAL_TARGET_STATES = new Set([
  "waiting",
  "stalled",
  "error",
  "ended",
  "throttled",
  "cancelled",
  "failed",
]);
const CRITICAL_EFFECT_OPS = new Set([
  "cancel",
  "cancel-worker",
  "start-load",
  "pause-worker",
  "resume-worker",
]);

// Independent criticality criterion derived only from the chart declaration:
// epoch starts, guarded failure branches, transitions entering a critical
// state, and transitions with active cancellation/retry/throttle effects.
export function isCriticalTransition(transition) {
  if (transition.startsEpoch === true) return true;
  if (transition.guard !== undefined) return true;
  if (
    typeof transition.target === "string" &&
    transition.target
      .split(".")
      .some((segment) => CRITICAL_TARGET_STATES.has(segment))
  ) {
    return true;
  }
  const effects = Array.isArray(transition.effects) ? transition.effects : [];
  return effects.some(
    (effect) =>
      isObject(effect) &&
      typeof effect.op === "string" &&
      CRITICAL_EFFECT_OPS.has(effect.op),
  );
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
        raw: transition,
      };
      transitions.set(transitionId(entry), entry);
    }
  }
  return transitions;
}

export function deriveCriticalTransitionIds(definition) {
  const ids = new Set();
  for (const [id, entry] of productionTransitions(definition)) {
    if (isCriticalTransition(entry.raw)) ids.add(id);
  }
  return ids;
}

function collectStateValues(node, out) {
  if (Array.isArray(node)) {
    for (const item of node) collectStateValues(item, out);
    return;
  }
  if (!isObject(node)) return;
  if (isObject(node.state)) {
    const state = node.state;
    if (typeof state.value === "string") out.add(state.value);
    else {
      for (const value of Object.values(state)) {
        if (isObject(value) && typeof value.value === "string") {
          out.add(value.value);
        }
      }
    }
  }
  for (const value of Object.values(node)) collectStateValues(value, out);
}

function isStateValuePath(pathValue) {
  if (typeof pathValue !== "string") return false;
  if (pathValue === "state.value" || pathValue.endsWith(".state.value")) {
    return true;
  }
  return /(^|\.)state(\.[^.]+)*\.value$/.test(pathValue);
}

export function scenarioAssertedStates(scenario) {
  const states = new Set();
  for (const [key, expected] of Object.entries(scenario.expect)) {
    if (key === "positive" || key === "negative") continue;
    collectStateValues(expected, states);
  }
  for (const rule of scenario.expect.positive ?? []) {
    if (
      isObject(rule) &&
      typeof rule.equals === "string" &&
      isStateValuePath(rule.path)
    ) {
      states.add(rule.equals);
    }
  }
  return states;
}

function statePathMatches(expectedPath, actual) {
  return actual === expectedPath || actual.startsWith(`${expectedPath}.`);
}

function collectStepEvents(scenario) {
  const events = new Set();
  const actionEvents = {
    dragCommit: "SEEK",
    disposeRuntime: "DISPOSE",
    cancel: "CANCEL",
  };
  for (const step of scenario.steps) {
    if (!isObject(step)) continue;
    if (isObject(step.args) && isObject(step.args.event)) {
      if (typeof step.args.event.type === "string" && step.args.event.type.length > 0) {
        events.add(step.args.event.type);
      }
    }
    if (Object.hasOwn(actionEvents, step.action)) {
      events.add(actionEvents[step.action]);
    }
  }
  return events;
}

function collectExpectEventTypes(scenario) {
  const events = new Set();
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isObject(node)) return;
    if (typeof node.type === "string" && node.type.length > 0) {
      events.add(node.type);
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(scenario.expect);
  return events;
}

// A catalog claim is covered only when a mapped scenario both dispatches the
// event (or an explicit worker/action equivalent) and asserts the from/target
// states in its expectations.
export function scenarioSupportsTransition(scenario, transition) {
  const states = scenarioAssertedStates(scenario);
  if (![...states].some((actual) => statePathMatches(transition.from, actual))) {
    return false;
  }
  if (![...states].some((actual) => statePathMatches(transition.target, actual))) {
    return false;
  }
  const stepEvents = collectStepEvents(scenario);
  if (stepEvents.has(transition.event)) return true;
  if (transition.chart === "serverDelivery" && transition.event === "FAIL") {
    return (
      collectExpectEventTypes(scenario).has("SEGMENT_FAILED") &&
      scenario.steps.some(
        (step) => isObject(step) && step.action === "release_worker",
      )
    );
  }
  return false;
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
  const criticalIds = new Set(
    [...production.entries()]
      .filter(([, entry]) => isCriticalTransition(entry.raw))
      .map(([id]) => id),
  );
  const scenarioById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const requiredById = new Map();
  for (const transition of catalog.required_transitions) {
    const id = transitionId(transition);
    requiredById.set(id, transition);
    if (!production.has(id)) {
      addError("UNKNOWN_TRANSITION", id);
    } else if (!criticalIds.has(id)) {
      addError("NON_CRITICAL_TRANSITION", id);
    }
  }

  const journeyById = new Map(catalog.journeys.map((journey) => [journey.id, journey]));
  let missing = 0;
  for (const journeyId of REQUIRED_JOURNEY_IDS) {
    if (!journeyById.has(journeyId)) {
      addError("MISSING_JOURNEY", journeyId);
      missing += 1;
    }
  }
  for (const id of criticalIds) {
    if (!requiredById.has(id)) {
      addError("MISSING_CRITICAL_TRANSITION", id);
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
    const journeyScenarios = [];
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
      journeyScenarios.push(scenario);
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
    for (const transition of journey.transitions) {
      const id = transitionId(transition);
      const entry = production.get(id);
      if (!entry) {
        addError("UNKNOWN_TRANSITION", id);
        continue;
      }
      if (!criticalIds.has(id)) {
        addError("UNEXPECTED_TRANSITION", id);
        continue;
      }
      if (!requiredById.has(id)) {
        addError("MISSING_CRITICAL_TRANSITION", id);
      }
      if (
        journeyScenarios.some((scenario) =>
          scenarioSupportsTransition(scenario, transition),
        )
      ) {
        coveredTransitions.add(id);
      } else {
        addError("UNVERIFIED_TRANSITION", `${journey.id}:${id}`);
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

  for (const id of criticalIds) {
    if (!coveredTransitions.has(id)) {
      addError("MISSING_TRANSITION", id);
      missing += 1;
    }
  }

  return {
    errors,
    counts: {
      scenarios: mappedScenarios.size,
      transitions_required: criticalIds.size,
      transitions_covered: [...criticalIds].filter((id) =>
        coveredTransitions.has(id),
      ).length,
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
