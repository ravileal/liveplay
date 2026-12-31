import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefinition } from "../src/definition.js";
import { createReducer } from "../src/reducer.js";
import { createRuntime } from "../src/runtime.js";
import { FakeTransport } from "../../test-harness/js/fake-transport.js";
import { FakeClock } from "../../test-harness/js/fake-clock.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(TESTS_DIR, "../src");
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");

test("bundled JS core avoids Object.hasOwn (ES2019 browser compatibility)", () => {
  const files = readdirSync(SRC_DIR).filter((name) => name.endsWith(".js")).sort();
  assert.ok(files.length > 0);
  for (const name of files) {
    const source = readFileSync(path.join(SRC_DIR, name), "utf8");
    assert.equal(
      /\bObject\.hasOwn\b/.test(source),
      false,
      `${name} must use the hasOwnProperty helper, not ES2022 Object.hasOwn`,
    );
  }
});

test("reducer and runtime work with Object.hasOwn unavailable and dispose payload re-enters the chart", async () => {
  const originalHasOwn = Object.hasOwn;
  let decision;
  let stateAfter;
  let active;
  let stopCall;
  try {
    Object.hasOwn = undefined;
    const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));
    const reducer = createReducer(definition, "clientPlayer");
    decision = reducer(
      { value: "ready.playing", context: {}, epochId: 1 },
      { type: "SEEK", payload: { position: 10 } },
    );
    const transport = new FakeTransport();
    const runtime = createRuntime({
      definition,
      chartId: "clientPlayer",
      transport,
      clock: new FakeClock(),
      id: "compat-dispose",
    });
    runtime.dispatch({ type: "LOAD" });
    transport.respond(0, { type: "MANIFEST_READY", epochId: 1 });
    for (let index = 0; index < 16; index += 1) await Promise.resolve();
    runtime.dispatch({ type: "SEEK", payload: { position: 10 } });
    runtime.dispose({ type: "DISPOSE", payload: { position: 10 } });
    stateAfter = runtime.getState();
    active = runtime.activeChannels();
    stopCall = transport.calls.find((call) => call.effect.op === "stop-session");
  } finally {
    Object.hasOwn = originalHasOwn;
  }

  assert.equal(decision.rejected, undefined);
  assert.equal(decision.state.value, "seeking.requesting");
  assert.equal(stateAfter.value, "idle");
  assert.deepEqual(active, []);
  assert.ok(stopCall);
  assert.equal(stopCall.effect.channel, "session");
  assert.equal(stopCall.context.signal.aborted, false);
});
