import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const ISOLATION_FIXTURES = [
  { name: "dotted app module", source: "import app.stream\n", expected: /forbidden import/ },
  { name: "from app import", source: "from app import stream\n", expected: /forbidden import/ },
  { name: "bare import app", source: "import app\n", expected: /forbidden import/ },
  { name: "from test import", source: "from test import helper\n", expected: /forbidden import/ },
  { name: "comma import with time", source: "import os, time\n", expected: /forbidden clock\/random/ },
  { name: "comma import with random", source: "import json, random\n", expected: /forbidden clock\/random/ },
];

for (const fixture of ISOLATION_FIXTURES) {
  test(`verify-isolation rejects temporary fixture (${fixture.name})`, () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-isolation-"));
    try {
      const copyDir = path.join(tempRoot, "state-engine");
      cpSync(MODULE_ROOT, copyDir, {
        recursive: true,
        filter: (source) => !source.includes("__pycache__"),
      });
      writeFileSync(
        path.join(copyDir, "python", "state_engine", "_forbidden_fixture.py"),
        fixture.source,
        "utf8",
      );
      const result = spawnSync("bash", [path.join(copyDir, "scripts", "verify-isolation.sh")], {
        cwd: tempRoot,
        encoding: "utf8",
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      assert.notEqual(result.status, 0, `expected failure, got status ${result.status}: ${output}`);
      assert.match(output, fixture.expected);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
}
