/* Configurações do player (hoje só legendas).
   Um modal que pausa o filme, deixa ajustar tamanho/cor/sombra/posição/fonte com
   preview ao vivo e presets prontos. Tudo é gravado no localStorage e aplicado
   pelo app.js, que é o dono do estilo inline da camada de legenda. */
(function () {
  'use strict';

  var KEY = 'tp.subsStyle';
  /* A TV (webOS) não tem nenhuma das pilhas de sistema do desktop: ali Georgia,
     Verdana e Trebuchet caem todas na mesma fonte e o menu parecia quebrado.
     Cada opção agora é um arquivo servido pelo host (settings.css declara os
     @font-face), então a legenda muda de verdade em qualquer aparelho. */
  var FONTS = [
    { id: 'system', label: 'Padrão', css: 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif' },
    { id: 'serif', label: 'Serifada', css: '"LPSerif", Georgia, serif' },
    { id: 'mono', label: 'Monoespaçada', css: '"LPMono", "DejaVu Sans Mono", monospace' },
    { id: 'condensed', label: 'Condensada', css: '"LPCondensed", "DejaVu Sans Condensed", sans-serif' },
    { id: 'round', label: 'Arredondada', css: '"LPRounded", "Adwaita Sans", sans-serif' }
  ];
  var SIZES = [0, 18, 22, 26, 30, 36, 44, 52];
  var COLORS = [
    { v: '#ffffff', label: 'Branco' },
    { v: '#ffe680', label: 'Amarelo' },
    { v: '#8ff0f5', label: 'Ciano' },
    { v: '#b6f7c1', label: 'Verde' },
    { v: '#e8eaed', label: 'Cinza claro' }
  ];
  var SHADOWS = ['Nenhuma', 'Fraca', 'Média', 'Forte'];
  var DIRS = [
    { v: 'down', label: 'Baixo', x: 0, y: 1 },
    { v: 'up', label: 'Cima', x: 0, y: -1 },
    { v: 'left', label: 'Esquerda', x: -1, y: 0 },
    { v: 'right', label: 'Direita', x: 1, y: 0 },
    { v: 'dl', label: 'Baixo-esquerda', x: -1, y: 1 },
    { v: 'dr', label: 'Baixo-direita', x: 1, y: 1 },
    { v: 'ul', label: 'Cima-esquerda', x: -1, y: -1 },
    { v: 'ur', label: 'Cima-direita', x: 1, y: -1 }
  ];
  var SHADOW_COLORS = [
    { v: '#000000', label: 'Preto' },
    { v: '#2b1a06', label: 'Marrom' },
    { v: '#07131f', label: 'Azul-escuro' },
    { v: '#3a3a3a', label: 'Cinza' }
  ];
  var BOTTOMS = [null, 4, 8, 12, 16, 20];

  var DEFAULT = {
    size: 0,
    color: '#ffffff',
    shadow: 2,
    shadowDir: 'down',
    shadowColor: '#000000',
    bottomPct: null,
    font: 'system'
  };

  var PRESETS = [
    { id: 'classico', name: 'Clássico', cfg: { size: 0, color: '#ffffff', shadow: 2, shadowDir: 'down', shadowColor: '#000000', bottomPct: null, font: 'system' } },
    { id: 'contorno', name: 'Contorno', cfg: { size: 0, color: '#ffffff', shadow: 3, shadowDir: 'down', shadowColor: '#000000', bottomPct: null, font: 'system' } },
    { id: 'cinema', name: 'Cinema', cfg: { size: 36, color: '#ffe680', shadow: 1, shadowDir: 'down', shadowColor: '#000000', bottomPct: null, font: 'serif' } },
    { id: 'suave', name: 'Suave', cfg: { size: 26, color: '#e8eaed', shadow: 1, shadowDir: 'up', shadowColor: '#000000', bottomPct: 8, font: 'round' } }
  ];

  var state = { cfg: clone(DEFAULT), open: false, rows: [], idx: 0 };

  function clone(o) {
    var out = {};
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) out[k] = o[k];
    return out;
  }

  function byId(list, v, fallback) {
    for (var i = 0; i < list.length; i++) if (list[i].v === v) return list[i];
    return fallback;
  }

  function fontCss(id) {
    return byId(FONTS.map(function (f) { return { v: f.id, label: f.label, css: f.css }; }), id, FONTS[0]).css ||
      FONTS[0].css;
  }

  function rgba(hex, alpha) {
    var m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '#000000'));
    if (!m) return 'rgba(0, 0, 0, ' + alpha + ')';
    return 'rgba(' + parseInt(m[1], 16) + ', ' + parseInt(m[2], 16) + ', ' +
      parseInt(m[3], 16) + ', ' + alpha + ')';
  }

  /* Sombra: nível 3 vira contorno (quatro direções) porque numa TV a distância
     come a borda da letra. */
  function shadowCss(cfg) {
    var level = Number(cfg.shadow) || 0;
    if (level <= 0) return 'none';
    var dir = byId(DIRS, cfg.shadowDir, DIRS[0]);
    var off = [0, 1, 2, 3][Math.min(level, 3)];
    var blur = [0, 2, 3, 5][Math.min(level, 3)];
    var alpha = [0, 0.8, 0.92, 1][Math.min(level, 3)];
    var col = rgba(cfg.shadowColor, alpha);
    if (level >= 3) {
      var pts = [[0, 1], [0, -1], [1, 0], [-1, 0], [1, 1], [-1, 1], [1, -1], [-1, -1]];
      var out = [];
      for (var i = 0; i < pts.length; i++) {
        out.push((pts[i][0] * off) + 'px ' + (pts[i][1] * off) + 'px ' + blur + 'px ' + col);
      }
      return out.join(', ');
    }
    return (dir.x * off) + 'px ' + (dir.y * off) + 'px ' + blur + 'px ' + col;
  }

  function load() {
    try {
      var raw = window.localStorage.getItem(KEY);
      if (!raw) return clone(DEFAULT);
      var data = JSON.parse(raw);
      var out = clone(DEFAULT);
      for (var k in out) {
        if (Object.prototype.hasOwnProperty.call(data, k) && data[k] !== null) out[k] = data[k];
      }
      if (data.bottomPct === null) out.bottomPct = null;
      return out;
    } catch (e) {
      return clone(DEFAULT);
    }
  }

  function save() {
    try { window.localStorage.setItem(KEY, JSON.stringify(state.cfg)); } catch (e) { /* noop */ }
  }

  /* --------------------------------------------------------------- interface */

  function el(tag, cls) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    return n;
  }

  function buildRow(key, label) {
    var row = el('div', 'cfg-row');
    row.setAttribute('role', 'button');
    row.setAttribute('tabindex', '0');
    row.setAttribute('data-key', key);
    var name = el('span', 'cfg-label');
    name.textContent = label;
    var val = el('span', 'cfg-value');
    var prev = el('span', 'cfg-arrow');
    prev.textContent = '‹';
    var next = el('span', 'cfg-arrow');
    next.textContent = '›';
    row.appendChild(name);
    row.appendChild(prev);
    row.appendChild(val);
    row.appendChild(next);
    row.addEventListener('click', function (evt) {
      // clique no lado esquerdo/direito do valor anda um passo
      var r = row.getBoundingClientRect();
      var mid = evt.clientX >= r.left + r.width / 2;
      adjustKey(key, mid ? 1 : -1);
    });
    return row;
  }

  /* Quem manda é o foco de verdade. Guardar um índice paralelo já causou um bug
     (a seta agia no controle anterior); ler o activeElement elimina a classe. */
  function current() {
    var a = document.activeElement;
    if (!a || !a.classList) return null;
    if (a.classList.contains('cfg-row') || a.classList.contains('cfg-btn')) return a;
    return null;
  }

  function focusNode(node) {
    if (!node) return;
    try { node.focus({ preventScroll: true }); } catch (e) {
      try { node.focus(); } catch (e2) { /* noop */ }
    }
  }

  function rows() {
    var box = document.getElementById('cfg-rows');
    return box ? Array.prototype.slice.call(box.querySelectorAll('.cfg-row')) : [];
  }

  function buttons() {
    var modal = document.getElementById('cfg-modal');
    return modal ? Array.prototype.slice.call(modal.querySelectorAll('.cfg-btn')) : [];
  }

  function allFocusable() {
    var modal = document.getElementById('cfg-modal');
    if (!modal) return [];
    // Só o que está na tela: na TV o cabeçalho (com o X) não existe, e um
    // elemento display:none no topo da lista engolia o foco inicial — aí as
    // setas não selecionavam nada.
    return Array.prototype.slice.call(modal.querySelectorAll('.cfg-row, .cfg-btn'))
      .filter(function (n) { return n.offsetParent !== null || n.getClientRects().length > 0; });
  }

  function valueLabel(key) {
    var c = state.cfg;
    if (key === 'size') return c.size > 0 ? c.size + ' px' : 'Automático';
    if (key === 'color') return byId(COLORS, c.color, COLORS[0]).label;
    if (key === 'shadow') return SHADOWS[Math.min(Math.max(Number(c.shadow) || 0, 0), 3)];
    if (key === 'shadowDir') return byId(DIRS, c.shadowDir, DIRS[0]).label;
    if (key === 'shadowColor') return byId(SHADOW_COLORS, c.shadowColor, SHADOW_COLORS[0]).label;
    if (key === 'bottomPct') return c.bottomPct === null || c.bottomPct === undefined ? 'Automático' : c.bottomPct + '%';
    if (key === 'font') return byId(FONTS.map(function (f) { return { v: f.id, label: f.label }; }), c.font, FONTS[0]).label;
    return '';
  }

  function cycle(list, current, delta) {
    var i = 0;
    for (var k = 0; k < list.length; k++) if (list[k] === current) i = k;
    var next = i + delta;
    if (next < 0) next = list.length - 1;
    if (next >= list.length) next = 0;
    return list[next];
  }

  function adjustKey(key, delta) {
    var c = state.cfg;
    if (key === 'size') c.size = cycle(SIZES, Number(c.size) || 0, delta);
    else if (key === 'color') c.color = cycle(COLORS.map(function (x) { return x.v; }), c.color, delta);
    else if (key === 'shadow') c.shadow = cycle([0, 1, 2, 3], Number(c.shadow) || 0, delta);
    else if (key === 'shadowDir') c.shadowDir = cycle(DIRS.map(function (x) { return x.v; }), c.shadowDir, delta);
    else if (key === 'shadowColor') c.shadowColor = cycle(SHADOW_COLORS.map(function (x) { return x.v; }), c.shadowColor, delta);
    else if (key === 'bottomPct') c.bottomPct = cycle([null, 4, 8, 12, 16, 20], c.bottomPct === undefined ? null : c.bottomPct, delta);
    else if (key === 'font') c.font = cycle(FONTS.map(function (x) { return x.id; }), c.font, delta);
    else return;
    apply();
  }

  function paintRows() {
    var list = rows();
    for (var i = 0; i < list.length; i++) {
      var key = list[i].getAttribute('data-key');
      var val = list[i].querySelector('.cfg-value');
      if (val) val.textContent = valueLabel(key);
      var dim = (key === 'shadowDir' || key === 'shadowColor') && !(Number(state.cfg.shadow) > 0)
        || key === 'shadowColor';
      list[i].classList.toggle('is-off', !!dim && key !== 'shadowColor');
    }
    if (state.cfg.shadow > 0) {
      for (var j = 0; j < list.length; j++) {
        list[j].classList.remove('is-off');
      }
      if (Number(state.cfg.shadow) >= 3) {
        // contorno não tem direção: apaga a linha para não mentir
        for (var m = 0; m < list.length; m++) {
          if (list[m].getAttribute('data-key') === 'shadowDir') list[m].classList.add('is-off');
        }
      }
    }
    paintPresets();
  }

  function paintPresets() {
    var box = document.getElementById('cfg-presets');
    if (!box) return;
    var kids = box.querySelectorAll('.cfg-btn');
    for (var i = 0; i < kids.length; i++) {
      var id = kids[i].getAttribute('data-preset');
      var preset = null;
      for (var j = 0; j < PRESETS.length; j++) if (PRESETS[j].id === id) preset = PRESETS[j];
      var on = false;
      if (preset) {
        var target = preset.cfg || DEFAULT;
        on = true;
        for (var k in DEFAULT) {
          if (Object.prototype.hasOwnProperty.call(DEFAULT, k) && state.cfg[k] !== target[k]) on = false;
        }
      }
      kids[i].classList.toggle('is-on', on);
    }
  }

  function paintPreview() {
    var text = document.getElementById('cfg-preview-text');
    var stage = document.getElementById('cfg-preview-stage');
    if (!text || !stage) return;
    var c = state.cfg;
    var size = Number(c.size) > 0 ? Number(c.size) : 28;
    text.style.color = c.color || '#fff';
    text.style.fontFamily = fontCss(c.font);
    text.style.fontSize = Math.max(12, Math.round(size * 0.62)) + 'px';
    text.style.textShadow = shadowCss(c);
    /* A altura do preview é a mesma da tela em miniatura: o percentual vira
       pixels aqui também, senão "Posição na tela" não mostrava nada. */
    var h = stage.clientHeight || 128;
    var pct = c.bottomPct === null || c.bottomPct === undefined ? 6 : Number(c.bottomPct);
    stage.style.paddingBottom = Math.max(6, Math.round((h * pct) / 100)) + 'px';
  }

  function apply() {
    save();
    paintRows();
    paintPreview();
    try {
      if (window.LPApplyCaptionStyle) window.LPApplyCaptionStyle();
    } catch (e) { /* noop */ }
  }

  function applyPreset(id) {
    for (var i = 0; i < PRESETS.length; i++) {
      if (PRESETS[i].id !== id) continue;
      state.cfg = PRESETS[i].cfg ? clone(PRESETS[i].cfg) : clone(DEFAULT);
      apply();
      return;
    }
  }

  /* ------------------------------------------------------------------- modal */

  function build() {
    var root = document.getElementById('player');
    if (!root || document.getElementById('cfg-scrim')) return;

    var scrim = el('div', 'cfg-scrim');
    scrim.id = 'cfg-scrim';
    scrim.hidden = true;

    var modal = el('div', 'cfg-modal');
    modal.id = 'cfg-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Configurações de legendas');
    scrim.appendChild(modal);

    var head = el('header', 'cfg-head');
    var title = el('h2', 'cfg-title');
    title.textContent = 'Legendas';
    head.appendChild(title);
    var closeBtn = el('button', 'cfg-btn cfg-x');
    closeBtn.type = 'button';
    closeBtn.id = 'cfg-close';
    closeBtn.setAttribute('aria-label', 'Fechar');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    closeBtn.addEventListener('click', function () { close(); });
    head.appendChild(closeBtn);
    modal.appendChild(head);

    var preview = el('div', 'cfg-preview');
    var stage = el('div', 'cfg-preview-stage');
    stage.id = 'cfg-preview-stage';
    var text = el('span', 'cfg-preview-text');
    text.id = 'cfg-preview-text';
    text.textContent = 'É assim que a legenda vai aparecer no filme.';
    stage.appendChild(text);
    preview.appendChild(stage);
    modal.appendChild(preview);

    var presetWrap = el('div', 'cfg-section');
    var presetLabel = el('span', 'cfg-section-label');
    presetLabel.textContent = 'Presets';
    presetWrap.appendChild(presetLabel);
    var presets = el('div', 'cfg-presets');
    presets.id = 'cfg-presets';
    for (var p = 0; p < PRESETS.length; p++) {
      var btn = el('button', 'cfg-btn cfg-preset');
      btn.type = 'button';
      btn.setAttribute('data-preset', PRESETS[p].id);
      btn.textContent = PRESETS[p].name;
      btn.addEventListener('click', (function (id) {
        return function () { applyPreset(id); };
      })(PRESETS[p].id));
      presets.appendChild(btn);
    }
    presetWrap.appendChild(presets);
    modal.appendChild(presetWrap);

    var box = el('div', 'cfg-rows');
    box.id = 'cfg-rows';
    var defs = [
      ['size', 'Tamanho'],
      ['color', 'Cor'],
      ['shadow', 'Sombra'],
      ['shadowDir', 'Posição da sombra'],
      ['shadowColor', 'Cor da sombra'],
      ['bottomPct', 'Posição na tela'],
      ['font', 'Fonte']
    ];
    for (var d = 0; d < defs.length; d++) box.appendChild(buildRow(defs[d][0], defs[d][1]));
    modal.appendChild(box);

    var reset = el('button', 'cfg-btn cfg-reset');
    reset.type = 'button';
    reset.id = 'cfg-reset';
    reset.textContent = 'Restaurar padrão';
    reset.addEventListener('click', function () {
      state.cfg = clone(DEFAULT);
      apply();
    });
    presets.appendChild(reset);      // mesma linha, encostado à direita

    root.appendChild(scrim);
  }

  function focusAt(index) {
    var list = allFocusable();
    if (!list.length) return;
    if (index < 0) index = list.length - 1;
    if (index >= list.length) index = 0;
    focusNode(list[index]);
  }

  function open() {
    if (state.open) return;
    build();
    var scrim = document.getElementById('cfg-scrim');
    if (!scrim) return;
    var video = document.getElementById('video');
    if (video && !video.paused) {
      try { video.pause(); } catch (e) { /* noop */ }
    }
    // A HUD inteira sai de cena: o modal é o assunto agora.
    try { if (window.LPChrome) window.LPChrome.hide(); } catch (e2) { /* noop */ }
    state.open = true;
    scrim.hidden = false;
    document.getElementById('player').classList.add('is-cfg-open');
    paintRows();
    paintPreview();
    focusAt(0);
  }

  function close() {
    if (!state.open) return;
    var scrim = document.getElementById('cfg-scrim');
    state.open = false;
    if (scrim) scrim.hidden = true;
    try { document.getElementById('player').classList.remove('is-cfg-open'); } catch (e) { /* noop */ }
    try { if (window.LPChrome) window.LPChrome.show(); } catch (e) { /* noop */ }
    var gear = document.getElementById('pl-cfg');
    if (gear) { try { gear.focus(); } catch (e2) { /* noop */ } }
  }

  function activate() {
    var node = current();
    if (!node) return;
    if (node.classList.contains('cfg-btn')) {
      try { node.click(); } catch (e) { /* noop */ }
      return;
    }
    // Linha: OK não muda nada (as setas mudam); dá um passo para não parecer morto.
    if (node.classList.contains('cfg-row')) adjustKey(node.getAttribute('data-key'), 1);
  }

  function adjust(delta) {
    var node = current();
    if (!node) return false;
    if (node.classList.contains('cfg-row')) {
      adjustKey(node.getAttribute('data-key'), delta);
      return true;
    }
    return false;
  }

  function move(delta) {
    var list = allFocusable();
    if (!list.length) return;
    var i = list.indexOf(current());
    focusAt(i < 0 ? 0 : i + delta);
  }

  /* ------------------------------------------------------- carrossel de presets */

  /* Tudo o que a linha de presets oferece como parada, incluindo o reset na
     extrema direita. */
  function presetStops() {
    var box = document.getElementById('cfg-presets');
    return box ? Array.prototype.slice.call(box.querySelectorAll('.cfg-btn')) : [];
  }

  function presetButtons() {
    return presetStops().filter(function (b) { return b.hasAttribute('data-preset'); });
  }

  function isPresetStop(node) {
    return !!(node && node.hasAttribute && node.hasAttribute('data-preset'));
  }

  /* ←/→ andam pelos presets (e já aplicam: o preview conta a história na hora). */
  function stepPreset(delta) {
    var list = presetStops();
    if (!list.length) return;
    var cur = current();
    var i = list.indexOf(cur);
    if (i < 0) i = 0;
    i += delta;
    if (i < 0) i = list.length - 1;
    if (i >= list.length) i = 0;
    var btn = list[i];
    if (!btn) return;
    // Parar no reset não muda nada (o OK é quem restaura); nos presets, sim.
    if (btn.hasAttribute('data-preset')) applyPreset(btn.getAttribute('data-preset'));
    focusNode(btn);
  }

  function closeButton() {
    var btn = document.getElementById('cfg-close');
    return btn && btn.offsetParent !== null ? btn : null;
  }

  function firstRow() {
    var list = rows();
    return list.length ? list[0] : null;
  }

  function activePreset() {
    var list = presetButtons();
    for (var i = 0; i < list.length; i++) if (list[i].classList.contains('is-on')) return list[i];
    return list[0];
  }

  function onKey(evt) {
    if (!state.open) return;
    var key = evt.key;
    var code = evt.keyCode;
    var handled = true;
    var node = current();
    var onPreset = !!(node && (node.getAttribute('data-preset') || node.id === 'cfg-reset'));
    var onClose = !!(node && node.id === 'cfg-close');
    var onFirstRow = !!(node && rows().indexOf(node) === 0);

    if (code === 461 || key === 'Escape') close();
    else if (onPreset && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      stepPreset(key === 'ArrowLeft' ? -1 : 1);
    } else if (onPreset && key === 'ArrowDown') {
      // Do carrossel para dentro da lista: o primeiro item é o Tamanho.
      focusNode(firstRow());
    } else if (onPreset && key === 'ArrowUp') {
      // Acima do carrossel está o X. Na TV o X não existe, então não há para onde ir.
      var x = closeButton();
      if (x) focusNode(x);
    } else if (onClose && key === 'ArrowDown') {
      focusNode(activePreset());
    } else if (onFirstRow && key === 'ArrowUp') {
      focusNode(activePreset());
    } else if (key === 'ArrowDown' || key === 'Tab') move(evt.shiftKey && key === 'Tab' ? -1 : 1);
    else if (key === 'ArrowUp') move(-1);
    else if (key === 'ArrowLeft') adjust(-1);
    else if (key === 'ArrowRight') adjust(1);
    else if (key === 'Enter' || key === ' ') activate();
    else handled = false;
    if (handled) {
      evt.preventDefault();
      if (evt.stopPropagation) evt.stopPropagation();
      if (evt.stopImmediatePropagation) evt.stopImmediatePropagation();
    }
  }

  function wire() {
    var gear = document.getElementById('pl-cfg');
    if (gear) {
      gear.addEventListener('click', function (evt) {
        evt.preventDefault();
        evt.stopPropagation();
        if (state.open) close(); else open();
      });
    }
    document.addEventListener('keydown', onKey, true);
    build();
    paintRows();
    paintPreview();
  }

  window.LPSettings = {
    open: open,
    close: close,
    isOpen: function () { return state.open; },
    /* Superfície que o app.js usa para desenhar a legenda. */
    config: function () {
      var c = state.cfg;
      return {
        size: Number(c.size) || 0,
        color: c.color || '#ffffff',
        bottomPct: c.bottomPct === undefined ? null : c.bottomPct,
        font: fontCss(c.font),
        textShadow: shadowCss(c)
      };
    }
  };

  window.LPSubs = window.LPSettings;   // nome que o app.js consulta

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      state.cfg = load();
      wire();
    });
  } else {
    state.cfg = load();
    wire();
  }
})();
