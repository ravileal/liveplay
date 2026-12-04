/* test/pl-waiting-layout.mjs — tripwire for the "aguardando dados" pill under
 * the download ring, without a DOM.
 *
 *   node --test test/pl-waiting-layout.mjs
 *
 * What this file can prove: the two rules that carry the geometry are still in
 * the sheets, still point at the same ring size, and still leave at least 4 px
 * of air. What it CANNOT prove is where the boxes land — that is a browser
 * measurement, and it lives in test/browser/waiting_layout.js (ring/pill rects,
 * z-index, elementFromPoint at 1920x1080, 1280x720 and 390x844).
 *
 * The bug: the ring and the pill are both centred on the picture, and the pill
 * (z-index 5) painted over the ring (z-index 2) instead of sitting below it.
 * The fix moves the pill's top edge to the ring's bottom edge + a gap whenever
 * the root carries `.is-waiting` (the state in which engine.js always has the
 * ring up), and leaves it centred when there is no ring.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, '..', 'packages/player-ui/src/styles', p), 'utf8');
const player = read('player.css');
const extras = read('extras.css');

/* Every rule body whose selector is exactly `selector`, in file order. Rules
   nested one level inside an @media are reached the same way. */
function blocks(source, selector) {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    if (m[1].replace(/\s+/g, ' ').trim() === selector) out.push(m[2].replace(/\s+/g, ' ').trim());
  }
  return out;
}

const one = (css, selector) => {
  const found = blocks(css, selector);
  assert.equal(found.length, 1, `expected exactly one rule for ${selector}, got ${found.length}`);
  return found[0];
};

const px = (body, prop) => {
  const m = body.match(new RegExp(prop + '\\s*:\\s*(-?[\\d.]+)px'));
  assert.ok(m, `${prop} is not a px value in: ${body}`);
  return Number(m[1]);
};

test('the pill stays centred when there is no ring', () => {
  const base = one(player, '.lp-root .pl-waiting');
  assert.match(base, /top: 50%/, base);
  assert.match(base, /transform: translate\(-50%, -50%\)/, base);
});

test('with the ring up the pill hangs below it, at the ring size + a gap', () => {
  const rule = one(player, '.lp-root .pl.is-waiting .pl-waiting');
  assert.match(rule,
    /top: calc\(50% \+ var\(--pl-ring-size\) \* 0\.5 \+ var\(--pl-ring-gap\)\)/, rule);
  // No vertical centring left: the top edge is the anchor.
  assert.match(rule, /transform: translate\(-50%, 0\)/, rule);
});

/* The root carries one base rule (size + gap) and one per breakpoint (size). */
const rootRule = () => {
  const body = blocks(extras, '.lp-root .pl').map((b) => b.replace(/\s+/g, ' ').trim())
    .find((b) => /--pl-ring-gap/.test(b));
  assert.ok(body, '--pl-ring-gap is not declared on the root');
  return body;
};

test('the gap keeps at least 4 px of air between the ring and the pill', () => {
  const gap = px(rootRule(), '--pl-ring-gap');
  assert.ok(gap >= 4, `--pl-ring-gap is ${gap}px, the pill would touch the ring`);
});

test('the ring really is the size the pill offsets by, at both breakpoints', () => {
  const sizes = blocks(extras, '.lp-root .pl')
    .map((b) => (b.match(/--pl-ring-size:\s*([\d.]+)px/) || [])[1])
    .filter(Boolean)
    .map(Number);
  assert.deepEqual(sizes.sort((a, b) => b - a), [150, 108],
    'expected the 150px default and the 108px small-screen override');

  const ringRule = one(extras, '.lp-root .seek-ring');
  assert.match(ringRule, /width: var\(--pl-ring-size\)/, ringRule);
  assert.match(ringRule, /height: var\(--pl-ring-size\)/, ringRule);

  const gap = px(rootRule(), '--pl-ring-gap');
  // The offset the rule above produces, per breakpoint, minus the half ring:
  // it has to be the gap itself, never a shorter drop.
  for (const size of sizes) {
    const drop = size * 0.5 + gap;
    assert.ok(drop - size * 0.5 >= 4, `ring ${size}px: drop ${drop}px leaves no air`);
  }
});
