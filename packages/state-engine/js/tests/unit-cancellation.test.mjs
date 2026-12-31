import test from "node:test";
import assert from "node:assert/strict";

import { createCancellationRegistry } from "../src/cancellation.js";
import { Deferred } from "../../test-harness/js/deferred.js";

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

test("start runs with an active un-aborted signal and clears the token on settle", async () => {
  const registry = createCancellationRegistry();
  const pending = new Deferred();
  let captured = null;

  // ANTES: nenhum canal/token ativo.
  assert.deepEqual(registry.activeChannels(), []);

  const result = registry.start("seek", (context) => {
    captured = context;
    return pending.promise;
  });

  // DURANTE: um token ativo no canal, signal não abortado.
  assert.deepEqual(registry.activeChannels(), ["seek"]);
  assert.equal(typeof captured.signal.aborted, "boolean");
  assert.equal(captured.signal.aborted, false);
  assert.equal(captured.signal instanceof AbortSignal, true);
  assert.equal(typeof captured.signal.addEventListener, "function");

  // DEPOIS: token removido quando a promise do pedido assenta.
  pending.resolve("done");
  assert.equal(await result, "done");
  await settle();
  assert.deepEqual(registry.activeChannels(), []);
  assert.equal(captured.signal.aborted, false);
});

test("starting on the same channel aborts the previous token before the new run", async () => {
  const registry = createCancellationRegistry();
  const first = new Deferred();
  const second = new Deferred();
  const order = [];
  let firstSignal = null;

  const firstResult = registry.start("seek", ({ signal }) => {
    firstSignal = signal;
    order.push("first-start");
    signal.addEventListener("abort", () => order.push("first-abort"));
    return first.promise;
  });
  assert.equal(firstSignal.aborted, false);

  const secondResult = registry.start("seek", (context) => {
    order.push("second-start");
    return second.promise;
  });

  assert.deepEqual(order, ["first-start", "first-abort", "second-start"]);
  assert.equal(firstSignal.aborted, true);
  assert.deepEqual(registry.activeChannels(), ["seek"]);

  // Promise antiga assentando tarde não apaga o token novo.
  first.resolve("old");
  assert.equal(await firstResult, "old");
  await settle();
  assert.deepEqual(registry.activeChannels(), ["seek"]);

  second.resolve("new");
  assert.equal(await secondResult, "new");
  await settle();
  assert.deepEqual(registry.activeChannels(), []);
});

test("cancel targets only its channel and cancelAll aborts every active channel", async () => {
  const registry = createCancellationRegistry();
  const a = new Deferred();
  const b = new Deferred();
  const c = new Deferred();
  let signalA = null;
  let signalB = null;
  let signalC = null;

  const resultA = registry.start("a", ({ signal }) => {
    signalA = signal;
    return a.promise;
  });
  const resultB = registry.start("b", ({ signal }) => {
    signalB = signal;
    return b.promise;
  });

  // Ordem determinística das channels ativas, mesmo com inserção invertida.
  registry.start("c", ({ signal }) => {
    signalC = signal;
    return c.promise;
  }).catch(() => {});
  assert.deepEqual(registry.activeChannels(), ["a", "b", "c"]);

  assert.equal(registry.cancel("b"), true);
  assert.equal(registry.cancel("b"), false);
  assert.equal(signalB.aborted, true);
  assert.equal(signalA.aborted, false);
  assert.deepEqual(registry.activeChannels(), ["a", "c"]);

  // cancelAll aborta o restante e esvazia os canais.
  assert.equal(registry.cancelAll(), 2);
  assert.equal(signalA.aborted, true);
  assert.equal(signalC.aborted, true);
  assert.deepEqual(registry.activeChannels(), []);

  // Assentamentos tardios não recriam canais.
  a.resolve("a");
  c.reject(new Error("cancelled"));
  assert.equal(await resultA, "a");
  await assert.rejects(c.promise, /cancelled/);
  await settle();
  assert.deepEqual(registry.activeChannels(), []);
});

test("synchronous completion and synchronous throw both release the channel", async () => {
  const registry = createCancellationRegistry();

  const value = registry.start("sync", () => "value");
  assert.equal(value, "value");
  assert.deepEqual(registry.activeChannels(), []);

  assert.throws(
    () =>
      registry.start("boom", () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  assert.deepEqual(registry.activeChannels(), []);

  // Falha de promise também limpa o token.
  const failing = new Deferred();
  const result = registry.start("fail", () => failing.promise);
  failing.reject(new Error("failed"));
  await assert.rejects(result, /failed/);
  await settle();
  assert.deepEqual(registry.activeChannels(), []);
});

test("invalid channel and run arguments are rejected explicitly", () => {
  const registry = createCancellationRegistry();
  assert.throws(() => registry.start("", () => {}), TypeError);
  assert.throws(() => registry.start(null, () => {}), TypeError);
  assert.throws(() => registry.start("seek", null), TypeError);
  assert.throws(() => registry.start("seek", "not-a-function"), TypeError);
  assert.equal(registry.cancel(""), false);
  assert.deepEqual(registry.activeChannels(), []);
});
