/*
 * Subtitles: the track menu, the translation hand-off and the caption layer.
 *
 * The caption layer is ours on purpose. The native cue box is painted at the
 * bottom of the <video> element; in mobile portrait that element is
 * letterboxed inside a full-height stage, so the text lands on the screen edge
 * behind the chrome and the viewer sees nothing even though `activeCues` is
 * correct. We parse the WebVTT ourselves and paint from `video.currentTime`.
 */

import { parseVtt, cueAt } from './vtt.js';

const SUBS_TICK_MS = 250;
const CAPTION_FONT = 'clamp(17px, 2.4vh, 34px)';
const CAPTION_FONT_BIG = 'clamp(24px, 3.4vh, 52px)';

export function createSubs(ctx) {
  const api = ctx.api;
  const target = ctx.target;
  const video = ctx.nodes.video;
  const nodes = ctx.nodes;
  const isLocal = target.kind === 'local';
  const enc = encodeURIComponent;

  const state = {
    gen: 0,
    tracks: [],
    cache: {},
    doc: null,
    choice: null,
    choiceKey: null,
    aborted: false,
    timer: null,
    layer: null,
    painted: null,
    translation: false,
  };

  /* Listeners are tracked so `destroy()` can take every one of them back. */
  const bound = [];
  function listen(el, type, fn, opts) {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener(type, fn, opts);
    bound.push([el, type, fn, opts]);
  }
  function unlistenAll() {
    for (let i = 0; i < bound.length; i++) {
      const [el, type, fn, opts] = bound[i];
      try { el.removeEventListener(type, fn, opts); } catch (e) { /* noop */ }
    }
    bound.length = 0;
  }

  /* --------------------------------------------------------------- endpoints */

  function listPath() {
    return isLocal
      ? '/api/local/subtitles?ref=' + enc(target.ref)
      : '/api/torrents/' + enc(target.hash) + '/' + target.index + '/subtitles';
  }

  function docPath(id) {
    return isLocal
      ? '/api/local/subtitles.vtt?ref=' + enc(target.ref) + '&id=' + enc(id)
      : '/api/torrents/' + enc(target.hash) + '/' + target.index + '/subtitles.vtt?id=' + enc(id);
  }

  function translateEndpoint() {
    return isLocal
      ? { path: '/api/local/translate', body: { ref: String(target.ref) } }
      : { path: '/api/torrents/' + enc(target.hash) + '/' + target.index + '/translate', body: undefined };
  }

  /* ------------------------------------------------------------- track list */

  function trackKey(track) {
    return track ? String(track.label || '') + '\u0001' + String(track.lang || '') : '';
  }

  function byId(id) {
    for (let i = 0; i < state.tracks.length; i++) {
      if (String(state.tracks[i].id) === String(id)) return state.tracks[i];
    }
    return null;
  }

  /* Translation first (the server publishes it alongside the original), then a
     Portuguese track, then the first one. */
  function defaultId(tracks) {
    for (let i = 0; i < tracks.length; i++) if (tracks[i].translated) return String(tracks[i].id);
    for (let i = 0; i < tracks.length; i++) {
      if (String(tracks[i].lang || '').toLowerCase().indexOf('pt') === 0) return String(tracks[i].id);
    }
    return tracks.length ? String(tracks[0].id) : '';
  }

  function resolveChoice(tracks) {
    if (!tracks.length) return '';
    if (state.choice) {
      if (byId(state.choice)) return String(state.choice);
      for (let i = 0; i < tracks.length; i++) {
        if (state.choiceKey && trackKey(tracks[i]) === state.choiceKey) return String(tracks[i].id);
      }
    }
    return defaultId(tracks);
  }

  /* Label as the server sends it. The language is appended only when two
     tracks share the same label — repeating it on every row is noise. */
  function labelOf(track, duplicated) {
    const label = String(track.label || track.title || '');
    const lang = String(track.lang || '');
    if (label && lang && duplicated) return label + ' (' + lang + ')';
    return label || lang || 'faixa ' + track.id;
  }

  function renderMenu() {
    const menu = nodes.subsMenu;
    menu.textContent = '';
    if (!state.tracks.length) {
      nodes.subs.hidden = true;
      return;
    }
    nodes.subs.hidden = false;

    const off = ctx.doc.createElement('li');
    off.className = 'pl-menu-item';
    off.setAttribute('role', 'option');
    off.setAttribute('data-id', '');
    off.textContent = 'Desligada';
    listen(off, 'click', () => choose(''));
    menu.appendChild(off);

    const seen = {};
    const counts = {};
    state.tracks.forEach((t) => {
      if (!t) return;
      const label = String(t.label || t.title || '');
      counts[label] = (counts[label] || 0) + 1;
    });
    for (let i = 0; i < state.tracks.length; i++) {
      const track = state.tracks[i];
      if (!track || track.id === undefined) continue;
      const key = trackKey(track);
      if (seen[key]) continue;
      seen[key] = true;
      const row = ctx.doc.createElement('li');
      row.className = 'pl-menu-item';
      row.setAttribute('role', 'option');
      row.setAttribute('data-id', String(track.id));
      row.textContent = labelOf(track, counts[String(track.label || track.title || '')] > 1);
      listen(row, 'click', () => choose(String(track.id)));
      menu.appendChild(row);
    }
    ctx.ui.markSelection();
  }

  function load() {
    const gen = ++state.gen;
    return api.json(listPath()).then((data) => {
      if (gen !== state.gen) return;
      const tracks = data && Array.isArray(data.tracks) ? data.tracks : [];
      state.tracks = tracks.filter((t) => t && t.id !== undefined);
      state.cache = {};
      renderMenu();
      if (!state.tracks.length) {
        nodes.subs.hidden = true;
        return;
      }
      const chosen = resolveChoice(state.tracks);
      if (chosen) choose(chosen);
    }).catch(() => {
      if (gen !== state.gen) return;
      state.tracks = [];
      renderMenu();
    });
  }

  /* `translate` option: POST before the list so the pt-BR rendition is already
     published when the menu is built. A refusal (409 no_text_track, translator
     offline) is silent — a subtitle is decoration, the film is not. */
  function enableTranslation() {
    const endpoint = translateEndpoint();
    return api.post(endpoint.path, endpoint.body).then((data) => {
      if (!data || data.enabled !== true) throw new Error('translation refused');
      state.translation = true;
    }).catch(() => {
      state.translation = false;
    });
  }

  /* ---------------------------------------------------------------- choosing */

  function stopClock() {
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
  }

  function startClock() {
    if (state.timer) return;
    state.timer = setInterval(paint, SUBS_TICK_MS);
  }

  function choose(id) {
    const value = id == null ? '' : String(id);
    if (!value) {
      state.choice = '';
      state.doc = null;
      state.cache = {};
      clear();
      nodes.subsSelect.value = '';
      nodes.subs.classList.remove('is-on');
      ctx.ui.markSelection();
      return;
    }
    const track = byId(value);
    if (!track) return;
    state.choice = value;
    state.choiceKey = trackKey(track);
    try { nodes.subsSelect.value = value; } catch (e) { /* option may be newer */ }
    nodes.subsSelect.hidden = false;
    nodes.subs.classList.add('is-on');
    ctx.ui.markSelection();

    if (state.cache[value]) {
      state.doc = { id: value, cues: state.cache[value] };
      paint();
      return;
    }
    const gen = state.gen;
    api.text(docPath(value)).then((body) => {
      if (gen !== state.gen) return;
      const cues = parseVtt(body);
      state.cache[value] = cues;
      if (String(state.choice) !== value) return;
      state.doc = { id: value, cues };
      paint();
    }).catch(() => {
      if (gen !== state.gen) return;
      // 503 while the remuxer writes the first subtitle segment: the track
      // stays selected and the clock retries on the next paint tick.
      state.doc = { id: value, cues: [] };
      startClock();
    });
  }

  /* Enter/OK on the subtitle button: original <-> pt-BR when the server
     published that pair, otherwise cycle Off -> first track -> next track. */
  function pair() {
    let translated = null;
    const originals = [];
    for (let i = 0; i < state.tracks.length; i++) {
      const track = state.tracks[i];
      if (!track || track.id === undefined) continue;
      if (track.translated) { if (!translated) translated = track; }
      else originals.push(track);
    }
    if (!translated || !originals.length) return null;
    let pick = null;
    for (let i = 0; i < originals.length; i++) {
      const label = String(originals[i].title || originals[i].label || '').toLowerCase();
      if (label.indexOf('forced') >= 0 || label.indexOf('sdh') >= 0) continue;
      if (String(originals[i].lang || '').toLowerCase().indexOf('en') === 0) { pick = originals[i]; break; }
      if (!pick) pick = originals[i];
    }
    if (!pick) pick = originals[0];
    return { translated: String(translated.id), original: String(pick.id) };
  }

  function cycle() {
    const p = pair();
    if (p) {
      choose(activeId() === p.translated ? p.original : p.translated);
      return;
    }
    const ids = state.tracks.map((t) => String(t.id));
    if (!ids.length) return;
    const at = ids.indexOf(String(state.choice || ''));
    if (at < 0) choose(ids[0]);
    else if (at + 1 >= ids.length) choose('');
    else choose(ids[at + 1]);
  }

  function togglePair() {
    const p = pair();
    if (!p) return '';
    choose(activeId() === p.translated ? p.original : p.translated);
    return activeId();
  }

  function activeId() {
    if (state.doc && state.doc.id !== undefined && state.doc.id !== null) return String(state.doc.id);
    return String(state.choice || '');
  }

  /* -------------------------------------------------------- caption layer */

  function stageHeight() {
    try {
      const stage = video.parentNode;
      const rect = stage && stage.getBoundingClientRect ? stage.getBoundingClientRect() : null;
      if (rect && rect.height > 0) return rect.height;
    } catch (e) { /* noop */ }
    return ctx.win.innerHeight || 0;
  }

  function captionFont() {
    const h = stageHeight();
    const w = ctx.win.innerWidth || 0;
    return (w >= 1200 || h >= 700) ? CAPTION_FONT_BIG : CAPTION_FONT;
  }

  function ensureLayer() {
    if (state.layer && state.layer.parentNode) return state.layer;
    const stage = video.parentNode;
    if (!stage) return null;
    const layer = ctx.doc.createElement('div');
    layer.className = 'pl-captions';
    layer.setAttribute('role', 'region');
    layer.setAttribute('aria-label', 'Legendas');
    const s = layer.style;
    s.position = 'absolute';
    s.left = '0';
    s.right = '0';
    s.bottom = 'calc(env(safe-area-inset-bottom, 0px) + 96px)';
    s.maxWidth = '88%';
    s.margin = '0 auto';
    s.padding = '0 8px';
    s.boxSizing = 'border-box';
    s.pointerEvents = 'none';
    s.zIndex = '1';
    s.transition = 'bottom 180ms ease-out';
    s.textAlign = 'center';
    s.color = '#fff';
    s.fontFamily = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
    s.fontWeight = '600';
    s.lineHeight = '1.3';
    s.whiteSpace = 'pre-line';
    s.wordWrap = 'break-word';
    s.fontSize = captionFont();
    s.textShadow = '0 0 3px #000, 0 0 7px rgba(0, 0, 0, 0.85), ' +
      '2px 2px 3px #000, -2px 2px 3px #000, 2px -2px 3px #000, -2px -2px 3px #000';
    s.display = 'none';
    // Before the chrome: over the picture, under the HUD and the menus.
    const hud = stage.querySelector('.pl-top');
    if (hud && hud.parentNode === stage) stage.insertBefore(layer, hud);
    else stage.appendChild(layer);
    state.layer = layer;
    return layer;
  }

  /* The foot of the layer is the VISIBLE edge of the bottom bar, not its
     padding box: `offsetHeight` carries a few pixels of breathing room and the
     subtitle ends up floating too high. */
  function place() {
    const layer = ensureLayer();
    if (!layer) return;
    const bar = nodes.bottom;
    const stage = video.parentNode;
    let bottom = 96;
    try {
      const stageRect = stage.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      if (stageRect.height > 0 && barRect.height > 0) {
        const gap = stageRect.height < 480 ? 2 : 4;
        bottom = Math.max(12, Math.round(stageRect.bottom - barRect.top + gap));
      }
    } catch (e) { /* keep the fallback */ }
    layer.style.bottom = bottom + 'px';
    layer.style.fontSize = captionFont();
  }

  function clear() {
    const layer = state.layer;
    state.painted = null;
    if (!layer) return;
    layer.textContent = '';
    layer.style.display = 'none';
  }

  /* hls.js leaves the default rendition in `mode: 'showing'` even with
     `subtitleDisplay: false`, so the browser keeps painting the native cue at
     the foot of the <video> and the viewer sees two subtitles. Every repaint
     disables them again: the config is not trusted. */
  function hideNativeTracks() {
    try {
      const tracks = video.textTracks;
      for (let i = 0; i < tracks.length; i++) {
        if (tracks[i] && tracks[i].mode !== 'disabled') tracks[i].mode = 'disabled';
      }
    } catch (e) { /* no textTracks (direct stream): nothing to hide */ }
  }

  function paint() {
    hideNativeTracks();
    if (!state.doc || !state.doc.cues) return;
    const cue = cueAt(state.doc.cues, Number(video.currentTime) || 0);
    const text = cue ? cue.text : '';
    const layer = ensureLayer();
    if (!layer) return;
    if (text === state.painted && (layer.style.display === 'block' || !text)) return;
    state.painted = text;
    if (!text) {
      layer.textContent = '';
      layer.style.display = 'none';
      return;
    }
    place();
    layer.textContent = text;
    layer.style.display = 'block';
  }

  function destroy() {
    stopClock();
    clear();
    state.cache = {};
    state.tracks = [];
    unlistenAll();
  }

  listen(video, 'timeupdate', paint);
  listen(video, 'seeking', paint);
  listen(video, 'seeked', paint);
  listen(video, 'play', startClock);
  listen(video, 'playing', startClock);
  listen(video, 'pause', () => { paint(); stopClock(); });
  listen(video, 'ended', stopClock);

  return { state, load, choose, cycle, togglePair, activeId, enableTranslation, paint, place, destroy, pair };
}
