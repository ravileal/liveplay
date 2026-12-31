import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadDefinition } from "../src/definition.js";
import { createRuntime } from "../src/runtime.js";
import { createStrategies, playerStrategies } from "../src/strategies.js";
import { FakeClock } from "../../test-harness/js/fake-clock.js";
import { RecordingObserver } from "../../test-harness/js/recording-observer.js";
import {
  JourneyExpectationError,
  createClientSnapshot,
  loadScenarios,
  runScenario,
  runScenarioRepeated,
} from "../../test-harness/js/journey-harness.js";
import { StdioTransport } from "../../test-harness/js/stdio-transport.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const SCENARIOS_DIR = path.join(MODULE_ROOT, "test-harness", "scenarios");
const SERVER_STDIO = path.join(
  MODULE_ROOT,
  "test-harness",
  "python",
  "server_stdio.py",
);
const JOURNEYS = ["J1", "J4", "J5", "J6", "J10"];
const REPETITIONS = 5;
const ZERO_STATS = {
  active_keys: 0,
  active_work: 0,
  waiters: 0,
  cancelled: 0,
};

const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));
const playerRegistry = createStrategies(playerStrategies);

async function flushMicrotasks() {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
}

function callSummary(call) {
  return {
    index: call.index,
    op: call.effect.op,
    channel: call.effect.channel,
    key: call.effect.key,
    epochId: call.effect.epochId,
    aborted: call.context?.signal?.aborted === true,
    settled: call.deferred?.settled === true,
  };
}

async function buildLoopbackJourney({ scenario, clock }) {
  const transport = new StdioTransport({
    scriptPath: SERVER_STDIO,
    cwd: MODULE_ROOT,
    id: scenario.id,
  });
  await transport.start();
  const observer = new RecordingObserver();
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    observer,
    clock,
    id: scenario.id,
  });
  const drag = { moves: 0, preview: null, commits: 0 };
  let disposed = false;

  async function syncSide() {
    await transport.syncClock(clock.now());
    await flushMicrotasks();
    await transport.whenIdle();
    await flushMicrotasks();
  }

  function clientSnapshot() {
    const base = createClientSnapshot({ runtime, transport, observer, clock });
    const pendingEffects = transport.calls
      .filter(
        (call) =>
          call.deferred.settled !== true &&
          call.context?.signal?.aborted !== true,
      )
      .map((call) => ({
        channel: call.effect.channel,
        key: call.effect.key,
        epochId: call.effect.epochId,
        op: call.effect.op,
      }));
    return {
      ...base,
      events: observer.entries.map((entry) => entry.event.type),
      view: playerRegistry.render(base.state),
      drag: { ...drag },
      seek_requests: transport.calls
        .filter((call) => call.effect.channel === "seek")
        .map(callSummary),
      pending_effects: pendingEffects,
      disposed,
    };
  }

  async function snapshot() {
    await syncSide();
    const client = clientSnapshot();
    const server = await transport.serverSnapshot();
    await flushMicrotasks();
    return {
      client,
      server,
      transport: transport.transcript(),
    };
  }

  return {
    actions: {
      dispatch: async (_ctx, args) => {
        await syncSide();
        const state = runtime.dispatch(args.event);
        await flushMicrotasks();
        await transport.whenIdle();
        await flushMicrotasks();
        return state;
      },
      dragMove: (_ctx, args) => {
        drag.moves += 1;
        drag.preview = args.position;
        return { moves: drag.moves, preview: drag.preview };
      },
      dragCommit: async () => {
        if (drag.preview === null) {
          throw new Error("dragCommit requires a prior dragMove");
        }
        await syncSide();
        drag.commits += 1;
        const state = runtime.dispatch({
          type: "SEEK",
          payload: { position: drag.preview },
        });
        await flushMicrotasks();
        await transport.whenIdle();
        await flushMicrotasks();
        return state;
      },
      disposeRuntime: async () => {
        await syncSide();
        disposed = true;
        runtime.dispose();
        await flushMicrotasks();
        await transport.whenIdle();
        await flushMicrotasks();
        return {
          tokens: runtime.activeChannels(),
          disposed,
        };
      },
      closeServer: async () => {
        await syncSide();
        const stats = await transport.closeBridge();
        await transport.whenIdle();
        await flushMicrotasks();
        return stats;
      },
    },
    snapshot,
    dispose: async () => {
      runtime.dispose();
      disposed = true;
      await flushMicrotasks();
      try {
        await transport.whenIdle();
      } catch {
        // The audit records transport errors explicitly below.
      }
      await flushMicrotasks();
      const client = clientSnapshot();
      let serverBeforeClose = null;
      let serverAfterClose = null;
      let exit = null;
      if (!transport.exited) {
        try {
          await syncSide();
          serverBeforeClose = await transport.serverSnapshot();
          await transport.closeBridge();
          serverAfterClose = await transport.serverSnapshot();
        } catch (error) {
          serverAfterClose = { error: `${error.name}: ${error.message}` };
        }
        const exitInfo = await transport.shutdown();
        exit = { code: exitInfo.code, signal: exitInfo.signal };
      } else {
        exit = { code: transport.exitCode, signal: transport.exitSignal };
      }
      return {
        client,
        serverBeforeClose,
        serverAfterClose,
        exit,
        transport: transport.state(),
      };
    },
  };
}

const scenarios = loadScenarios(SCENARIOS_DIR, { prefix: "loopback-" });

function assertCoherentSnapshot(snapshot, label) {
  assert.equal(
    snapshot.client.clock.now,
    snapshot.server.clock.now,
    `${label}: client and server clocks aligned`,
  );
  assert.equal(
    snapshot.transport.server_now,
    snapshot.client.clock.now,
    `${label}: transport server clock aligned`,
  );
  assert.equal(snapshot.client.clock.pending, 0, `${label}: client timers`);
  assert.equal(snapshot.server.clock.pending, 0, `${label}: server timers`);
  assert.deepEqual(
    snapshot.transport.unmatched,
    [],
    `${label}: no unmatched responses`,
  );
  assert.deepEqual(
    snapshot.transport.protocol_errors,
    [],
    `${label}: no protocol errors`,
  );
  assert.equal(
    snapshot.transport.responses.length,
    snapshot.server.protocol.responses.length,
    `${label}: response count matches server snapshot`,
  );
  for (let index = 0; index < snapshot.server.protocol.responses.length; index += 1) {
    assert.deepEqual(
      snapshot.transport.responses[index].event,
      snapshot.server.protocol.responses[index],
      `${label}: client transport and server recorded response ${index}`,
    );
  }
  for (const response of snapshot.transport.responses) {
    const request = snapshot.transport.requests.find(
      (entry) =>
        entry.channel === response.channel &&
        entry.key === response.key &&
        entry.epochId === response.epochId,
    );
    assert.ok(request, `${label}: response ${response.key} corresponds to a request`);
    assert.equal(
      response.event.epochId,
      response.epochId,
      `${label}: response epoch matches the request epoch`,
    );
  }
}

function assertTargetCoherent(snapshot, target, label) {
  const response = snapshot.transport.responses.at(-1);
  assert.ok(response, `${label}: server responded`);
  assert.equal(
    response.event.payload.segment,
    target,
    `${label}: client response target matches server target`,
  );
  const serverCall = snapshot.server.workers.calls.at(-1);
  assert.equal(
    serverCall.key,
    target,
    `${label}: server worker key matches target`,
  );
}

function assertAuditClean(audit, scenarioId) {
  assert.ok(audit, `${scenarioId}: dispose audit captured`);
  assert.deepEqual(audit.client.tokens, [], `${scenarioId}: zero client tokens`);
  assert.equal(
    audit.client.observer.length,
    0,
    `${scenarioId}: client observer cleared`,
  );
  assert.deepEqual(audit.client.events, [], `${scenarioId}: no client events`);
  assert.equal(
    audit.client.clock.pending,
    0,
    `${scenarioId}: no client timers`,
  );
  assert.equal(audit.client.disposed, true, `${scenarioId}: client disposed`);
  assert.equal(
    audit.client.pending_effects.every((effect) => effect.op === "stop-session"),
    true,
    `${scenarioId}: only stop-session cleanup may stay pending`,
  );
  assert.ok(
    audit.serverAfterClose && !audit.serverAfterClose.error,
    `${scenarioId}: server snapshot after close available`,
  );
  assert.deepEqual(
    audit.serverAfterClose.tokens,
    ZERO_STATS,
    `${scenarioId}: zero server stats after close`,
  );
  assert.equal(audit.serverAfterClose.closed, true, `${scenarioId}: bridge closed`);
  for (const [key, state] of Object.entries(audit.serverAfterClose.state)) {
    assert.deepEqual(
      state,
      { value: "idle", context: {}, epochId: 0 },
      `${scenarioId}: server state ${key} cleared`,
    );
  }
  for (const gate of audit.serverAfterClose.workers.gates) {
    assert.equal(
      gate.finished,
      true,
      `${scenarioId}: server worker ${gate.op}:${gate.key}[${gate.index}] finished`,
    );
  }
  assert.equal(audit.exit.code, 0, `${scenarioId}: child exited cleanly`);
  assert.equal(audit.exit.signal, null, `${scenarioId}: child not signalled`);
  assert.equal(audit.transport.exited, true, `${scenarioId}: child exited`);
  assert.equal(audit.transport.stderr, "", `${scenarioId}: no stderr logs`);
  assert.deepEqual(
    audit.transport.protocol_errors,
    [],
    `${scenarioId}: no transport protocol errors`,
  );
  assert.deepEqual(
    audit.transport.unmatched,
    [],
    `${scenarioId}: no unmatched server responses`,
  );
  assert.equal(
    audit.transport.pending_commands,
    0,
    `${scenarioId}: no pending command acks`,
  );
  assert.equal(
    audit.transport.pending_sends,
    0,
    `${scenarioId}: no pending sends`,
  );
  assert.equal(
    audit.transport.stdin_destroyed,
    true,
    `${scenarioId}: child stdin closed`,
  );
  assert.equal(
    audit.transport.stdout_destroyed,
    true,
    `${scenarioId}: child stdout closed`,
  );
  assert.equal(
    audit.transport.stderr_destroyed,
    true,
    `${scenarioId}: child stderr closed`,
  );
}

const CHECKERS = {
  "loopback-j1-cold-start"(repeated) {
    const serving = repeated.snapshots.manifest_serving;
    const landed = repeated.snapshots.landed;
    const after = repeated.snapshots.after;
    assert.equal(serving.client.state.value, "loading.manifest");
    assert.equal(serving.server.state.manifest.value, "serving");
    assert.equal(serving.server.workers.counts["check-segment"], 1);
    assert.equal(serving.server.workers.counts["serve-segment"], 1);
    const serveGate = serving.server.workers.gates.find(
      (gate) => gate.op === "serve-segment" && gate.key === "manifest",
    );
    assert.ok(serveGate);
    assert.equal(serveGate.started, true);
    assert.equal(serveGate.released, false);
    assert.equal(serveGate.finished, false);
    assert.equal(landed.client.state.value, "ready.playing");
    assert.equal(after.client.state.value, "ready.playing");
    assert.equal(after.client.state.epochId, 1);
    assert.equal(after.server.state.manifest.value, "serving");
    assert.equal(after.server.observer[0].payload.segment, "manifest");
    assert.equal(after.transport.responses[0].event.type, "MANIFEST_READY");
    assertTargetCoherent(after, "manifest", "J1");
    assert.deepEqual(after.server.tokens, ZERO_STATS);
  },
  "loopback-j4-backward-seek-gap"(repeated) {
    const producing = repeated.snapshots.producing;
    const serving = repeated.snapshots.serving;
    const landed = repeated.snapshots.landed;
    const during = repeated.snapshots.during;
    const after = repeated.snapshots.after;
    assert.equal(producing.server.state["30"].value, "producing.running");
    assert.equal(producing.client.state.value, "seeking.requesting");
    assert.equal(serving.server.state["30"].value, "serving");
    assert.equal(landed.client.state.value, "ready.playing");
    assert.equal(during.client.state.value, "seeking.requesting");
    assert.equal(during.client.state.epochId, 3);
    assert.equal(during.server.state["120"].value, "cancelled");
    assert.equal(during.server.state["30"].value, "checking");
    const canceledProduce = during.server.workers.gates.find(
      (gate) =>
        gate.op === "produce-segment" && gate.key === "120" && gate.index === 0,
    );
    assert.ok(canceledProduce, "J4 old produce worker exists");
    assert.equal(canceledProduce.signal_set, true);
    assert.equal(canceledProduce.finished, true);
    assert.equal(after.client.state.value, "ready.playing");
    assert.equal(after.client.state.epochId, 3);
    assert.equal(after.client.seek_requests.at(-1).key, "30");
    assert.equal(after.client.seek_requests.at(-1).aborted, false);
    assert.equal(after.client.seek_requests.at(-1).settled, true);
    assert.ok(
      !after.client.observer.some(
        (entry) =>
          entry.event.type === "SEGMENT_READY" &&
          entry.event.payload?.segment === "120",
      ),
      "J4 client discarded the old target response",
    );
    assert.ok(
      !after.server.observer.some(
        (event) => event.payload?.segment === "120",
      ),
      "J4 server never emitted the canceled target",
    );
    assertTargetCoherent(after, "30", "J4");
    assert.deepEqual(after.server.tokens, ZERO_STATS);
  },
  "loopback-j5-drag-seek-storm"(repeated) {
    const producing = repeated.snapshots.producing;
    const serving = repeated.snapshots.serving;
    const landed = repeated.snapshots.landed;
    const during = repeated.snapshots.during;
    const after = repeated.snapshots.after;
    assert.equal(producing.server.state["400"].value, "producing.running");
    assert.equal(producing.client.state.value, "seeking.requesting");
    assert.equal(serving.server.state["400"].value, "serving");
    assert.equal(landed.client.state.value, "ready.playing");
    assert.equal(during.client.drag.moves, 40);
    assert.equal(during.client.drag.preview, 400);
    assert.equal(during.client.drag.commits, 0);
    assert.equal(during.client.seek_requests.length, 0);
    assert.deepEqual(Object.keys(during.server.state), ["manifest"]);
    assert.equal(after.client.drag.commits, 1);
    assert.equal(after.client.seek_requests.length, 1);
    assert.equal(after.client.seek_requests[0].key, "400");
    assert.equal(after.client.state.value, "ready.playing");
    assert.equal(after.client.state.epochId, 2);
    assert.deepEqual(after.server.workers.counts, {
      "check-segment": 2,
      "produce-segment": 1,
      "serve-segment": 2,
    });
    assert.deepEqual(
      after.server.workers.calls
        .filter((call) => call.op === "check-segment")
        .map((call) => call.key)
        .sort(),
      ["400", "manifest"],
    );
    assertTargetCoherent(after, "400", "J5");
    assert.deepEqual(after.server.tokens, ZERO_STATS);
  },
  "loopback-j6-stale-epoch-response"(repeated) {
    const producing = repeated.snapshots.producing;
    const serving = repeated.snapshots.serving;
    const landed = repeated.snapshots.landed;
    const during = repeated.snapshots.during;
    const after = repeated.snapshots.after;
    assert.equal(producing.server.state["20"].value, "producing.running");
    assert.equal(serving.server.state["20"].value, "serving");
    assert.equal(landed.client.state.value, "ready.playing");
    assert.equal(during.client.state.value, "seeking.requesting");
    assert.equal(during.client.state.epochId, 3);
    assert.equal(during.client.seek_requests[0].key, "10");
    assert.equal(during.client.seek_requests[0].aborted, true);
    assert.equal(during.client.seek_requests[0].settled, true);
    assert.equal(during.server.state["10"].value, "cancelled");
    const canceledProduce = during.server.workers.gates.find(
      (gate) =>
        gate.op === "produce-segment" && gate.key === "10" && gate.index === 0,
    );
    assert.ok(canceledProduce, "J6 old produce worker exists");
    assert.equal(canceledProduce.signal_set, true);
    assert.equal(canceledProduce.finished, true);
    assert.ok(
      !during.server.observer.some((event) => event.payload?.segment === "10"),
      "J6 stale response was not emitted",
    );
    assert.equal(after.client.state.value, "ready.playing");
    assert.equal(after.client.state.epochId, 3);
    assert.ok(
      !after.client.observer.some(
        (entry) =>
          entry.event.type === "SEGMENT_READY" &&
          entry.event.payload?.segment === "10",
      ),
      "J6 client did not apply stale epoch response",
    );
    assert.ok(
      !after.server.observer.some((event) => event.payload?.segment === "10"),
      "J6 server emitted only current target",
    );
    assert.equal(after.transport.responses.at(-1).epochId, 3);
    assertTargetCoherent(after, "20", "J6");
    assert.deepEqual(after.server.tokens, ZERO_STATS);
  },
  "loopback-j10-ended-dispose"(repeated) {
    const ready = repeated.snapshots.ready;
    const during = repeated.snapshots.during;
    const ended = repeated.snapshots.ended;
    const disposed = repeated.snapshots.disposed;
    const closed = repeated.snapshots.closed;
    assert.equal(ready.client.state.value, "ready.playing");
    assert.equal(ready.server.state.manifest.value, "serving");
    assert.equal(during.client.state.value, "seeking.requesting");
    assert.equal(during.client.state.epochId, 2);
    assert.equal(during.server.state["25"].value, "checking");
    assert.equal(ended.client.state.value, "ended");
    assert.deepEqual(ended.client.tokens, []);
    assert.equal(ended.client.observer.length, 0);
    assert.equal(ended.server.state["25"].value, "cancelled");
    const canceledCheck = ended.server.workers.gates.find(
      (gate) =>
        gate.op === "check-segment" && gate.key === "25" && gate.index === 0,
    );
    assert.ok(canceledCheck, "J10 seek worker exists");
    assert.equal(canceledCheck.signal_set, true);
    assert.equal(canceledCheck.finished, true);
    assert.deepEqual(ended.server.tokens, ZERO_STATS);
    assert.equal(disposed.client.state.value, "idle");
    assert.deepEqual(disposed.client.tokens, []);
    assert.equal(disposed.client.disposed, true);
    assert.equal(disposed.server.state.session.value, "checking");
    assert.deepEqual(closed.client.state.value, "idle");
    assert.deepEqual(closed.client.tokens, []);
    assert.deepEqual(closed.server.tokens, ZERO_STATS);
    assert.equal(closed.server.closed, true);
    for (const [key, state] of Object.entries(closed.server.state)) {
      assert.deepEqual(
        state,
        { value: "idle", context: {}, epochId: 0 },
        `J10 closed state ${key} cleared`,
      );
    }
    for (const gate of closed.server.workers.gates) {
      assert.equal(gate.finished, true, `J10 gate ${gate.op}:${gate.key} done`);
    }
    const closeStep = repeated.result.steps.find(
      (step) => step.action === "closeServer",
    );
    assert.ok(closeStep, "J10 closeServer step recorded");
    assert.deepEqual(closeStep.result, ZERO_STATS);
  },
};

for (const scenario of scenarios) {
  test(`loopback journey ${scenario.journey} ${scenario.id} is deterministic across ${REPETITIONS} runs`, async () => {
    const audits = [];
    const build = async (options) => {
      const env = await buildLoopbackJourney(options);
      const originalDispose = env.dispose;
      env.dispose = async () => {
        const audit = await originalDispose();
        audits.push(audit);
        return audit;
      };
      return env;
    };
    const repeated = await runScenarioRepeated(scenario, {
      build,
      runs: REPETITIONS,
    });
    assert.equal(repeated.runs, REPETITIONS);
    assert.equal(audits.length, REPETITIONS);
    for (let index = 1; index < repeated.results.length; index += 1) {
      assert.deepEqual(repeated.results[index], repeated.results[0]);
    }
    for (let index = 1; index < audits.length; index += 1) {
      assert.deepEqual(audits[index], audits[0]);
    }
    for (const phase of ["before", "during", "after"]) {
      assertCoherentSnapshot(repeated.snapshots[phase], `${scenario.id}.${phase}`);
    }
    assert.ok(
      CHECKERS[scenario.id],
      `${scenario.id} has a loopback checker`,
    );
    CHECKERS[scenario.id](repeated);
    assertAuditClean(audits[0], scenario.id);
  });
}

test("loopback scenarios cover J1/J4/J5/J6/J10 with before/during/after and rules", () => {
  assert.equal(scenarios.length, JOURNEYS.length);
  assert.deepEqual(
    scenarios.map((scenario) => scenario.journey).sort(),
    [...JOURNEYS].sort(),
  );
  for (const scenario of scenarios) {
    assert.equal(scenario.side, "loopback", scenario.id);
    for (const phase of ["before", "during", "after"]) {
      assert.equal(
        typeof scenario.expect[phase],
        "object",
        `${scenario.id} must measure ${phase}`,
      );
      assert.notEqual(scenario.expect[phase], null);
    }
    assert.ok(scenario.expect.positive?.length > 0, `${scenario.id} positive`);
    assert.ok(scenario.expect.negative?.length > 0, `${scenario.id} negative`);
    const hasDuring = scenario.steps.some(
      (step) =>
        (step.action === "checkpoint" || step.action === "snapshot") &&
        (step.args?.label ?? step.args?.name ?? step.args?.phase ?? "during") ===
          "during",
    );
    assert.ok(hasDuring, `${scenario.id} needs a during checkpoint`);
  }
});

test("loopback expectation mismatch fails and coherence checks detect target drift", async () => {
  const base = scenarios.find(
    (scenario) => scenario.id === "loopback-j1-cold-start",
  );
  const broken = {
    ...base,
    id: "loopback-broken-expectation",
    expect: {
      ...base.expect,
      after: {
        ...base.expect.after,
        client: {
          ...base.expect.after.client,
          state: { value: "loading.manifest", context: {}, epochId: 1 },
        },
      },
    },
  };
  await assert.rejects(
    runScenario(broken, {
      build: (options) => buildLoopbackJourney(options),
    }),
    (error) =>
      error instanceof JourneyExpectationError &&
      /snapshot after mismatch/.test(error.message),
  );
  const drift = {
    client: { clock: { now: 100, pending: 0 } },
    server: { clock: { now: 100, pending: 0 } },
    transport: {
      server_now: 100,
      requests: [
        {
          channel: "seek",
          key: "30",
          epochId: 3,
          event: { type: "send-seek-demand", payload: {} },
        },
      ],
      responses: [
        {
          channel: "seek",
          key: "30",
          epochId: 3,
          event: {
            type: "SEGMENT_READY",
            epochId: 3,
            payload: { segment: "120" },
          },
        },
      ],
      unmatched: [],
      protocol_errors: [],
    },
    server: {
      clock: { now: 100, pending: 0 },
      protocol: {
        responses: [
          {
            type: "SEGMENT_READY",
            epochId: 3,
            payload: { segment: "120" },
          },
        ],
      },
      workers: { calls: [{ op: "serve-segment", key: "120" }] },
    },
  };
  assert.throws(
    () => assertTargetCoherent(drift, "30", "drift"),
    /client response target matches server target|server worker key matches target/,
  );
});

test("loopback leaves no orphan child or stdio handles", async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const orphanChildren = process
    ._getActiveHandles()
    .filter(
      (handle) =>
        handle &&
        (handle.constructor?.name === "ChildProcess" ||
          typeof handle.spawnfile === "string"),
    );
  assert.equal(orphanChildren.length, 0, "no child process handles remain");
  const openSidecars = orphanChildren.filter(
    (handle) =>
      typeof handle.spawnargs?.some === "function" &&
      handle.spawnargs.some((arg) => String(arg).includes("server_stdio.py")),
  );
  assert.equal(openSidecars.length, 0, "no orphan server_stdio process");
});
