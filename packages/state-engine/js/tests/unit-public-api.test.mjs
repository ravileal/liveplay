import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as stateEngine from "../src/index.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const JS_DIR = path.resolve(TESTS_DIR, "..");
const MODULE_ROOT = path.resolve(JS_DIR, "..");
const PACKAGE_JSON = path.join(JS_DIR, "package.json");
const README = path.join(MODULE_ROOT, "README.md");

const ALLOWED_EXPORTS = Object.freeze(
  [
    "ProtocolError",
    "StatechartError",
    "StrategyNotFound",
    "bumpEpoch",
    "createCancellationRegistry",
    "createDefinition",
    "createInitialState",
    "createObserver",
    "createReducer",
    "createRuntime",
    "createStrategies",
    "isCurrentEpoch",
    "loadDefinition",
    "parseCancel",
    "parseRequest",
    "parseResponse",
    "playerStrategies",
    "serializeCancel",
    "serializeRequest",
    "serializeResponse",
    "serverStrategies",
    "statePath",
    "validateCancel",
    "validateRequest",
    "validateResponse",
    "validateStatechart",
  ].sort(),
);

function assertPublicSurface(actualKeys, allowedKeys) {
  const allowed = new Set(allowedKeys);
  const actual = new Set(actualKeys);
  const unexpected = [...actual].filter((key) => !allowed.has(key)).sort();
  if (unexpected.length > 0) {
    throw new Error(`UNDOCUMENTED_EXPORT: ${unexpected.join(", ")}`);
  }
  const missing = [...allowed].filter((key) => !actual.has(key)).sort();
  if (missing.length > 0) {
    throw new Error(`MISSING_EXPORT: ${missing.join(", ")}`);
  }
  const duplicates = actualKeys.filter(
    (key, index) => actualKeys.indexOf(key) !== index,
  );
  if (duplicates.length > 0) {
    throw new Error(`DUPLICATE_EXPORT: ${duplicates.join(", ")}`);
  }
  return true;
}

test("public API exposes exactly the frozen export list", () => {
  const actualKeys = Object.keys(stateEngine);
  assert.equal(assertPublicSurface(actualKeys, ALLOWED_EXPORTS), true);
  assert.deepEqual([...actualKeys].sort(), [...ALLOWED_EXPORTS]);
  for (const name of ALLOWED_EXPORTS) {
    assert.notEqual(stateEngine[name], undefined, `${name} must be defined`);
  }
});

test("public API surface check rejects accidental and missing exports", () => {
  assert.throws(
    () => assertPublicSurface([...ALLOWED_EXPORTS, "accidentalHelper"], ALLOWED_EXPORTS),
    /UNDOCUMENTED_EXPORT: accidentalHelper/,
  );
  assert.throws(
    () => assertPublicSurface(ALLOWED_EXPORTS.slice(1), ALLOWED_EXPORTS),
    /MISSING_EXPORT: ProtocolError/,
  );
  assert.throws(
    () => assertPublicSurface([...ALLOWED_EXPORTS, "createObserver"], ALLOWED_EXPORTS),
    /DUPLICATE_EXPORT: createObserver/,
  );
});

test("every public export is documented in the module README", () => {
  const readme = readFileSync(README, "utf8");
  for (const name of ALLOWED_EXPORTS) {
    assert.ok(
      readme.includes(`\`${name}\``),
      `README.md must document public export: ${name}`,
    );
  }
});

test("package metadata freezes name, version, contract version and exports", () => {
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
  assert.equal(pkg.name, "@ravileal/state-engine");
  assert.equal(pkg.version, "0.1.0");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.contractVersion, 1);
  assert.deepEqual(pkg.exports, { ".": "./src/index.js" });
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
  assert.equal(pkg.peerDependencies, undefined);
});

test("clean process imports the installed package from outside the repository", () => {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-js-import-"));
  try {
    const packageDir = path.join(
      tempRoot,
      "node_modules",
      "@ravileal",
      "state-engine",
    );
    mkdirSync(path.dirname(packageDir), { recursive: true });
    cpSync(JS_DIR, packageDir, { recursive: true });

    const script = `
import("@ravileal/state-engine").then((mod) => {
  const keys = Object.keys(mod).sort();
  const bumped = mod.bumpEpoch({ value: "idle", context: {}, epochId: 0 });
  process.stdout.write(JSON.stringify({ keys, epochId: bumped.epochId }));
}).catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
`;
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: tempRoot,
      encoding: "utf8",
      env: { ...process.env, NODE_PATH: "" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(parsed, { keys: [...ALLOWED_EXPORTS], epochId: 1 });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
