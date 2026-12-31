import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDefinition, loadDefinition } from "../src/definition.js";
import { createInitialState } from "../src/reducer.js";
import { createObserver } from "../src/observer.js";
import { createRuntime } from "../src/runtime.js";
import { FakeClock } from "../../test-harness/js/fake-clock.js";
import { FakeTransport } from "../../test-harness/js/fake-transport.js";
import { RecordingObserver } from "../../test-harness/js/recording-observer.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const definition = loadDefinition(path.join(MODULE_ROOT, "contract"));

async function flushMicrotasks() {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }
}

function workerDefinition() {
  return createDefinition({
    charts: [
      {
        id: "worker",
        version: 1,
        initial: "idle",
        events: ["LOAD", "DONE", "FAIL"],
        channels: { work: {} },
        states: {
          idle: {},
          loading: {
            entry: [{ op: "start-work", channel: "work", key: "job", args: { a: 1 } }],
          },
          ready: {},
        },
        transitions: [
          { from: "idle", event: "LOAD", target: "loading", startsEpoch: true },
          { from: "loading", event: "DONE", target: "ready" },
          { from: "loading", event: "FAIL", target: "idle" },
        ],
      },
    ],
  });
}

function seekerDefinition() {
  return createDefinition({
    charts: [
      {
        id: "seeker",
        version: 1,
        initial: "ready",
        events: ["SEEK", "DONE", "DISPOSE"],
        channels: { seek: { keyFrom: "payload.position" } },
        guards: { hasPosition: { op: "exists", path: "payload.position" } },
        states: { ready: {}, seeking: {}, finished: {} },
        transitions: [
          {
            from: "ready",
            event: "SEEK",
            guard: "hasPosition",
            target: "seeking",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek" },
              { op: "send-seek-demand", channel: "seek", args: {} },
            ],
          },
          {
            from: "seeking",
            event: "SEEK",
            guard: "hasPosition",
            target: "seeking",
            startsEpoch: true,
            effects: [
              { op: "cancel", channel: "seek" },
              { op: "send-seek-demand", channel: "seek", args: {} },
            ],
          },
          { from: "seeking", event: "DONE", target: "finished" },
          { from: "ready", event: "DISPOSE", target: "ready" },
          { from: "seeking", event: "DISPOSE", target: "ready" },
          { from: "finished", event: "DISPOSE", target: "ready" },
        ],
      },
    ],
  });
}

function orderedDefinition() {
  return createDefinition({
    charts: [
      {
        id: "ordered",
        version: 1,
        initial: "idle",
        events: ["ONE", "TWO", "THREE", "DISPOSE"],
        channels: {},
        states: { idle: {}, one: {}, two: {}, three: {} },
        transitions: [
          { from: "idle", event: "ONE", target: "one" },
          { from: "one", event: "TWO", target: "two" },
          { from: "two", event: "THREE", target: "three" },
          { from: "idle", event: "DISPOSE", target: "idle" },
          { from: "one", event: "DISPOSE", target: "idle" },
          { from: "two", event: "DISPOSE", target: "idle" },
          { from: "three", event: "DISPOSE", target: "idle" },
        ],
      },
    ],
  });
}

test("createRuntime requires an explicit chartId and validates dependencies", () => {
  const worker = workerDefinition();
  const transport = new FakeTransport();

  assert.throws(
    () => createRuntime({ definition: worker, transport }),
    (error) => error.code === "UNKNOWN_CHART",
  );
  assert.throws(
    () => createRuntime({ definition: worker, chartId: "main", transport }),
    (error) => error.code === "UNKNOWN_CHART",
  );
  assert.throws(
    () => createRuntime({ definition: worker, chartId: "worker", transport: null }),
    TypeError,
  );
  assert.throws(
    () => createRuntime({ definition: worker, chartId: "worker", transport: {} }),
    TypeError,
  );
  assert.throws(
    () => createRuntime({ definition: worker, chartId: "worker", transport, clock: 5 }),
    TypeError,
  );
  assert.throws(
    () => createRuntime({ definition: worker, chartId: "worker", transport, observer: {} }),
    TypeError,
  );

  // chartId explícito não infere outro chart (serverDelivery não responde REQUEST).
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    clock: new FakeClock(),
    id: "runtime-explicit",
  });
  assert.deepEqual(runtime.getState(), createInitialState(definition, "clientPlayer"));
  runtime.dispatch({ type: "REQUEST", payload: { segment: "1" } });
  assert.deepEqual(runtime.getState(), createInitialState(definition, "clientPlayer"));
  assert.equal(transport.calls.length, 0);
});

test("effect starts on entering a state: token active during, applied and inactive after response", async () => {
  const worker = workerDefinition();
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const runtime = createRuntime({
    definition: worker,
    chartId: "worker",
    transport,
    clock,
    id: "rt-worker",
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  // ANTES: idle, sem token, sem chamada, sem observer.
  assert.deepEqual(runtime.getState(), { value: "idle", context: {}, epochId: 0 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(transport.calls.length, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(entries.length, 0);

  runtime.dispatch({ type: "LOAD" });

  // DURANTE: loading/epoch 1, exatamente 1 token ativo e signal não abortado.
  assert.deepEqual(runtime.getState(), { value: "loading", context: {}, epochId: 1 });
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.pending().length, 1);
  assert.deepEqual(runtime.activeChannels(), ["work"]);
  const call = transport.calls[0];
  assert.equal(call.effect.op, "start-work");
  assert.equal(call.effect.channel, "work");
  assert.equal(call.effect.key, "job");
  assert.deepEqual(call.effect.args, { a: 1 });
  assert.equal(call.effect.epochId, 1);
  assert.deepEqual(
    {
      epochId: call.context.epochId,
      key: call.context.key,
      channel: call.context.channel,
    },
    { epochId: 1, key: "job", channel: "work" },
  );
  assert.equal(call.context.signal.aborted, false);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].previousState, { value: "idle", context: {}, epochId: 0 });
  assert.deepEqual(entries[0].state, { value: "loading", context: {}, epochId: 1 });
  assert.deepEqual(entries[0].event, { type: "LOAD" });
  assert.deepEqual(entries[0].effects, [call.effect]);

  // DEPOIS: resposta aplicada, token inativo, sem timers.
  assert.equal(transport.respond(0, { type: "DONE", epochId: 1 }), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 1 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(transport.pending().length, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1].previousState, { value: "loading", context: {}, epochId: 1 });
  assert.deepEqual(entries[1].state, { value: "ready", context: {}, epochId: 1 });
  assert.deepEqual(entries[1].event, { type: "DONE", epochId: 1 });
  assert.deepEqual(entries[1].effects, []);
});

test("new request in the same channel aborts the previous signal and keeps one token; stale response is ignored", async () => {
  const seeker = seekerDefinition();
  const transport = new FakeTransport();
  const runtime = createRuntime({
    definition: seeker,
    chartId: "seeker",
    transport,
    clock: new FakeClock(),
    id: "rt-seeker",
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  // ANTES: nenhum canal ativo, estado inicial.
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 0 });
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(transport.calls.length, 0);

  runtime.dispatch({ type: "SEEK", payload: { position: 1 } });
  assert.equal(transport.calls.length, 1);
  const firstSignal = transport.calls[0].context.signal;
  assert.equal(transport.calls[0].effect.key, "1");
  assert.equal(transport.calls[0].context.epochId, 1);
  assert.equal(firstSignal.aborted, false);
  assert.deepEqual(runtime.activeChannels(), ["seek"]);

  // Novo SEEK no mesmo canal: aborta o signal anterior ANTES de iniciar o novo.
  runtime.dispatch({ type: "SEEK", payload: { position: 2 } });
  assert.equal(transport.calls.length, 2);
  const secondSignal = transport.calls[1].context.signal;
  assert.equal(firstSignal.aborted, true);
  assert.equal(secondSignal.aborted, false);
  assert.deepEqual(runtime.activeChannels(), ["seek"]);
  assert.equal(transport.calls[1].effect.key, "2");
  assert.equal(transport.calls[1].context.epochId, 2);
  assert.deepEqual(runtime.getState(), { value: "seeking", context: {}, epochId: 2 });
  assert.equal(entries.length, 2);
  // Efeito "cancel" é tratado pelo runtime, nunca enviado ao transporte.
  assert.deepEqual(
    transport.calls.map((call) => call.effect.op),
    ["send-seek-demand", "send-seek-demand"],
  );

  // Resposta do pedido abortado, resolvendo depois, entra como evento mas não muda estado/observer.
  const entriesBefore = entries.length;
  const callsBefore = transport.calls.length;
  assert.equal(transport.respond(0, { type: "DONE", epochId: 1 }), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "seeking", context: {}, epochId: 2 });
  assert.equal(entries.length, entriesBefore);
  assert.equal(transport.calls.length, callsBefore);
  assert.deepEqual(runtime.activeChannels(), ["seek"]);
  assert.equal(firstSignal.aborted, true);
  assert.equal(secondSignal.aborted, false);

  // Resposta do pedido atual aplica e libera o token.
  assert.equal(transport.respond(1, { type: "DONE", epochId: 2 }), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "finished", context: {}, epochId: 2 });
  assert.equal(entries.length, entriesBefore + 1);
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(secondSignal.aborted, false);
});

test("forbidden transition is rejected explicitly without state change, effect or observer notification", () => {
  const seeker = seekerDefinition();
  const transport = new FakeTransport();
  const runtime = createRuntime({
    definition: seeker,
    chartId: "seeker",
    transport,
    clock: new FakeClock(),
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  // SEEK sem payload.position falha na guarda hasPosition.
  runtime.dispatch({ type: "SEEK" });
  assert.deepEqual(runtime.getState(), { value: "ready", context: {}, epochId: 0 });
  assert.equal(transport.calls.length, 0);
  assert.equal(entries.length, 0);
  assert.deepEqual(runtime.activeChannels(), []);
});

test("observer entry shape, unsubscribe and injected RecordingObserver", () => {
  const ordered = orderedDefinition();
  const observer = createObserver();
  const runtime = createRuntime({
    definition: ordered,
    chartId: "ordered",
    transport: new FakeTransport(),
    clock: new FakeClock(),
    id: "rt-ordered",
    observer,
  });
  const seen = [];
  const unsubscribe = runtime.subscribe((entry) => seen.push(entry));
  assert.equal(observer.size, 1);

  runtime.dispatch({ type: "ONE" });
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), [
    "effects",
    "event",
    "previousState",
    "state",
  ]);
  assert.deepEqual(seen[0], {
    previousState: { value: "idle", context: {}, epochId: 0 },
    state: { value: "one", context: {}, epochId: 0 },
    event: { type: "ONE" },
    effects: [],
  });
  assert.equal(Object.hasOwn(seen[0], "rejected"), false);

  assert.equal(unsubscribe(), true);
  assert.equal(observer.size, 0);
  runtime.dispatch({ type: "TWO" });
  assert.equal(seen.length, 1);
  assert.deepEqual(runtime.getState(), { value: "two", context: {}, epochId: 0 });

  // RecordingObserver do harness também recebe as entradas e é limpo no dispose.
  const recorder = new RecordingObserver();
  const recordedRuntime = createRuntime({
    definition: ordered,
    chartId: "ordered",
    transport: new FakeTransport(),
    clock: new FakeClock(),
    id: "rt-recorded",
    observer: recorder,
  });
  recordedRuntime.dispatch({ type: "ONE" });
  assert.equal(recorder.size, 1);
  assert.equal(recorder.entries[0].state.value, "one");
  recordedRuntime.dispose();
  assert.equal(recorder.size, 0);
});

test("a throwing listener does not break the queue and is reported by the observer", () => {
  const ordered = orderedDefinition();
  const reported = [];
  const observer = createObserver({
    onError: (error, entry) => reported.push({ error, entry }),
  });
  const runtime = createRuntime({
    definition: ordered,
    chartId: "ordered",
    transport: new FakeTransport(),
    clock: new FakeClock(),
    id: "rt-throw",
    observer,
  });
  const seen = [];
  runtime.subscribe(() => {
    throw new Error("listener boom");
  });
  runtime.subscribe((entry) => seen.push(entry));

  runtime.dispatch({ type: "ONE" });
  assert.deepEqual(runtime.getState(), { value: "one", context: {}, epochId: 0 });
  assert.equal(seen.length, 1);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].error.message, "listener boom");
  assert.equal(reported[0].entry.state.value, "one");

  // Fila continua viva depois da exceção do primeiro listener.
  runtime.dispatch({ type: "TWO" });
  assert.deepEqual(runtime.getState(), { value: "two", context: {}, epochId: 0 });
  assert.equal(seen.length, 2);
  assert.equal(reported.length, 2);
});

test("reentrant dispatch from the observer is queued and does not reorder state", () => {
  const ordered = orderedDefinition();
  const runtime = createRuntime({
    definition: ordered,
    chartId: "ordered",
    transport: new FakeTransport(),
    clock: new FakeClock(),
    id: "rt-reentrant",
  });
  const events = [];
  const log = [];
  runtime.subscribe((entry) => {
    const label = entry.state.value;
    events.push(entry.event.type);
    log.push(`start:${label}`);
    if (entry.event.type === "ONE") {
      runtime.dispatch({ type: "TWO" });
      log.push(`after-dispatch:${runtime.getState().value}`);
    }
    log.push(`end:${label}`);
  });

  runtime.dispatch({ type: "ONE" });

  assert.deepEqual(events, ["ONE", "TWO"]);
  assert.deepEqual(log, [
    "start:one",
    "after-dispatch:one",
    "end:one",
    "start:two",
    "end:two",
  ]);
  assert.deepEqual(runtime.getState(), { value: "two", context: {}, epochId: 0 });
});

test("dispose cancels every channel, clears subscriptions and ignores a late pending response", async () => {
  const worker = workerDefinition();
  const transport = new FakeTransport();
  const observer = createObserver();
  const clock = new FakeClock();
  const runtime = createRuntime({
    definition: worker,
    chartId: "worker",
    transport,
    clock,
    id: "rt-dispose",
    observer,
  });
  const seen = [];
  runtime.subscribe((entry) => seen.push(entry));

  runtime.dispatch({ type: "LOAD" });
  const signal = transport.calls[0].context.signal;
  const entriesBeforeDispose = seen.length;
  assert.deepEqual(runtime.activeChannels(), ["work"]);
  assert.equal(signal.aborted, false);
  assert.equal(observer.size, 1);
  assert.deepEqual(runtime.getState(), { value: "loading", context: {}, epochId: 1 });

  runtime.dispose();

  // DEPOIS: canal/token/assinatura limpos; promise pendente abortada.
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(signal.aborted, true);
  assert.equal(observer.size, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(seen.length, entriesBeforeDispose);

  // Resposta tardia do transporte é ignorada: nem estado nem observer.
  assert.equal(transport.respond(0, { type: "DONE", epochId: 1 }), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "loading", context: {}, epochId: 1 });
  assert.equal(seen.length, entriesBeforeDispose);
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(observer.size, 0);

  // Dispose é idempotente, recusa inscrição e dispatch depois do dispose é ignorado.
  runtime.dispose();
  assert.throws(() => runtime.subscribe(() => {}), /disposed/);
  runtime.dispatch({ type: "DONE", epochId: 1 });
  assert.deepEqual(runtime.getState(), { value: "loading", context: {}, epochId: 1 });
  assert.equal(seen.length, entriesBeforeDispose);
});

test("transport rejection and synchronous send failure release the channel without crashing", async () => {
  const worker = workerDefinition();
  const transport = new FakeTransport();
  const runtime = createRuntime({
    definition: worker,
    chartId: "worker",
    transport,
    clock: new FakeClock(),
    id: "rt-transport-error",
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  runtime.dispatch({ type: "LOAD" });
  assert.deepEqual(runtime.activeChannels(), ["work"]);
  assert.equal(transport.fail(0, new Error("transport down")), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.activeChannels(), []);
  assert.deepEqual(runtime.getState(), { value: "loading", context: {}, epochId: 1 });
  assert.equal(entries.length, 1);

  const throwingTransport = {
    calls: [],
    send() {
      this.calls.push(1);
      throw new Error("sync transport failure");
    },
  };
  const second = createRuntime({
    definition: worker,
    chartId: "worker",
    transport: throwingTransport,
    clock: new FakeClock(),
    id: "rt-transport-sync-error",
  });
  second.dispatch({ type: "LOAD" });
  assert.equal(throwingTransport.calls.length, 1);
  assert.deepEqual(second.activeChannels(), []);
  assert.deepEqual(second.getState(), { value: "loading", context: {}, epochId: 1 });
});

test("dispose from seeking cleans up even when the reducer rejects DISPOSE for missing payload.position", async () => {
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const observer = createObserver();
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    clock,
    id: "rt-dispose-seeking",
    observer,
  });
  const seen = [];
  runtime.subscribe((entry) => seen.push(entry));

  runtime.dispatch({ type: "LOAD" });
  assert.equal(transport.calls.length, 2);
  assert.equal(transport.respond(0, { type: "MANIFEST_READY", epochId: 1 }), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "ready.playing", context: {}, epochId: 1 });
  assert.equal(transport.calls.length, 4);

  runtime.dispatch({ type: "SEEK", payload: { position: 10 } });
  assert.deepEqual(runtime.getState(), {
    value: "seeking.requesting",
    context: {},
    epochId: 2,
  });
  const seekCall = transport.calls.find(
    (call) => call.effect.channel === "seek" && call.context.epochId === 2,
  );
  assert.ok(seekCall);
  const seekSignal = seekCall.context.signal;
  const activeBefore = runtime.activeChannels();
  assert.ok(activeBefore.includes("seek"));
  assert.equal(seekSignal.aborted, false);
  const seenBeforeDispose = seen.length;

  // DISPOSE sem payload.position é rejeitado pelo reducer (exit de seeking usa keyFrom),
  // mas dispose() ainda precisa cancelar canais/limpar tudo.
  const pendingBefore = transport.pending();
  assert.ok(pendingBefore.length > 0);
  runtime.dispose();

  assert.deepEqual(
    runtime.getState(),
    { value: "seeking.requesting", context: {}, epochId: 2 },
  );
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(seekSignal.aborted, true);
  for (const call of pendingBefore) {
    assert.equal(call.context.signal.aborted, true);
  }
  assert.equal(observer.size, 0);
  assert.equal(seen.length, seenBeforeDispose);
  assert.equal(clock.pending(), 0);

  // Resposta tardia do seek pendente não altera estado nem notifica.
  assert.equal(transport.respond(seekCall.index, { type: "SEGMENT_READY", epochId: 2 }), true);
  await flushMicrotasks();
  assert.deepEqual(
    runtime.getState(),
    { value: "seeking.requesting", context: {}, epochId: 2 },
  );
  assert.equal(seen.length, seenBeforeDispose);
  assert.deepEqual(runtime.activeChannels(), []);
});

test("dispose aborts old channels first, lets DISPOSE stop-session complete and rejects reentrant dispatch", async () => {
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const observer = createObserver();
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    clock,
    id: "rt-dispose-loading",
    observer,
  });
  const seen = [];
  let reentrantState = null;
  runtime.subscribe((entry) => {
    seen.push(entry);
    if (entry.event.type === "DISPOSE") {
      reentrantState = runtime.dispatch({ type: "LOAD" });
    }
  });
  let atStopSend = null;
  const originalSend = transport.send.bind(transport);
  transport.send = (effect, context) => {
    if (effect.op === "stop-session") {
      atStopSend = {
        oldManifestAborted: transport.calls[0].context.signal.aborted,
        oldPlaybackAborted: transport.calls[1].context.signal.aborted,
        stopSignal: context.signal,
      };
    }
    return originalSend(effect, context);
  };

  runtime.dispatch({ type: "LOAD" });
  assert.equal(transport.calls.length, 2);
  assert.deepEqual(runtime.getState(), { value: "loading.manifest", context: {}, epochId: 1 });
  const oldManifestSignal = transport.calls[0].context.signal;
  const oldPlaybackSignal = transport.calls[1].context.signal;
  assert.equal(oldManifestSignal.aborted, false);
  assert.equal(oldPlaybackSignal.aborted, false);

  runtime.dispose();

  // Canais pré-existentes foram abortados ANTES de o efeito stop-session ser enviado.
  assert.ok(atStopSend);
  assert.equal(atStopSend.oldManifestAborted, true);
  assert.equal(atStopSend.oldPlaybackAborted, true);
  assert.equal(oldManifestSignal.aborted, true);
  assert.equal(oldPlaybackSignal.aborted, true);

  // DISPOSE de loading.manifest transita para idle e emite stop-session com signal novo não abortado.
  assert.deepEqual(runtime.getState(), { value: "idle", context: {}, epochId: 1 });
  const sessionCall = transport.calls.find((call) => call.effect.op === "stop-session");
  assert.ok(sessionCall);
  assert.equal(sessionCall.effect.channel, "session");
  assert.equal(sessionCall.effect.key, "session");
  assert.equal(sessionCall.context.signal, atStopSend.stopSignal);
  assert.equal(sessionCall.context.signal.aborted, false);

  // Dispatch reentrante durante dispose foi rejeitado (nenhum LOAD extra).
  assert.deepEqual(reentrantState, { value: "idle", context: {}, epochId: 1 });
  assert.equal(transport.calls.length, 3);
  assert.deepEqual(runtime.activeChannels(), []);
  assert.equal(observer.size, 0);
  assert.equal(clock.pending(), 0);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].event.type, "LOAD");
  assert.equal(seen[1].event.type, "DISPOSE");
  assert.equal(seen[1].state.value, "idle");

  // O request de cleanup completa normalmente sem ser abortado.
  assert.equal(transport.respond(sessionCall.index, { type: "STOPPED", epochId: 1 }), true);
  await transport.calls[sessionCall.index].deferred.promise;
  assert.equal(transport.calls[sessionCall.index].deferred.settled, true);
  assert.equal(sessionCall.context.signal.aborted, false);

  // Resposta tardia do manifesto não reabre estado nem reativa observer.
  assert.equal(transport.respond(0, { type: "MANIFEST_READY", epochId: 1 }), true);
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), { value: "idle", context: {}, epochId: 1 });
  assert.equal(seen.length, 2);
  assert.equal(sessionCall.context.signal.aborted, false);
});

test("clientPlayer seek aborts the old seek signal and discards its late SEGMENT_READY", async () => {
  const transport = new FakeTransport();
  const clock = new FakeClock();
  const runtime = createRuntime({
    definition,
    chartId: "clientPlayer",
    transport,
    clock,
    id: "rt-client-seek",
  });
  const entries = [];
  runtime.subscribe((entry) => entries.push(entry));

  runtime.dispatch({ type: "LOAD" });
  transport.respond(0, { type: "MANIFEST_READY", epochId: 1 });
  await flushMicrotasks();
  assert.equal(runtime.getState().value, "ready.playing");

  runtime.dispatch({ type: "SEEK", payload: { position: 10 } });
  const firstSeek = transport.calls.find(
    (call) => call.effect.channel === "seek" && call.context.epochId === 2,
  );
  assert.ok(firstSeek);
  assert.equal(firstSeek.context.signal.aborted, false);

  runtime.dispatch({ type: "SEEK", payload: { position: 20 } });
  const secondSeek = transport.calls.find(
    (call) => call.effect.channel === "seek" && call.context.epochId === 3,
  );
  assert.ok(secondSeek);
  assert.equal(firstSeek.context.signal.aborted, true);
  assert.equal(secondSeek.context.signal.aborted, false);
  assert.deepEqual(runtime.getState(), {
    value: "seeking.requesting",
    context: {},
    epochId: 3,
  });
  // Um único token ativo no canal seek (o novo pedido).
  assert.ok(runtime.activeChannels().includes("seek"));

  const entriesBeforeStale = entries.length;
  const callsBeforeStale = transport.calls.length;
  transport.respond(firstSeek.index, {
    type: "SEGMENT_READY",
    epochId: 2,
    payload: { position: 10 },
  });
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), {
    value: "seeking.requesting",
    context: {},
    epochId: 3,
  });
  assert.equal(entries.length, entriesBeforeStale);
  assert.equal(transport.calls.length, callsBeforeStale);

  transport.respond(secondSeek.index, {
    type: "SEGMENT_READY",
    epochId: 3,
    payload: { position: 20 },
  });
  await flushMicrotasks();
  assert.deepEqual(runtime.getState(), {
    value: "ready.playing",
    context: {},
    epochId: 3,
  });
  assert.equal(entries.length, entriesBeforeStale + 1);
  assert.equal(runtime.activeChannels().includes("seek"), false);
  assert.equal(firstSeek.context.signal.aborted, true);
  assert.equal(secondSeek.context.signal.aborted, false);
});

test("runtime dispatches are deterministic across repeated runs", async () => {
  async function runOnce() {
    const seeker = seekerDefinition();
    const transport = new FakeTransport();
    const runtime = createRuntime({
      definition: seeker,
      chartId: "seeker",
      transport,
      clock: new FakeClock(),
      id: "rt-repeat",
    });
    const states = [];
    runtime.subscribe((entry) => states.push(entry.state));
    runtime.dispatch({ type: "SEEK", payload: { position: 1 } });
    runtime.dispatch({ type: "SEEK", payload: { position: 2 } });
    transport.respond(0, { type: "DONE", epochId: 1 });
    await flushMicrotasks();
    transport.respond(1, { type: "DONE", epochId: 2 });
    await flushMicrotasks();
    return {
      states,
      final: runtime.getState(),
      active: runtime.activeChannels(),
      calls: transport.calls.map((call) => ({
        key: call.effect.key,
        epochId: call.context.epochId,
        aborted: call.context.signal.aborted,
      })),
    };
  }

  const first = await runOnce();
  for (let index = 0; index < 4; index += 1) {
    assert.deepEqual(await runOnce(), first);
  }
});
