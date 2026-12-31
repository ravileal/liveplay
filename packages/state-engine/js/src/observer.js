// Observer hub with isolated subscriber failure handling.
// Subscribers are notified in subscription order; a throwing subscriber is
// captured and reported without interrupting the others.

function isBubblingFunction(value) {
  return typeof value === "function";
}

export function createObserver(options = {}) {
  let onError = null;
  if (isBubblingFunction(options)) {
    onError = options;
  } else if (options !== undefined && options !== null) {
    if (typeof options !== "object") {
      throw new TypeError("Observer options must be an object or an error reporter function");
    }
    if (options.onError !== undefined) {
      if (!isBubblingFunction(options.onError)) {
        throw new TypeError("Observer onError must be a function");
      }
      onError = options.onError;
    }
  }

  const subscribers = new Map();
  let nextId = 0;

  function subscribe(fn) {
    if (!isBubblingFunction(fn)) {
      throw new TypeError("Observer subscriber must be a function");
    }
    const id = (nextId += 1);
    subscribers.set(id, fn);
    let active = true;
    return function unsubscribe() {
      if (!active) return false;
      active = false;
      return subscribers.delete(id);
    };
  }

  function emit(entry) {
    const errors = [];
    const snapshot = Array.from(subscribers.entries());
    for (const [id, fn] of snapshot) {
      if (!subscribers.has(id)) continue;
      try {
        fn(entry);
      } catch (error) {
        errors.push(error);
        if (onError !== null) {
          try {
            onError(error, entry);
          } catch {
            // A failing reporter never breaks delivery to the other subscribers.
          }
        }
      }
    }
    return errors;
  }

  function clear() {
    subscribers.clear();
  }

  return {
    subscribe,
    emit,
    clear,
    get size() {
      return subscribers.size;
    },
  };
}
