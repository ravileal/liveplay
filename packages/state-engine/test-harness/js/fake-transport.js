import { Deferred } from "./deferred.js";

export class FakeTransport {
  constructor() {
    this.calls = [];
  }

  send(effect, context = {}) {
    const deferred = new Deferred();
    const call = {
      index: this.calls.length,
      effect,
      context,
      deferred,
    };
    this.calls.push(call);
    return deferred.promise;
  }

  pending() {
    return this.calls.filter((call) => !call.deferred.settled);
  }

  respond(index, event) {
    return this.calls[index].deferred.resolve(event);
  }

  fail(index, error) {
    return this.calls[index].deferred.reject(error);
  }

  clear() {
    this.calls.length = 0;
  }
}
