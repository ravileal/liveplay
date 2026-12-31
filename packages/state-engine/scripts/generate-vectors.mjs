#!/usr/bin/env node
// Deterministic generator for contract/vectors/reducer-matrix.json.
// Derives the state × event input matrix from the charts and computes the
// expected Decision with the pure JS reducer. No clock, random source or I/O
// beyond reading charts and (optionally) writing the generated matrix.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadDefinition } from "../js/src/definition.js";
import { createReducer } from "../js/src/reducer.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONTRACT_DIR = path.resolve(SCRIPT_DIR, "../contract");

const SAMPLE_PAYLOAD_VALUES = {
  "payload.position": 42,
  "payload.segment": "seg001",
  "payload.transient": true,
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isObject(left) && isObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
  }
  return false;
}

function sampleValue(payloadPath) {
  if (!Object.hasOwn(SAMPLE_PAYLOAD_VALUES, payloadPath)) {
    throw new Error(`No deterministic sample payload value for ${payloadPath}`);
  }
  return SAMPLE_PAYLOAD_VALUES[payloadPath];
}

function assignPayloadPath(payload, payloadPath) {
  if (!payloadPath.startsWith("payload.")) return;
  const key = payloadPath.slice("payload.".length);
  if (Object.hasOwn(payload, key)) return;
  payload[key] = sampleValue(payloadPath);
}

function collectStates(chart) {
  const states = [];
  const walk = (entries, prefix) => {
    for (const [name, state] of Object.entries(entries)) {
      const full = prefix ? `${prefix}.${name}` : name;
      states.push(full);
      if (state.substates) walk(state.substates, full);
    }
  };
  walk(chart.states, "");
  return states;
}

export { collectStates };

function stateAt(chart, statePath) {
  if (!isObject(chart) || typeof statePath !== "string" || statePath.length === 0) return null;
  let states = chart.states;
  let state = null;
  for (const name of statePath.split(".")) {
    if (!isObject(states) || !Object.hasOwn(states, name) || !isObject(states[name])) {
      return null;
    }
    state = states[name];
    states = state.substates;
  }
  return state;
}

function resolveLeaf(chart, startPath) {
  let currentPath = startPath;
  let state = stateAt(chart, currentPath);
  if (!state) return null;
  let steps = 0;
  while (isObject(state.substates) && Object.keys(state.substates).length > 0) {
    const initial = state.initial;
    if (
      typeof initial !== "string" ||
      !Object.hasOwn(state.substates, initial) ||
      !isObject(state.substates[initial])
    ) {
      return null;
    }
    currentPath = `${currentPath}.${initial}`;
    state = state.substates[initial];
    steps += 1;
    if (steps > 1024) return null;
  }
  return currentPath;
}

function ancestorsOf(statePath) {
  const parts = statePath.split(".");
  const result = [];
  for (let end = parts.length; end >= 1; end -= 1) {
    result.push(parts.slice(0, end).join("."));
  }
  return result;
}

function chainOf(statePath) {
  const parts = statePath.split(".");
  return parts.map((_, index) => parts.slice(0, index + 1).join("."));
}

function readScopePath(event, payload, dottedPath) {
  if (typeof dottedPath !== "string" || dottedPath.length === 0) {
    return { found: false, value: undefined };
  }
  const scope = {
    type: event.type,
    payload: isObject(payload) ? payload : {},
    context: {},
  };
  let current = scope;
  for (const part of dottedPath.split(".")) {
    if (!isObject(current) || !Object.hasOwn(current, part)) {
      return { found: false, value: undefined };
    }
    current = current[part];
  }
  return { found: true, value: current };
}

function guardPasses(chart, guardName, event, payload) {
  const guards = isObject(chart.guards) ? chart.guards : {};
  if (typeof guardName !== "string" || !Object.hasOwn(guards, guardName)) return false;
  const guard = guards[guardName];
  if (!isObject(guard) || typeof guard.path !== "string") return false;
  const { found, value } = readScopePath(event, payload, guard.path);
  if (guard.op === "exists") return found && value !== null && value !== undefined;
  if (guard.op === "eq") return found && Object.hasOwn(guard, "value") && deepEqual(value, guard.value);
  if (guard.op === "ne") {
    return Object.hasOwn(guard, "value") && (!found || !deepEqual(value, guard.value));
  }
  if (guard.op === "in") {
    return found && Array.isArray(guard.values) && guard.values.some((item) => deepEqual(value, item));
  }
  return false;
}

function findTransition(chart, statePath, event) {
  if (!Array.isArray(chart.transitions)) return null;
  for (const fromPath of ancestorsOf(statePath)) {
    for (const transition of chart.transitions) {
      if (!isObject(transition)) continue;
      if (transition.from !== fromPath || transition.event !== event.type) continue;
      if (
        Object.hasOwn(transition, "guard") &&
        !guardPasses(chart, transition.guard, event, event.payload)
      ) {
        continue;
      }
      return transition;
    }
  }
  return null;
}

function uniformKeyFromPath(chart) {
  if (!isObject(chart.channels)) return null;
  const channels = Object.values(chart.channels);
  if (channels.length === 0) return null;
  const paths = channels.map((channel) =>
    isObject(channel) && typeof channel.keyFrom === "string" ? channel.keyFrom : null,
  );
  if (paths.some((item) => item === null)) return null;
  return paths.every((item) => item === paths[0]) ? paths[0] : null;
}

function eventBasePayload(chart, eventType) {
  const payload = {};
  if (Array.isArray(chart.transitions)) {
    for (const transition of chart.transitions) {
      if (!isObject(transition) || transition.event !== eventType) continue;
      if (!Object.hasOwn(transition, "guard")) continue;
      const guard = isObject(chart.guards) ? chart.guards[transition.guard] : null;
      if (!isObject(guard) || typeof guard.path !== "string") continue;
      if (guard.op === "eq" && Object.hasOwn(guard, "value")) {
        const key = guard.path.startsWith("payload.") ? guard.path.slice(8) : null;
        if (key !== null && !Object.hasOwn(payload, key)) payload[key] = cloneJson(guard.value);
      } else {
        assignPayloadPath(payload, guard.path);
      }
    }
  }
  const uniform = uniformKeyFromPath(chart);
  if (uniform !== null) assignPayloadPath(payload, uniform);
  return payload;
}

function effectKeyFromPaths(chart, effects, payload) {
  if (!Array.isArray(effects)) return;
  for (const effect of effects) {
    if (!isObject(effect) || typeof effect.channel !== "string") continue;
    const channel = isObject(chart.channels) ? chart.channels[effect.channel] : null;
    if (isObject(channel) && typeof channel.keyFrom === "string") {
      assignPayloadPath(payload, channel.keyFrom);
    }
  }
}

function augmentPayloadForTransition(chart, statePath, event) {
  const payload = isObject(event.payload) ? cloneJson(event.payload) : {};
  const transition = findTransition(chart, statePath, event);
  if (transition === null) return payload;
  const target = resolveLeaf(chart, transition.target);
  if (target === null) return payload;
  const sourceChain = chainOf(statePath);
  const targetChain = chainOf(target);
  let lca = 0;
  while (
    lca < sourceChain.length &&
    lca < targetChain.length &&
    sourceChain[lca] === targetChain[lca]
  ) {
    lca += 1;
  }
  for (let index = sourceChain.length - 1; index >= lca; index -= 1) {
    const stateDef = stateAt(chart, sourceChain[index]);
    if (stateDef) effectKeyFromPaths(chart, stateDef.exit, payload);
  }
  for (let index = lca; index < targetChain.length; index += 1) {
    const stateDef = stateAt(chart, targetChain[index]);
    if (stateDef) effectKeyFromPaths(chart, stateDef.entry, payload);
  }
  effectKeyFromPaths(chart, transition.effects, payload);
  return payload;
}

function buildEvent(chart, statePath, eventType) {
  const basePayload = eventBasePayload(chart, eventType);
  const baseEvent = { type: eventType };
  if (Object.keys(basePayload).length > 0) baseEvent.payload = basePayload;
  const payload = augmentPayloadForTransition(chart, statePath, baseEvent);
  const event = { type: eventType };
  if (Object.keys(payload).length > 0) event.payload = payload;
  return event;
}

export function buildMatrixForDefinition(definition) {
  const vectors = [];
  for (const chartId of Object.keys(definition.charts).sort()) {
    const chart = definition.charts[chartId];
    const reducer = createReducer(definition, chartId);
    for (const statePath of collectStates(chart)) {
      for (const eventType of chart.events) {
        const state = { value: statePath, context: {}, epochId: 0 };
        const event = buildEvent(chart, statePath, eventType);
        vectors.push({
          id: `${chartId}:${statePath}:${eventType}`,
          chart: chartId,
          state,
          event,
          expect: reducer(cloneJson(state), cloneJson(event)),
        });
      }
    }
  }
  return vectors;
}

export function buildMatrix(contractDir = DEFAULT_CONTRACT_DIR) {
  return buildMatrixForDefinition(loadDefinition(contractDir));
}

export function renderMatrix(vectors) {
  return `${JSON.stringify(vectors, null, 2)}\n`;
}

function parseArgs(argv) {
  let contractDir = DEFAULT_CONTRACT_DIR;
  let check = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--check") check = true;
    else if (arg === "--contract-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--contract-dir requires a path");
      contractDir = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { contractDir, check };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`vectors: FAIL ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  const vectors = buildMatrix(args.contractDir);
  const rendered = renderMatrix(vectors);
  const outputFile = path.join(args.contractDir, "vectors", "reducer-matrix.json");
  if (args.check) {
    let current = null;
    try {
      current = readFileSync(outputFile, "utf8");
    } catch {
      current = null;
    }
    if (current !== rendered) {
      process.stderr.write(`vectors: FAIL stale matrix ${outputFile}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`vectors: ok count=${vectors.length}\n`);
    return;
  }
  writeFileSync(outputFile, rendered);
  process.stdout.write(`vectors: wrote count=${vectors.length} (${outputFile})\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
