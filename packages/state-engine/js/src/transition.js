// Pure transition resolution shared by the reducer and the contract vector
// generator. No I/O, timers, clock or random source; inputs are never mutated.

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

export function stateAt(chart, statePath) {
  if (!isObject(chart) || !isNonEmptyString(statePath)) return null;
  let states = chart.states;
  let state = null;
  for (const name of statePath.split(".")) {
    if (!isObject(states) || !hasOwn(states, name) || !isObject(states[name])) {
      return null;
    }
    state = states[name];
    states = state.substates;
  }
  return state;
}

export function resolveLeaf(chart, startPath) {
  if (!isNonEmptyString(startPath)) return null;
  let currentPath = startPath;
  let state = stateAt(chart, currentPath);
  if (!state) return null;
  let steps = 0;
  while (isObject(state.substates) && Object.keys(state.substates).length > 0) {
    const initial = state.initial;
    if (
      !isNonEmptyString(initial) ||
      !hasOwn(state.substates, initial) ||
      !isObject(state.substates[initial])
    ) {
      return null;
    }
    currentPath = `${currentPath}.${initial}`;
    state = state.substates[initial];
    steps += 1;
    if (steps > 1024) return null;
  }
  return currentPath;
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isObject(left) && isObject(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!hasOwn(right, key) || !deepEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

function readScopePath(event, context, dottedPath) {
  if (!isNonEmptyString(dottedPath)) return { found: false, value: undefined };
  const scope = {
    type: event.type,
    payload: isObject(event.payload) ? event.payload : {},
    context: isObject(context) ? context : {},
  };
  if (hasOwn(event, "epochId")) scope.epochId = event.epochId;
  let current = scope;
  for (const part of dottedPath.split(".")) {
    if (!isObject(current) || !hasOwn(current, part)) {
      return { found: false, value: undefined };
    }
    current = current[part];
  }
  return { found: true, value: current };
}

export function guardPasses(chart, guardName, event, context) {
  const guards = isObject(chart) ? chart.guards : null;
  if (!isObject(guards) || !isNonEmptyString(guardName) || !hasOwn(guards, guardName)) {
    return false;
  }
  const guard = guards[guardName];
  if (!isObject(guard) || !isNonEmptyString(guard.path)) return false;
  const { found, value } = readScopePath(event, context, guard.path);
  if (guard.op === "exists") {
    return found && value !== null && value !== undefined;
  }
  if (guard.op === "eq") {
    return found && hasOwn(guard, "value") && deepEqual(value, guard.value);
  }
  if (guard.op === "ne") {
    if (!hasOwn(guard, "value")) return false;
    return !found || !deepEqual(value, guard.value);
  }
  if (guard.op === "in") {
    if (!found || !Array.isArray(guard.values)) return false;
    return guard.values.some((item) => deepEqual(value, item));
  }
  return false;
}

export function ancestorsOf(statePath) {
  const parts = statePath.split(".");
  const result = [];
  for (let end = parts.length; end >= 1; end -= 1) {
    result.push(parts.slice(0, end).join("."));
  }
  return result;
}

function chainOf(statePath) {
  const parts = statePath.split(".");
  return parts.map((_, index) => parts.slice(0, index + 1).join("."));
}

export function findMatchingTransition(chart, statePath, event, context) {
  if (!isObject(chart) || !Array.isArray(chart.transitions)) return null;
  for (const fromPath of ancestorsOf(statePath)) {
    for (const transition of chart.transitions) {
      if (!isObject(transition)) continue;
      if (transition.from !== fromPath || transition.event !== event.type) continue;
      if (
        hasOwn(transition, "guard") &&
        !guardPasses(chart, transition.guard, event, context)
      ) {
        continue;
      }
      return transition;
    }
  }
  return null;
}

export function hasTransitionForEvent(chart, statePath, eventType) {
  if (!isObject(chart) || !Array.isArray(chart.transitions)) return false;
  const ancestors = ancestorsOf(statePath);
  return chart.transitions.some(
    (transition) =>
      isObject(transition) &&
      transition.event === eventType &&
      ancestors.includes(transition.from),
  );
}

export function describeTransition(chart, statePath, transition) {
  if (!isObject(chart) || !isObject(transition)) return null;
  const target = resolveLeaf(chart, transition.target);
  if (target === null) return null;
  const sourceChain = chainOf(statePath);
  const targetChain = chainOf(target);
  let lca = 0;
  while (
    lca < sourceChain.length &&
    lca < targetChain.length &&
    sourceChain[lca] === targetChain[lca]
  ) {
    lca += 1;
  }
  const exitPaths = [];
  for (let index = sourceChain.length - 1; index >= lca; index -= 1) {
    exitPaths.push(sourceChain[index]);
  }
  const entryPaths = [];
  for (let index = lca; index < targetChain.length; index += 1) {
    entryPaths.push(targetChain[index]);
  }
  return { transition, target, sourceChain, targetChain, lca, exitPaths, entryPaths };
}

export function resolveTransition(chart, statePath, event, context = {}) {
  if (!isObject(chart) || !isObject(event)) return null;
  const transition = findMatchingTransition(chart, statePath, event, context);
  if (transition === null) return null;
  return describeTransition(chart, statePath, transition);
}
