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
import { resolveTransition, stateAt } from "../js/src/transition.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONTRACT_DIR = path.resolve(SCRIPT_DIR, "../contract");

const SAMPLE_PAYLOAD_VALUES = {
  "payload.position": 42,
  "payload.segment": "seg001",
  "payload.transient": true,
  "payload.seg1.part2": "part002",
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function sampleValue(payloadPath) {
  if (!Object.hasOwn(SAMPLE_PAYLOAD_VALUES, payloadPath)) {
    throw new Error(`No deterministic sample payload value for ${payloadPath}`);
  }
  return SAMPLE_PAYLOAD_VALUES[payloadPath];
}

function payloadSegments(payloadPath) {
  if (typeof payloadPath !== "string" || !payloadPath.startsWith("payload.")) return null;
  const segments = payloadPath.slice("payload.".length).split(".");
  if (segments.some((segment) => segment.length === 0)) return null;
  return segments;
}

function setPayloadPath(payload, payloadPath, value) {
  const segments = payloadSegments(payloadPath);
  if (segments === null) return;
  let current = payload;
  for (const segment of segments.slice(0, -1)) {
    if (!Object.hasOwn(current, segment)) current[segment] = {};
    else if (!isObject(current[segment])) {
      throw new Error(`Payload path ${payloadPath} conflicts with non-object segment ${segment}`);
    }
    current = current[segment];
  }
  const leaf = segments[segments.length - 1];
  if (!Object.hasOwn(current, leaf)) current[leaf] = value;
}

function assignPayloadPath(payload, payloadPath) {
  const segments = payloadSegments(payloadPath);
  if (segments === null) return;
  let current = payload;
  for (const segment of segments.slice(0, -1)) {
    if (!Object.hasOwn(current, segment)) current[segment] = {};
    else if (!isObject(current[segment])) {
      throw new Error(`Payload path ${payloadPath} conflicts with non-object segment ${segment}`);
    }
    current = current[segment];
  }
  const leaf = segments[segments.length - 1];
  if (Object.hasOwn(current, leaf)) return;
  current[leaf] = sampleValue(payloadPath);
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
        setPayloadPath(payload, guard.path, cloneJson(guard.value));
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
  const resolved = resolveTransition(chart, statePath, event, {});
  if (resolved === null) return payload;
  for (const exitPath of resolved.exitPaths) {
    const stateDef = stateAt(chart, exitPath);
    if (stateDef) effectKeyFromPaths(chart, stateDef.exit, payload);
  }
  for (const entryPath of resolved.entryPaths) {
    const stateDef = stateAt(chart, entryPath);
    if (stateDef) effectKeyFromPaths(chart, stateDef.entry, payload);
  }
  effectKeyFromPaths(chart, resolved.transition.effects, payload);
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
  let vectors;
  let rendered;
  try {
    vectors = buildMatrix(args.contractDir);
    rendered = renderMatrix(vectors);
  } catch (error) {
    process.stderr.write(`vectors: FAIL ${error.code || "ERROR"} ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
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
