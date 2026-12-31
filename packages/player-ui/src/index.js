/*
 * @ravileal/liveplay-player — the liveplay player as a mountable ES module.
 *
 *   import { mount } from '@ravileal/liveplay-player';
 *   import '@ravileal/liveplay-player/player-ui.css';
 *
 *   const player = mount(container, { baseUrl, token, target, onClose, onReport });
 *   player.handleKey('ArrowDown');   // true when the player consumed it
 *   player.destroy();
 *
 * The library owns no page state: no `window.fetch` patch, no `location` /
 * `history` reads, no listeners on `window` or `document`. The host decides
 * where the player goes (a route, a modal, a TV page) and who handles the
 * remote — that is why keys are routed through `handleKey()`.
 */

import './styles/player.css';
import './styles/extras.css';
import './styles/settings.css';
import './styles/lib.css';

import { createApi } from './api.js';
import { playerMarkup, collectNodes } from './template.js';
import { createChrome } from './chrome.js';
import { createEngine, localName, targetKey } from './engine.js';
import { createSubs } from './subs.js';
import { createExtras } from './extras.js';
import { createSettings } from './settings.js';

export const VERSION = '0.6.2';

function normalizeTarget(target) {
  if (!target || typeof target !== 'object') {
    throw new TypeError('mount(container, { target }): target is required');
  }
  if (target.kind === 'torrent') {
    const hash = String(target.hash == null ? '' : target.hash).trim();
    const index = Number(target.index);
    if (!hash) throw new TypeError('mount: target.hash is required for kind "torrent"');
    if (!Number.isInteger(index) || index < 0) {
      throw new TypeError('mount: target.index must be a non-negative integer');
    }
    return { kind: 'torrent', hash, index };
  }
  if (target.kind === 'local') {
    const ref = String(target.ref == null ? '' : target.ref).trim();
    if (!ref) throw new TypeError('mount: target.ref is required for kind "local"');
    return { kind: 'local', ref };
  }
  throw new TypeError('mount: target.kind must be "torrent" or "local"');
}

/* The name the host gave the thing it is playing, or '' when it gave none.
   `title` is the documented option; `name` is the same thing spelled the other
   way (T55). A host that already knows the two runs of the label may hand them
   apart: `{ episode: 'T4 · EP06', series: 'Tokyo Revengers' }`. */
function hostName(opts) {
  const value = opts.title != null && opts.title !== '' ? opts.title : opts.name;
  if (value == null) return '';
  if (typeof value === 'object') {
    const episode = String(value.episode == null ? '' : value.episode).trim();
    const series = String(value.series == null ? '' : value.series).trim();
    return episode || series ? { episode, series } : '';
  }
  return String(value).trim();
}

export function mount(container, options = {}) {
  if (!container || typeof container.appendChild !== 'function') {
    throw new TypeError('mount(container, options): container must be a DOM element');
  }
  const opts = options || {};
  const target = normalizeTarget(opts.target);
  const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
  if (!doc) throw new Error('mount: no document available');
  const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);

  const api = createApi({ baseUrl: opts.baseUrl, token: opts.token, fetch: opts.fetch });

  const wrap = doc.createElement('div');
  wrap.className = 'lp-root';
  // `tv` is the host saying "this is a ten-foot screen": no fullscreen button
  // (webOS ignores the API here), no close button (the remote's back is the
  // host's), and the arrows navigate instead of touching the volume.
  const tv = opts.tv === true;
  wrap.innerHTML = playerMarkup({
    tv,
    withClose: typeof opts.onClose === 'function' && !tv,
    withFull: !tv,
  }).trim();
  if (tv) wrap.querySelector('#player').classList.add('is-tv');
  const root = wrap.querySelector('#player');
  const nodes = collectNodes(root);
  container.appendChild(wrap);

  const ctx = {
    api,
    opts,
    target,
    doc,
    win,
    wrap,
    nodes,
    // The host's name is the authority; the file name decoded from the ref is
    // only the fallback for a host that passed none (T55).
    name: hostName(opts),
    fallbackName: target.kind === 'local' ? localName(target.ref) : '',
    titleText: '',
    destroyed: false,
  };

  ctx.ui = createChrome(ctx);
  // One rule for the label: the host's name wins; only a file name fallback is
  // pretty-printed (a filename is not a title).
  ctx.paintTitle = function paintTitle() {
    if (ctx.name) ctx.ui.setName(ctx.name);
    else ctx.ui.setName(ctx.fallbackName || '', { pretty: true });
  };
  ctx.eng = createEngine(ctx);
  ctx.subs = createSubs(ctx);
  // The seek extras and the caption settings come last: both read the engine
  // and the caption layer, and the chrome reaches them through `ctx` at the
  // moment a key or a click arrives (nothing is bound before it exists).
  ctx.extras = createExtras(ctx);
  ctx.settings = createSettings(ctx);
  // The seek preview URL belongs to the engine (it knows the target), the chrome only asks.
  ctx.thumbs = ctx.eng.thumbs;

  ctx.paintTitle();

  // The torrent's name lives in /api/torrents, not in the target: one read is
  // enough to title the bar, and a failure just leaves the placeholder.
  if (!ctx.name && target.kind === 'torrent') {
    api.json('/api/torrents').then((data) => {
      if (ctx.destroyed) return;
      const list = data && Array.isArray(data.torrents) ? data.torrents : [];
      const hash = String(target.hash).toLowerCase();
      for (let i = 0; i < list.length; i++) {
        const t = list[i] || {};
        if (String(t.hash || t.hashString || '').toLowerCase() !== hash) continue;
        const files = Array.isArray(t.files) ? t.files : [];
        for (let j = 0; j < files.length; j++) {
          if (Number(files[j].index) === target.index) {
            ctx.ui.setName(String(files[j].name || t.name || ''), { pretty: true });
            return;
          }
        }
        if (t.name) ctx.ui.setName(String(t.name), { pretty: true });
        return;
      }
    }).catch(() => { /* title stays a placeholder */ });
  }

  // The bottom bar has a real height only after the overlay is visible: the
  // caption foot is measured from there.
  ctx.subs.place();
  root.hidden = false;

  ctx.eng.start();

  const handle = {
    /* Route a key here when the player owns the remote. Returns true when the
       key was used and the host should not act on it. */
    handleKey(key) {
      if (ctx.destroyed) return false;
      return ctx.ui.handleKey(key);
    },
    destroy() {
      if (ctx.destroyed) return;
      ctx.destroyed = true;
      try { ctx.eng.destroy(); } catch (e) { /* noop */ }
      try { ctx.subs.destroy(); } catch (e) { /* noop */ }
      try { ctx.extras.destroy(); } catch (e) { /* noop */ }
      try { ctx.settings.destroy(); } catch (e) { /* noop */ }
      try { ctx.ui.destroy(); } catch (e) { /* noop */ }
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      // Nothing of ours stays bound to the media element.
      nodes.video.removeAttribute('src');
    },
    /* Not part of the public surface: handy for hosts that need to know which
       file is open (a title, a router key) without parsing their own props. */
    target: { kind: target.kind, key: targetKey(target) },
    /* State-engine adapter behind `options.stateEngine` (default false); null
       when the flag is off. Exposed for diagnostics/tests, not page state. */
    get stateEngine() {
      return ctx.eng.stateEngine || null;
    },
    /* The label the bar is showing, as plain text. The host sets the tab title
       from this: the library never writes `document.title` itself (T55). */
    get title() {
      return ctx.titleText || '';
    },
  };
  return handle;
}

export default { mount, VERSION };
