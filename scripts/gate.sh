#!/bin/sh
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
 *   1. `pytest test/ -q`          — the server side (stream, HLS, subtitles, deep link, library)
 *   2. `node --test test/*.mjs`    — the browser modules tested without a DOM (deeplink, waiting,
 *                                    backnav, player-ui)
 *
 * `pytest` is looked up as a binary first and then as `python3 -m pytest`, because the box has more
 * than one interpreter and only some of them see the package. Logs go to stderr, so stdout carries
 * exactly one line: `GATE: PASS <n> tests (pytest <a>, node <b>)` or `GATE: FAIL <step>`.
 *
 * The counts are read from the reporters themselves, never assumed: a suite that quietly stops
 * collecting tests (a broken import, a renamed file) shows up as a smaller number instead of a
 * green line.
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

// 0. the player package: dist/ is what the page loads, so it is built before
// anything asserts on it.
run('player-ui build', 'node', ['packages/player-ui/build.mjs']);

// 1. the python side
const pytestOutput = has('pytest')
  ? run('pytest', 'pytest', ['test/', '-q'])
  : run('pytest', 'python3', ['-m', 'pytest', 'test/', '-q']);
const pytestTests = pytestCount(pytestOutput);

// 2. the DOM-free browser modules
const mjs = fs
  .readdirSync(path.join(repoRoot, 'test'))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => path.join('test', name));
let nodeTests = 0;
if (mjs.length === 0) process.stderr.write('gate: skipping node --test (no test/*.mjs)\n');
else nodeTests = nodeCount(run('node --test', 'node', ['--test', ...mjs]));

process.stdout.write(
  `GATE: PASS ${pytestTests + nodeTests} tests (pytest ${pytestTests}, node ${nodeTests})\n`
);
