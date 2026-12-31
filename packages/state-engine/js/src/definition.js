// Declarative statechart validation and definition loading shared with the contract lint.
// Pure and synchronous except for the loader's read-only file access: no clock/random, no mutation of input.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

const CHART_KEYS = new Set([
  "id",
  "version",
  "initial",
  "events",
  "channels",
  "guards",
  "states",
  "transitions",
]);
const STATE_KEYS = new Set(["initial", "history", "entry", "exit", "substates"]);
const TRANSITION_KEYS = new Set([
  "from",
  "event",
  "guard",
  "target",
  "startsEpoch",
  "effects",
]);
const EFFECT_KEYS = new Set(["op", "channel", "key", "args"]);
const GUARD_KEYS = new Set(["op", "path", "value", "values"]);
const GUARD_OPS = new Set(["eq", "ne", "exists", "in"]);
const SEGMENT_PATTERN = /^[A-Za-z0-9_]+$/;

export class StatechartError extends Error {
  constructor(code, path, message) {
    super(message || `Invalid statechart: ${code} at ${path}`);
    this.name = "StatechartError";
    this.code = code;
    this.path = path;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isPayloadPath(value) {
  if (!isNonEmptyString(value)) return false;
  const parts = value.split(".");
  return (
    parts.length >= 2 &&
    parts[0] === "payload" &&
    parts.slice(1).every((part) => SEGMENT_PATTERN.test(part))
  );
}

function readPath(root, path) {
  let current = root;
  for (const part of path.split(".")) {
    if (!isObject(current) || !hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

export function resolveEffectKey(effect, channels, event) {
  if (isObject(effect) && isNonEmptyString(effect.key)) return effect.key;
  const channel =
    isObject(effect) && isNonEmptyString(effect.channel) && isObject(channels) &&
    hasOwn(channels, effect.channel)
      ? channels[effect.channel]
      : null;
  if (!isObject(channel) || !isNonEmptyString(channel.keyFrom)) {
    throw new StatechartError(
      "MISSING_EFFECT_KEY",
      "key",
      "Effect has no key and its channel has no keyFrom",
    );
  }
  const value = readPath(isObject(event) ? event : {}, channel.keyFrom);
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw new StatechartError(
    "MISSING_EFFECT_KEY",
    "key",
    `Effect key could not be derived from ${channel.keyFrom}`,
  );
}

function checkGuard(guard, path, add) {
  if (!isObject(guard)) {
    add("INVALID_GUARD", path);
    return;
  }
  for (const key of Object.keys(guard)) {
    if (!GUARD_KEYS.has(key)) add("INVALID_GUARD", `${path}.${key}`);
  }
  if (!isNonEmptyString(guard.op) || !GUARD_OPS.has(guard.op)) {
    add("INVALID_GUARD", `${path}.op`);
    return;
  }
  if (!isNonEmptyString(guard.path)) {
    add("INVALID_GUARD", `${path}.path`);
  }
  if (guard.op === "eq" || guard.op === "ne") {
    if (!("value" in guard)) add("INVALID_GUARD", `${path}.value`);
    if ("values" in guard) add("INVALID_GUARD", `${path}.values`);
  } else if (guard.op === "exists") {
    if ("value" in guard) add("INVALID_GUARD", `${path}.value`);
    if ("values" in guard) add("INVALID_GUARD", `${path}.values`);
  } else if (guard.op === "in") {
    if (!Array.isArray(guard.values)) add("INVALID_GUARD", `${path}.values`);
    if ("value" in guard) add("INVALID_GUARD", `${path}.value`);
  }
}

function parseJsonString(text, start) {
  let index = start + 1;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code === 0x22) {
      const raw = text.slice(start, index + 1);
      try {
        return { value: JSON.parse(raw), next: index + 1 };
      } catch {
        throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: invalid string");
      }
    }
    if (code === 0x5c) {
      index += 2;
      continue;
    }
    if (code < 0x20) {
      throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: control character in string");
    }
    index += 1;
  }
  throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: unterminated string");
}

function parseJsonValue(text, start) {
  const index = start;
  const char = text[index];
  if (char === '"') {
    return parseJsonString(text, index);
  }
  if (char === "{") {
    const object = {};
    let cursor = index + 1;
    cursor = skipJsonWhitespace(text, cursor);
    if (text[cursor] === "}") return { value: object, next: cursor + 1 };
    while (cursor < text.length) {
      cursor = skipJsonWhitespace(text, cursor);
      if (text[cursor] !== '"') {
        throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: expected object key");
      }
      const keyResult = parseJsonString(text, cursor);
      const key = keyResult.value;
      if (hasOwn(object, key)) {
        throw new StatechartError("DUPLICATE_KEY", key, `Duplicate key ${key}`);
      }
      cursor = skipJsonWhitespace(text, keyResult.next);
      if (text[cursor] !== ":") {
        throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: expected colon");
      }
      const valueResult = parseJsonValue(text, skipJsonWhitespace(text, cursor + 1));
      Object.defineProperty(object, key, {
        value: valueResult.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      cursor = skipJsonWhitespace(text, valueResult.next);
      const separator = text[cursor];
      if (separator === ",") {
        cursor += 1;
        continue;
      }
      if (separator === "}") return { value: object, next: cursor + 1 };
      throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: expected , or }");
    }
    throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: unterminated object");
  }
  if (char === "[") {
    const array = [];
    let cursor = index + 1;
    cursor = skipJsonWhitespace(text, cursor);
    if (text[cursor] === "]") return { value: array, next: cursor + 1 };
    while (cursor < text.length) {
      const valueResult = parseJsonValue(text, cursor);
      array.push(valueResult.value);
      cursor = skipJsonWhitespace(text, valueResult.next);
      const separator = text[cursor];
      if (separator === ",") {
        cursor = skipJsonWhitespace(text, cursor + 1);
        continue;
      }
      if (separator === "]") return { value: array, next: cursor + 1 };
      throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: expected , or ]");
    }
    throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: unterminated array");
  }
  if (text.startsWith("true", index)) return { value: true, next: index + 4 };
  if (text.startsWith("false", index)) return { value: false, next: index + 5 };
  if (text.startsWith("null", index)) return { value: null, next: index + 4 };
  const numberMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
  if (numberMatch) {
    return { value: Number(numberMatch[0]), next: index + numberMatch[0].length };
  }
  throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: unexpected token");
}

function skipJsonWhitespace(text, start) {
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === " " || char === "\n" || char === "\r" || char === "\t") {
      index += 1;
    } else {
      break;
    }
  }
  return index;
}

export function parseStatechartJson(text) {
  if (typeof text !== "string") {
    throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: source must be a string");
  }
  const start = skipJsonWhitespace(text, 0);
  if (start >= text.length) {
    throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: empty input");
  }
  const result = parseJsonValue(text, start);
  const end = skipJsonWhitespace(text, result.next);
  if (end !== text.length) {
    throw new StatechartError("INVALID_JSON", "$", "Invalid JSON: trailing content");
  }
  return result.value;
}

export function lintStatechart(chart) {
  const issues = [];
  const add = (code, path) => issues.push({ code, path });

  if (!isObject(chart)) {
    add("INVALID_CHART", "$");
    return issues;
  }

  if (!isNonEmptyString(chart.id)) add("INVALID_CHART", "id");
  if (chart.version !== 1) add("INVALID_CHART", "version");

  for (const key of Object.keys(chart)) {
    if (!CHART_KEYS.has(key)) add("INVALID_CHART", key);
  }

  const events = new Set();
  if (!Array.isArray(chart.events)) {
    add("INVALID_CHART", "events");
  } else if (chart.events.length === 0) {
    add("INVALID_CHART", "events");
  } else {
    for (let index = 0; index < chart.events.length; index += 1) {
      const eventName = chart.events[index];
      if (!isNonEmptyString(eventName)) {
        add("INVALID_CHART", `events[${index}]`);
      } else if (events.has(eventName)) {
        add("DUPLICATE_EVENT", `events[${index}]`);
      } else {
        events.add(eventName);
      }
    }
  }

  const channels = {};
  if (!isObject(chart.channels)) {
    add("INVALID_CHART", "channels");
  } else {
    for (const [name, definition] of Object.entries(chart.channels)) {
      const channelPath = `channels.${name}`;
      if (!isObject(definition)) {
        add("INVALID_CHART", channelPath);
        continue;
      }
      for (const key of Object.keys(definition)) {
        if (key !== "keyFrom") add("INVALID_CHART", `${channelPath}.${key}`);
      }
      if ("keyFrom" in definition && !isPayloadPath(definition.keyFrom)) {
        add("INVALID_CHART", `${channelPath}.keyFrom`);
      }
      channels[name] = definition;
    }
  }

  const guardNames = new Set();
  if ("guards" in chart) {
    if (!isObject(chart.guards)) {
      add("INVALID_CHART", "guards");
    } else {
      for (const [name, guard] of Object.entries(chart.guards)) {
        guardNames.add(name);
        checkGuard(guard, `guards.${name}`, add);
      }
    }
  }

  const statePaths = new Set();
  const seenContainers = new Set();

  const validateEffect = (effect, effectPath) => {
    if (!isObject(effect)) {
      add("INVALID_CHART", effectPath);
      return;
    }
    for (const key of Object.keys(effect)) {
      if (!EFFECT_KEYS.has(key)) add("INVALID_CHART", `${effectPath}.${key}`);
    }
    if (!isNonEmptyString(effect.op)) add("MISSING_EFFECT_OP", `${effectPath}.op`);
    if (!isNonEmptyString(effect.channel) || !hasOwn(channels, effect.channel)) {
      add("UNKNOWN_CHANNEL", `${effectPath}.channel`);
    } else if ("key" in effect) {
      if (!isNonEmptyString(effect.key)) add("INVALID_CHART", `${effectPath}.key`);
    } else if (!isNonEmptyString(channels[effect.channel].keyFrom)) {
      add("MISSING_EFFECT_KEY", `${effectPath}.key`);
    }
    if ("args" in effect && !isObject(effect.args)) {
      add("INVALID_CHART", `${effectPath}.args`);
    }
  };

  const validateEffects = (effects, effectsPath) => {
    if (!Array.isArray(effects)) {
      add("INVALID_CHART", effectsPath);
      return;
    }
    for (let index = 0; index < effects.length; index += 1) {
      validateEffect(effects[index], `${effectsPath}[${index}]`);
    }
  };

  const walkStates = (states, valuePrefix, definitionPrefix, ancestorNames) => {
    if (!isObject(states) || Object.keys(states).length === 0) {
      add("INVALID_CHART", definitionPrefix);
      return;
    }
    if (seenContainers.has(states)) {
      add("HIERARCHY_CYCLE", definitionPrefix);
      return;
    }
    seenContainers.add(states);
    try {
      for (const [name, state] of Object.entries(states)) {
        const valuePath = valuePrefix ? `${valuePrefix}.${name}` : name;
        const definitionPath = `${definitionPrefix}.${name}`;
        if (!isNonEmptyString(name) || name.includes(".")) {
          add("INVALID_CHART", definitionPath);
          continue;
        }
        if (ancestorNames.has(name)) {
          add("HIERARCHY_CYCLE", definitionPath);
          continue;
        }
        statePaths.add(valuePath);
        if (!isObject(state)) {
          add("INVALID_CHART", definitionPath);
          continue;
        }
        for (const key of Object.keys(state)) {
          if (!STATE_KEYS.has(key)) add("INVALID_CHART", `${definitionPath}.${key}`);
        }
        if ("history" in state && typeof state.history !== "boolean") {
          add("INVALID_CHART", `${definitionPath}.history`);
        }
        if ("entry" in state) {
          validateEffects(state.entry, `${definitionPath}.entry`);
        }
        if ("exit" in state) {
          validateEffects(state.exit, `${definitionPath}.exit`);
        }
        if ("initial" in state && !isNonEmptyString(state.initial)) {
          add("INVALID_CHART", `${definitionPath}.initial`);
        }
        if ("substates" in state) {
          if (!isObject(state.substates) || Object.keys(state.substates).length === 0) {
            add("INVALID_CHART", `${definitionPath}.substates`);
          } else {
            if (!isNonEmptyString(state.initial)) {
              add("MISSING_INITIAL", `${definitionPath}.initial`);
            } else if (!hasOwn(state.substates, state.initial)) {
              add("UNKNOWN_STATE", `${definitionPath}.initial`);
            }
            const nextAncestors = new Set(ancestorNames);
            nextAncestors.add(name);
            walkStates(
              state.substates,
              valuePath,
              `${definitionPath}.substates`,
              nextAncestors,
            );
          }
        }
      }
    } finally {
      seenContainers.delete(states);
    }
  };

  if (!isObject(chart.states) || Object.keys(chart.states).length === 0) {
    add("INVALID_CHART", "states");
  } else {
    walkStates(chart.states, "", "states", new Set());
  }

  if (!("initial" in chart) || !isNonEmptyString(chart.initial)) {
    add("MISSING_INITIAL", "initial");
  } else if (!statePaths.has(chart.initial)) {
    add("UNKNOWN_STATE", "initial");
  }

  if (!Array.isArray(chart.transitions)) {
    add("INVALID_CHART", "transitions");
  } else if (chart.transitions.length === 0) {
    add("INVALID_CHART", "transitions");
  } else {
    const seenTransitions = new Set();
    for (let index = 0; index < chart.transitions.length; index += 1) {
      const transition = chart.transitions[index];
      const transitionPath = `transitions[${index}]`;
      if (!isObject(transition)) {
        add("INVALID_CHART", transitionPath);
        continue;
      }
      for (const key of Object.keys(transition)) {
        if (!TRANSITION_KEYS.has(key)) add("INVALID_CHART", `${transitionPath}.${key}`);
      }
      if (!isNonEmptyString(transition.from)) {
        add("INVALID_CHART", `${transitionPath}.from`);
      } else if (!statePaths.has(transition.from)) {
        add("UNKNOWN_STATE", `${transitionPath}.from`);
      }
      if (!isNonEmptyString(transition.event)) {
        add("INVALID_CHART", `${transitionPath}.event`);
      } else if (!events.has(transition.event)) {
        add("UNKNOWN_EVENT", `${transitionPath}.event`);
      }
      if (!isNonEmptyString(transition.target)) {
        add("INVALID_CHART", `${transitionPath}.target`);
      } else if (!statePaths.has(transition.target)) {
        add("UNKNOWN_TARGET", `${transitionPath}.target`);
      }
      if ("guard" in transition) {
        if (!isNonEmptyString(transition.guard) || !guardNames.has(transition.guard)) {
          add("UNKNOWN_GUARD", `${transitionPath}.guard`);
        }
      }
      if (
        isNonEmptyString(transition.from) &&
        isNonEmptyString(transition.event)
      ) {
        const guardKey = "guard" in transition ? String(transition.guard) : "";
        const transitionKey = `${transition.from}\u0000${transition.event}\u0000${guardKey}`;
        if (seenTransitions.has(transitionKey)) {
          add("DUPLICATE_TRANSITION", transitionPath);
        } else {
          seenTransitions.add(transitionKey);
        }
      }
      if ("startsEpoch" in transition && typeof transition.startsEpoch !== "boolean") {
        add("INVALID_CHART", `${transitionPath}.startsEpoch`);
      }
      if ("effects" in transition) {
        validateEffects(transition.effects, `${transitionPath}.effects`);
      }
    }
  }

  return issues;
}

export function validateStatechart(chart) {
  const issues = lintStatechart(chart);
  if (issues.length > 0) {
    const [first] = issues;
    throw new StatechartError(
      first.code,
      first.path,
      `Invalid statechart: ${first.code} at ${first.path}`,
    );
  }
}

function cloneValue(value, seen = new WeakMap()) {
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const copy = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneValue(item, seen));
    return copy;
  }
  if (isObject(value)) {
    if (seen.has(value)) return seen.get(value);
    const copy = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(copy, key, {
        value: cloneValue(item, seen),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) deepFreeze(value[key], seen);
  return Object.freeze(value);
}

export function createDefinition({ charts, guards } = {}) {
  let rawCharts;
  if (Array.isArray(charts)) {
    rawCharts = charts;
  } else if (isObject(charts)) {
    rawCharts = Object.values(charts);
  } else {
    throw new StatechartError("INVALID_CHART", "charts", "Definition charts must be a list or map");
  }
  if (rawCharts.length === 0) {
    throw new StatechartError("INVALID_CHART", "charts", "Definition requires at least one chart");
  }

  let guardsMap = {};
  if (guards !== undefined) {
    if (!isObject(guards)) {
      throw new StatechartError("INVALID_CHART", "guards", "Definition guards must be an object");
    }
    const issues = [];
    const add = (code, issuePath) => issues.push({ code, path: issuePath });
    for (const [name, guard] of Object.entries(guards)) {
      checkGuard(guard, `guards.${name}`, add);
    }
    if (issues.length > 0) {
      const [first] = issues;
      throw new StatechartError(first.code, first.path);
    }
    guardsMap = cloneValue(guards);
  }

  const chartsById = {};
  for (const rawChart of rawCharts) {
    if (!isObject(rawChart)) {
      throw new StatechartError("INVALID_CHART", "$", "Chart must be an object");
    }
    const chart = cloneValue(rawChart);
    if (Object.keys(guardsMap).length > 0) {
      if (!("guards" in chart)) {
        chart.guards = cloneValue(guardsMap);
      } else if (isObject(chart.guards)) {
        const merged = cloneValue(guardsMap);
        Object.assign(merged, cloneValue(chart.guards));
        chart.guards = merged;
      }
    }
    validateStatechart(chart);
    if (hasOwn(chartsById, chart.id)) {
      throw new StatechartError("DUPLICATE_CHART_ID", "id", `Duplicate chart id: ${chart.id}`);
    }
    chartsById[chart.id] = chart;
  }

  return deepFreeze({ contractVersion: 1, charts: chartsById, guards: guardsMap });
}

export function loadDefinition(contractDir) {
  const chartsDir = path.join(contractDir, "charts");
  let names;
  try {
    names = readdirSync(chartsDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    throw new StatechartError(
      "MISSING_CONTRACT_FILE",
      "charts",
      `Missing charts directory: ${chartsDir}`,
    );
  }
  const charts = names.map((name) => {
    const file = path.join(chartsDir, name);
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      throw new StatechartError(
        "MISSING_CONTRACT_FILE",
        name,
        `Could not read chart file: ${name}`,
      );
    }
    try {
      return parseStatechartJson(text);
    } catch (error) {
      if (error instanceof StatechartError) {
        throw new StatechartError(error.code, error.path, `${error.message} (${name})`);
      }
      throw error;
    }
  });
  return createDefinition({ charts });
}

export function statePath(definition, chartId, statePathValue) {
  if (
    !isObject(definition) ||
    !isObject(definition.charts) ||
    !hasOwn(definition.charts, chartId)
  ) {
    throw new StatechartError("UNKNOWN_CHART", String(chartId), `Unknown chart: ${chartId}`);
  }
  if (!isNonEmptyString(statePathValue)) {
    throw new StatechartError("UNKNOWN_STATE", String(statePathValue), "State path must be a string");
  }
  const chart = definition.charts[chartId];
  const parts = statePathValue.split(".");
  let states = chart.states;
  let state = null;
  for (let index = 0; index < parts.length; index += 1) {
    const name = parts[index];
    if (!isObject(states) || !hasOwn(states, name) || !isObject(states[name])) {
      throw new StatechartError(
        "UNKNOWN_STATE",
        statePathValue,
        `Unknown state: ${statePathValue}`,
      );
    }
    state = states[name];
    if (index < parts.length - 1) states = state.substates;
  }
  const parent = parts.length > 1 ? parts.slice(0, -1).join(".") : null;
  const children = isObject(state.substates)
    ? Object.keys(state.substates).map((name) => `${statePathValue}.${name}`)
    : [];
  const initial = isNonEmptyString(state.initial) ? `${statePathValue}.${state.initial}` : null;
  return Object.freeze({
    chartId,
    path: statePathValue,
    state,
    parent,
    initial,
    children: Object.freeze(children),
  });
}
