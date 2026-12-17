#!/usr/bin/env node
/**
 * Writes the release version everywhere it is claimed, in one step.
 *
 *   node scripts/bump.mjs 0.6.11
 *
 * `VERSION` is what the tag and the image are cut from; `packages/player-ui/package.json` is what
 * `npm pack` stamps into the tarball that consumers vendor. Bumping one without the other publishes
 * a package whose identity is a lie, and the gate now refuses to pass on that mismatch.
 *
 * Does not commit and does not tag: those stay deliberate.
 */
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const version = (process.argv[2] || '').trim().replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-beta\.\d+)?$/.test(version)) {
  console.error('bump: expected a semver version (X.Y.Z or X.Y.Z-beta.N), e.g. `node scripts/bump.mjs 0.6.11`');
  process.exit(1);
}

fs.writeFileSync(path.join(repoRoot, 'VERSION'), `${version}\n`);
const uiPkgPath = path.join(repoRoot, 'packages/player-ui/package.json');
const uiPkg = JSON.parse(fs.readFileSync(uiPkgPath, 'utf8'));
if (uiPkg.version !== version) {
  uiPkg.version = version;
  fs.writeFileSync(uiPkgPath, `${JSON.stringify(uiPkg, null, 2)}\n`);
}

console.log(`bump: VERSION and ${path.relative(repoRoot, uiPkgPath)} now say ${version}`);
