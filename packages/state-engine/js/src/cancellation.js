// Active cancellation registry keyed by effect channel.
// At most one active request per channel; starting a new request aborts the
// previous token before invoking the new run callback.

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

export function createCancellationRegistry() {
  const active = new Map();

  function cancel(channel) {
    const token = active.get(channel);
    if (!token) return false;
    active.delete(channel);
    if (!token.controller.signal.aborted) {
      token.controller.abort();
    }
    return true;
  }

  function cancelAll() {
    let cancelled = 0;
    for (const channel of Array.from(active.keys())) {
      if (cancel(channel)) cancelled += 1;
    }
    return cancelled;
  }

  function start(channel, run) {
    if (!isNonEmptyString(channel)) {
      throw new TypeError("Cancellation channel must be a non-empty string");
    }
    if (typeof run !== "function") {
      throw new TypeError("Cancellation run must be a function");
    }

    while (active.has(channel)) {
      cancel(channel);
    }

    const controller = new AbortController();
    const token = { channel, controller };
    active.set(channel, token);

    const release = () => {
      if (active.get(channel) === token) {
        active.delete(channel);
      }
    };

    let result;
    try {
      result = run({ signal: controller.signal });
    } catch (error) {
      release();
      throw error;
    }

    if (result !== null && typeof result === "object" && typeof result.then === "function") {
      result.then(release, release);
    } else {
      release();
    }
    return result;
  }

  function activeChannels() {
    return Array.from(active.keys()).sort();
  }

  return { start, cancel, cancelAll, activeChannels };
}
