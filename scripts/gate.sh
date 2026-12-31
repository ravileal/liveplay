#!/bin/sh
":" //; [ -n "${LIVEPLAY_GATE_SCOPED}${LIVEPLAY_GATE_NO_SCOPE}" ] || ! command -v systemd-run >/dev/null 2>&1 || exec env LIVEPLAY_GATE_SCOPED=1 systemd-run --user --scope --quiet --expand-environment=no --property MemoryAccounting=yes --property MemoryMax=2G --property MemorySwapMax=0 -- "$0" "$@"
":" //; exec node "$0" "$@"
/*
 * Quality gate for torrent-play-poc.
 *
 * Same sh/Node polyglot as the tracker's `scripts/gate.sh` (one file, three entry points):
 *
 *   bash scripts/gate.sh   (sh -> exec node -> gate)
 *   node scripts/gate.sh   (node -> gate)
 *   ./scripts/gate.sh      (the shebang above does the same)
 *
 * Steps, in this order, stopping at the first failure:
 *   0. `node packages/player-ui/build.mjs` — the player bundle in packages/player-ui/dist
 *                                    (esbuild is a devDependency; the build also accepts an
 *                                    `esbuild` already on PATH, so the gate needs no network)
 *   1. `bash packages/state-engine/scripts/test-all.sh`
 *                                 — the isolated state-engine module (Python + Node suites)
 *   2. `pytest test/ -q`          — the server side (stream, HLS, subtitles, deep link, library)
 *   3. `node --test test/*.mjs`    — the browser modules tested without a DOM (deeplink, waiting,
 *                                    backnav, player-ui)
 *
 * `pytest` is looked up as a binary first and then as `python3 -m pytest`, because the box has more
 * than one interpreter and only some of them see the package. Logs go to stderr, so stdout carries
 * exactly one line: `GATE: PASS <n> tests (pytest <a>, node <b>, state-engine <c>)` or
 * `GATE: FAIL <step>`.
 *
 * The counts are read from the reporters themselves, never assumed: a suite that quietly stops
 * collecting tests (a broken import, a renamed file) shows up as a smaller number instead of a
 * green line.
 *
 * Memory: two layers, because they fail differently and both are cheap.
 *
 *  - the gate re-executes itself in a transient systemd user scope
 *    (`systemd-run --user --scope`, MemoryMax=2G, no swap) so a runaway test
 *    cannot push the cgroup of the process that launched the gate. This layer
 *    covers everything the JS heap cap cannot see: Buffers, wasm, external
 *    memory. It is a wall, not a diagnosis — the OOM kill reports only `test
 *    failed`, with no cause and no line.
 *  - `node --test` runs with `--max-old-space-size=1024`, which the runner hands
 *    to every test file's child process: a leaking test dies in about three
 *    seconds with `JavaScript heap out of memory` instead of growing until the
 *    kernel steps in.
 *
 * There is deliberately no MemoryHigh. Measured with scripts/leak-probe.mjs: with
 * MemoryHigh=1.5G in front of the 2G wall, a leaking test that allocates outside
 * the JS heap stalls in reclaim — no swap to reclaim into, so it neither dies nor
 * progresses, and it ran for minutes past where the plain wall kills it in under
 * a second. Throttle-before-kill only pays off with swap; here it just turns a
 * fast failure back into the hang this guard exists to prevent.
 *
 * Set LIVEPLAY_GATE_NO_SCOPE=1 to run unscoped (CI, no user bus). The heap cap
 * applies either way.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
process.chdir(repoRoot);

const has = (command) => spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;

// The child's output is captured and echoed on stderr, so stdout stays a single result line.
const run = (step, command, args) => {
  process.stderr.write(`gate: running ${step}\n`);
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  if (output) process.stderr.write(output.endsWith('\n') ? output : `${output}\n`);
  if (result.error) {
    process.stderr.write(`gate: could not start ${step}: ${result.error.message}\n`);
    process.stdout.write(`GATE: FAIL ${step}\n`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.stdout.write(`GATE: FAIL ${step}\n`);
    process.exit(typeof result.status === 'number' ? result.status : 1);
  }
  return output;
};

const count = (text, pattern) => {
  const match = pattern.exec(text);
  return match ? Number(match[1]) : 0;
};

// `pytest -q` ends with `163 passed, 10 subtests passed in 11.86s`.
const pytestCount = (text) => count(text, /(\d+) passed/);
// node --test's spec reporter ends with `ℹ pass 52`; older TAP output says `# pass 52`.
const nodeCount = (text) => count(text, /(?:^|\n)(?:#|ℹ)\s*pass (\d+)/);

// test-all.sh ends with `STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)`. The
// line is the module's contract: missing or inconsistent counts are a failed step,
// never a silent zero.
const stateEngineCount = (text) => {
  const matches = [...text.matchAll(/STATE-ENGINE: PASS (\d+) tests \(pytest (\d+), node (\d+)\)/g)];
  if (matches.length === 0) return null;
  const match = matches[matches.length - 1];
  const total = Number(match[1]);
  const pytest = Number(match[2]);
  const node = Number(match[3]);
  if (total !== pytest + node || total <= 0) return null;
  return { total, pytest, node };
};

// 0. the player package: dist/ is what the page loads, so it is built before
// anything asserts on it.
run('player-ui build', 'node', ['packages/player-ui/build.mjs']);

// 0b. the package version has to track VERSION. `npm pack` names the tarball after
// packages/player-ui/package.json, so a stale field publishes an npm package that claims to be
// 0.6.4 forever — and the consumer that vendors that tarball cannot tell two builds apart.
const rootVersion = fs.readFileSync(path.join(repoRoot, 'VERSION'), 'utf8').trim();
const uiPkgPath = path.join(repoRoot, 'packages/player-ui/package.json');
const uiVersion = JSON.parse(fs.readFileSync(uiPkgPath, 'utf8')).version;
if (uiVersion !== rootVersion) {
  process.stderr.write(
    `GATE: FAIL version\n  packages/player-ui/package.json says ${uiVersion} but VERSION says ${rootVersion}.\n` +
      '  A packed tarball would carry the wrong identity; run `node scripts/bump.mjs ' +
      `${rootVersion}\` before tagging.\n`,
  );
  process.exit(1);
}


// 1. the isolated state-engine module (own pytest + node suites, counts read from its reporter)
const stateEngineOutput = run('state-engine', 'bash', ['packages/state-engine/scripts/test-all.sh']);
const stateEngine = stateEngineCount(stateEngineOutput);
if (!stateEngine) {
  process.stdout.write('GATE: FAIL state-engine\n');
  process.stderr.write(
    'gate: test-all.sh did not report a valid ' +
      '`STATE-ENGINE: PASS <n> tests (pytest <a>, node <b>)` line.\n',
  );
  process.exit(1);
}

// 2. the python side
const pytestOutput = has('pytest')
  ? run('pytest', 'pytest', ['test/', '-q'])
  : run('pytest', 'python3', ['-m', 'pytest', 'test/', '-q']);
const pytestTests = pytestCount(pytestOutput);

// 3. the DOM-free browser modules. The heap cap is what turns a leaking test
// into a fast, named failure instead of an OOM kill from the scope above.
const NODE_HEAP_MB = 1024;
const mjs = fs
  .readdirSync(path.join(repoRoot, 'test'))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => path.join('test', name));
let nodeTests = 0;
if (mjs.length === 0) process.stderr.write('gate: skipping node --test (no test/*.mjs)\n');
else nodeTests = nodeCount(run('node --test', 'node', [`--max-old-space-size=${NODE_HEAP_MB}`, '--test', ...mjs]));

process.stdout.write(
  `GATE: PASS ${pytestTests + nodeTests + stateEngine.total} tests ` +
    `(pytest ${pytestTests}, node ${nodeTests}, state-engine ${stateEngine.total})\n`
);
