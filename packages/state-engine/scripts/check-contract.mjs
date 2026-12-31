#!/usr/bin/env node
// Deterministic lint of the state-engine contract: schemas, reference charts and vectors.
// Reads files only; never uses the network, global clock/random or timers.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { validateStatechart } from "../js/src/definition.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONTRACT_DIR = path.resolve(SCRIPT_DIR, "../contract");

const REQUIRED_SCHEMAS = [
  {
    file: "statechart.schema.json",
    requiredKeys: ["$schema", "properties", "$defs"],
    requiredDefs: ["state", "effect", "transition", "guard"],
  },
  {
    file: "protocol.schema.json",
    requiredKeys: ["$schema", "$defs"],
    requiredDefs: [
      "State",
      "Event",
      "Effect",
      "Decision",
      "Rejected",
      "RequestEnvelope",
      "CancelEnvelope",
      "ResponseEnvelope",
    ],
  },
];

const REQUIRED_CHARTS = ["client-player.json", "server-delivery.json"];
const REQUIRED_CHART_IDS = ["clientPlayer", "serverDelivery"];

function readJsonFile(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function listJsonFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stats = statSync(full);
      if (stats.isDirectory()) walk(full);
      else if (name.endsWith(".json")) found.push(full);
    }
  };
  if (statSync(root).isDirectory()) walk(root);
  return found;
}

export function lintContract(contractDir = DEFAULT_CONTRACT_DIR) {
  const errors = [];
  const relative = (file) => path.relative(contractDir, file).split(path.sep).join("/");
  const fail = (code, where, file) => errors.push({ code, where, file });

  let schemaCount = 0;
  for (const schema of REQUIRED_SCHEMAS) {
    const file = path.join(contractDir, schema.file);
    let parsed;
    try {
      parsed = readJsonFile(file);
    } catch {
      fail("MISSING_CONTRACT_FILE", "$", schema.file);
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      fail("INVALID_SCHEMA", "$", schema.file);
      continue;
    }
    let valid = true;
    for (const key of schema.requiredKeys) {
      if (!(key in parsed)) {
        fail("INVALID_SCHEMA", key, schema.file);
        valid = false;
      }
    }
    const defs = parsed.$defs;
    if (defs === null || typeof defs !== "object" || Array.isArray(defs)) {
      fail("INVALID_SCHEMA", "$defs", schema.file);
      valid = false;
    } else {
      for (const name of schema.requiredDefs) {
        if (!(name in defs)) {
          fail("INVALID_SCHEMA", `$defs.${name}`, schema.file);
          valid = false;
        }
      }
    }
    if (valid) schemaCount += 1;
  }

  const chartsDir = path.join(contractDir, "charts");
  let chartFiles = [];
  try {
    chartFiles = readdirSync(chartsDir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => path.join(chartsDir, name));
  } catch {
    fail("MISSING_CONTRACT_FILE", "charts", "charts");
  }

  for (const required of REQUIRED_CHARTS) {
    if (!chartFiles.some((file) => path.basename(file) === required)) {
      fail("MISSING_CONTRACT_FILE", "charts", `charts/${required}`);
    }
  }

  let chartCount = 0;
  const seenIds = new Set();
  for (const file of chartFiles) {
    const rel = relative(file);
    let chart;
    try {
      chart = readJsonFile(file);
    } catch {
      fail("INVALID_JSON", "$", rel);
      continue;
    }
    try {
      validateStatechart(chart);
    } catch (error) {
      fail(error.code || "INVALID_CHART", error.path || "$", rel);
      continue;
    }
    if (seenIds.has(chart.id)) {
      fail("DUPLICATE_CHART_ID", "id", rel);
      continue;
    }
    seenIds.add(chart.id);
    chartCount += 1;
  }
  for (const id of REQUIRED_CHART_IDS) {
    if (!seenIds.has(id)) {
      fail("MISSING_CHART_ID", "id", "charts");
    }
  }

  const vectorsDir = path.join(contractDir, "vectors");
  let vectorFiles = [];
  try {
    if (!statSync(vectorsDir).isDirectory()) {
      fail("MISSING_CONTRACT_FILE", "vectors", "vectors");
    } else {
      vectorFiles = listJsonFiles(vectorsDir);
      const readme = path.join(vectorsDir, "README.md");
      let hasReadme = false;
      try {
        hasReadme = statSync(readme).isFile();
      } catch {
        hasReadme = false;
      }
      if (!hasReadme) fail("MISSING_CONTRACT_FILE", "vectors/README.md", "vectors/README.md");
    }
  } catch {
    fail("MISSING_CONTRACT_FILE", "vectors", "vectors");
  }
  let vectorCount = 0;
  for (const file of vectorFiles) {
    try {
      readJsonFile(file);
      vectorCount += 1;
    } catch {
      fail("INVALID_JSON", "$", relative(file));
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    counts: { charts: chartCount, schemas: schemaCount, vectors: vectorCount },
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
    process.stderr.write(`contract: FAIL INVALID_ARGUMENT $ ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  const result = lintContract(contractDir);
  if (!result.ok) {
    for (const error of result.errors) {
      process.stderr.write(`contract: FAIL ${error.code} ${error.where} (${error.file})\n`);
    }
    process.exitCode = 1;
    return;
  }
  const { charts, schemas, vectors } = result.counts;
  process.stdout.write(`contract: ok charts=${charts} schemas=${schemas} vectors=${vectors}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
