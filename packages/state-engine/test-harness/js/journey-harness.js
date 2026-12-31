// Deterministic journey harness: scenario validation, virtual-time step runner,
// JSON snapshots with before/during/after checkpoints and declarative
// positive/negative expectations. No real timers, clock or random sources.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { FakeClock } from "./fake-clock.js";

const SIDES = new Set(["client", "server", "loopback"]);
const PHASES = new Set(["before", "during", "after"]);
export const REQUIRED_JOURNEY_IDS = Object.freeze([
  "J1",
  "J2",
  "J3",
  "J4",
  "J5",
  "J6",
  "J7",
  "J8",
  "J9",
  "J10",
  "J11",
]);
const CATALOG_KEYS = new Set(["version", "journeys", "required_transitions"]);
const JOURNEY_KEYS = new Set([
  "id",
  "title",
  "sides",
  "scenarios",
  "transitions",
  "test_charts",
]);
const TRANSITION_KEYS = new Set(["chart", "from", "event", "target"]);
const SCENARIO_KEYS = new Set([
  "id",
  "side",
  "domain",
  "steps",
  "expect",
  "title",
  "description",
  "journey",
  "tags",
]);
const STEP_KEYS = new Set(["action", "at", "args"]);
const EXPECT_KEYS = new Set(["before", "during", "after", "positive", "negative"]);
const RULE_KEYS = new Set([
  "phase",
  "path",
  "equals",
  "contains",
  "length",
  "exists",
]);
const MATCHER_KEYS = ["equals", "contains", "length", "exists"];
const CHECKPOINT_KEYS = new Set(["label", "name", "phase"]);
const ADVANCE_KEYS = new Set(["ms"]);
const MICROTASK_TURNS = 16;

export class JourneyValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "JourneyValidationError";
  }
}

export class JourneyExpectationError extends Error {
  constructor(message, failures = []) {
    super(message);
    this.name = "JourneyExpectationError";
    this.failures = failures;
  }
}

export class JourneyDeterminismError extends Error {
  constructor(message) {
    super(message);
    this.name = "JourneyDeterminismError";
  }
}

export class JourneyExecutionError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "JourneyExecutionError";
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneJson(value, location, ErrorClass) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "boolean" || type === "string") return value;
  if (type === "number") {
    if (!Number.isFinite(value)) {
      throw new ErrorClass(`Non-finite number at ${location}`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (let index = 0; index < value.length; index += 1) {
      out.push(cloneJson(value[index], `${location}[${index}]`, ErrorClass));
    }
    return out;
  }
  if (type === "object") {
    if (!isPlainObject(value)) {
      throw new ErrorClass(`Non-JSON object at ${location}`);
    }
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = cloneJson(value[key], `${location}.${key}`, ErrorClass);
    }
    return out;
  }
  throw new ErrorClass(`Unsupported JSON value type ${type} at ${location}`);
}

function validateObjectKeys(value, allowed, location, ErrorClass) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ErrorClass(`Unknown field ${location}.${key}`);
    }
  }
}

function validateRule(rule, location) {
  if (!isPlainObject(rule)) {
    throw new JourneyValidationError(`${location} must be an object`);
  }
  validateObjectKeys(rule, RULE_KEYS, location, JourneyValidationError);
  if (typeof rule.path !== "string" || rule.path.length === 0) {
    throw new JourneyValidationError(`${location}.path must be a non-empty string`);
  }
  if (rule.path.split(".").some((segment) => segment.length === 0)) {
    throw new JourneyValidationError(`${location}.path has an empty segment`);
  }
  if (rule.phase !== undefined) {
    if (typeof rule.phase !== "string" || !PHASES.has(rule.phase)) {
      throw new JourneyValidationError(
        `${location}.phase must be one of before|during|after`,
      );
    }
  }
  const matchers = MATCHER_KEYS.filter((key) => Object.hasOwn(rule, key));
  if (matchers.length !== 1) {
    throw new JourneyValidationError(
      `${location} must declare exactly one matcher (${MATCHER_KEYS.join(",")})`,
    );
  }
  const matcher = matchers[0];
  if (matcher === "length") {
    if (!Number.isInteger(rule.length) || rule.length < 0) {
      throw new JourneyValidationError(`${location}.length must be an integer >= 0`);
    }
  } else if (matcher === "exists") {
    if (typeof rule.exists !== "boolean") {
      throw new JourneyValidationError(`${location}.exists must be a boolean`);
    }
  } else {
    cloneJson(rule[matcher], `${location}.${matcher}`, JourneyValidationError);
  }
}

export function validateScenario(scenario) {
  if (!isPlainObject(scenario)) {
    throw new JourneyValidationError("Scenario must be an object");
  }
  validateObjectKeys(
    scenario,
    SCENARIO_KEYS,
    "scenario",
    JourneyValidationError,
  );
  if (typeof scenario.id !== "string" || scenario.id.length === 0) {
    throw new JourneyValidationError("scenario.id must be a non-empty string");
  }
  if (typeof scenario.side !== "string" || !SIDES.has(scenario.side)) {
    throw new JourneyValidationError(
      "scenario.side must be one of client|server|loopback",
    );
  }
  if (typeof scenario.domain !== "string" || scenario.domain.length === 0) {
    throw new JourneyValidationError("scenario.domain must be a non-empty string");
  }
  if (scenario.title !== undefined) {
    if (typeof scenario.title !== "string" || scenario.title.length === 0) {
      throw new JourneyValidationError("scenario.title must be a non-empty string");
    }
  }
  if (scenario.description !== undefined && typeof scenario.description !== "string") {
    throw new JourneyValidationError("scenario.description must be a string");
  }
  if (scenario.journey !== undefined) {
    if (typeof scenario.journey !== "string" || !/^J([1-9]|1[01])$/.test(scenario.journey)) {
      throw new JourneyValidationError("scenario.journey must be J1..J11");
    }
  }
  if (scenario.tags !== undefined) {
    if (
      !Array.isArray(scenario.tags) ||
      scenario.tags.some((tag) => typeof tag !== "string" || tag.length === 0)
    ) {
      throw new JourneyValidationError("scenario.tags must be an array of non-empty strings");
    }
  }

  if (!Array.isArray(scenario.steps)) {
    throw new JourneyValidationError("scenario.steps must be an array");
  }
  let lastAt = null;
  scenario.steps.forEach((step, index) => {
    const location = `scenario.steps[${index}]`;
    if (!isPlainObject(step)) {
      throw new JourneyValidationError(`${location} must be an object`);
    }
    validateObjectKeys(step, STEP_KEYS, location, JourneyValidationError);
    if (typeof step.action !== "string" || step.action.length === 0) {
      throw new JourneyValidationError(`${location}.action must be a non-empty string`);
    }
    if (!Number.isInteger(step.at) || step.at < 0) {
      throw new JourneyValidationError(`${location}.at must be an integer >= 0`);
    }
    if (lastAt !== null && step.at < lastAt) {
      throw new JourneyValidationError(
        `${location}.at must be non-decreasing (${step.at} < ${lastAt})`,
      );
    }
    lastAt = step.at;
    if (step.args !== undefined && !isPlainObject(step.args)) {
      throw new JourneyValidationError(`${location}.args must be an object`);
    }
  });

  if (!isPlainObject(scenario.expect)) {
    throw new JourneyValidationError("scenario.expect must be an object");
  }
  const checkpointLabels = new Set(["before", "during", "after"]);
  for (const step of scenario.steps) {
    if (step.action !== "checkpoint" && step.action !== "snapshot") continue;
    const args = step.args ?? {};
    const label = args.label ?? args.name ?? args.phase ?? "during";
    if (
      typeof label === "string" &&
      label.length > 0 &&
      label !== "before" &&
      label !== "after"
    ) {
      checkpointLabels.add(label);
    }
  }
  for (const key of Object.keys(scenario.expect)) {
    if (EXPECT_KEYS.has(key)) continue;
    if (!checkpointLabels.has(key)) {
      throw new JourneyValidationError(`Unknown field scenario.expect.${key}`);
    }
  }
  for (const phase of ["before", "during", "after"]) {
    if (scenario.expect[phase] !== undefined && !isPlainObject(scenario.expect[phase])) {
      throw new JourneyValidationError(`scenario.expect.${phase} must be an object`);
    }
  }
  for (const key of Object.keys(scenario.expect)) {
    if (EXPECT_KEYS.has(key)) continue;
    if (!isPlainObject(scenario.expect[key])) {
      throw new JourneyValidationError(`scenario.expect.${key} must be an object`);
    }
  }
  for (const kind of ["positive", "negative"]) {
    const rules = scenario.expect[kind];
    if (rules === undefined) continue;
    if (!Array.isArray(rules)) {
      throw new JourneyValidationError(`scenario.expect.${kind} must be an array`);
    }
    rules.forEach((rule, index) =>
      validateRule(rule, `scenario.expect.${kind}[${index}]`),
    );
  }
  return scenario;
}

function resolvePath(root, pathValue) {
  const segments = pathValue.split(".");
  let current = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(segment)) {
        return { found: false, value: undefined };
      }
      const index = Number(segment);
      if (index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
      continue;
    }
    if (isPlainObject(current)) {
      if (!Object.hasOwn(current, segment)) {
        return { found: false, value: undefined };
      }
      current = current[segment];
      continue;
    }
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

function jsonEqual(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  if (isPlainObject(left) || isPlainObject(right)) {
    if (!isPlainObject(left) || !isPlainObject(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]),
    );
  }
  return false;
}

function displayValue(value) {
  if (value === undefined) return "<missing>";
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function matchPartial(expected, actual, location, mismatches) {
  if (isPlainObject(expected)) {
    if (!isPlainObject(actual)) {
      mismatches.push({
        path: location,
        expected,
        actual,
        detail: "expected object",
      });
      return;
    }
    for (const key of Object.keys(expected).sort()) {
      const pathValue = `${location}.${key}`;
      if (!Object.hasOwn(actual, key)) {
        mismatches.push({
          path: pathValue,
          expected: expected[key],
          actual: undefined,
          detail: "missing key",
        });
        continue;
      }
      matchPartial(expected[key], actual[key], pathValue, mismatches);
    }
    return;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      mismatches.push({
        path: location,
        expected,
        actual,
        detail: "expected array",
      });
      return;
    }
    if (expected.length !== actual.length) {
      mismatches.push({
        path: location,
        expected: expected.length,
        actual: actual.length,
        detail: "array length mismatch",
      });
    }
    const limit = Math.min(expected.length, actual.length);
    for (let index = 0; index < limit; index += 1) {
      matchPartial(expected[index], actual[index], `${location}[${index}]`, mismatches);
    }
    return;
  }
  if (!jsonEqual(expected, actual)) {
    mismatches.push({
      path: location,
      expected,
      actual,
      detail: "value mismatch",
    });
  }
}

function evaluateRule(snapshot, rule) {
  const { found, value } = resolvePath(snapshot, rule.path);
  const matcher = MATCHER_KEYS.find((key) => Object.hasOwn(rule, key));
  if (matcher === "exists") {
    return {
      matcher,
      ok: found === rule.exists,
      actual: found,
      expected: rule.exists,
    };
  }
  if (matcher === "equals") {
    return {
      matcher,
      ok: found && jsonEqual(value, rule.equals),
      actual: found ? value : undefined,
      expected: rule.equals,
    };
  }
  if (matcher === "contains") {
    let ok = false;
    if (found) {
      if (Array.isArray(value)) {
        ok = value.some((item) => jsonEqual(item, rule.contains));
      } else if (typeof value === "string" && typeof rule.contains === "string") {
        ok = value.includes(rule.contains);
      }
    }
    return {
      matcher,
      ok,
      actual: found ? value : undefined,
      expected: { contains: rule.contains },
    };
  }
  let size = null;
  if (found) {
    if (typeof value === "string" || Array.isArray(value)) size = value.length;
    else if (isPlainObject(value)) size = Object.keys(value).length;
  }
  return {
    matcher: "length",
    ok: size !== null && size === rule.length,
    actual: size === null ? (found ? value : undefined) : size,
    expected: rule.length,
  };
}

export function checkScenarioExpectations(scenario, result) {
  validateScenario(scenario);
  if (!isPlainObject(result) || !isPlainObject(result.snapshots)) {
    throw new JourneyValidationError("checkScenarioExpectations requires result.snapshots");
  }
  const failures = [];
  const basePhases = ["before", "during", "after"];
  const extraPhases = Object.keys(scenario.expect)
    .filter((key) => !EXPECT_KEYS.has(key) && !basePhases.includes(key))
    .sort();
  for (const phase of [...basePhases, ...extraPhases]) {
    const expected = scenario.expect[phase];
    if (expected === undefined) continue;
    const actual = result.snapshots[phase];
    if (actual === undefined) {
      failures.push({
        kind: `snapshot.${phase}`,
        path: phase,
        message: `missing snapshot ${phase}`,
      });
      continue;
    }
    const mismatches = [];
    matchPartial(expected, actual, phase, mismatches);
    for (const mismatch of mismatches) {
      failures.push({
        kind: `snapshot.${phase}`,
        path: mismatch.path,
        message:
          `snapshot ${phase} mismatch at ${mismatch.path}: ` +
          `expected ${displayValue(mismatch.expected)}, actual ${displayValue(mismatch.actual)}` +
          ` (${mismatch.detail})`,
      });
    }
  }
  for (const kind of ["positive", "negative"]) {
    const rules = scenario.expect[kind];
    if (rules === undefined) continue;
    rules.forEach((rule, index) => {
      const phase = rule.phase ?? "after";
      const snapshot = result.snapshots[phase];
      if (snapshot === undefined) {
        failures.push({
          kind,
          path: `${phase}.${rule.path}`,
          message: `missing snapshot ${phase} for ${kind} rule ${index}`,
        });
        return;
      }
      const evaluated = evaluateRule(snapshot, rule);
      const passed = kind === "positive" ? evaluated.ok : !evaluated.ok;
      if (!passed) {
        failures.push({
          kind,
          path: `${phase}.${rule.path}`,
          message:
            `${kind} rule ${index} failed at ${phase}.${rule.path} ` +
            `(${evaluated.matcher}): expected ${displayValue(evaluated.expected)}, ` +
            `actual ${displayValue(evaluated.actual)}`,
        });
      }
    });
  }
  if (failures.length > 0) {
    const message = `Scenario ${scenario.id} expectation failed: ${failures
      .map((failure) => failure.message)
      .join("; ")}`;
    throw new JourneyExpectationError(message, failures);
  }
}

async function flushMicrotasks() {
  for (let index = 0; index < MICROTASK_TURNS; index += 1) {
    await Promise.resolve();
  }
}

function builtinActions() {
  const checkpoint = async (ctx, args, actionName) => {
    if (!isPlainObject(args)) {
      throw new JourneyExecutionError(`${actionName} args must be an object`);
    }
    for (const key of Object.keys(args)) {
      if (!CHECKPOINT_KEYS.has(key)) {
        throw new JourneyExecutionError(`${actionName} unknown args field ${key}`);
      }
    }
    const values = ["label", "name", "phase"]
      .filter((key) => Object.hasOwn(args, key))
      .map((key) => args[key]);
    if (new Set(values).size > 1) {
      throw new JourneyExecutionError(
        `${actionName} label/name/phase must agree when multiple are set`,
      );
    }
    const label = values.length > 0 ? values[0] : "during";
    if (typeof label !== "string" || label.length === 0) {
      throw new JourneyExecutionError(`${actionName} label must be a non-empty string`);
    }
    if (label === "before" || label === "after") {
      throw new JourneyExecutionError(`${actionName} label ${label} is reserved`);
    }
    await ctx.capture(label);
    return label;
  };
  return {
    advance: (ctx, args) => {
      if (!isPlainObject(args)) {
        throw new JourneyExecutionError("advance args must be an object");
      }
      for (const key of Object.keys(args)) {
        if (!ADVANCE_KEYS.has(key)) {
          throw new JourneyExecutionError(`advance unknown args field ${key}`);
        }
      }
      if (!Number.isInteger(args.ms) || args.ms < 0) {
        throw new JourneyExecutionError("advance.ms must be an integer >= 0");
      }
      return ctx.clock.advance(args.ms);
    },
    checkpoint: (ctx, args) => checkpoint(ctx, args, "checkpoint"),
    snapshot: (ctx, args) => checkpoint(ctx, args, "snapshot"),
  };
}

export async function runScenario(scenario, options = {}) {
  validateScenario(scenario);
  if (!isPlainObject(options) || typeof options.build !== "function") {
    throw new JourneyValidationError("runScenario requires a build function");
  }
  if (options.flush !== undefined && typeof options.flush !== "function") {
    throw new JourneyValidationError("runScenario flush must be a function");
  }
  const flush =
    options.flush === undefined ? flushMicrotasks : () => options.flush();
  const clock = new FakeClock(0);
  let env;
  try {
    env = await options.build({ scenario, clock });
  } catch (error) {
    throw new JourneyExecutionError(
      `Scenario ${scenario.id}: build failed: ${error.message}`,
      { cause: error },
    );
  }
  if (!isPlainObject(env)) {
    throw new JourneyExecutionError(`Scenario ${scenario.id}: build must return an object`);
  }
  if (typeof env.snapshot !== "function") {
    throw new JourneyExecutionError(`Scenario ${scenario.id}: build must provide snapshot()`);
  }
  const builtins = builtinActions();
  const adapterActions = env.actions ?? {};
  if (!isPlainObject(adapterActions)) {
    throw new JourneyExecutionError(`Scenario ${scenario.id}: actions must be an object`);
  }
  for (const name of Object.keys(adapterActions)) {
    if (Object.hasOwn(builtins, name)) {
      throw new JourneyValidationError(
        `Scenario ${scenario.id}: action ${name} is reserved by the harness`,
      );
    }
    if (typeof adapterActions[name] !== "function") {
      throw new JourneyExecutionError(
        `Scenario ${scenario.id}: action ${name} must be a function`,
      );
    }
  }
  const actions = { ...builtins, ...adapterActions };
  const snapshots = {};
  const stepResults = [];

  async function capture(name) {
    if (typeof name !== "string" || name.length === 0) {
      throw new JourneyExecutionError(`Scenario ${scenario.id}: checkpoint name is required`);
    }
    if (Object.hasOwn(snapshots, name)) {
      throw new JourneyExecutionError(
        `Scenario ${scenario.id}: duplicate checkpoint ${name}`,
      );
    }
    await flush();
    let raw;
    try {
      raw = await env.snapshot({ scenario, clock, snapshots });
    } catch (error) {
      throw new JourneyExecutionError(
        `Scenario ${scenario.id}: snapshot ${name} failed: ${error.message}`,
        { cause: error },
      );
    }
    const cloned = cloneJson(raw, `snapshot.${name}`, JourneyExecutionError);
    if (!isPlainObject(cloned)) {
      throw new JourneyExecutionError(
        `Scenario ${scenario.id}: snapshot ${name} must be a JSON object`,
      );
    }
    snapshots[name] = cloned;
    return cloned;
  }

  let failure = null;
  try {
    await capture("before");
    for (let index = 0; index < scenario.steps.length; index += 1) {
      const step = scenario.steps[index];
      const now = clock.now();
      if (step.at < now) {
        throw new JourneyExecutionError(
          `Scenario ${scenario.id}: step ${index} (${step.action}) at ${step.at} is in the past (clock now ${now})`,
        );
      }
      if (step.at > now) {
        clock.advance(step.at - now);
        await flush();
      }
      if (!Object.hasOwn(actions, step.action)) {
        throw new JourneyExecutionError(
          `Scenario ${scenario.id}: unknown action "${step.action}" at step ${index}`,
        );
      }
      const ctx = {
        scenario,
        clock,
        env,
        snapshots,
        capture,
        step,
        index,
        steps: stepResults,
      };
      let value;
      try {
        value = await actions[step.action](ctx, step.args ?? {});
      } catch (error) {
        throw new JourneyExecutionError(
          `Scenario ${scenario.id}: action "${step.action}" failed at step ${index}: ${error.message}`,
          { cause: error },
        );
      }
      await flush();
      const resultValue =
        value === undefined
          ? null
          : cloneJson(value, `steps[${index}].result`, JourneyExecutionError);
      stepResults.push({
        index,
        action: step.action,
        at: step.at,
        now: clock.now(),
        result: resultValue,
      });
    }
    await capture("after");
  } catch (error) {
    failure = error;
  } finally {
    if (typeof env.dispose === "function") {
      try {
        await env.dispose();
      } catch (error) {
        if (failure === null) {
          failure = new JourneyExecutionError(
            `Scenario ${scenario.id}: dispose failed: ${error.message}`,
            { cause: error },
          );
        }
      }
    }
  }
  if (failure !== null) throw failure;

  const result = cloneJson(
    {
      id: scenario.id,
      side: scenario.side,
      domain: scenario.domain,
      snapshots,
      steps: stepResults,
    },
    "result",
    JourneyExecutionError,
  );
  checkScenarioExpectations(scenario, result);
  return result;
}

function firstDifference(left, right, location = "$") {
  if (Object.is(left, right)) return null;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return {
        path: location,
        detail: `${displayValue(left)} != ${displayValue(right)}`,
      };
    }
    if (left.length !== right.length) {
      return {
        path: location,
        detail: `array length ${left.length} != ${right.length}`,
      };
    }
    for (let index = 0; index < left.length; index += 1) {
      const diff = firstDifference(left[index], right[index], `${location}[${index}]`);
      if (diff !== null) return diff;
    }
    return null;
  }
  if (isPlainObject(left) || isPlainObject(right)) {
    if (!isPlainObject(left) || !isPlainObject(right)) {
      return {
        path: location,
        detail: `${displayValue(left)} != ${displayValue(right)}`,
      };
    }
    const keys = Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort();
    for (const key of keys) {
      const hasLeft = Object.hasOwn(left, key);
      const hasRight = Object.hasOwn(right, key);
      if (hasLeft !== hasRight) {
        return {
          path: `${location}.${key}`,
          detail: hasLeft ? "missing on right" : "missing on left",
        };
      }
      const diff = firstDifference(left[key], right[key], `${location}.${key}`);
      if (diff !== null) return diff;
    }
    return null;
  }
  return {
    path: location,
    detail: `${displayValue(left)} != ${displayValue(right)}`,
  };
}

export async function runScenarioRepeated(scenario, options = {}) {
  validateScenario(scenario);
  const runs = options.runs === undefined ? 2 : options.runs;
  if (!Number.isInteger(runs) || runs < 2) {
    throw new JourneyValidationError("runScenarioRepeated runs must be an integer >= 2");
  }
  const results = [];
  for (let index = 0; index < runs; index += 1) {
    results.push(await runScenario(scenario, options));
  }
  const baseline = results[0];
  for (let index = 1; index < results.length; index += 1) {
    const diff = firstDifference(baseline, results[index]);
    if (diff !== null) {
      throw new JourneyDeterminismError(
        `Scenario ${scenario.id}: run ${index + 1} diverged from run 1 at ${diff.path} (${diff.detail})`,
      );
    }
  }
  return {
    runs,
    result: baseline,
    results,
    snapshots: baseline.snapshots,
  };
}

export function createClientSnapshot({
  runtime,
  transport,
  observer,
  clock,
  server,
} = {}) {
  if (
    runtime === null ||
    typeof runtime !== "object" ||
    typeof runtime.getState !== "function" ||
    typeof runtime.activeChannels !== "function"
  ) {
    throw new TypeError("createClientSnapshot requires a runtime");
  }
  if (
    observer === null ||
    observer === undefined ||
    typeof observer !== "object" ||
    !Array.isArray(observer.entries)
  ) {
    throw new TypeError("createClientSnapshot requires an observer with an entries array");
  }
  if (
    transport === null ||
    transport === undefined ||
    typeof transport !== "object" ||
    typeof transport.send !== "function"
  ) {
    throw new TypeError("createClientSnapshot requires a transport with send()");
  }
  if (
    clock === null ||
    clock === undefined ||
    typeof clock !== "object" ||
    typeof clock.now !== "function" ||
    typeof clock.pending !== "function"
  ) {
    throw new TypeError("createClientSnapshot requires a clock with now() and pending()");
  }
  const hasServer = server !== undefined && server !== null;
  if (
    hasServer &&
    (typeof server.pending !== "function" ||
      typeof server.stats !== "function" ||
      !Array.isArray(server.requests))
  ) {
    throw new TypeError(
      "createClientSnapshot server must expose requests[], pending() and stats()",
    );
  }
  const hasCalls = Array.isArray(transport.calls);
  if (!hasCalls && !hasServer) {
    throw new TypeError("createClientSnapshot requires transport.calls or a server");
  }
  if (!hasServer && (!hasCalls || typeof transport.pending !== "function")) {
    throw new TypeError(
      "createClientSnapshot transport must expose calls[] and pending()",
    );
  }
  let effects = [];
  if (hasCalls && (transport.calls.length > 0 || !hasServer)) {
    effects = transport.calls.map((call, index) => ({
      index,
      op: call.effect?.op,
      channel: call.effect?.channel,
      key: call.effect?.key,
      epochId: call.effect?.epochId,
      args: call.effect?.args,
      aborted: call.context?.signal?.aborted === true,
      settled: call.deferred?.settled === true,
    }));
  } else {
    effects = server.requests.map((request, index) => ({
      index,
      op: request.event?.type,
      channel: request.channel,
      key: request.key,
      epochId: request.epochId,
      args: request.event?.payload ?? {},
      aborted: null,
      settled: null,
    }));
  }
  let workers;
  if (hasServer) {
    workers = {
      pending: server.pending().map((flight) => ({
        id: flight.id,
        channel: flight.channel,
        key: flight.key,
        type: flight.type,
        epochId: flight.epochId,
        subscribers: flight.subscribers,
        epochs: flight.epochs,
      })),
      stats: server.stats(),
    };
  } else {
    const activeCalls = transport.calls.filter(
      (call) =>
        call.deferred?.settled !== true &&
        call.context?.signal?.aborted !== true,
    );
    workers = { pending: activeCalls.length };
  }
  const snapshot = {
    state: runtime.getState(),
    effects,
    observer: observer.entries,
    tokens: runtime.activeChannels(),
    workers,
    clock: {
      now: clock.now(),
      pending: clock.pending(),
    },
  };
  return snapshot;
}

function validateCatalogTransition(transition, location) {
  if (!isPlainObject(transition)) {
    throw new JourneyValidationError(`${location} must be an object`);
  }
  validateObjectKeys(
    transition,
    TRANSITION_KEYS,
    location,
    JourneyValidationError,
  );
  for (const field of ["chart", "from", "event", "target"]) {
    if (typeof transition[field] !== "string" || transition[field].length === 0) {
      throw new JourneyValidationError(
        `${location}.${field} must be a non-empty string`,
      );
    }
  }
}

function validateNonEmptyStringList(value, location, { unique = false } = {}) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new JourneyValidationError(`${location} must be a non-empty array`);
  }
  const seen = new Set();
  value.forEach((item, index) => {
    if (typeof item !== "string" || item.length === 0) {
      throw new JourneyValidationError(
        `${location}[${index}] must be a non-empty string`,
      );
    }
    if (unique && seen.has(item)) {
      throw new JourneyValidationError(
        `${location} duplicates ${item}`,
      );
    }
    seen.add(item);
  });
}

export function validateCatalog(catalog) {
  if (!isPlainObject(catalog)) {
    throw new JourneyValidationError("Catalog must be an object");
  }
  validateObjectKeys(catalog, CATALOG_KEYS, "catalog", JourneyValidationError);
  if (typeof catalog.version !== "number" || catalog.version !== 1) {
    throw new JourneyValidationError("catalog.version must be 1");
  }
  if (!Array.isArray(catalog.journeys) || catalog.journeys.length === 0) {
    throw new JourneyValidationError("catalog.journeys must be a non-empty array");
  }
  if (
    !Array.isArray(catalog.required_transitions) ||
    catalog.required_transitions.length === 0
  ) {
    throw new JourneyValidationError(
      "catalog.required_transitions must be a non-empty array",
    );
  }
  const seenRequired = new Set();
  catalog.required_transitions.forEach((transition, index) => {
    const location = `catalog.required_transitions[${index}]`;
    validateCatalogTransition(transition, location);
    const id = `${transition.chart}:${transition.from}:${transition.event}:${transition.target}`;
    if (seenRequired.has(id)) {
      throw new JourneyValidationError(`${location} duplicates ${id}`);
    }
    seenRequired.add(id);
  });

  const seenJourneys = new Set();
  catalog.journeys.forEach((journey, index) => {
    const location = `catalog.journeys[${index}]`;
    if (!isPlainObject(journey)) {
      throw new JourneyValidationError(`${location} must be an object`);
    }
    validateObjectKeys(journey, JOURNEY_KEYS, location, JourneyValidationError);
    if (typeof journey.id !== "string" || !/^J([1-9]|1[01])$/.test(journey.id)) {
      throw new JourneyValidationError(`${location}.id must be J1..J11`);
    }
    if (seenJourneys.has(journey.id)) {
      throw new JourneyValidationError(`${location}.id duplicates ${journey.id}`);
    }
    seenJourneys.add(journey.id);
    if (typeof journey.title !== "string" || journey.title.length === 0) {
      throw new JourneyValidationError(
        `${location}.title must be a non-empty string`,
      );
    }
    validateNonEmptyStringList(journey.sides, `${location}.sides`, { unique: true });
    for (const [sideIndex, side] of journey.sides.entries()) {
      if (!SIDES.has(side)) {
        throw new JourneyValidationError(
          `${location}.sides[${sideIndex}] must be one of client|server|loopback`,
        );
      }
    }
    validateNonEmptyStringList(
      journey.scenarios,
      `${location}.scenarios`,
      { unique: true },
    );
    if (!Array.isArray(journey.transitions)) {
      throw new JourneyValidationError(
        `${location}.transitions must be an array`,
      );
    }
    const seenTransitions = new Set();
    journey.transitions.forEach((transition, transitionIndex) => {
      const transitionLocation = `${location}.transitions[${transitionIndex}]`;
      validateCatalogTransition(transition, transitionLocation);
      const id = `${transition.chart}:${transition.from}:${transition.event}:${transition.target}`;
      if (seenTransitions.has(id)) {
        throw new JourneyValidationError(
          `${transitionLocation} duplicates ${id}`,
        );
      }
      seenTransitions.add(id);
    });
    if (journey.test_charts !== undefined) {
      validateNonEmptyStringList(
        journey.test_charts,
        `${location}.test_charts`,
        { unique: true },
      );
    }
  });
  return catalog;
}

export function loadCatalog(directory) {
  if (typeof directory !== "string" || directory.length === 0) {
    throw new JourneyValidationError("loadCatalog requires a directory path");
  }
  const filePath = path.join(directory, "catalog.json");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new JourneyValidationError(
      `Catalog file catalog.json is not valid JSON: ${error.message}`,
    );
  }
  try {
    validateCatalog(parsed);
  } catch (error) {
    throw new JourneyValidationError(`Catalog file catalog.json: ${error.message}`);
  }
  return parsed;
}

export function loadScenarios(directory, options = {}) {
  if (typeof directory !== "string" || directory.length === 0) {
    throw new JourneyValidationError("loadScenarios requires a directory path");
  }
  const prefix = options.prefix;
  if (prefix !== undefined && (typeof prefix !== "string" || prefix.length === 0)) {
    throw new JourneyValidationError("loadScenarios prefix must be a non-empty string");
  }
  let names;
  try {
    names = readdirSync(directory);
  } catch (error) {
    throw new JourneyValidationError(
      `loadScenarios cannot read directory ${directory}: ${error.message}`,
    );
  }
  const files = names
    .filter(
      (name) =>
        name.endsWith(".json") &&
        name !== "catalog.json" &&
        (prefix === undefined || name.startsWith(prefix)),
    )
    .sort();
  const scenarios = [];
  const seenIds = new Set();
  for (const name of files) {
    const filePath = path.join(directory, name);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch (error) {
      throw new JourneyValidationError(`Scenario file ${name} is not valid JSON: ${error.message}`);
    }
    try {
      validateScenario(parsed);
    } catch (error) {
      throw new JourneyValidationError(`Scenario file ${name}: ${error.message}`);
    }
    if (seenIds.has(parsed.id)) {
      throw new JourneyValidationError(
        `Scenario file ${name}: duplicate scenario id ${parsed.id}`,
      );
    }
    seenIds.add(parsed.id);
    scenarios.push(parsed);
  }
  return scenarios;
}
