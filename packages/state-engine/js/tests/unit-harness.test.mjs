import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { FakeClock } from "../../test-harness/js/fake-clock.js";
import { Deferred } from "../../test-harness/js/deferred.js";
import { RecordingObserver } from "../../test-harness/js/recording-observer.js";
import { FakeTransport } from "../../test-harness/js/fake-transport.js";
import * as stateEngine from "../src/index.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");

function runClockScenario() {
  const clock = new FakeClock();
  const fired = [];
  clock.setTimeout(() => fired.push(["late", clock.now()]), 100);
  clock.setTimeout(() => fired.push(["tie-a", clock.now()]), 40);
  clock.setTimeout(() => fired.push(["tie-b", clock.now()]), 40);
  const cancelled = clock.setTimeout(() => fired.push(["cancelled", clock.now()]), 50);
  assert.equal(clock.clearTimeout(cancelled), true);
  assert.equal(clock.clearTimeout(cancelled), false);

  const before = { fired: [...fired], pending: clock.pending(), now: clock.now() };
  assert.equal(clock.now(), 0);
  assert.equal(clock.pending(), 3);

  clock.advance(99);
  const during = { fired: [...fired], pending: clock.pending(), now: clock.now() };
  assert.deepEqual(fired, [
    ["tie-a", 40],
    ["tie-b", 40],
  ]);
  assert.equal(clock.pending(), 1);

  clock.advance(1);
  const after = { fired: [...fired], pending: clock.pending(), now: clock.now() };
  assert.deepEqual(fired, [
    ["tie-a", 40],
    ["tie-b", 40],
    ["late", 100],
  ]);
  assert.equal(clock.pending(), 0);

  return { before, during, after, fired, now: clock.now() };
}

test("FakeClock delivers identical virtual timestamps across two runs", () => {
  const first = runClockScenario();
  const second = runClockScenario();
  assert.deepEqual(first, second);
  assert.deepEqual(first.fired, [
    ["tie-a", 40],
    ["tie-b", 40],
    ["late", 100],
  ]);
  assert.deepEqual(first.before.fired, []);
  assert.equal(first.during.pending, 1);
  assert.equal(first.after.pending, 0);
});

test("FakeClock advances virtual time without real waiting", () => {
  const clock = new FakeClock(5);
  const fired = [];
  clock.setTimeout(() => fired.push(clock.now()), 1_000_000);
  const started = performance.now();
  clock.advance(1_000_000);
  const elapsed = performance.now() - started;
  assert.deepEqual(fired, [1_000_005]);
  assert.equal(clock.now(), 1_000_005);
  assert.ok(elapsed < 250, `virtual advance took ${elapsed}ms of real time`);
  assert.equal(clock.pending(), 0);
});

test("FakeClock rejects invalid delays and start values", () => {
  assert.throws(() => new FakeClock(-1), RangeError);
  const clock = new FakeClock();
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
    assert.throws(() => clock.setTimeout(() => {}, bad), RangeError);
  }
  assert.throws(() => clock.setTimeout("not a function", 1), TypeError);
  assert.equal(clock.pending(), 0);
});

test("Deferred settles once and ignores later settlements", async () => {
  const deferred = new Deferred();
  assert.equal(deferred.settled, false);
  assert.equal(deferred.state, "pending");
  assert.equal(deferred.resolve("first"), true);
  assert.equal(deferred.settled, true);
  assert.equal(deferred.state, "fulfilled");
  assert.equal(deferred.resolve("second"), false);
  assert.equal(deferred.reject(new Error("late")), false);
  assert.equal(await deferred.promise, "first");

  const rejected = new Deferred();
  const assertion = assert.rejects(rejected.promise, /boom/);
  assert.equal(rejected.reject(new Error("boom")), true);
  await assertion;
  assert.equal(rejected.state, "rejected");
});

test("RecordingObserver records, counts and clears entries", () => {
  const observer = new RecordingObserver();
  assert.equal(observer.size, 0);
  const entry = {
    previousState: { value: "idle", context: {}, epochId: 0 },
    state: { value: "loading", context: {}, epochId: 1 },
    event: { type: "LOAD" },
    effects: [],
  };
  observer.record(entry);
  assert.equal(observer.size, 1);
  assert.deepEqual(observer.entries, [entry]);
  observer.clear();
  assert.equal(observer.size, 0);
  assert.deepEqual(observer.entries, []);
});

test("FakeTransport records sends and settles pending calls", async () => {
  const transport = new FakeTransport();
  const signal = new AbortController().signal;
  const response = transport.send(
    { op: "fetch-manifest", channel: "manifest", args: {} },
    { signal, epochId: 1, key: "manifest", channel: "manifest" },
  );
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.pending().length, 1);
  assert.equal(transport.calls[0].context.signal, signal);
  assert.equal(transport.calls[0].deferred.settled, false);
  assert.equal(transport.respond(0, { type: "MANIFEST_READY", epochId: 1 }), true);
  assert.equal(transport.pending().length, 0);
  assert.deepEqual(await response, { type: "MANIFEST_READY", epochId: 1 });
  assert.equal(transport.respond(0, { type: "IGNORED" }), false);
});

test("state-engine package entry exports a module namespace", () => {
  assert.equal(typeof stateEngine, "object");
  assert.notEqual(stateEngine, null);
});

function copyModuleForIsolation() {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-isolation-"));
  const copyDir = path.join(tempRoot, "state-engine");
  cpSync(MODULE_ROOT, copyDir, {
    recursive: true,
    filter: (source) => !source.includes("__pycache__"),
  });
  return { tempRoot, copyDir };
}

function writeStubTestAll(copyDir, body) {
  writeFileSync(
    path.join(copyDir, "scripts", "test-all.sh"),
    `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`,
    "utf8",
  );
}

function runVerifyIsolation(copyDir, tempRoot, extraEnv = {}) {
  const result = spawnSync(
    "bash",
    [path.join(copyDir, "scripts", "verify-isolation.sh")],
    {
      cwd: tempRoot,
      encoding: "utf8",
      env: { ...process.env, ...extraEnv },
    },
  );
  return { result, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ISOLATION_FIXTURES = [
  {
    name: "dotted app module",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import app.stream\n",
    expected: /forbidden import/,
  },
  {
    name: "from app import",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "from app import stream\n",
    expected: /forbidden import/,
  },
  {
    name: "bare import app",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import app\n",
    expected: /forbidden import/,
  },
  {
    name: "from test import",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "from test import helper\n",
    expected: /forbidden import/,
  },
  {
    name: "comma import with time",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import os, time\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "comma import with random",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import json, random\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "python from datetime import",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "from datetime import datetime\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "python from time import",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "from time import sleep\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "python uuid and secrets imports",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import uuid\nimport secrets\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "python time usage",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "value = time.monotonic()\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "js from app import",
    file: "js/src/_forbidden_fixture.js",
    source: 'import { stream } from "app/stream.js";\n',
    expected: /forbidden import/,
  },
  {
    name: "js side-effect import app",
    file: "js/src/_forbidden_fixture.js",
    source: 'import "app/stream.js";\n',
    expected: /forbidden import/,
  },
  {
    name: "js require app",
    file: "js/src/_forbidden_fixture.js",
    source: 'const stream = require("app/stream.js");\n',
    expected: /forbidden import/,
  },
  {
    name: "js dynamic import app",
    file: "js/src/_forbidden_fixture.js",
    source: 'const stream = await import("app/stream.js");\n',
    expected: /forbidden import/,
  },
  {
    name: "js test path import",
    file: "js/src/_forbidden_fixture.js",
    source: 'import { helper } from "test/helper.js";\n',
    expected: /forbidden import/,
  },
  {
    name: "js player-ui import",
    file: "js/src/_forbidden_fixture.js",
    source: 'import { ui } from "packages/player-ui/index.js";\n',
    expected: /forbidden import/,
  },
  {
    name: "python home liveplay path reference",
    file: "python/state_engine/_forbidden_fixture.py",
    source: 'REPO_PATH = "/home/ravi/projects/liveplay/app/stream.py"\n',
    expected: /forbidden reference/,
  },
  {
    name: "python player-ui path reference",
    file: "python/state_engine/_forbidden_fixture.py",
    source: 'UI_DIR = "packages/player-ui"\n',
    expected: /forbidden reference/,
  },
  {
    name: "python test path reference",
    file: "python/state_engine/_forbidden_fixture.py",
    source: 'TEST_DIR = "test/helper.py"\n',
    expected: /forbidden reference/,
  },
  {
    name: "js home liveplay path reference",
    file: "js/src/_forbidden_fixture.js",
    source: 'const repo = "/home/ravi/projects/liveplay";\n',
    expected: /forbidden reference/,
  },
  {
    name: "js player-ui path reference",
    file: "js/src/_forbidden_fixture.js",
    source: 'const ui = "packages/player-ui/src";\n',
    expected: /forbidden reference/,
  },
  {
    name: "js test path reference",
    file: "js/src/_forbidden_fixture.js",
    source: 'const helper = "test/helper.mjs";\n',
    expected: /forbidden reference/,
  },
  {
    name: "js Math.random",
    file: "js/src/_forbidden_fixture.js",
    source: "const value = Math.random();\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "js Date.now",
    file: "js/src/_forbidden_fixture.js",
    source: "const now = Date.now();\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "js new Date",
    file: "js/src/_forbidden_fixture.js",
    source: "const now = new Date();\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "js Date call",
    file: "js/src/_forbidden_fixture.js",
    source: "const now = Date();\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "js performance.now",
    file: "js/src/_forbidden_fixture.js",
    source: "const started = performance.now();\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "js process.hrtime",
    file: "js/src/_forbidden_fixture.js",
    source: "const started = process.hrtime();\n",
    expected: /forbidden clock\/random/,
  },
  {
    name: "python threading.Timer",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import threading\nthreading.Timer(1, lambda: None).start()\n",
    expected: /forbidden timer/,
  },
  {
    name: "python from threading import Timer",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "from threading import Timer\n",
    expected: /forbidden timer/,
  },
  {
    name: "python asyncio.sleep",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "import asyncio\nasyncio.sleep(0)\n",
    expected: /forbidden timer/,
  },
  {
    name: "python from asyncio import sleep",
    file: "python/state_engine/_forbidden_fixture.py",
    source: "from asyncio import sleep\n",
    expected: /forbidden timer/,
  },
  {
    name: "js setTimeout",
    file: "js/src/_forbidden_fixture.js",
    source: "setTimeout(() => {}, 10);\n",
    expected: /forbidden timer/,
  },
  {
    name: "js setInterval",
    file: "js/src/_forbidden_fixture.js",
    source: "setInterval(() => {}, 10);\n",
    expected: /forbidden timer/,
  },
  {
    name: "js setImmediate",
    file: "js/src/_forbidden_fixture.js",
    source: "setImmediate(() => {});\n",
    expected: /forbidden timer/,
  },
];

for (const fixture of ISOLATION_FIXTURES) {
  test(`verify-isolation rejects temporary fixture (${fixture.name})`, () => {
    const { tempRoot, copyDir } = copyModuleForIsolation();
    try {
      writeStubTestAll(copyDir, 'echo "STUB-UNEXPECTED-RUN"');
      const target = path.join(copyDir, fixture.file);
      writeFileSync(target, fixture.source, "utf8");
      const { result, output } = runVerifyIsolation(copyDir, tempRoot);
      assert.notEqual(result.status, 0, `expected failure, got status ${result.status}: ${output}`);
      assert.match(output, fixture.expected);
      assert.doesNotMatch(output, /STUB-UNEXPECTED-RUN/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}

const DEPENDENCY_FIXTURES = [
  {
    name: "js runtime dependency",
    mutate(copyDir) {
      const file = path.join(copyDir, "js", "package.json");
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      pkg.dependencies = { "left-pad": "1.3.0" };
      writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    },
  },
  {
    name: "js dev dependency",
    mutate(copyDir) {
      const file = path.join(copyDir, "js", "package.json");
      const pkg = JSON.parse(readFileSync(file, "utf8"));
      pkg.devDependencies = { esbuild: "0.25.0" };
      writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
    },
  },
  {
    name: "python project dependency",
    mutate(copyDir) {
      const file = path.join(copyDir, "python", "pyproject.toml");
      const text = readFileSync(file, "utf8").replace(
        "dependencies = []",
        'dependencies = ["requests>=2"]',
      );
      writeFileSync(file, text, "utf8");
    },
  },
  {
    name: "python optional dependency",
    mutate(copyDir) {
      const file = path.join(copyDir, "python", "pyproject.toml");
      const text = readFileSync(file, "utf8").replace(
        "dependencies = []",
        'dependencies = []\n\n[project.optional-dependencies]\nextra = ["httpx"]',
      );
      writeFileSync(file, text, "utf8");
    },
  },
  {
    name: "python build dependency",
    mutate(copyDir) {
      const file = path.join(copyDir, "python", "pyproject.toml");
      const text = readFileSync(file, "utf8").replace(
        'requires = ["setuptools>=61"]',
        'requires = ["setuptools>=61", "wheel"]',
      );
      writeFileSync(file, text, "utf8");
    },
  },
];

for (const fixture of DEPENDENCY_FIXTURES) {
  test(`verify-isolation rejects dependency fixture (${fixture.name})`, () => {
    const { tempRoot, copyDir } = copyModuleForIsolation();
    try {
      writeStubTestAll(copyDir, 'echo "STUB-UNEXPECTED-RUN"');
      fixture.mutate(copyDir);
      const { result, output } = runVerifyIsolation(copyDir, tempRoot);
      assert.notEqual(result.status, 0, `expected failure, got status ${result.status}: ${output}`);
      assert.match(output, /forbidden dependency/);
      assert.doesNotMatch(output, /STUB-UNEXPECTED-RUN/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}

test("verify-isolation passes clean module and sanitizes extraction cwd/env", () => {
  const { tempRoot, copyDir } = copyModuleForIsolation();
  try {
    writeStubTestAll(
      copyDir,
      [
        'origin="${STATE_ENGINE_TEST_ORIGIN:-}"',
        'if [ -n "$origin" ] && [[ "$PWD" == "$origin"* ]]; then echo "cwd-inside-origin: $PWD" >&2; exit 11; fi',
        'if [ -n "${PYTHONPATH:-}" ]; then echo "PYTHONPATH-leaked: $PYTHONPATH" >&2; exit 12; fi',
        'if [ -n "${NODE_PATH:-}" ]; then echo "NODE_PATH-leaked: $NODE_PATH" >&2; exit 13; fi',
        'if [ ! -f "$PWD/state-engine/contract/statechart.schema.json" ]; then echo "missing-contract-in-copy" >&2; exit 14; fi',
        'if [ ! -f "$PWD/state-engine/js/package.json" ] || [ ! -f "$PWD/state-engine/python/pyproject.toml" ]; then echo "missing-metadata-in-copy" >&2; exit 15; fi',
        'echo "STUB-OK"',
      ].join("\n"),
    );
    const { result, output } = runVerifyIsolation(copyDir, tempRoot, {
      STATE_ENGINE_TEST_ORIGIN: copyDir,
      PYTHONPATH: path.join(copyDir, "python"),
      NODE_PATH: path.join(copyDir, "js"),
    });
    assert.equal(result.status, 0, output);
    assert.match(output, /STUB-OK/);
    assert.match(output, /verify-isolation: PASS extracted test-all/);
    assert.doesNotMatch(output, /verify-isolation: FAIL/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

const REPO_WRITE_FIXTURES = [
  {
    name: "new file in repository",
    stub(copyDir) {
      const probe = path.join(copyDir, "ISOLATION_WRITE_PROBE");
      return `printf 'touched' > ${shellQuote(probe)}`;
    },
  },
  {
    name: "modified existing repository file",
    stub(copyDir) {
      return `printf '\\n# touched\\n' >> ${shellQuote(path.join(copyDir, "README.md"))}`;
    },
  },
];

for (const fixture of REPO_WRITE_FIXTURES) {
  test(`verify-isolation rejects extracted test touching repo (${fixture.name})`, () => {
    const { tempRoot, copyDir } = copyModuleForIsolation();
    try {
      writeStubTestAll(copyDir, fixture.stub(copyDir));
      const { result, output } = runVerifyIsolation(copyDir, tempRoot);
      assert.notEqual(result.status, 0, `expected failure, got status ${result.status}: ${output}`);
      assert.match(output, /forbidden repo write/);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}
