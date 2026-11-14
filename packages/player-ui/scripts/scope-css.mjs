/*
 * One-time migration: re-scope the legacy page CSS (web/player.css,
 * web/seek-extras.css) under `.lp-root`, the class of the wrapper the library
 * puts around its own tree.
 *
 * Rules:
 *   - every rule gets the `.lp-root` prefix (nested at-rules are walked);
 *   - `body.*` rules are DROPPED: page-level chrome (scroll lock, "hide the PoC
 *     header", "hide the close button in an iframe") belongs to the host, not
 *     to the library;
 *   - `@keyframes` names are prefixed so they cannot collide with a host sheet,
 *     and the `animation`/`animation-name` references are updated;
 *   - rules for features that were not ported (the sessions peek: `seek-peek`)
 *     are dropped by selector prefix. NOTE: the chapter strip, the skip/next
 *     pills and the settings modal WERE ported in 0.3.1, but their CSS is no
 *     longer produced by this script — it is written by hand in
 *     src/styles/extras.css / src/styles/settings.css (the old selectors were
 *     `.seek-strip`/`.seek-pill`/`.cfg-` on the page, the library's are
 *     `.pl-chapter*`/`.pl-pill`/`.cfg-` inside `.lp-root`). Re-running this
 *     migration on web/seek-extras.css would regenerate the page-named rules
 *     with the whole feature set; it is a one-time tool, not part of the build.
 *
 * Usage: node scripts/scope-css.mjs <in.css> <out.css>
 * The output is committed as the library's CSS source; esbuild only bundles it.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const DROP_SELECTOR = /^\.(seek-strip|seek-peek|seek-pill|pl-pills|cfg-|pl-sr-only\b)/;
const KEEP_SELECTOR = /^\.pl-sr-only/; // accessibility helper, used by the chrome
const KEEP_FULL = ['.seek-ring', '.seek-preview', '.seek-chapter-tick'];

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error('usage: node scripts/scope-css.mjs <in.css> <out.css>');
  process.exit(2);
}

const SCOPE = '.lp-root';

const keyframes = new Set();
for (const m of readFileSync(input, 'utf8').matchAll(/@keyframes\s+([\w-]+)/g)) {
  keyframes.add(m[1]);
}

const renameKeyframe = (name) => (keyframes.has(name) ? `lp-${name}` : name);

function prefixSelector(selector) {
  let sel = selector.trim();
  if (!sel) return '';
  if (sel.startsWith('body')) return '';
  if (sel === ':root' || sel === 'html') sel = SCOPE;
  else if (sel === '*') sel = `${SCOPE} *`;
  else if (sel.startsWith(':root ')) sel = SCOPE + sel.slice(6);
  if (sel === SCOPE || sel.startsWith(`${SCOPE} `) || sel.startsWith(`${SCOPE}.`)) return sel;
  return `${SCOPE} ${sel}`;
}

function walk(css, insideAt) {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const rest = css.slice(i);
    const comment = /^\s*\/\*[\s\S]*?\*\//.exec(rest);
    if (comment) {
      out += comment[0] + '\n';
      i += comment[0].length;
      continue;
    }
    const open = css.indexOf('{', i);
    if (open < 0) { out += css.slice(i); break; }
    const prelude = css.slice(i, open).trim();

    // find matching close brace
    let depth = 0;
    let j = open;
    for (; j < css.length; j++) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') { depth--; if (depth === 0) break; }
    }
    const body = css.slice(open + 1, j);

    if (prelude.startsWith('@keyframes')) {
      const name = prelude.split(/\s+/)[1];
      out += `@keyframes lp-${name} {${body}}\n`;
    } else if (prelude.startsWith('@media') || prelude.startsWith('@supports') ||
               prelude.startsWith('@layer')) {
      const inner = walk(body, prelude);
      if (inner.trim()) out += `${prelude} {\n${inner}}\n`;
    } else if (prelude.startsWith('@font-face') || prelude.startsWith('@property')) {
      out += `${prelude} {${body}}\n`;
    } else {
      const selectors = prelude.split(',').map((s) => s.trim());
      const scoped = selectors
        .map(prefixSelector)
        .filter((s) => s)
        .filter((s) => KEEP_FULL.some((k) => s.includes(k)) ||
                       KEEP_SELECTOR.test(s.replace(/^\.lp-root\s+/, '')) ||
                       !DROP_SELECTOR.test(s.replace(/^\.lp-root\s+/, '')));
      if (scoped.length) out += `${scoped.join(',\n')} {${body}}\n`;
    }
    i = j + 1;
  }
  return out;
}

let css = readFileSync(input, 'utf8');
const scoped = walk(css, '')
  .replace(/animation-name:\s*([\w-]+)/g, (_m, n) => `animation-name: ${renameKeyframe(n)}`)
  .replace(/animation:\s*([\w-]+)/g, (_m, n) => `animation: ${renameKeyframe(n)}`)
  .replace(/\n{3,}/g, '\n\n');

writeFileSync(output, `/* Scoped copy of web/${input.split('/').pop()} — see scripts/scope-css.mjs. */\n\n${scoped}`);
console.log(`scoped ${input} -> ${output} (${css.length} -> ${scoped.length} bytes)`);
