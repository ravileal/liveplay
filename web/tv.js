/* Navegação por setas na estante (modo TV / "Controle").
   A tela não tem mouse: as setas movem um cursor de cartão em cartão, OK dá
   play no episódio em foco e o botão voltar do controle fecha o player. */
(function () {
  'use strict';

  var idx = 0;
  var lastHash = '';

  function body() { return document.body; }
  function active() { return !!body() && body().classList.contains('view-tv'); }
  function grid() { return document.getElementById('torrents'); }

  function playerOpen() {
    var p = document.getElementById('player');
    return !!(p && !p.hidden);
  }

  function cards() {
    var g = grid();
    if (!g || !g.children) return [];
    var out = [];
    for (var i = 0; i < g.children.length; i++) {
      var el = g.children[i];
      if (el && el.classList && el.classList.contains('torrent')) out.push(el);
    }
    return out;
  }

  /* Quantas colunas a grade tem agora — o pulo de ↑/↓ depende do layout real. */
  function columns() {
    var g = grid();
    if (!g) return 1;
    var t = '';
    try { t = String(window.getComputedStyle(g).gridTemplateColumns || ''); } catch (e) { t = ''; }
    var parts = t.split(' ').filter(function (v) { return v && v !== 'none'; });
    return parts.length > 0 ? parts.length : 1;
  }

  function paint(scroll) {
    var list = cards();
    if (!list.length) return;
    if (idx < 0) idx = 0;
    if (idx >= list.length) idx = list.length - 1;
    for (var i = 0; i < list.length; i++) {
      list[i].classList.toggle('is-cursor', i === idx);
    }
    var el = list[idx];
    if (scroll && el && el.scrollIntoView) {
      try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); }
      catch (e) { try { el.scrollIntoView(); } catch (e2) { /* noop */ } }
    }
  }

  /* Mantém o cursor no mesmo torrent quando a lista é republicada. */
  function refresh() {
    if (!active()) {
      var all = cards();
      for (var i = 0; i < all.length; i++) all[i].classList.remove('is-cursor');
      return;
    }
    var list = cards();
    if (lastHash) {
      for (var j = 0; j < list.length; j++) {
        var link = list[j].querySelector && list[j].querySelector('.t-poster');
        if (link && link.getAttribute('data-hash') === lastHash) { idx = j; break; }
      }
    }
    if (idx >= list.length) idx = Math.max(0, list.length - 1);
    paint(false);
  }

  function hashOf(el) {
    var link = el && el.querySelector ? el.querySelector('.t-poster') : null;
    return link ? String(link.getAttribute('data-hash') || '') : '';
  }

  function move(dx, dy) {
    var list = cards();
    if (!list.length) return;
    var cols = columns();
    var next = idx;
    if (dx) next = idx + dx;
    if (dy) next = idx + dy * cols;
    if (next < 0) next = 0;
    if (next > list.length - 1) next = list.length - 1;
    if (next === idx) return;
    idx = next;
    lastHash = hashOf(list[idx]);
    paint(true);
  }

  function play() {
    var list = cards();
    if (!list.length) return;
    var hash = hashOf(list[idx]);
    if (!hash) return;
    if (window.LPHome && window.LPHome.play) window.LPHome.play(hash);
  }

  function onKey(evt) {
    if (!active() || playerOpen()) return;      // o player tem o seu próprio teclado
    var key = evt.key;
    var code = evt.keyCode;
    if (code === 461 || key === 'Escape') return;

    var handled = true;
    if (key === 'ArrowRight') move(1, 0);
    else if (key === 'ArrowLeft') move(-1, 0);
    else if (key === 'ArrowDown') move(0, 1);
    else if (key === 'ArrowUp') move(0, -1);
    else if (key === 'Enter' || key === ' ' || key === 'Spacebar') play();
    else handled = false;

    if (handled) {
      evt.preventDefault();
      if (evt.stopPropagation) evt.stopPropagation();
    }
  }

  function onClose() { paint(true); }

  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', function () { paint(false); });

  window.LPTv = {
    refresh: refresh,
    focus: function (i) { idx = i | 0; paint(true); },
    index: function () { return idx; }
  };

  // O player avisa quando fecha: o cursor volta a valer.
  function bindPlayer() {
    if (!window.LP || !window.LP.on) { window.setTimeout(bindPlayer, 200); return; }
    window.LP.on('close', onClose);
  }
  bindPlayer();
})();
