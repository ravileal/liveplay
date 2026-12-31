import test from "node:test";
import assert from "node:assert/strict";

import { createObserver } from "../src/observer.js";

test("subscribe/emit deliver entries in order, size tracks subscribers and unsubscribe stops notifications", () => {
  const observer = createObserver();
  const received = [];
  const entry = { previousState: { value: "idle" }, state: { value: "one" }, event: { type: "ONE" }, effects: [] };

  assert.equal(observer.size, 0);
  const unsubscribeA = observer.subscribe((value) => received.push(["a", value]));
  const unsubscribeB = observer.subscribe((value) => received.push(["b", value]));
  assert.equal(observer.size, 2);

  assert.deepEqual(observer.emit(entry), []);
  assert.deepEqual(received, [
    ["a", entry],
    ["b", entry],
  ]);

  assert.equal(unsubscribeA(), true);
  assert.equal(unsubscribeA(), false);
  assert.equal(observer.size, 1);

  observer.emit(entry);
  assert.deepEqual(received, [
    ["a", entry],
    ["b", entry],
    ["b", entry],
  ]);

  assert.equal(unsubscribeB(), true);
  assert.equal(observer.size, 0);
  observer.emit(entry);
  assert.equal(received.length, 3);
});

test("duplicate subscriptions are independent and clear removes everyone", () => {
  const observer = createObserver();
  let calls = 0;
  const fn = () => {
    calls += 1;
  };
  const unsubscribeFirst = observer.subscribe(fn);
  observer.subscribe(fn);
  assert.equal(observer.size, 2);

  observer.emit({ event: { type: "X" } });
  assert.equal(calls, 2);

  assert.equal(unsubscribeFirst(), true);
  assert.equal(observer.size, 1);
  observer.emit({ event: { type: "X" } });
  assert.equal(calls, 3);

  observer.clear();
  assert.equal(observer.size, 0);
  observer.emit({ event: { type: "X" } });
  assert.equal(calls, 3);
});

test("a failing subscriber is reported and isolated from the others", () => {
  const errors = [];
  const observer = createObserver({
    onError: (error, entry) => errors.push({ error, entry }),
  });
  const received = [];
  const failure = new Error("listener failed");
  observer.subscribe(() => {
    throw failure;
  });
  observer.subscribe((entry) => received.push(entry));
  const entry = { state: { value: "loading" }, event: { type: "LOAD" } };

  // emit não lança e reporta o erro capturado.
  const emitted = observer.emit(entry);
  assert.deepEqual(emitted, [failure]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].error, failure);
  assert.equal(errors[0].entry, entry);
  assert.deepEqual(received, [entry]);

  // A fila/observer continua operando depois da falha.
  observer.emit(entry);
  assert.equal(errors.length, 2);
  assert.equal(received.length, 2);
});

test("a failing error reporter does not interrupt delivery or leak an exception", () => {
  const observer = createObserver(() => {
    throw new Error("reporter failed");
  });
  const received = [];
  observer.subscribe(() => {
    throw new Error("subscriber failed");
  });
  observer.subscribe((entry) => received.push(entry));

  const entry = { event: { type: "ONE" } };
  const emitted = observer.emit(entry);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message, "subscriber failed");
  assert.deepEqual(received, [entry]);
});

test("emit without an onError reporter returns the caught errors", () => {
  const observer = createObserver();
  observer.subscribe(() => {
    throw new Error("isolated");
  });
  const errors = observer.emit({ event: { type: "ONE" } });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, "isolated");
  assert.equal(observer.size, 1);
});

test("a subscriber can unsubscribe itself during emit without breaking the snapshot", () => {
  const observer = createObserver();
  const calls = [];
  let unsubscribe = null;
  unsubscribe = observer.subscribe((entry) => {
    calls.push(["self", entry.event.type]);
    unsubscribe();
  });
  observer.subscribe((entry) => calls.push(["other", entry.event.type]));

  observer.emit({ event: { type: "ONE" } });
  assert.deepEqual(calls, [
    ["self", "ONE"],
    ["other", "ONE"],
  ]);
  assert.equal(observer.size, 1);

  observer.emit({ event: { type: "TWO" } });
  assert.deepEqual(calls, [
    ["self", "ONE"],
    ["other", "ONE"],
    ["other", "TWO"],
  ]);
});

test("subscribe validates the subscriber function", () => {
  const observer = createObserver();
  assert.throws(() => observer.subscribe(null), TypeError);
  assert.throws(() => observer.subscribe("nope"), TypeError);
  assert.equal(observer.size, 0);
});
