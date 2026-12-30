export class Deferred {
  constructor() {
    this._state = "pending";
    this.promise = new Promise((resolve, reject) => {
      this._resolve = resolve;
      this._reject = reject;
    });
  }

  get state() {
    return this._state;
  }

  get settled() {
    return this._state !== "pending";
  }

  resolve(value) {
    if (this._state !== "pending") return false;
    this._state = "fulfilled";
    this._resolve(value);
    return true;
  }

  reject(reason) {
    if (this._state !== "pending") return false;
    this._state = "rejected";
    this._reject(reason);
    return true;
  }
}
