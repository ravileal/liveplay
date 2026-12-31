import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { JourneyValidationError } from "../../test-harness/js/journey-harness.js";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MODULE_ROOT = path.resolve(TESTS_DIR, "../..");
const SCENARIOS_DIR = path.join(MODULE_ROOT, "test-harness", "scenarios");
const CATALOG_FILE = path.join(SCENARIOS_DIR, "catalog.json");
const COVERAGE_SCRIPT = path.join(MODULE_ROOT, "scripts", "check-coverage.mjs");

const REDUCER_LINE =
  "coverage: states=21 transitions=95 forbidden=133 covered=228 missing=0";
const JOURNEY_LINE =
  "journeys: scenarios=33 transitions_required=35 transitions_covered=35 missing=0";

function runCoverage(extraArgs = []) {
  return spawnSync(process.execPath, [COVERAGE_SCRIPT, ...extraArgs], {
    cwd: MODULE_ROOT,
    encoding: "utf8",
  });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function withScenariosCopy(mutate) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "state-engine-journeys-"));
  try {
    const scenariosDir = path.join(tempRoot, "scenarios");
    cpSync(SCENARIOS_DIR, scenariosDir, { recursive: true });
    const catalogFile = path.join(scenariosDir, "catalog.json");
    const catalog = JSON.parse(readFileSync(catalogFile, "utf8"));
    mutate({ catalog, catalogFile, scenariosDir });
    writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`);
    return runCoverage(["--scenarios-dir", scenariosDir]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("check-coverage prints reducer and journey counters with missing=0 deterministically", () => {
  const first = runCoverage();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(first.stderr, "");
  assert.equal(first.stdout.trim(), `${REDUCER_LINE}\n${JOURNEY_LINE}`);

  const second = runCoverage();
  assert.equal(second.status, 0);
  assert.equal(second.stdout, first.stdout);
  assert.equal(second.stderr, "");
});

test("catalog validator accepts the committed catalog and rejects malformed catalogs", async () => {
  const { loadCatalog, validateCatalog } = await import(
    "../../test-harness/js/journey-harness.js"
  );
  const catalog = loadCatalog(SCENARIOS_DIR);
  assert.equal(validateCatalog(catalog), catalog);
  assert.equal(catalog.version, 1);
  assert.deepEqual(
    catalog.journeys.map((journey) => journey.id),
    ["J1", "J2", "J3", "J4", "J5", "J6", "J7", "J8", "J9", "J10", "J11"],
  );
  assert.ok(catalog.required_transitions.length > 0);
  const chartIds = new Set(
    ["client-player.json", "server-delivery.json"].map(
      (name) =>
        JSON.parse(
          readFileSync(
            path.join(MODULE_ROOT, "contract", "charts", name),
            "utf8",
          ),
        ).id,
    ),
  );
  for (const transition of catalog.required_transitions) {
    assert.ok(chartIds.has(transition.chart), `production chart ${transition.chart}`);
  }
  const j11 = catalog.journeys.find((journey) => journey.id === "J11");
  assert.deepEqual(j11.test_charts, ["clientPrefetch", "serverPrefetch"]);
  assert.deepEqual(j11.transitions, []);

  const cases = [
    ["version", (broken) => { broken.version = 2; }],
    ["unknown journey field", (broken) => { broken.journeys[0].extra = true; }],
    ["unknown journey id", (broken) => { broken.journeys[0].id = "J12"; }],
    ["duplicate journey id", (broken) => { broken.journeys[1].id = "J1"; }],
    ["missing sides", (broken) => { delete broken.journeys[0].sides; }],
    ["unknown side", (broken) => { broken.journeys[0].sides = ["client", "desktop"]; }],
    ["empty scenarios", (broken) => { broken.journeys[0].scenarios = []; }],
    ["duplicate scenario", (broken) => {
      broken.journeys[0].scenarios.push(broken.journeys[0].scenarios[0]);
    }],
    ["transition missing target", (broken) => {
      delete broken.journeys[0].transitions[0].target;
    }],
    ["transition unknown field", (broken) => {
      broken.journeys[0].transitions[0].guard = "x";
    }],
    ["empty required transitions", (broken) => { broken.required_transitions = []; }],
    ["duplicate required transition", (broken) => {
      broken.required_transitions.push(clone(broken.required_transitions[0]));
    }],
    ["invalid test_charts", (broken) => { broken.journeys[10].test_charts = "clientPrefetch"; }],
  ];
  for (const [label, mutate] of cases) {
    const broken = clone(catalog);
    mutate(broken);
    assert.throws(
      () => validateCatalog(broken),
      JourneyValidationError,
      `${label} must be rejected`,
    );
  }
});

test("removing a required transition claim yields missing=1 with the transition ID", () => {
  const transitionId =
    "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting";
  const result = withScenariosCopy(({ catalog }) => {
    const journey = catalog.journeys.find((entry) => entry.id === "J3");
    const before = journey.transitions.length;
    journey.transitions = journey.transitions.filter(
      (transition) =>
        `${transition.chart}:${transition.from}:${transition.event}:${transition.target}` !==
        transitionId,
    );
    assert.equal(journey.transitions.length, before - 1);
  });
  assert.notEqual(result.status, 0);
  assert.equal(
    result.stdout.trim(),
    `${REDUCER_LINE}\njourneys: scenarios=33 transitions_required=35 transitions_covered=34 missing=1`,
  );
  assert.match(
    result.stderr,
    new RegExp(`coverage: FAIL MISSING_TRANSITION ${escapeRegExp(transitionId)}`),
  );
});

test("removing a scenario mapping or scenario file yields missing>0 naming the scenario", () => {
  const scenarioId = "client-j1-cold-start";

  const unmapped = withScenariosCopy(({ catalog }) => {
    const journey = catalog.journeys.find((entry) => entry.id === "J1");
    journey.scenarios = journey.scenarios.filter((id) => id !== scenarioId);
  });
  assert.notEqual(unmapped.status, 0);
  const unmappedLines = unmapped.stdout.trim().split("\n");
  assert.equal(unmappedLines.length, 2);
  assert.equal(unmappedLines[0], REDUCER_LINE);
  assert.match(unmappedLines[1], /^journeys: scenarios=32 transitions_required=35 transitions_covered=34 missing=[1-9][0-9]*$/);
  assert.match(unmapped.stderr, new RegExp(escapeRegExp(scenarioId)));
  assert.match(unmapped.stderr, /coverage: FAIL MISSING_JOURNEY_SIDE J1:client/);

  const removedFile = withScenariosCopy(({ scenariosDir }) => {
    rmSync(path.join(scenariosDir, `${scenarioId}.json`));
  });
  assert.notEqual(removedFile.status, 0);
  assert.match(
    removedFile.stderr,
    new RegExp(`coverage: FAIL MISSING_SCENARIO ${escapeRegExp(scenarioId)}`),
  );
  assert.match(removedFile.stdout, /missing=[1-9][0-9]*\n$/);
});

test("removing a journey yields missing>0 with the journey ID", () => {
  const result = withScenariosCopy(({ catalog }) => {
    catalog.journeys = catalog.journeys.filter((entry) => entry.id !== "J11");
  });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /coverage: FAIL MISSING_JOURNEY J11/,
  );
  assert.match(
    result.stdout,
    /journeys: scenarios=31 transitions_required=35 transitions_covered=35 missing=[1-9][0-9]*/,
  );
});

test("an invalid transition reference and malformed catalog fail with stable codes", () => {
  const unknown = withScenariosCopy(({ catalog }) => {
    const journey = catalog.journeys.find((entry) => entry.id === "J3");
    const transition = journey.transitions.find(
      (entry) =>
        entry.event === "SEGMENT_PENDING" &&
        entry.from === "seeking" &&
        entry.target === "seeking.waiting",
    );
    assert.ok(transition);
    transition.target = "ghost";
  });
  assert.notEqual(unknown.status, 0);
  assert.match(
    unknown.stderr,
    /coverage: FAIL UNKNOWN_TRANSITION clientPlayer:seeking:SEGMENT_PENDING:ghost/,
  );
  assert.match(unknown.stdout, /transitions_covered=34 missing=1\n$/);

  const malformed = withScenariosCopy(({ catalog }) => {
    catalog.version = 2;
  });
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /coverage: FAIL INVALID_CATALOG/);
});

test("critical transition set is independent and validated against the charts", async () => {
  const { loadDefinition } = await import("../src/definition.js");
  const { deriveCriticalTransitionIds, isCriticalTransition } = await import(
    "../../scripts/check-coverage.mjs"
  );
  const definition = loadDefinition(
    path.join(MODULE_ROOT, "contract"),
  );
  const catalog = JSON.parse(readFileSync(CATALOG_FILE, "utf8"));
  const derived = [...deriveCriticalTransitionIds(definition)].sort();
  const required = catalog.required_transitions.map(
    (transition) =>
      `${transition.chart}:${transition.from}:${transition.event}:${transition.target}`,
  ).sort();
  assert.deepEqual(required, derived);
  assert.ok(derived.includes("clientPlayer:idle:LOAD:loading"));
  assert.ok(derived.includes("clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting"));
  assert.ok(derived.includes("serverDelivery:producing:THROTTLE_PAUSE:producing.throttled"));
  const pause = {
    chart: "clientPlayer",
    from: "ready.playing",
    event: "PAUSE",
    target: "ready.paused",
  };
  assert.equal(isCriticalTransition(pause), false);

  const missingCritical = withScenariosCopy(({ catalog: fixture }) => {
    fixture.required_transitions = fixture.required_transitions.filter(
      (transition) =>
        `${transition.chart}:${transition.from}:${transition.event}:${transition.target}` !==
        "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting",
    );
  });
  assert.notEqual(missingCritical.status, 0);
  assert.match(
    missingCritical.stderr,
    /coverage: FAIL MISSING_CRITICAL_TRANSITION clientPlayer:seeking:SEGMENT_PENDING:seeking\.waiting/,
  );
  assert.match(missingCritical.stdout, /missing=[1-9][0-9]*\n$/);

  const nonCritical = withScenariosCopy(({ catalog: fixture }) => {
    fixture.required_transitions.push(pause);
  });
  assert.notEqual(nonCritical.status, 0);
  assert.match(
    nonCritical.stderr,
    /coverage: FAIL NON_CRITICAL_TRANSITION clientPlayer:ready\.playing:PAUSE:ready\.paused/,
  );
});

test("removing a scenario step or state assertion fails naming the transition and journey", () => {
  const transitionId =
    "clientPlayer:seeking:SEGMENT_PENDING:seeking.waiting";

  const removedStep = withScenariosCopy(({ scenariosDir }) => {
    const scenarioFile = path.join(
      scenariosDir,
      "client-j3-seek-beyond-frontier.json",
    );
    const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
    const before = scenario.steps.length;
    scenario.steps = scenario.steps.filter(
      (step) => step.args?.event?.type !== "SEGMENT_PENDING",
    );
    assert.equal(scenario.steps.length, before - 1);
    writeFileSync(scenarioFile, `${JSON.stringify(scenario, null, 2)}\n`);
  });
  assert.notEqual(removedStep.status, 0);
  assert.match(
    removedStep.stderr,
    new RegExp(
      `coverage: FAIL UNVERIFIED_TRANSITION J3:${escapeRegExp(transitionId)}`,
    ),
  );
  assert.match(
    removedStep.stderr,
    new RegExp(`coverage: FAIL MISSING_TRANSITION ${escapeRegExp(transitionId)}`),
  );
  assert.match(removedStep.stdout, /transitions_covered=34 missing=1\n$/);

  const removedAssertion = withScenariosCopy(({ scenariosDir }) => {
    const scenarioFile = path.join(
      scenariosDir,
      "client-j3-seek-beyond-frontier.json",
    );
    const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
    delete scenario.expect.during.state;
    scenario.expect.positive = scenario.expect.positive.filter(
      (rule) => !rule.path?.startsWith("state."),
    );
    writeFileSync(scenarioFile, `${JSON.stringify(scenario, null, 2)}\n`);
  });
  assert.notEqual(removedAssertion.status, 0);
  assert.match(
    removedAssertion.stderr,
    new RegExp(
      `coverage: FAIL UNVERIFIED_TRANSITION J3:${escapeRegExp(transitionId)}`,
    ),
  );
  assert.match(
    removedAssertion.stderr,
    new RegExp(`coverage: FAIL MISSING_TRANSITION ${escapeRegExp(transitionId)}`),
  );
  assert.match(removedAssertion.stdout, /transitions_covered=34 missing=1\n$/);
});
