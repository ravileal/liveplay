export class FakeClock {
  constructor(startMs = 0) {
    if (!Number.isInteger(startMs) || startMs < 0) {
      throw new RangeError("startMs must be a non-negative integer");
    }
    this._now = startMs;
    this._sequence = 0;
    this._timers = new Map();
  }

  now() {
    return this._now;
  }

  pending() {
    return this._timers.size;
  }

  setTimeout(fn, delay = 0) {
    if (typeof fn !== "function") {
      throw new TypeError("setTimeout requires a function callback");
    }
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0) {
      throw new RangeError("delay must be a non-negative finite number");
    }
    const id = ++this._sequence;
    this._timers.set(id, { id, at: this._now + delay, fn });
    return id;
  }

  clearTimeout(id) {
    return this._timers.delete(id);
  }

  advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new RangeError("advance requires a non-negative finite number");
    }
    const target = this._now + ms;
    for (;;) {
      const next = this._nextDue(target);
      if (!next) break;
      this._timers.delete(next.id);
      this._now = next.at;
      next.fn(this._now);
    }
    this._now = target;
    return this._now;
  }

  _nextDue(target) {
    let picked = null;
    for (const timer of this._timers.values()) {
      if (timer.at > target) continue;
      if (
        !picked ||
        timer.at < picked.at ||
        (timer.at === picked.at && timer.id < picked.id)
      ) {
        picked = timer;
      }
    }
    return picked;
  }
}
