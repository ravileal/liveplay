#!/usr/bin/env node
// Deterministic state × event coverage report for the contract vectors.
// Re-derives the expected matrix from the charts, compares the committed
// vectors, and prints a stable counter line:
//   coverage: states=<n> transitions=<n> forbidden=<n> covered=<n> missing=<n>

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadDefinition } from "../js/src/definition.js";
import { buildMatrixForDefinition, collectStates } from "./generate-vectors.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONTRACT_DIR = path.resolve(SCRIPT_DIR, "../contract");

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

export function checkCoverage(contractDir = DEFAULT_CONTRACT_DIR) {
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
  };
}

function parseContractDir(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--contract-dir") {
      const value = argv[index + 1];
      if (!value) throw new Error("--contract-dir requires a path");
      return path.resolve(value);
    }
  }
  return DEFAULT_CONTRACT_DIR;
}

function main() {
  let contractDir;
  try {
    contractDir = parseContractDir(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`coverage: FAIL INVALID_ARGUMENT $ ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  let result;
  try {
    result = checkCoverage(contractDir);
  } catch (error) {
    process.stderr.write(`coverage: FAIL ${error.code || "ERROR"} ${error.path || "$"} (${error.message})\n`);
    process.exitCode = 1;
    return;
  }
  const { states, transitions, forbidden, covered, missing } = result.counts;
  process.stdout.write(
    `coverage: states=${states} transitions=${transitions} forbidden=${forbidden} covered=${covered} missing=${missing}\n`,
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
