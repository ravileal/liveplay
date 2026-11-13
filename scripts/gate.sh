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
 *   1. `pytest test/ -q`          — the server side (stream, HLS, subtitles, deep link, library)
 *   2. `node --test test/*.mjs`    — the browser modules tested without a DOM (deeplink, waiting,
 *                                    backnav)
 *
 * `pytest` is looked up as a binary first and then as `python3 -m pytest`, because the box has more
 * than one interpreter and only some of them see the package. Logs go to stderr, so stdout carries
 * exactly one line: `GATE: PASS` or `GATE: FAIL <step>`.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
process.chdir(repoRoot);

const has = (command) => spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;

const run = (step, command, args) => {
  process.stderr.write(`gate: running ${step}\n`);
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: ['ignore', 2, 2] });
  if (result.error) {
    process.stderr.write(`gate: could not start ${step}: ${result.error.message}\n`);
    process.stdout.write(`GATE: FAIL ${step}\n`);
    process.exit(1);
  }
  if (result.status !== 0) {
    process.stdout.write(`GATE: FAIL ${step}\n`);
    process.exit(typeof result.status === 'number' ? result.status : 1);
  }
};

// 1. the python side
if (has('pytest')) run('pytest', 'pytest', ['test/', '-q']);
else run('pytest', 'python3', ['-m', 'pytest', 'test/', '-q']);

// 2. the DOM-free browser modules
const mjs = fs
  .readdirSync(path.join(repoRoot, 'test'))
  .filter((name) => name.endsWith('.mjs'))
  .map((name) => path.join('test', name));
if (mjs.length === 0) process.stderr.write('gate: skipping node --test (no test/*.mjs)\n');
else run('node --test', 'node', ['--test', ...mjs]);

process.stdout.write('GATE: PASS\n');
