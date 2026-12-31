// Epoch guard and increment helpers for the pure state-engine reducer.
// Pure and synchronous: no clock, random source, timers or I/O.

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function cloneJsonValue(value, seen = new WeakMap()) {
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const copy = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneJsonValue(item, seen));
    return copy;
  }
  if (isObject(value)) {
    if (seen.has(value)) return seen.get(value);
    const copy = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(copy, key, {
        value: cloneJsonValue(item, seen),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

export function normalizeEpochId(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value === 0 ? 0 : value;
}

function epochsEqual(left, right) {
  const leftEpoch = normalizeEpochId(left);
  const rightEpoch = normalizeEpochId(right);
  return leftEpoch !== null && rightEpoch !== null && leftEpoch === rightEpoch;
}

export function isCurrentEpoch(state, event) {
  if (!isObject(event)) return true;
  if (!hasOwn(event, "epochId")) return true;
  const stateEpoch = isObject(state) ? state.epochId : undefined;
  return epochsEqual(event.epochId, stateEpoch);
}

export function bumpEpoch(state) {
  if (!isObject(state)) {
    throw new TypeError("State must be an object");
  }
  const epoch = normalizeEpochId(state.epochId);
  if (epoch === null) {
    throw new TypeError("State epochId must be a non-negative integer");
  }
  return {
    value: state.value,
    context: isObject(state.context) ? cloneJsonValue(state.context) : {},
    epochId: epoch + 1,
  };
}
