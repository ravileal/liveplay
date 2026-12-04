/*
 * Markup of the player tree, kept in one place.
 *
 * Class names and ids are the contract with `src/styles/*.css` (which came from
 * the PoC skin); the root is `.pl` inside the `.lp-root` wrapper that `mount()`
 * creates, so every selector in the sheet is scoped to the host's container.
 */

const ICONS = {
  expand: '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/>',
  compress: '<path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  play: '<path d="M8.33 5l11 7-11 7z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  // The 10 s time glyphs: two chevrons inside an 11 x 12 optical box
  // (x 6.5..17.5, y 6..18, centred on 12/12) — the same box as the play
  // triangle (11 x 14) and the close X (12 x 12) beside them, with the shared
  // 2-unit stroke of `.pl-icon svg`. They used to reach x 5..19 (14 wide),
  // which made the back button read as one oversized "<" in the row. The size
  // is the fix; nothing around the button moved.
  back: '<path d="M11.5 6L6.5 12l5 6M17.5 6l-5 6 5 6"/>',
  fwd: '<path d="M12.5 6l5 6-5 6M6.5 6l5 6-5 6"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/>' +
    '<path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3' +
    ' 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1' +
    'a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1' +
    'a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3' +
    'h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1' +
    'a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1' +
    'a1.7 1.7 0 0 0-1.5 1z"/>',
};


const SUB_ICON = '<rect class="pl-subs-frame" x="3.5" y="5" width="17" height="14" rx="3"/>' +
  '<path class="pl-subs-line" d="M7.5 14.5h3.5M13 14.5h3.5"/>';

const VOL_ICON = '<path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z"/>' +
  '<path d="M15.5 9.2a4 4 0 0 1 0 5.6M18 6.8a7.5 7.5 0 0 1 0 10.4"/>';

const VOL_MUTE_ICON = '<path d="M4 9.5h3.2L12 5.8v12.4L7.2 14.5H4z"/>' +
  '<path d="M15 8.5l7 7M22 8.5l-7 7"/>';

const RING_RADIUS = 54;
const RING_CIRC = 2 * Math.PI * RING_RADIUS;
/* The turning segment of the loading ring: about 60 degrees of the circle. It
   is a separate layer from the progress arc on purpose — one shows how much
   is downloaded, the other shows that the player is alive, and neither may
   overwrite the other. */
const RING_SPIN_LEN = RING_CIRC * 0.17;

/* `withClose` is false when the host gave no `onClose`: a close button that
   cannot close anything is worse than no button (and on the TV the remote's
   back key is the host's).

   `withFull` is false under a TV: webOS ignores the Fullscreen API in this
   context, so the button would be a control that does nothing.

   `tv` is the hard override for both: a ten-foot screen has neither control,
   so neither is in the tree at all — nothing to hide with CSS and nothing the
   D-pad can land on. The flag is honoured here, not only by the caller that
   computes `withClose`/`withFull`, so the invariant holds for every caller of
   the template. */
export function playerMarkup(options = {}) {
  const tv = options.tv === true;
  const withClose = !tv && options.withClose !== false;
  const withFull = !tv && options.withFull !== false;
  return `
<section id="player" class="pl" hidden aria-label="Player">
  <div id="pl-stage" class="pl-stage">
    <video id="video" playsinline preload="none" autoplay></video>

    <div class="pl-scrim pl-scrim-top"></div>
    <div class="pl-scrim pl-scrim-bottom"></div>

    <div id="pl-waiting" class="pl-waiting" role="status" aria-live="polite" aria-atomic="true" hidden></div>
    <div id="seek-toast" class="pl-toast" role="status" aria-live="polite" aria-atomic="true"></div>

    <header class="pl-top">
      <h2 id="player-title" class="pl-title">—</h2>
      ${withFull ? `<button id="pl-full" class="pl-icon pl-full" type="button" aria-label="Tela cheia">
        <svg class="pl-ico-expand" viewBox="0 0 24 24" aria-hidden="true">${ICONS.expand}</svg>
        <svg class="pl-ico-compress" viewBox="0 0 24 24" aria-hidden="true">${ICONS.compress}</svg>
      </button>` : ''}
      ${withClose ? `<button id="player-close" class="pl-icon pl-close" type="button" aria-label="Fechar">
        <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.close}</svg>
      </button>` : ''}
    </header>

    <div id="pl-center" class="pl-center">
      <button id="pl-big-play" class="pl-big-play" type="button" aria-label="Reproduzir">
        <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.play}</svg>
      </button>
      <div id="seek-ring" class="seek-ring" hidden aria-hidden="true">
        <svg class="seek-ring-face" viewBox="0 0 120 120" aria-hidden="true">
          <circle class="seek-ring-track" cx="60" cy="60" r="${RING_RADIUS}"></circle>
          <circle class="seek-ring-arc" cx="60" cy="60" r="${RING_RADIUS}"
                  style="stroke-dasharray:${RING_CIRC};stroke-dashoffset:${RING_CIRC}"></circle>
        </svg>
        <svg class="seek-ring-spinner" viewBox="0 0 120 120" aria-hidden="true">
          <circle class="seek-ring-spin-arc" cx="60" cy="60" r="${RING_RADIUS}"
                  style="stroke-dasharray:${RING_SPIN_LEN.toFixed(2)} ${(RING_CIRC - RING_SPIN_LEN).toFixed(2)}"></circle>
        </svg>
        <span class="seek-ring-label"></span>
      </div>
    </div>

    <footer class="pl-bottom">
      <div id="pl-pills" class="pl-pills">
        <button id="seek-skip-intro" class="pl-pill" type="button" hidden>Pular abertura</button>
        <button id="seek-next-episode" class="pl-pill pl-pill-accent" type="button" hidden>Próximo episódio</button>
      </div>

      <div id="pl-seek" class="pl-seek" role="slider" tabindex="0"
           aria-label="Progresso" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div class="pl-seek-track">
          <div id="pl-seek-buffer" class="pl-seek-buffer"></div>
          <div id="pl-seek-played" class="pl-seek-played"></div>
          <div id="pl-seek-thumb" class="pl-seek-thumb"></div>
        </div>
        <div class="pl-times">
          <span id="pl-time-now">0:00</span>
          <span id="pl-time-total">--:--</span>
        </div>
        <div id="seek-preview" class="seek-preview" hidden aria-hidden="true">
          <img id="seek-preview-img" alt="" draggable="false" hidden>
        </div>
        <div id="seek-preview-time" class="seek-preview-time" hidden aria-hidden="true">0:00</div>
      </div>

      <div class="pl-controls">
        <button id="pl-back" class="pl-icon" type="button" aria-label="Voltar 10 segundos">
          <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.back}</svg>
        </button>
        <button id="pl-play" class="pl-icon pl-play" type="button" aria-label="Reproduzir ou pausar">
          <svg class="pl-ico-play" viewBox="0 0 24 24" aria-hidden="true">${ICONS.play}</svg>
          <svg class="pl-ico-pause" viewBox="0 0 24 24" aria-hidden="true">${ICONS.pause}</svg>
        </button>
        <button id="pl-fwd" class="pl-icon" type="button" aria-label="Avançar 10 segundos">
          <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.fwd}</svg>
        </button>

        <div id="pl-vol" class="pl-vol">
          <button id="pl-mute" class="pl-icon pl-vol-btn" type="button"
                  aria-label="Silenciar" aria-pressed="false">
            <svg class="pl-ico-vol" viewBox="0 0 24 24" aria-hidden="true">${VOL_ICON}</svg>
            <svg class="pl-ico-vol-zero" viewBox="0 0 24 24" aria-hidden="true">${VOL_MUTE_ICON}</svg>
          </button>
          <div id="pl-vol-pop" class="pl-vol-pop">
            <input id="pl-volume" class="pl-vol-slider" type="range"
                   min="0" max="100" step="1" value="100"
                   aria-label="Volume" aria-valuetext="Volume 100%" tabindex="-1">
            <span id="pl-vol-tip" class="pl-vol-tip" aria-hidden="true"></span>
          </div>
        </div>

        <span class="pl-spacer"></span>

        <div id="pl-subs" class="pl-subs" hidden>
          <select id="subs-select" class="subs-select" tabindex="-1" aria-hidden="true" hidden></select>
          <div class="pl-menu-wrap">
            <button id="subs-toggle" class="pl-icon pl-subs-btn" type="button"
                    aria-label="Legenda: alternar original e PT-BR" aria-haspopup="listbox"
                    aria-expanded="false" aria-controls="subs-menu">
              <svg class="pl-ico-subs" viewBox="0 0 24 24" aria-hidden="true">${SUB_ICON}</svg>
              <span id="subs-current" class="pl-sr-only">Legendas</span>
            </button>
            <ul id="subs-menu" class="pl-menu pl-subs-menu" role="listbox" aria-label="Faixas de legenda" hidden></ul>
          </div>
        </div>

        <button id="pl-cfg" class="pl-icon pl-cfg-btn" type="button"
                aria-label="Configurações de legendas" aria-haspopup="dialog" aria-expanded="false">
          <svg class="pl-ico-gear" viewBox="0 0 24 24" aria-hidden="true">${ICONS.gear}</svg>
        </button>
      </div>

      <p id="player-hint" class="pl-hint hint" hidden></p>
      <div class="pl-actions">
        <button id="player-retry" class="btn small pl-retry" type="button" hidden>Tentar de novo</button>
      </div>
    </footer>
  </div>

  <div id="cfg-scrim" class="cfg-scrim" hidden>
    <div id="cfg-modal" class="cfg-modal" role="dialog" aria-modal="true"
         aria-label="Configurações de legendas">
      <header class="cfg-head">
        <h2 class="cfg-title">Legendas</h2>
        <button id="cfg-close" class="cfg-btn cfg-x" type="button" aria-label="Fechar">
          <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS.close}</svg>
        </button>
      </header>
      <div class="cfg-preview">
        <div id="cfg-preview-stage" class="cfg-preview-stage">
          <span id="cfg-preview-text" class="cfg-preview-text">É assim que a legenda vai aparecer no filme.</span>
        </div>
      </div>
      <div class="cfg-section">
        <span class="cfg-section-label">Presets</span>
        <div id="cfg-presets" class="cfg-presets"></div>
      </div>
      <div id="cfg-rows" class="cfg-rows"></div>
    </div>
  </div>
</section>`;
}

/* Node map for the tree above. `root` is the `<section id="player">`. */
export function collectNodes(root) {
  const $ = (id) => root.querySelector('#' + id);
  return {
    root,
    stage: $('pl-stage'),
    video: $('video'),
    waiting: $('pl-waiting'),
    toast: $('seek-toast'),
    top: root.querySelector('.pl-top'),
    title: $('player-title'),
    full: $('pl-full'),
    close: $('player-close'),
    center: $('pl-center'),
    bigPlay: $('pl-big-play'),
    ring: $('seek-ring'),
    ringArc: root.querySelector('.seek-ring-arc'),
    ringLabel: root.querySelector('.seek-ring-label'),
    bottom: root.querySelector('.pl-bottom'),
    seek: $('pl-seek'),
    seekTrack: root.querySelector('.pl-seek-track'),
    buffer: $('pl-seek-buffer'),
    played: $('pl-seek-played'),
    thumb: $('pl-seek-thumb'),
    timeNow: $('pl-time-now'),
    timeTotal: $('pl-time-total'),
    preview: $('seek-preview'),
    previewImg: $('seek-preview-img'),
    previewTime: $('seek-preview-time'),
    pills: $('pl-pills'),
    skipIntro: $('seek-skip-intro'),
    nextEpisode: $('seek-next-episode'),
    play: $('pl-play'),
    back: $('pl-back'),
    fwd: $('pl-fwd'),
    vol: $('pl-vol'),
    mute: $('pl-mute'),
    volPop: $('pl-vol-pop'),
    volSlider: $('pl-volume'),
    volTip: $('pl-vol-tip'),
    subs: $('pl-subs'),
    subsSelect: $('subs-select'),
    subsToggle: $('subs-toggle'),
    subsMenu: $('subs-menu'),
    subsCurrent: $('subs-current'),
    cfg: $('pl-cfg'),
    cfgScrim: $('cfg-scrim'),
    cfgModal: $('cfg-modal'),
    cfgClose: $('cfg-close'),
    cfgPresets: $('cfg-presets'),
    cfgRows: $('cfg-rows'),
    cfgPreviewStage: $('cfg-preview-stage'),
    cfgPreviewText: $('cfg-preview-text'),
    hint: $('player-hint'),
    retry: $('player-retry'),
  };
}
