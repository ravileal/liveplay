// Pure, synchronous reducer for the declarative statecharts.
// No I/O, timers, clock or random source; inputs are never mutated and every
// decision carries a fresh state copy.

import { StatechartError, resolveEffectKey } from "./definition.js";
import { bumpEpoch, cloneJsonValue, isCurrentEpoch } from "./epoch.js";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function chartsOf(definition) {
  if (!isObject(definition) || !isObject(definition.charts)) {
    throw new StatechartError("INVALID_CHART", "charts", "Definition charts must be a map");
  }
  if (Object.keys(definition.charts).length === 0) {
    throw new StatechartError("INVALID_CHART", "charts", "Definition requires at least one chart");
  }
  return definition.charts;
}

function stateAt(chart, statePath) {
  if (!isObject(chart) || !isNonEmptyString(statePath)) return null;
  let states = chart.states;
  let state = null;
  for (const name of statePath.split(".")) {
    if (!isObject(states) || !Object.hasOwn(states, name) || !isObject(states[name])) {
      return null;
    }
    state = states[name];
    states = state.substates;
  }
  return state;
}

function resolveLeaf(chart, startPath) {
  let currentPath = startPath;
  let state = stateAt(chart, currentPath);
  if (!state) return null;
  let steps = 0;
  while (isObject(state.substates) && Object.keys(state.substates).length > 0) {
    const initial = state.initial;
    if (
      !isNonEmptyString(initial) ||
      !Object.hasOwn(state.substates, initial) ||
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

export function createInitialState(definition, chartId) {
  const charts = chartsOf(definition);
  if (!isNonEmptyString(chartId) || !Object.hasOwn(charts, chartId)) {
    throw new StatechartError(
      "UNKNOWN_CHART",
      String(chartId),
      `Unknown chart: ${chartId}`,
    );
  }
  const chart = charts[chartId];
  if (!isObject(chart)) {
    throw new StatechartError("INVALID_CHART", "charts", "Chart must be an object");
  }
  if (!isNonEmptyString(chart.initial)) {
    throw new StatechartError("MISSING_INITIAL", "initial", "Chart has no initial state");
  }
  const leaf = resolveLeaf(chart, chart.initial);
  if (leaf === null) {
    throw new StatechartError(
      "UNKNOWN_STATE",
      String(chart.initial),
      `Unknown initial state: ${chart.initial}`,
    );
  }
  return { value: leaf, context: {}, epochId: 0 };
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
      if (!Object.hasOwn(right, key) || !deepEqual(left[key], right[key])) return false;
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
  if (Object.hasOwn(event, "epochId")) scope.epochId = event.epochId;
  let current = scope;
  for (const part of dottedPath.split(".")) {
    if (!isObject(current) || !Object.hasOwn(current, part)) {
      return { found: false, value: undefined };
    }
    current = current[part];
  }
  return { found: true, value: current };
}

function guardPasses(chart, guardName, event, context) {
  const guards = chart.guards;
  if (!isObject(guards) || !isNonEmptyString(guardName) || !Object.hasOwn(guards, guardName)) {
    return false;
  }
  const guard = guards[guardName];
  if (!isObject(guard) || !isNonEmptyString(guard.path)) return false;
  const { found, value } = readScopePath(event, context, guard.path);
  if (guard.op === "exists") {
    return found && value !== null && value !== undefined;
  }
  if (guard.op === "eq") {
    return found && Object.hasOwn(guard, "value") && deepEqual(value, guard.value);
  }
  if (guard.op === "ne") {
    if (!Object.hasOwn(guard, "value")) return false;
    return !found || !deepEqual(value, guard.value);
  }
  if (guard.op === "in") {
    if (!found || !Array.isArray(guard.values)) return false;
    return guard.values.some((item) => deepEqual(value, item));
  }
  return false;
}

function ancestorsOf(statePath) {
  const parts = statePath.split(".");
  const result = [];
  for (let end = parts.length; end >= 1; end -= 1) {
    result.push(parts.slice(0, end).join("."));
  }
  return result;
}

function findMatchingTransition(chart, statePath, event, context) {
  if (!Array.isArray(chart.transitions)) return null;
  for (const fromPath of ancestorsOf(statePath)) {
    for (const transition of chart.transitions) {
      if (!isObject(transition)) continue;
      if (transition.from !== fromPath || transition.event !== event.type) continue;
      if (
        Object.hasOwn(transition, "guard") &&
        !guardPasses(chart, transition.guard, event, context)
      ) {
        continue;
      }
      return transition;
    }
  }
  return null;
}

function hasTransitionForEvent(chart, statePath, eventType) {
  if (!Array.isArray(chart.transitions)) return false;
  const ancestors = ancestorsOf(statePath);
  return chart.transitions.some(
    (transition) =>
      isObject(transition) &&
      transition.event === eventType &&
      ancestors.includes(transition.from),
  );
}

function chainOf(statePath) {
  const parts = statePath.split(".");
  return parts.map((_, index) => parts.slice(0, index + 1).join("."));
}

function copyState(state) {
  if (!isObject(state)) {
    return { value: "", context: {}, epochId: 0 };
  }
  return {
    value: state.value,
    context: isObject(state.context) ? cloneJsonValue(state.context) : {},
    epochId: state.epochId,
  };
}

function cloneEvent(event) {
  return isObject(event) ? cloneJsonValue(event) : { type: "" };
}

function reject(code, from, state, event) {
  return {
    state: copyState(state),
    effects: [],
    rejected: {
      code,
      from,
      event: cloneEvent(event),
    },
  };
}

function buildEffect(chart, effect, event, epochId) {
  if (
    !isObject(effect) ||
    !isNonEmptyString(effect.op) ||
    !isNonEmptyString(effect.channel)
  ) {
    throw new StatechartError("MISSING_EFFECT_OP", "op", "Invalid effect declaration");
  }
  const key = resolveEffectKey(effect, chart.channels, event);
  return {
    op: effect.op,
    channel: effect.channel,
    key,
    args: isObject(effect.args) ? cloneJsonValue(effect.args) : {},
    epochId,
  };
}

export function createReducer(definition, chartId = null) {
  const charts = chartsOf(definition);
  let allowedIds;
  if (chartId !== null && chartId !== undefined) {
    if (!isNonEmptyString(chartId) || !Object.hasOwn(charts, chartId)) {
      throw new StatechartError(
        "UNKNOWN_CHART",
        String(chartId),
        `Unknown chart: ${chartId}`,
      );
    }
    allowedIds = [chartId];
  } else {
    allowedIds = Object.keys(charts).sort();
  }

  return function reduce(state, event) {
    const stateIsObject = isObject(state);
    const stateValue =
      stateIsObject && isNonEmptyString(state.value) ? state.value : "";
    const from = stateIsObject && typeof state.value === "string" ? state.value : "";

    if (!isCurrentEpoch(state, event)) {
      return reject("STALE_EPOCH", from, state, event);
    }
    if (!isObject(event) || !isNonEmptyString(event.type)) {
      return reject("INVALID_TRANSITION", from, state, event);
    }
    if (
      !stateIsObject ||
      !isNonEmptyString(state.value) ||
      typeof state.epochId !== "number" ||
      !Number.isInteger(state.epochId) ||
      state.epochId < 0
    ) {
      return reject("INVALID_TRANSITION", from, state, event);
    }

    const candidates = allowedIds.filter((id) => stateAt(charts[id], stateValue) !== null);
    if (candidates.length === 0) {
      return reject("INVALID_TRANSITION", from, state, event);
    }

    let selected = null;
    for (const id of candidates) {
      const chart = charts[id];
      const transition = findMatchingTransition(
        chart,
        stateValue,
        event,
        state.context,
      );
      const anyMatch =
        transition !== null || hasTransitionForEvent(chart, stateValue, event.type);
      const declared =
        Array.isArray(chart.events) && chart.events.includes(event.type);
      const score = (transition ? 8 : 0) + (anyMatch ? 4 : 0) + (declared ? 2 : 0);
      if (selected === null || score > selected.score) {
        selected = { chart, transition, score };
      }
    }
    if (selected.transition === null) {
      return reject("INVALID_TRANSITION", from, state, event);
    }

    const chart = selected.chart;
    const transition = selected.transition;
    try {
      const epochState =
        transition.startsEpoch === true ? bumpEpoch(state) : state;
      const newEpoch = epochState.epochId;
      const target = resolveLeaf(chart, transition.target);
      if (target === null) {
        return reject("INVALID_TRANSITION", from, state, event);
      }

      const sourceChain = chainOf(stateValue);
      const targetChain = chainOf(target);
      let lca = 0;
      while (
        lca < sourceChain.length &&
        lca < targetChain.length &&
        sourceChain[lca] === targetChain[lca]
      ) {
        lca += 1;
      }

      const effects = [];
      for (let index = sourceChain.length - 1; index >= lca; index -= 1) {
        const stateDef = stateAt(chart, sourceChain[index]);
        if (stateDef && Array.isArray(stateDef.exit)) {
          for (const effect of stateDef.exit) {
            effects.push(buildEffect(chart, effect, event, newEpoch));
          }
        }
      }
      for (let index = lca; index < targetChain.length; index += 1) {
        const stateDef = stateAt(chart, targetChain[index]);
        if (stateDef && Array.isArray(stateDef.entry)) {
          for (const effect of stateDef.entry) {
            effects.push(buildEffect(chart, effect, event, newEpoch));
          }
        }
      }
      if (Array.isArray(transition.effects)) {
        for (const effect of transition.effects) {
          effects.push(buildEffect(chart, effect, event, newEpoch));
        }
      }

      const nextState = {
        value: target,
        context: isObject(state.context) ? cloneJsonValue(state.context) : {},
        epochId: newEpoch,
      };
      return { state: nextState, effects };
    } catch (error) {
      if (error instanceof StatechartError) {
        return reject("INVALID_TRANSITION", from, state, event);
      }
      throw error;
    }
  };
}
