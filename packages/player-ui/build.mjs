/*
 * Build: src/ (ESM + CSS) -> dist/player-ui.js (ESM) + dist/player-ui.css.
 *
 * esbuild is a devDependency of this package, but the gate must not need the
 * network, so `resolveEsbuild()` accepts three paths in this order:
 *   1. the package's own node_modules (a normal `npm install`);
 *   2. `$ESBUILD_BIN`;
 *   3. an `esbuild` already on PATH (the box where this was developed has one).
 *
 * hls.js is vendored in vendor/hls.min.js and bundled into the output: the
 * player never loads a script from a CDN, and nothing lands on `window`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
const entry = join(here, 'src', 'index.js');
const jsOut = join(dist, 'player-ui.js');
const cssOut = join(dist, 'player-ui.css');

/* The isolated state-engine adapter imports the pure JS core; its definition
   module also carries the Node-only contract loader (node:fs/node:path). The
   player bundle never calls that loader, so the builtins resolve to inert
   browser shims; this keeps the module source untouched and extractable. */
const BROWSER_ALIASES = {
  'node:fs': './src/shims/node-fs.js',
  'node:path': './src/shims/node-path.js',
};

/* The contract JSON is the single source of truth: Node source/tests load it
   from disk (Node 18 compatible, no JSON import attributes), and the browser
   bundle receives the same chart as a build-time define. */
const chartFile = join(here, '..', 'state-engine', 'contract', 'charts', 'client-player.json');
const chartJson = JSON.stringify(JSON.parse(readFileSync(chartFile, 'utf8')));
/* Keep the define as a string literal: the bundle parses it only when the
   adapter is instantiated with the flag on, never at import. */
const chartDefine = JSON.stringify(chartJson);

const ARGS = [
  entry,
  '--bundle',
  '--format=esm',
  '--target=es2019',
  '--loader:.css=css',
  '--legal-comments=none',
  '--log-level=warning',
  ...Object.entries(BROWSER_ALIASES).map(([from, to]) => `--alias:${from}=${to}`),
  `--define:__CLIENT_PLAYER_CHART__=${chartDefine}`,
  `--outfile=${jsOut}`,
];

async function resolveEsbuild() {
  try {
    const mod = await import('esbuild');
    return { kind: 'module', mod: mod.default || mod };
  } catch (e) { /* not installed: try the binary */ }

  const candidates = [process.env.ESBUILD_BIN, 'esbuild'].filter(Boolean);
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return { kind: 'bin', bin };
  }
  return null;
}

const resolved = await resolveEsbuild();
if (!resolved) {
  console.error('build: esbuild not found. Run `npm install` in packages/player-ui,\n' +
    'or set ESBUILD_BIN to an esbuild binary.');
  process.exit(1);
}

mkdirSync(dist, { recursive: true });

if (resolved.kind === 'module') {
  await resolved.mod.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    target: 'es2019',
    outfile: jsOut,
    loader: { '.css': 'css' },
    legalComments: 'none',
    logLevel: 'warning',
    alias: BROWSER_ALIASES,
    define: { __CLIENT_PLAYER_CHART__: chartDefine },
    // Same working dir as the binary path below. Without it esbuild labels every module relative
    // to `process.cwd()` — so the gate (which runs this from the repo root) wrote
    // `packages/player-ui/src/...` into the bundle while the committed dist says `src/...`. The
    // two paths produced different bytes for identical sources, which made every gate run dirty
    // the tree and every release abort on `git merge --squash`.
    absWorkingDir: here,
  });
} else {
  const result = spawnSync(resolved.bin, ARGS, { cwd: here, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
}

const kb = (file) => (statSync(file).size / 1024).toFixed(1) + ' KB';
const bundle = readFileSync(jsOut, 'utf8');
for (const [name, file] of [['player-ui.js', jsOut], ['player-ui.css', cssOut]]) {
  if (!existsSync(file)) {
    console.error(`build: ${name} was not produced`);
    process.exit(1);
  }
}
if (!/export\s*\{/.test(bundle) && !/export default/.test(bundle)) {
  console.error('build: the JS output carries no export — the bundle is wrong');
  process.exit(1);
}
console.log(`build: dist/player-ui.js ${kb(jsOut)} + dist/player-ui.css ${kb(cssOut)}`);
