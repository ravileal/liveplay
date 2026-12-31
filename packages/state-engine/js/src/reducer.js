// Pure, synchronous reducer for the declarative statecharts.
// No I/O, timers, clock or random source; inputs are never mutated and every
// decision carries a fresh state copy.

import { StatechartError, resolveEffectKey } from "./definition.js";
import {
  bumpEpoch,
  cloneJsonValue,
  isCurrentEpoch,
  normalizeEpochId,
} from "./epoch.js";
import {
  describeTransition,
  findMatchingTransition,
  hasTransitionForEvent,
  resolveLeaf,
  stateAt,
} from "./transition.js";

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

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

export function createInitialState(definition, chartId) {
  const charts = chartsOf(definition);
  if (!isNonEmptyString(chartId) || !hasOwn(charts, chartId)) {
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

function validateState(state) {
  if (!isObject(state)) return null;
  if (!isNonEmptyString(state.value)) return null;
  if (!isObject(state.context)) return null;
  const epochId = normalizeEpochId(state.epochId);
  if (epochId === null) return null;
  return { value: state.value, context: state.context, epochId };
}

function copyState(state) {
  return cloneJsonValue(state);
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
    if (!isNonEmptyString(chartId) || !hasOwn(charts, chartId)) {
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
    const from = stateIsObject && typeof state.value === "string" ? state.value : "";
    const validState = validateState(state);

    if (validState === null) {
      return reject("INVALID_STATE", from, state, event);
    }
    if (!isCurrentEpoch(validState, event)) {
      return reject("STALE_EPOCH", from, state, event);
    }
    if (!isObject(event) || !isNonEmptyString(event.type)) {
      return reject("INVALID_TRANSITION", from, state, event);
    }

    const stateValue = validState.value;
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
        validState.context,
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
        transition.startsEpoch === true ? bumpEpoch(validState) : validState;
      const newEpoch = epochState.epochId;
      const plan = describeTransition(chart, stateValue, transition);
      if (plan === null) {
        return reject("INVALID_TRANSITION", from, state, event);
      }

      const effects = [];
      for (const statePath of plan.exitPaths) {
        const stateDef = stateAt(chart, statePath);
        if (stateDef && Array.isArray(stateDef.exit)) {
          for (const effect of stateDef.exit) {
            effects.push(buildEffect(chart, effect, event, newEpoch));
          }
        }
      }
      for (const statePath of plan.entryPaths) {
        const stateDef = stateAt(chart, statePath);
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
        value: plan.target,
        context: cloneJsonValue(validState.context),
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
