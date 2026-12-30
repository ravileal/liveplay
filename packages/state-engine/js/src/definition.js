// Minimal declarative statechart validation shared with the contract lint.
// Pure and synchronous: no I/O, no global clock/random, no mutation of input.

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
    parts.slice(1).every((part) => part.length > 0)
  );
}

function readPath(root, path) {
  let current = root;
  for (const part of path.split(".")) {
    if (!isObject(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

export function resolveEffectKey(effect, channels, event) {
  if (isObject(effect) && isNonEmptyString(effect.key)) return effect.key;
  const channel =
    isObject(effect) && isNonEmptyString(effect.channel) && isObject(channels) &&
    Object.hasOwn(channels, effect.channel)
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
      const path = `channels.${name}`;
      if (!isObject(definition)) {
        add("INVALID_CHART", path);
        continue;
      }
      for (const key of Object.keys(definition)) {
        if (key !== "keyFrom") add("INVALID_CHART", `${path}.${key}`);
      }
      if ("keyFrom" in definition && !isPayloadPath(definition.keyFrom)) {
        add("INVALID_CHART", `${path}.keyFrom`);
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
        const path = `guards.${name}`;
        guardNames.add(name);
        if (!isObject(guard)) {
          add("INVALID_GUARD", path);
          continue;
        }
        for (const key of Object.keys(guard)) {
          if (!GUARD_KEYS.has(key)) add("INVALID_GUARD", `${path}.${key}`);
        }
        if (!isNonEmptyString(guard.op) || !GUARD_OPS.has(guard.op)) {
          add("INVALID_GUARD", `${path}.op`);
          continue;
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
    }
  }

  const statePaths = new Set();

  const validateEffect = (effect, path) => {
    if (!isObject(effect)) {
      add("INVALID_CHART", path);
      return;
    }
    for (const key of Object.keys(effect)) {
      if (!EFFECT_KEYS.has(key)) add("INVALID_CHART", `${path}.${key}`);
    }
    if (!isNonEmptyString(effect.op)) add("MISSING_EFFECT_OP", `${path}.op`);
    if (!isNonEmptyString(effect.channel) || !Object.hasOwn(channels, effect.channel)) {
      add("UNKNOWN_CHANNEL", `${path}.channel`);
    } else if ("key" in effect) {
      if (!isNonEmptyString(effect.key)) add("INVALID_CHART", `${path}.key`);
    } else if (!isNonEmptyString(channels[effect.channel].keyFrom)) {
      add("MISSING_EFFECT_KEY", `${path}.key`);
    }
    if ("args" in effect && !isObject(effect.args)) {
      add("INVALID_CHART", `${path}.args`);
    }
  };

  const validateEffects = (effects, path) => {
    if (!Array.isArray(effects)) {
      add("INVALID_CHART", path);
      return;
    }
    for (let index = 0; index < effects.length; index += 1) {
      validateEffect(effects[index], `${path}[${index}]`);
    }
  };

  const walkStates = (states, valuePrefix, definitionPrefix) => {
    if (!isObject(states) || Object.keys(states).length === 0) {
      add("INVALID_CHART", definitionPrefix);
      return;
    }
    for (const [name, state] of Object.entries(states)) {
      const valuePath = valuePrefix ? `${valuePrefix}.${name}` : name;
      const definitionPath = `${definitionPrefix}.${name}`;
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
          } else if (!Object.hasOwn(state.substates, state.initial)) {
            add("UNKNOWN_STATE", `${definitionPath}.initial`);
          }
          walkStates(
            state.substates,
            valuePath,
            `${definitionPath}.substates`,
          );
        }
      }
    }
  };

  if (!isObject(chart.states) || Object.keys(chart.states).length === 0) {
    add("INVALID_CHART", "states");
  } else {
    walkStates(chart.states, "", "states");
  }

  if (!("initial" in chart) || !isNonEmptyString(chart.initial)) {
    add("MISSING_INITIAL", "initial");
  } else if (!statePaths.has(chart.initial)) {
    add("UNKNOWN_STATE", "initial");
  }

  if (!Array.isArray(chart.transitions)) {
    add("INVALID_CHART", "transitions");
  } else {
    const seenTransitions = new Set();
    for (let index = 0; index < chart.transitions.length; index += 1) {
      const transition = chart.transitions[index];
      const path = `transitions[${index}]`;
      if (!isObject(transition)) {
        add("INVALID_CHART", path);
        continue;
      }
      for (const key of Object.keys(transition)) {
        if (!TRANSITION_KEYS.has(key)) add("INVALID_CHART", `${path}.${key}`);
      }
      if (!isNonEmptyString(transition.from)) {
        add("INVALID_CHART", `${path}.from`);
      } else if (!statePaths.has(transition.from)) {
        add("UNKNOWN_STATE", `${path}.from`);
      }
      if (!isNonEmptyString(transition.event)) {
        add("INVALID_CHART", `${path}.event`);
      } else if (!events.has(transition.event)) {
        add("UNKNOWN_EVENT", `${path}.event`);
      }
      if (!isNonEmptyString(transition.target)) {
        add("INVALID_CHART", `${path}.target`);
      } else if (!statePaths.has(transition.target)) {
        add("UNKNOWN_TARGET", `${path}.target`);
      }
      if ("guard" in transition) {
        if (!isNonEmptyString(transition.guard) || !guardNames.has(transition.guard)) {
          add("UNKNOWN_GUARD", `${path}.guard`);
        }
      }
      if (
        isNonEmptyString(transition.from) &&
        isNonEmptyString(transition.event)
      ) {
        const guardKey = "guard" in transition ? String(transition.guard) : "";
        const transitionKey = `${transition.from}\u0000${transition.event}\u0000${guardKey}`;
        if (seenTransitions.has(transitionKey)) {
          add("DUPLICATE_TRANSITION", path);
        } else {
          seenTransitions.add(transitionKey);
        }
      }
      if ("startsEpoch" in transition && typeof transition.startsEpoch !== "boolean") {
        add("INVALID_CHART", `${path}.startsEpoch`);
      }
      if ("effects" in transition) {
        validateEffects(transition.effects, `${path}.effects`);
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
