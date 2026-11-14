/*
 * Caption settings: a modal of presets and per-property rows, navigated with
 * the D-pad, persisted in the same key the standalone player used
 * (`tp.subsStyle`), and applied to the caption layer the library paints.
 *
 * It is a TV screen, not a mouse panel: every control is reachable with the
 * arrows, `Enter` activates, `Escape`/back closes — and `Escape` is only
 * consumed while the modal is open, so a host keeps its own close behaviour
 * when it is not.
 *
 * The style travels to `subs.setStyle()` (size, colour, background, position,
 * shadow, font); this module never touches the caption layer itself.
 */

const KEY = 'tp.subsStyle';

/* A TV has none of the desktop font stacks: Georgia, Verdana and Trebuchet all
   resolve to the same face on webOS. The families below are the ones a host can
   ship as @font-face; each falls back to a generic that exists everywhere. */
const FONTS = [
  { v: 'system', label: 'Padrão', css: 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif' },
  { v: 'serif', label: 'Serifada', css: '"LPSerif", Georgia, serif' },
  { v: 'mono', label: 'Monoespaçada', css: '"LPMono", "DejaVu Sans Mono", monospace' },
  { v: 'condensed', label: 'Condensada', css: '"LPCondensed", "DejaVu Sans Condensed", sans-serif' },
  { v: 'round', label: 'Arredondada', css: '"LPRounded", "Adwaita Sans", sans-serif' },
];

const SIZES = [0, 18, 22, 26, 30, 36, 44, 52];
const COLORS = [
  { v: '#ffffff', label: 'Branco' },
  { v: '#ffe680', label: 'Amarelo' },
  { v: '#8ff0f5', label: 'Ciano' },
  { v: '#b6f7c1', label: 'Verde' },
  { v: '#e8eaed', label: 'Cinza claro' },
];
const BGS = [
  { v: 'none', label: 'Sem fundo' },
  { v: 'soft', label: 'Fundo fosco' },
  { v: 'solid', label: 'Fundo sólido' },
];
const SHADOWS = ['Nenhuma', 'Fraca', 'Média', 'Forte'];
const DIRS = [
  { v: 'down', label: 'Baixo', x: 0, y: 1 },
  { v: 'up', label: 'Cima', x: 0, y: -1 },
  { v: 'left', label: 'Esquerda', x: -1, y: 0 },
  { v: 'right', label: 'Direita', x: 1, y: 0 },
  { v: 'dl', label: 'Baixo-esquerda', x: -1, y: 1 },
  { v: 'dr', label: 'Baixo-direita', x: 1, y: 1 },
  { v: 'ul', label: 'Cima-esquerda', x: -1, y: -1 },
  { v: 'ur', label: 'Cima-direita', x: 1, y: -1 },
];
const SHADOW_COLORS = [
  { v: '#000000', label: 'Preto' },
  { v: '#2b1a06', label: 'Marrom' },
  { v: '#07131f', label: 'Azul-escuro' },
  { v: '#3a3a3a', label: 'Cinza' },
];
const BOTTOMS = [null, 4, 8, 12, 16, 20];

const DEFAULT = {
  size: 0,
  color: '#ffffff',
  bg: 'none',
  shadow: 2,
  shadowDir: 'down',
  shadowColor: '#000000',
  bottomPct: null,
  font: 'system',
};

const PRESETS = [
  { id: 'classico', name: 'Clássico', cfg: Object.assign({}, DEFAULT) },
  {
    id: 'contorno', name: 'Contorno',
    cfg: Object.assign({}, DEFAULT, { shadow: 3 }),
  },
  {
    id: 'cinema', name: 'Cinema',
    cfg: Object.assign({}, DEFAULT, { size: 36, color: '#ffe680', shadow: 1, font: 'serif' }),
  },
  {
    id: 'suave', name: 'Suave',
    cfg: Object.assign({}, DEFAULT, {
      size: 26, color: '#e8eaed', bg: 'soft', shadow: 1, shadowDir: 'up', bottomPct: 8, font: 'round',
    }),
  },
];

const ROWS = [
  ['size', 'Tamanho'],
  ['color', 'Cor'],
  ['bg', 'Fundo'],
  ['shadow', 'Sombra'],
  ['shadowDir', 'Posição da sombra'],
  ['shadowColor', 'Cor da sombra'],
  ['bottomPct', 'Posição na tela'],
  ['font', 'Fonte'],
];

function clone(source) {
  const out = {};
  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out;
}

function byValue(list, value, fallback) {
  for (let i = 0; i < list.length; i++) if (list[i].v === value) return list[i];
  return fallback;
}

function fontCss(id) {
  return byValue(FONTS, id, FONTS[0]).css;
}

function rgba(hex, alpha) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '#000000'));
  if (!m) return 'rgba(0, 0, 0, ' + alpha + ')';
  return 'rgba(' + parseInt(m[1], 16) + ', ' + parseInt(m[2], 16) + ', ' +
    parseInt(m[3], 16) + ', ' + alpha + ')';
}

/* Level 3 is an outline (eight directions): at TV distance a single shadow is
   eaten by the letter's own edge. */
function shadowCss(cfg) {
  const level = Math.min(3, Math.max(0, Number(cfg.shadow) || 0));
  if (level <= 0) return 'none';
  const dir = byValue(DIRS, cfg.shadowDir, DIRS[0]);
  const off = [0, 1, 2, 3][level];
  const blur = [0, 2, 3, 5][level];
  const alpha = [0, 0.8, 0.92, 1][level];
  const colour = rgba(cfg.shadowColor, alpha);
  if (level >= 3) {
    const points = [[0, 1], [0, -1], [1, 0], [-1, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]];
    return points.map((p) => (p[0] * off) + 'px ' + (p[1] * off) + 'px ' + blur + 'px ' + colour).join(', ');
  }
  return (dir.x * off) + 'px ' + (dir.y * off) + 'px ' + blur + 'px ' + colour;
}

export function createSettings(ctx) {
  const nodes = ctx.nodes;
  const doc = ctx.doc;

  const state = { cfg: clone(DEFAULT), open: false, destroyed: false };

  /* ------------------------------------------------------------- storage */

  function storage() {
    try {
      return ctx.win && ctx.win.localStorage ? ctx.win.localStorage : null;
    } catch (e) {
      return null;
    }
  }

  function load() {
    const out = clone(DEFAULT);
    const store = storage();
    if (!store) return out;
    let data = null;
    try { data = JSON.parse(store.getItem(KEY) || 'null'); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') return out;
    for (const key in out) {
      if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
      if (data[key] === undefined) continue;
      out[key] = data[key];
    }
    // `null` bottom is a real value ("automatic"), not a missing one.
    if (Object.prototype.hasOwnProperty.call(data, 'bottomPct')) out.bottomPct = data.bottomPct;
    return out;
  }

  function save() {
    const store = storage();
    if (!store) return;
    try { store.setItem(KEY, JSON.stringify(state.cfg)); } catch (e) { /* quota, private mode */ }
  }

  /* What the caption layer needs. Read by `subs.setStyle()` only. */
  function config() {
    const cfg = state.cfg;
    return {
      size: Number(cfg.size) || 0,
      color: cfg.color || '#ffffff',
      bg: cfg.bg || 'none',
      bottomPct: cfg.bottomPct === undefined ? null : cfg.bottomPct,
      font: fontCss(cfg.font),
      textShadow: shadowCss(cfg),
    };
  }

  /* --------------------------------------------------------------- labels */

  function valueLabel(key) {
    const cfg = state.cfg;
    if (key === 'size') return Number(cfg.size) > 0 ? cfg.size + ' px' : 'Automático';
    if (key === 'color') return byValue(COLORS, cfg.color, COLORS[0]).label;
    if (key === 'bg') return byValue(BGS, cfg.bg, BGS[0]).label;
    if (key === 'shadow') return SHADOWS[Math.min(3, Math.max(0, Number(cfg.shadow) || 0))];
    if (key === 'shadowDir') return byValue(DIRS, cfg.shadowDir, DIRS[0]).label;
    if (key === 'shadowColor') return byValue(SHADOW_COLORS, cfg.shadowColor, SHADOW_COLORS[0]).label;
    if (key === 'bottomPct') return cfg.bottomPct === null || cfg.bottomPct === undefined ? 'Automático' : cfg.bottomPct + '%';
    if (key === 'font') return byValue(FONTS, cfg.font, FONTS[0]).label;
    return '';
  }

  /* ---------------------------------------------------------------- build */

  const bound = [];
  function listen(el, type, fn) {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener(type, fn);
    bound.push([el, type, fn]);
  }

  function buildRow(key, label) {
    const row = doc.createElement('div');
    row.className = 'cfg-row';
    row.setAttribute('role', 'button');
    row.setAttribute('tabindex', '0');
    row.setAttribute('data-key', key);
    const name = doc.createElement('span');
    name.className = 'cfg-label';
    name.textContent = label;
    const prev = doc.createElement('span');
    prev.className = 'cfg-arrow';
    prev.textContent = '‹';
    const value = doc.createElement('span');
    value.className = 'cfg-value';
    const next = doc.createElement('span');
    next.className = 'cfg-arrow';
    next.textContent = '›';
    row.appendChild(name);
    row.appendChild(prev);
    row.appendChild(value);
    row.appendChild(next);
    row.addEventListener('click', (evt) => {
      const rect = row.getBoundingClientRect();
      const right = evt && evt.clientX !== undefined
        ? evt.clientX >= rect.left + rect.width / 2
        : true;
      adjust(key, right ? 1 : -1);
    });
    return row;
  }

  function build() {
    const presets = nodes.cfgPresets;
    const rows = nodes.cfgRows;
    if (!presets || !rows) return;

    PRESETS.forEach((preset) => {
      const btn = doc.createElement('button');
      btn.className = 'cfg-btn cfg-preset';
      btn.type = 'button';
      btn.setAttribute('data-preset', preset.id);
      btn.textContent = preset.name;
      listen(btn, 'click', () => applyPreset(preset.id));
      presets.appendChild(btn);
    });

    const reset = doc.createElement('button');
    reset.className = 'cfg-btn cfg-reset';
    reset.type = 'button';
    reset.id = 'cfg-reset';
    reset.textContent = 'Restaurar padrão';
    listen(reset, 'click', () => {
      state.cfg = clone(DEFAULT);
      apply();
    });
    presets.appendChild(reset);

    ROWS.forEach(([key, label]) => rows.appendChild(buildRow(key, label)));

    if (nodes.cfgClose) listen(nodes.cfgClose, 'click', () => close());
    if (nodes.cfg) listen(nodes.cfg, 'click', (evt) => {
      if (evt && evt.stopPropagation) evt.stopPropagation();
      toggle();
    });
    if (ctx.nodes.stage) {
      // A click on the dimmed area closes; the panel itself swallows its own.
      listen(nodes.cfgScrim, 'click', (evt) => {
        if (evt && evt.target === nodes.cfgScrim) close();
      });
      listen(nodes.cfgModal, 'click', (evt) => { if (evt && evt.stopPropagation) evt.stopPropagation(); });
    }
  }

  /* ---------------------------------------------------------------- paint */

  function paintRows() {
    const rows = nodes.cfgRows ? nodes.cfgRows.querySelectorAll('.cfg-row') : [];
    const shadow = Number(state.cfg.shadow) || 0;
    for (let i = 0; i < rows.length; i++) {
      const key = rows[i].getAttribute('data-key');
      const value = rows[i].querySelector('.cfg-value');
      if (value) value.textContent = valueLabel(key);
      // A direction only means something with a shadow, and the outline level
      // has no direction at all: dim what cannot act instead of lying.
      const off = (key === 'shadowDir' || key === 'shadowColor')
        ? (shadow <= 0 || (key === 'shadowDir' && shadow >= 3))
        : false;
      rows[i].classList.toggle('is-off', off);
    }
  }

  function paintPresets() {
    const buttons = nodes.cfgPresets ? nodes.cfgPresets.querySelectorAll('.cfg-btn') : [];
    for (let i = 0; i < buttons.length; i++) {
      const id = buttons[i].getAttribute('data-preset');
      if (!id) continue;
      let on = false;
      const preset = PRESETS.find((entry) => entry.id === id);
      if (preset) {
        on = true;
        for (const key in DEFAULT) {
          if (!Object.prototype.hasOwnProperty.call(DEFAULT, key)) continue;
          if (state.cfg[key] !== preset.cfg[key]) on = false;
        }
      }
      buttons[i].classList.toggle('is-on', on);
    }
  }

  function paintPreview() {
    const text = nodes.cfgPreviewText;
    const stage = nodes.cfgPreviewStage;
    if (!text) return;
    const cfg = state.cfg;
    const size = Number(cfg.size) > 0 ? Number(cfg.size) : 28;
    text.style.color = cfg.color || '#fff';
    text.style.fontFamily = fontCss(cfg.font);
    text.style.fontSize = Math.max(12, Math.round(size * 0.62)) + 'px';
    text.style.textShadow = shadowCss(cfg);
    const bg = String(cfg.bg || 'none');
    text.style.background = bg === 'none' ? 'transparent' : (bg === 'solid' ? 'rgba(0, 0, 0, 0.72)' : 'rgba(0, 0, 0, 0.4)');
    text.style.padding = bg === 'none' ? '0' : '2px 8px';
    text.style.borderRadius = bg === 'none' ? '0' : '6px';
    if (stage) {
      const height = stage.clientHeight || 128;
      const pct = cfg.bottomPct === null || cfg.bottomPct === undefined ? 6 : Number(cfg.bottomPct);
      stage.style.paddingBottom = Math.max(6, Math.round((height * pct) / 100)) + 'px';
    }
  }

  function apply() {
    save();
    paintRows();
    paintPresets();
    paintPreview();
    if (ctx.subs && typeof ctx.subs.setStyle === 'function') ctx.subs.setStyle(config());
  }

  /* -------------------------------------------------------------- editing */

  function cycle(list, current, delta) {
    let at = 0;
    for (let i = 0; i < list.length; i++) if (list[i] === current) at = i;
    let next = at + delta;
    if (next < 0) next = list.length - 1;
    if (next >= list.length) next = 0;
    return list[next];
  }

  function adjust(key, delta) {
    const cfg = state.cfg;
    if (key === 'size') cfg.size = cycle(SIZES, Number(cfg.size) || 0, delta);
    else if (key === 'color') cfg.color = cycle(COLORS.map((x) => x.v), cfg.color, delta);
    else if (key === 'bg') cfg.bg = cycle(BGS.map((x) => x.v), cfg.bg || 'none', delta);
    else if (key === 'shadow') cfg.shadow = cycle([0, 1, 2, 3], Number(cfg.shadow) || 0, delta);
    else if (key === 'shadowDir') cfg.shadowDir = cycle(DIRS.map((x) => x.v), cfg.shadowDir, delta);
    else if (key === 'shadowColor') cfg.shadowColor = cycle(SHADOW_COLORS.map((x) => x.v), cfg.shadowColor, delta);
    else if (key === 'bottomPct') cfg.bottomPct = cycle(BOTTOMS, cfg.bottomPct === undefined ? null : cfg.bottomPct, delta);
    else if (key === 'font') cfg.font = cycle(FONTS.map((x) => x.v), cfg.font, delta);
    else return;
    apply();
  }

  function applyPreset(id) {
    const preset = PRESETS.find((entry) => entry.id === id);
    if (!preset) return;
    state.cfg = clone(preset.cfg);
    apply();
  }

  /* --------------------------------------------------------------- focus */

  function focusables() {
    const out = [];
    if (nodes.cfgClose && nodes.cfgClose.offsetParent !== null) out.push(nodes.cfgClose);
    const presets = nodes.cfgPresets ? nodes.cfgPresets.querySelectorAll('.cfg-btn') : [];
    for (let i = 0; i < presets.length; i++) out.push(presets[i]);
    const rows = nodes.cfgRows ? nodes.cfgRows.querySelectorAll('.cfg-row') : [];
    for (let i = 0; i < rows.length; i++) out.push(rows[i]);
    return out;
  }

  function focusNode(node) {
    if (!node) return false;
    try { node.focus({ preventScroll: true }); } catch (e) {
      try { node.focus(); } catch (e2) { return false; }
    }
    return true;
  }

  function move(delta) {
    const list = focusables();
    if (!list.length) return;
    const at = list.indexOf(doc.activeElement);
    let next = (at < 0 ? 0 : at + delta);
    if (next < 0) next = list.length - 1;
    if (next >= list.length) next = 0;
    focusNode(list[next]);
  }

  function stepPreset(delta) {
    const stops = nodes.cfgPresets ? nodes.cfgPresets.querySelectorAll('.cfg-btn') : [];
    if (!stops.length) return;
    let at = Array.prototype.indexOf.call(stops, doc.activeElement);
    if (at < 0) at = 0;
    at = (at + delta + stops.length) % stops.length;
    const btn = stops[at];
    if (!btn) return;
    // Stopping on the reset does nothing (Enter is what restores); a preset
    // applies as soon as it is reached, so the preview tells the story.
    const id = btn.getAttribute('data-preset');
    if (id) applyPreset(id);
    focusNode(btn);
  }

  function activate() {
    const focused = doc.activeElement;
    if (!focused || !focused.classList) return;
    if (focused.classList.contains('cfg-btn') || focused === nodes.cfgClose) {
      if (typeof focused.click === 'function') focused.click();
      return;
    }
    if (focused.classList.contains('cfg-row')) adjust(focused.getAttribute('data-key'), 1);
  }

  /* ----------------------------------------------------------------- open */

  function isOpen() {
    return state.open;
  }

  function open() {
    if (state.open || state.destroyed) return false;
    state.open = true;
    const video = ctx.nodes.video;
    if (video && !video.paused) {
      try { video.pause(); } catch (e) { /* noop */ }
    }
    if (nodes.cfgScrim) nodes.cfgScrim.hidden = false;
    if (nodes.root) nodes.root.classList.add('is-cfg-open');
    if (nodes.cfg) nodes.cfg.setAttribute('aria-expanded', 'true');
    paintRows();
    paintPresets();
    paintPreview();
    const presets = nodes.cfgPresets ? nodes.cfgPresets.querySelectorAll('.cfg-preset') : [];
    focusNode(presets.length ? presets[0] : focusables()[0]);
    return true;
  }

  function close() {
    if (!state.open) return false;
    state.open = false;
    if (nodes.cfgScrim) nodes.cfgScrim.hidden = true;
    if (nodes.root) nodes.root.classList.remove('is-cfg-open');
    if (nodes.cfg) {
      nodes.cfg.setAttribute('aria-expanded', 'false');
      focusNode(nodes.cfg);
    }
    if (ctx.ui && typeof ctx.ui.reveal === 'function') ctx.ui.reveal();
    return true;
  }

  function toggle() {
    return state.open ? close() : open();
  }

  /* Every key is the modal's while it is open — it is a screen of its own, and
     letting a key through would move the film behind it. `Escape` is consumed
     here ONLY when the modal is why the key was pressed; with the modal
     closed this returns false and the chrome's own `Escape` (onClose) runs. */
  function handleKey(name) {
    if (!state.open) return false;
    if (name === 'Escape' || name === 'Back' || name === 's') { close(); return true; }
    if (name === 'ArrowDown' || name === 'Tab') { move(1); return true; }
    if (name === 'ArrowUp') { move(-1); return true; }
    if (name === 'ArrowLeft' || name === 'ArrowRight') {
      const delta = name === 'ArrowRight' ? 1 : -1;
      const focused = doc.activeElement;
      if (focused && focused.getAttribute && focused.getAttribute('data-preset')) stepPreset(delta);
      else if (focused && focused.classList && focused.classList.contains('cfg-row')) {
        adjust(focused.getAttribute('data-key'), delta);
      }
      return true;
    }
    if (name === 'Enter' || name === 'Space') { activate(); return true; }
    return true;
  }

  function destroy() {
    state.destroyed = true;
    for (let i = 0; i < bound.length; i++) {
      const [el, type, fn] = bound[i];
      try { el.removeEventListener(type, fn); } catch (e) { /* noop */ }
    }
    bound.length = 0;
  }

  build();
  state.cfg = load();
  apply();

  return {
    state,
    config,
    open,
    close,
    toggle,
    isOpen,
    handleKey,
    apply,
    adjust,
    applyPreset,
    valueLabel,
    focusables,
    destroy,
  };
}
