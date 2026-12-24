/*
 * Subtitles: the track menu, the translation hand-off and the caption layer.
 *
 * The caption layer is ours on purpose. The native cue box is painted at the
 * bottom of the <video> element; in mobile portrait that element is
 * letterboxed inside a full-height stage, so the text lands on the screen edge
 * behind the chrome and the viewer sees nothing even though `activeCues` is
 * correct. We parse the WebVTT ourselves and paint from `video.currentTime`.
 *
 * The translated rendition is published in the menu long before its document
 * exists (one strict whole-file translation pass, measured in minutes). The
 * layer never paints the original document as a stand-in: it loads the live
 * block of translated fragments around the playhead (every fragment must
 * answer 200) and shows a loading state until that block resolves, prefetching
 * the next block in the background. Only after the block retry budget is
 * exhausted does the unavailable notice appear and the original document
 * become eligible as a fallback. When the whole-file document lands it takes
 * over where the video is.
 */

import { parseVtt, cueAt } from './vtt.js';
import { parseSubtitlePlaylist, segmentsFor, mergeCues } from './subplaylist.js';
import {
  SEGMENT_READ_MS,
  segmentCadence,
  documentRetryOpen,
  documentRetryRemaining,
  LIST_RETRY_MS,
  createListWait,
  noteListProgress,
  listWaitOpen,
  listCadence,
} from './subbudget.js';

const SUBS_TICK_MS = 250;
/* A subtitle document is written on demand by the segmenter (and translated on
   the way for the auto rendition): a 503 means "not yet", never "no subtitle".
   The document is retried while it is still the chosen track, with backoff, so
   the caption layer never stays empty because the first ask was too early. */
const DOC_RETRY_MS = 400;
const DOC_RETRY_MAX_MS = 4000;
/* A document that never arrives — or arrives empty, which is the same thing for
   the picture — stops being retried after this many tries: a row stuck in
   "pendente" forever is a lie, and the viewer has to be told. */
const DOC_RETRY_TRIES = 12;
/* The translated document is a different animal: one strict pass over the whole
   file, minutes long, while the original is already on screen. Measured at
   22 m 43 s, so it is bounded by a wall-clock deadline (subbudget.js) instead
   of a try count: a count covered the pass by a slim margin and could run out
   between two reads while the document was about to land. */
const DOC_RETRY_MAX_TRANSLATED_MS = 8000;
/* Automatic translation requests per mount, across every window (download,
   completion, list retries). A server that keeps answering "not yet" gets a few
   chances and then the original track stays. */
const ASK_MAX = 6;
/* The original fallback, eligible only after the translated block retry budget
   is exhausted (spec 45): its own document can also be a moment late (the
   segmenter writes it on demand), so it is retried a few times on a short
   backoff. */
const FALLBACK_RETRY_MS = 700;
const FALLBACK_RETRY_MAX_MS = 4000;
const FALLBACK_RETRY_TRIES = 10;
/* Translated fragments read per request. The read cadence and its ceiling live
   in subbudget.js: the window covers ~16 s of video, and a fresh read while the
   playhead is outside it keeps the picture ahead of the viewer without
   hammering the host. */
const SEGMENT_WINDOW = 4;
const SEGMENT_HEADROOM = 6;
const NOTICE_UNAVAILABLE = 'Tradução automática indisponível — usando a legenda original';
const NOTICE_NO_DOCUMENT = 'Legenda ainda não disponível — tente outra faixa';
const NOTICE_HEAD_STALLED = 'Download parado — a legenda aparece quando ele voltar';
const NOTICE_TRANSLATING = 'Traduzindo…';
/* The live translated block is assembled before anything is painted: every
   fragment around the playhead must answer 200. A transient refusal keeps the
   loading state and retries only the fragments that have not answered yet, on
   this bounded backoff. Once the budget ends the viewer gets the durable
   unavailable notice and only then the original document may stand in. */
const BLOCK_LOADING = 'Traduzindo…';
const BLOCK_RETRY_MS = 250;
const BLOCK_RETRY_MAX_MS = 2000;
const BLOCK_RETRY_TRIES = 5;
const BLOCK_PREFETCH_DELAY_MS = 50;
const BLOCK_REFRESH_MS = 200;
const BLOCK_REFRESH_MAX_MS = 2000;
const BLOCK_TARGET_TOLERANCE = 8;
const CAPTION_FONT = 'clamp(17px, 2.4vh, 34px)';
const CAPTION_FONT_BIG = 'clamp(24px, 3.4vh, 52px)';
const CAPTION_SHADOW = '0 0 3px #000, 0 0 7px rgba(0, 0, 0, 0.85), ' +
  '2px 2px 3px #000, -2px 2px 3px #000, 2px -2px 3px #000, -2px -2px 3px #000';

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
    listKey: '',
    cache: {},
    doc: null,
    // The selected track, optimistically (the menu and the button follow it at
    // once); `doc.id` is the CONFIRMED one — the document that arrived.
    choice: null,
    choiceKey: null,
    pending: '',
    ctrl: null,
    retryTimer: null,
    retryDelay: 0,
    listTimer: null,
    // The list wait as data (subbudget.js): while the download moves, the
    // wait stays open; a download that has not moved for `LIST_STALL_MS`
    // closes it. `listGaveUp` remembers that it was closed, so progress
    // returning can re-open it instead of leaving the menu gone for good.
    listWait: createListWait(),
    listGaveUp: false,
    asked: false,
    asks: 0,
    // A 409 (no text track / no translator) is final for this mount: nothing
    // the player does next changes it. The completion of the download clears it
    // once (`onDownloadComplete`).
    final: false,
    // '' | 'pending' | 'answered' | 'transient' | 'refused' — what the last
    // automatic request came back with, so the completion of the download knows
    // whether asking again can change anything.
    askOutcome: '',
    translatePending: null,
    // A message the viewer has to see (translator down, caption document never
    // arriving). Painted on the menu and on the player's hint, and cleared the
    // moment the situation stops being true.
    notice: '',
    docTries: 0,
    aborted: false,
    timer: null,
    layer: null,
    note: null,
    painted: null,
    // The original document, eligible only after the block retry budget is
    // exhausted: `{ id, cues }`, with its own read/retry state. Normal loading
    // paints the translated block or the loading state, never this original.
    fallback: null,
    fbTarget: '',
    fbPending: '',
    fbTimer: null,
    fbTries: 0,
    fbDelay: 0,
    // Live translated blocks (spec 45): resolved windows around the playhead,
    // the job currently loading the block the viewer needs and one background
    // prefetch of the next block. `epoch` invalidates late answers after a
    // track change, seek elsewhere or the translated document taking over.
    blk: {
      epoch: 0,
      blocks: [],
      rows: null,
      primary: null,
      prefetch: null,
      prefetchTimer: null,
      refreshTimer: null,
      refreshDelay: 0,
      failed: false,
    },
    // Embedded rendition cues (a partial file whose whole document is not
    // writable yet): `{ cues, from, until }`. A bridge to the document.
    seg: null,
    segBusy: false,
    segAt: 0,
    // Read cadence of the bridge: fast while the fragments keep covering the
    // playhead, backing off on reads that bring nothing new. There is no read
    // count any more — only the translated-document deadline closes it.
    segDelay: SEGMENT_READ_MS,
    segClosed: false,
    // When the chosen translated document started being waited for. The retry
    // budget is a deadline measured from here, not a number of tries.
    docWaitAt: 0,
    // '' | NOTICE_TRANSLATING — the line while the translated block is loading.
    // It never describes the original as a stand-in; the durable notice below
    // always wins over it.
    noticeLive: '',
    // 'off' | 'on': whether the pt-BR rendition is the one in use. There is no
    // host option any more; the file's own tracks (and the download) decide.
    translation: 'off',
    progress: { known: false, complete: false, percentDone: 0 },
    // The caption style as the settings modal left it (null: the built-in one).
    style: null,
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

  /* The engine's predicate, token for token (`_is_portuguese` in
     `app/stream.py`): the language tag **and** the stream title are split into
     whole tokens, so `pt-BR`, `por`, `pob`, `pb`, `bra` and titles such as
     "Brazilian_CR" or "Portuguese[BR]" all count as Portuguese. Matching only
     the `lang` prefix left the file's own pt-BR track unrecognised and the
     player translated an English one on top of it. */
  const PT_TAGS = ['pt', 'ptbr', 'por', 'pob', 'pb', 'bra'];
  const PT_TITLE_WORDS = ['portug', 'brazil', 'brasil'];

  function isPortuguese(track) {
    if (!track) return false;
    const fields = String(track.lang || '') + ' ' +
      String(track.title || track.label || '');
    const tokens = fields.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (tokens.some((tok) => PT_TAGS.indexOf(tok) >= 0)) return true;
    return tokens.some((tok) => PT_TITLE_WORDS.some((word) => tok.indexOf(word) >= 0));
  }

  function nativePortuguese(tracks) {
    for (let i = 0; i < tracks.length; i++) {
      if (!tracks[i].translated && isPortuguese(tracks[i])) return tracks[i];
    }
    return null;
  }

  function translatedTrack(tracks) {
    for (let i = 0; i < tracks.length; i++) if (tracks[i].translated) return tracks[i];
    return null;
  }

  /* The file's own pt-BR track first (nothing is translated over it), then the
     server's auto rendition, then the first one. */
  function defaultId(tracks) {
    const native = nativePortuguese(tracks);
    if (native) return String(native.id);
    for (let i = 0; i < tracks.length; i++) if (tracks[i].translated) return String(tracks[i].id);
    return tracks.length ? String(tracks[0].id) : '';
  }

  function resolveChoice(tracks) {
    if (!tracks.length) return '';
    const native = nativePortuguese(tracks);
    if (state.choice) {
      if (byId(state.choice)) return String(state.choice);
      for (let i = 0; i < tracks.length; i++) {
        if (state.choiceKey && trackKey(tracks[i]) === state.choiceKey) return String(tracks[i].id);
      }
    }
    // The viewer's remembered row is gone: never land on the translation when
    // the file now carries its own pt-BR track.
    if (native) return String(native.id);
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

  /* One message at a time, in the two places the viewer looks: the subtitle
     menu (durable — it is rebuilt on every list, so it is re-painted from
     `state.notice`) and the player's hint (immediate). An empty string clears
     both. */
  function setNotice(text) {
    const message = String(text || '');
    if (state.notice === message) return;
    state.notice = message;
    paintNotice();
    if (ctx.ui && typeof ctx.ui.setHint === 'function') ctx.ui.setHint(message);
  }

  /* The transient line while the translated block is loading ("Traduzindo…"),
     never a claim that the original is standing in. It lives on its own
     element above the caption
     rather than on the player's hint: the engine writes that hint on every
     manifest and fragment event, and a status line that disappears on the next
     fragment is not a notice. The menu shows it too, after the durable one. */
  function setLiveNotice(text) {
    const message = String(text || '');
    if (state.noticeLive === message) return;
    state.noticeLive = message;
    paintNotice();
    paintNote();
  }

  function noteText() {
    return state.notice || state.noticeLive || '';
  }

  function paintNotice() {
    const menu = nodes.subsMenu;
    if (!menu) return;
    const older = menu.querySelector('.pl-menu-note');
    if (older && older.parentNode) older.parentNode.removeChild(older);
    const text = noteText();
    if (!text || !state.tracks.length) return;
    // Not a `.pl-menu-item` on purpose: it is not a choice, so the focus walk,
    // the selection mark and the "pendente" dots must never land on it.
    const note = ctx.doc.createElement('li');
    note.className = 'pl-menu-note';
    note.setAttribute('role', 'note');
    note.textContent = text;
    menu.appendChild(note);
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
    off.setAttribute('tabindex', '-1');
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
      // Focusable: `openMenu()` puts the focus on the current track, and an
      // <li> without tabindex swallows that focus and leaves it on the body.
      row.setAttribute('tabindex', '-1');
      const name = ctx.doc.createElement('span');
      name.className = 'pl-menu-text';
      name.textContent = labelOf(track, counts[String(track.label || track.title || '')] > 1);
      row.appendChild(name);
      // The row of a switch that is still loading: three dots that sit on the
      // text's optical centre (`.pl-pending`, CSS) — the row never changes
      // height, and `markSelection()` shows them only while it is pending.
      const dots = ctx.doc.createElement('span');
      dots.className = 'pl-pending';
      dots.setAttribute('aria-hidden', 'true');
      for (let d = 0; d < 3; d++) dots.appendChild(ctx.doc.createElement('i'));
      row.appendChild(dots);
      listen(row, 'click', () => choose(String(track.id)));
      menu.appendChild(row);
    }
    ctx.ui.markSelection();
    // The menu is rebuilt from scratch: the message (translator down, captions
    // not available) rides along at its foot.
    paintNotice();
  }

  /* ------------------------------------------------------------- derivation */

  function listKeyOf(tracks) {
    return tracks.map((t) => String(t.id) + '|' + String(t.label || '') + '|' +
      (t.translated ? '1' : '0')).join('\u0001');
  }

  /* The engine's torrent poll: how far the download is. It no longer decides
     *whether* the file may be translated — the rule below is the absence of a
     Portuguese track, during the download and after it. It only decides when a
     refused or "not yet" answer gets a second chance: the moment the file
     finishes, the probe reads a whole file and the translator that was off may
     be back. It is also what the list wait reads: the download moving is the
     reason to keep asking. */
  function setProgress(progress) {
    const was = state.progress;
    const p = progress || {};
    state.progress = {
      known: p.known === true,
      complete: p.complete === true,
      percentDone: Number(p.percentDone) || 0,
      rate: Number(p.rate) || 0,
      // The rate only counts while the torrent is actually downloading; a
      // paused one keeps its last number on the wire (engine.js).
      downloading: p.downloading !== false,
    };
    const moved = noteListProgress(state.listWait, state.progress, Date.now());
    // A stalled download that starts moving again is the reason to wait
    // coming back: the menu returns by itself, with no reopen by the viewer.
    if (moved && state.listGaveUp) {
      state.listGaveUp = false;
      if (state.notice === NOTICE_HEAD_STALLED) {
        setNotice('');
        setLiveNotice('');
      }
      if (!state.tracks.length && !state.listTimer) load();
    }
    if (state.progress.complete && !was.complete) onDownloadComplete();
  }

  /* The download is over. A list that never filled gets one last read: with
     every byte on disk the probe has a real answer, so "not yet" ends here
     whatever the wait decided. When the list is already there, re-open the
     translation window only if a previous answer can actually change: an
     unanswered or in-flight ask will happen on its own (the list path asks
     without looking at the download), and an accepted one has already
     published the rendition. */
  function onDownloadComplete() {
    if (!state.tracks.length) {
      state.listGaveUp = false;
      if (state.notice === NOTICE_HEAD_STALLED) setNotice('');
      load();
      return;
    }
    if (nativePortuguese(state.tracks) || translatedTrack(state.tracks)) return;
    if (state.askOutcome !== 'transient' && state.askOutcome !== 'refused') return;
    if (state.asks >= ASK_MAX) return;
    state.asked = false;
    state.final = false;
    setNotice('');
    load();
  }

  /* The rule the viewer asked for: translate **if and only if** the file has no
     Portuguese track — with the same lang/title predicate on both sides. The old
     guard returned false as soon as `percentDone` reached 1, so an episode whose
     subtitle probe could not read the head while it was arriving (or one opened
     after the download had already finished) never asked at all and stayed
     without captions. The download is not a condition of the rule any more. */
  function shouldAskTranslation() {
    if (state.translatePending || state.asked || state.final) return false;
    if (state.asks >= ASK_MAX) return false;
    if (!state.tracks.length) return false;
    if (nativePortuguese(state.tracks) || translatedTrack(state.tracks)) return false;
    return true;
  }

  /* `POST …/translate` — the automatic rendition. Idempotent and de-duplicated
     on purpose: a second selection never fires a second request. An answer is
     one of three things, and each has its own consequence:

       - 200 `{enabled:true}` — the rendition is published, the list is read
         again and the new track is selected;
       - 503 — "not yet": the probe has not read the head, so the list retry (or
         the completion of the download) asks again, up to `ASK_MAX`;
       - 409 — final for this file: `no_text_track` (nothing to translate) or
         `translator_unavailable`/`local_translator_unavailable`, which the
         viewer is told about while the original track stays selected. */
  function askTranslation(gen) {
    if (state.translatePending) return state.translatePending;
    if (state.asked) return Promise.resolve(false);
    state.asked = true;
    state.asks++;
    state.askOutcome = 'pending';
    const endpoint = translateEndpoint();
    state.translatePending = api.post(endpoint.path, endpoint.body).then((data) => {
      state.translation = data && data.enabled === true ? 'on' : 'off';
      state.askOutcome = state.translation === 'on' ? 'answered' : 'refused';
      if (state.askOutcome === 'answered') setNotice('');
      return state.translation === 'on';
    }).catch((err) => {
      state.translation = 'off';
      const status = Number(err && err.status) || Number((/http (\d+)/.exec(String((err && err.message) || '')) || [])[1]) || 0;
      const code = String((err && err.code) || '');
      if (status === 503) {
        // The probe has not read the head yet: while the file is still coming
        // down that is "not yet", so the next list retry asks again.
        state.askOutcome = 'transient';
        if (state.asks < ASK_MAX) state.asked = false;
        return false;
      }
      state.askOutcome = 'refused';
      state.final = true;
      // `no_text_track` is not a fault to report — the file simply has nothing
      // to translate. Everything else (translator off or down, an unexpected
      // answer) leaves the viewer with the original track and a reason, instead
      // of a row that spins forever.
      setNotice(code === 'no_text_track' ? '' : NOTICE_UNAVAILABLE);
      return false;
    }).then((on) => {
      state.translatePending = null;
      return on;
    });
    return state.translatePending;
  }

  function enableTranslation() {
    return askTranslation(state.gen);
  }

  function clearListRetry() {
    if (state.listTimer) clearTimeout(state.listTimer);
    state.listTimer = null;
  }

  /* The list is empty because the probe has not read the head of the file yet.
     The wait is closed by staleness, never by a count (subbudget.js): while the
     download moves it stays open — minutes if that is what the head takes —
     and a download that has not moved for `LIST_STALL_MS` ends it, with a
     message instead of a menu that silently never appears. */
  function scheduleListRetry(gen) {
    if (state.listTimer) return;
    const p = state.progress;
    // A finished download whose probe still reads no tracks is a verdict, not
    // a wait: the file is whole on disk and its stream layout will not change.
    if (p.known && p.complete) return;
    if (!listWaitOpen(state.listWait, Date.now())) { giveUpList(); return; }
    const delay = state.listWait.delay || LIST_RETRY_MS;
    state.listWait.delay = listCadence(delay, false);
    state.listTimer = setTimeout(() => {
      state.listTimer = null;
      if (gen !== state.gen) return;
      load();
    }, delay);
    // A retry must never be the reason a Node process refuses to exit (the
    // tests and any headless host): in a browser there is no `unref`, so the
    // timer behaves as usual.
    if (state.listTimer && typeof state.listTimer.unref === 'function') state.listTimer.unref();
  }

  /* The download stopped moving before the probe could read the head: the menu
     cannot appear, and a spinner-less empty menu would look like "this file has
     no subtitles". The viewer is told why, and the message is not the end — a
     download that moves again re-opens the wait and clears it. */
  function giveUpList() {
    clearListRetry();
    state.listGaveUp = true;
    state.listWait.delay = LIST_RETRY_MS;
    if (!state.tracks.length) {
      nodes.subs.hidden = true;
      setNotice(NOTICE_HEAD_STALLED);
      // The player's hint is rewritten by the engine on every manifest and
      // segment event, so the reason lives on our own line too.
      setLiveNotice(NOTICE_HEAD_STALLED);
    }
  }

  /* The list, the (single) automatic translation request and the choice.
     `translate` is no longer a host option: the file's own pt-BR track — tag
     or title, the engine's predicate — is the main one and **nothing** is
     translated; without one, the pt-BR rendition is selected automatically. */
  function load() {
    const gen = ++state.gen;
    cancelDoc();
    clearListRetry();
    return api.json(listPath()).then((data) => {
      if (gen !== state.gen) return;
      applyList(data, gen);
    }).catch(() => {
      if (gen !== state.gen) return;
      state.tracks = [];
      renderMenu();
      // A probe that has not read the head of the file yet: the menu comes
      // back on the next retry, never as an error.
      scheduleListRetry(gen);
    });
  }

  function applyList(data, gen) {
    const tracks = (data && Array.isArray(data.tracks) ? data.tracks : [])
      .filter((t) => t && t.id !== undefined);
    const key = listKeyOf(tracks);
    if (key !== state.listKey) {
      state.listKey = key;
      state.cache = {};
    }
    state.tracks = tracks;
    renderMenu();
    if (!state.tracks.length) {
      nodes.subs.hidden = true;
      scheduleListRetry(gen);
      return;
    }
    // Tracks arrived: the stall message (if any) stops being true.
    state.listGaveUp = false;
    state.listWait.delay = LIST_RETRY_MS;
    if (state.notice === NOTICE_HEAD_STALLED) {
      setNotice('');
      setLiveNotice('');
    }

    const native = nativePortuguese(state.tracks);
    if (native) {
      // The file's own pt-BR track: nothing is translated over it.
      state.translation = 'off';
      state.final = false;
      setNotice('');
      choose(String(native.id));
      return;
    }
    const auto = translatedTrack(state.tracks);
    if (auto) {
      state.translation = 'on';
      state.final = false;
      setNotice('');
      choose(String(auto.id));
      return;
    }
    state.translation = 'off';
    if (!shouldAskTranslation()) {
      pickDefault();
      return;
    }
    askTranslation(gen).then((on) => {
      if (gen !== state.gen) return;
      if (on) { load(); return; }               // re-list with the rendition published
      pickDefault();
      if (!state.asked) scheduleListRetry(gen);
    });
  }

  function pickDefault() {
    if (!state.tracks.length) return;
    const chosen = resolveChoice(state.tracks);
    if (chosen) choose(chosen);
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
      cancelDoc();
      stopStandby();
      setLiveNotice('');
      state.choice = '';
      state.choiceKey = null;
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
    // A track that is not the translation has nothing to stand in for and no
    // translated block: leaving the translation clears its loading state, jobs
    // and prefetch before the native document is painted.
    if (!track.translated) {
      const wasTranslated = isTranslatedId(state.choice);
      stopStandby();
      setLiveNotice('');
      if (wasTranslated) clear();
    }
    const same = String(state.choice) === value;
    // Selecting the row that is already confirmed is a no-op; selecting the
    // one that is still loading must not fire a second request.
    if (same && state.doc && String(state.doc.id) === value) { ctx.ui.markSelection(); return; }
    if (same && state.pending === value) return;
    if (!same) {
      // Another track: its document wait, its retry schedule, its live blocks
      // and its fragment bridge all start from zero.
      state.docTries = 0;
      state.docWaitAt = 0;
      state.retryDelay = 0;
      resetSegmentBridge();
      clearTranslatedBlocks();
    }
    state.choice = value;
    state.choiceKey = trackKey(track);
    try { nodes.subsSelect.value = value; } catch (e) { /* option may be newer */ }
    nodes.subsSelect.hidden = false;
    nodes.subs.classList.add('is-on');
    ctx.ui.markSelection();

    if (state.cache[value]) {
      cancelDoc();
      confirm(value, state.cache[value]);
      return;
    }
    // The previous document belongs to another track: its cues leave the
    // screen now and its request is aborted, so only the last selection lives.
    if (state.doc && String(state.doc.id) !== value) { state.doc = null; clear(); }
    fetchDoc(value);
  }

  /* The chosen track's document. There is exactly one live request: a new
     selection aborts the old one, and a late answer for a track nobody chose
     is dropped. Confirmation is the document arriving **with cues** — never a
     timer, and never an empty body: a 200 with nothing in it is the segmenter
     (or the translator) not having written the file yet, and marking the row
     confirmed would leave a checked track with no caption on screen. */
  function fetchDoc(value) {
    const gen = state.gen;
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    if (state.ctrl && typeof state.ctrl.abort === 'function') {
      try { state.ctrl.abort(); } catch (e) { /* noop */ }
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    state.ctrl = ctrl;
    state.pending = value;
    ctx.ui.markSelection();
    const init = ctrl ? { signal: ctrl.signal } : undefined;
    // A translated document is a whole-file pass; the original document and the
    // already translated fragments start now, so the caption layer is never
    // left empty while it is written.
    if (isTranslatedId(value)) startStandby(gen);
    // The deadline of a translated document runs from its first ask, never
    // from the latest retry: a retry loop must not extend the wait forever.
    if (isTranslatedId(value) && !state.docWaitAt) state.docWaitAt = Date.now();
    api.text(docPath(value), init).then((body) => {
      if (gen !== state.gen || String(state.choice) !== value) return;
      if (state.ctrl !== ctrl) return;          // a newer switch took over
      const cues = parseVtt(body);
      if (!cues.length) {
        // Not a subtitle document yet. Retried like a 503, and never confirmed:
        // an empty document is not a success.
        scheduleDocRetry(gen, value);
        return;
      }
      state.cache[value] = cues;
      confirm(value, cues);
    }).catch((err) => {
      if (gen !== state.gen || String(state.choice) !== value) return;
      if (state.ctrl !== ctrl) return;
      if (err && (err.name === 'AbortError' || err.aborted)) return;
      // 503 while the segmenter writes the (translated) document: the track
      // stays pending and the clock keeps retrying — the caption layer used to
      // stay empty forever because the first ask was the only one.
      scheduleDocRetry(gen, value);
    });
  }

  /* How long the chosen document is waited for. A translated one is a single
     strict pass over the whole file — minutes, not seconds — and while it runs
     the original is already on screen. It is therefore bounded by a wall-clock
     deadline (subbudget.js), never by a try count: the measured 22 m 43 s pass
     left a count covering it by a slim margin, and a count that ran out between
     two reads threw away a document that was about to land. The original
     document keeps the short count: the segmenter writes it in seconds, and a
     row that never ends is worse than the truth. */
  function docRetryCap() {
    return isTranslatedId(state.choice) ? DOC_RETRY_MAX_TRANSLATED_MS : DOC_RETRY_MAX_MS;
  }

  function scheduleDocRetry(gen, value) {
    if (state.retryTimer) return;
    const translated = isTranslatedId(state.choice);
    if (translated) {
      if (!state.docWaitAt) state.docWaitAt = Date.now();
      if (!documentRetryOpen(state.docWaitAt, Date.now())) { giveUpDocument(value); return; }
    } else if (state.docTries >= DOC_RETRY_TRIES) {
      giveUpDocument(value);
      return;
    }
    const delay = state.retryDelay || DOC_RETRY_MS;
    state.retryDelay = Math.min(docRetryCap(), Math.round(delay * 1.6));
    state.docTries++;
    // A translated wait never sleeps past its deadline: the timer is clamped to
    // the remaining time, so the last read lands exactly at the deadline and a
    // pass that ends just inside the window is still adopted. The next schedule
    // after that read is the one that gives up.
    const wait = translated
      ? Math.min(delay, documentRetryRemaining(state.docWaitAt, Date.now()))
      : delay;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      if (gen !== state.gen || String(state.choice) !== value) return;
      fetchDoc(value);
    }, wait);
    if (state.retryTimer && typeof state.retryTimer.unref === 'function') state.retryTimer.unref();
  }

  /* The document never came, or kept coming empty. The row stops being
     "pendente" — a spinner that never ends is worse than the truth — and the
     viewer is told what is actually on screen: the original, when it could be
     read, or nothing at all. The counters go back to zero so a deliberate
     re-selection gets a fresh window; nothing retries on its own after this. */
  function giveUpDocument(value) {
    const translated = isTranslatedId(value);
    state.pending = '';
    state.ctrl = null;
    state.retryDelay = 0;
    state.docTries = 0;
    state.docWaitAt = 0;
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    // The whole-file wait is the bridge's horizon too: past its deadline there
    // is nothing left to read fragments for on this mount.
    if (translated) state.segClosed = true;
    if (String(state.choice) === String(value)) {
      // A live block on screen (or a persistent block failure already
      // announced) is the truth; only a truly empty track gets the no-document
      // line.
      const live = isTranslatedId(value) && (state.blk.blocks.length > 0 || state.blk.failed);
      setNotice(live ? (state.blk.failed ? NOTICE_UNAVAILABLE : '')
        : (state.seg ? '' : (state.fallback ? NOTICE_UNAVAILABLE : NOTICE_NO_DOCUMENT)));
    }
    ctx.ui.markSelection();
  }

  function confirm(value, cues) {
    state.pending = '';
    state.ctrl = null;
    state.retryDelay = 0;
    state.docTries = 0;
    state.docWaitAt = 0;
    if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
    state.doc = { id: value, cues };
    // The document is the truth in full: the fallback, the blocks/prefetch and
    // the fragments read for a stretch of the file step aside.
    stopStandby();
    setLiveNotice('');
    if (state.notice === NOTICE_NO_DOCUMENT) setNotice('');
    if (isTranslatedId(value) && state.notice === NOTICE_UNAVAILABLE) setNotice('');
    paint();
    ctx.ui.markSelection();
  }

  function cancelDoc() {
    if (state.ctrl && typeof state.ctrl.abort === 'function') {
      try { state.ctrl.abort(); } catch (e) { /* noop */ }
    }
    state.ctrl = null;
    state.pending = '';
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    state.retryDelay = 0;
    state.docTries = 0;
  }

  /* Enter/OK on the subtitle button: original <-> pt-BR when the server
     published that pair, otherwise cycle Off -> first track -> next track. */
  function pair() {
    let translated = null;
    for (let i = 0; i < state.tracks.length; i++) {
      const track = state.tracks[i];
      if (!track || track.id === undefined || !track.translated) continue;
      translated = track;
      break;
    }
    const pick = originalOf(state.tracks);
    if (!translated || !pick) return null;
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

  /* What the menu and the button mark: the selected track at once (the
     optimistic step), while `confirmedId()` is the track whose document has
     already arrived. */
  function activeId() {
    return String(state.choice || '');
  }

  function confirmedId() {
    if (state.doc && state.doc.id !== undefined && state.doc.id !== null) {
      return String(state.doc.id);
    }
    return '';
  }

  function pendingId() {
    return String(state.pending || '');
  }

  /* ------------------------------------------------- the original standby */

  function isTranslatedId(id) {
    const track = byId(id);
    return !!(track && track.translated);
  }

  /* The original the standby is read from: the same pick `pair()` makes —
     English first, never a forced or SDH cue track. */
  function originalOf(tracks) {
    const list = Array.isArray(tracks) ? tracks : state.tracks;
    let pick = null;
    for (let i = 0; i < list.length; i++) {
      const track = list[i];
      if (!track || track.id === undefined || track.translated) continue;
      const label = String(track.title || track.label || '').toLowerCase();
      if (label.indexOf('forced') >= 0 || label.indexOf('sdh') >= 0) continue;
      if (String(track.lang || '').toLowerCase().indexOf('en') === 0) return track;
      if (!pick) pick = track;
    }
    return pick;
  }

  function hlsDir() {
    return isLocal
      ? '/hls/local/' + enc(target.ref)
      : '/hls/' + enc(target.hash) + '/' + target.index;
  }

  /* The segmented rendition the engine writes for the track it picked. The
     translation publishes its own (`index_vtt_pt.m3u8`, fragments
     `*.pt.vtt`); the embedded track the remuxer chose has the plain one
     (`index_vtt.m3u8`, fragments `vttNNNNN.vtt`). Reading it is what lets the
     caption layer follow a download for a file that already carries pt-BR:
     the whole-file document of a partial file cannot be written (ffmpeg reads
     into the part that is not there yet) and answers 503 for minutes. */
  function segmentPlaylistPath(kind) {
    return hlsDir() + (kind === 'translated' ? '/index_vtt_pt.m3u8' : '/index_vtt.m3u8');
  }

  /* Which rendition belongs to the chosen track: the translation, the
     engine's own embedded pick (`default`, set by `/subtitles`), or none.
     Only the track the segmenter actually covers has fragments to read. */
  function segmentedKind() {
    const chosen = byId(state.choice);
    if (!chosen) return '';
    if (chosen.translated) return 'translated';
    if (chosen.default === true) return 'embedded';
    return '';
  }

  function segmentPath(uri) {
    return hlsDir() + '/' + String(uri || '').replace(/^\/+/, '');
  }

  /* The chosen track is a translation whose document is not here yet. The
     initial translated block is loaded before anything is painted; until all
     of its fragments answer 200 the layer shows the loading state, never the
     original document. Idempotent, because the document retries call this
     again. */
  function startStandby(gen) {
    if (!isTranslatedId(state.choice)) { stopStandby(); return; }
    readSegments();
    // Paint at once, even on a paused player: the viewer chose a translation
    // that is being written, and the loading state is the truth to show.
    paint();
  }

  /* ------------------------------------------------- live translated blocks */

  function translatedDocConfirmed() {
    return !!(state.doc && String(state.doc.id) === String(state.choice));
  }

  function blockCovers(block, time) {
    return !!block && time >= block.from && time < block.until;
  }

  function blockAt(time) {
    const blocks = state.blk.blocks;
    for (let i = 0; i < blocks.length; i++) {
      if (blockCovers(blocks[i], time)) return blocks[i];
    }
    return null;
  }

  function cancelBlockJob(job) {
    if (!job) return;
    job.cancelled = true;
    if (job.timer) clearTimeout(job.timer);
    job.timer = null;
  }

  function clearTranslatedBlocks() {
    const blk = state.blk;
    blk.epoch++;
    cancelBlockJob(blk.primary);
    cancelBlockJob(blk.prefetch);
    blk.primary = null;
    blk.prefetch = null;
    if (blk.prefetchTimer) clearTimeout(blk.prefetchTimer);
    blk.prefetchTimer = null;
    if (blk.refreshTimer) clearTimeout(blk.refreshTimer);
    blk.refreshTimer = null;
    blk.refreshDelay = 0;
    blk.blocks = [];
    blk.rows = null;
    blk.failed = false;
  }

  function blockWindow(rows, time) {
    const selected = segmentsFor(rows, time, SEGMENT_WINDOW);
    if (!selected.length) return null;
    const startIdx = rows.indexOf(selected[0]);
    if (startIdx < 0) return null;
    const last = selected[selected.length - 1];
    const from = Number(selected[0].start) || 0;
    let until = Number(last.start) + Number(last.duration || 0);
    if (!(until > from)) {
      const next = rows[startIdx + selected.length];
      until = next ? Number(next.start) : from + 1;
    }
    return {
      key: startIdx + ':' + String(selected[0].uri),
      startIdx,
      rows: selected,
      from,
      until,
    };
  }

  function jobCovers(job, time) {
    if (!job) return false;
    if (job.window) return time >= job.window.from && time < job.window.until;
    return Math.abs(Number(job.target) - time) <= BLOCK_TARGET_TOLERANCE;
  }

  function jobLive(job) {
    return !job.cancelled && job.epoch === state.blk.epoch &&
      isTranslatedId(state.choice) && String(state.choice) === job.choice &&
      !translatedDocConfirmed();
  }

  function releaseJobRef(job) {
    const blk = state.blk;
    if (blk.primary === job) blk.primary = null;
    if (blk.prefetch === job) blk.prefetch = null;
  }

  function startBlockJob(target, kind) {
    const blk = state.blk;
    const job = {
      epoch: blk.epoch,
      choice: String(state.choice),
      kind,
      target: Number(target) || 0,
      window: null,
      frags: null,
      fetchingPlaylist: false,
      tries: 0,
      delay: 0,
      timer: null,
      cancelled: false,
    };
    if (kind === 'primary') {
      cancelBlockJob(blk.primary);
      blk.primary = job;
    } else {
      cancelBlockJob(blk.prefetch);
      blk.prefetch = job;
    }
    runBlockJob(job);
    return job;
  }

  function runBlockJob(job) {
    if (!jobLive(job)) return;
    if (!job.window) {
      if (job.fetchingPlaylist) return;
      job.fetchingPlaylist = true;
      api.text(segmentPlaylistPath('translated')).then((body) => {
        job.fetchingPlaylist = false;
        if (!jobLive(job)) return;
        const rows = parseSubtitlePlaylist(body);
        if (!rows.length) { blockJobFailed(job); return; }
        state.blk.rows = rows;
        const win = blockWindow(rows, job.target);
        if (!win) { blockJobFailed(job); return; }
        job.window = win;
        job.frags = win.rows.map((row) => ({
          uri: row.uri,
          cues: null,
          pending: false,
          failed: false,
        }));
        runBlockJob(job);
      }).catch((err) => {
        job.fetchingPlaylist = false;
        if (!jobLive(job)) return;
        if (err && (err.name === 'AbortError' || err.aborted)) return;
        blockJobFailed(job);
      });
      return;
    }
    let started = false;
    for (let i = 0; i < job.frags.length; i++) {
      const f = job.frags[i];
      if (f.cues !== null || f.pending) continue;
      f.pending = true;
      f.failed = false;
      started = true;
      api.text(segmentPath(f.uri)).then((body) => {
        f.pending = false;
        if (!jobLive(job)) return;
        // Any 200 is a success, including the passthrough body whose text is
        // the source: the front does not compare it with the original.
        f.cues = parseVtt(body);
        maybeFinishBlockAttempt(job);
      }).catch((err) => {
        f.pending = false;
        if (!jobLive(job)) return;
        if (err && (err.name === 'AbortError' || err.aborted)) return;
        f.failed = true;
        maybeFinishBlockAttempt(job);
      });
    }
    if (!started) maybeFinishBlockAttempt(job);
  }

  function blockAttemptSettled(job) {
    for (let i = 0; i < job.frags.length; i++) {
      const f = job.frags[i];
      if (f.pending) return false;
      if (f.cues === null && !f.failed) return false;
    }
    return true;
  }

  function maybeFinishBlockAttempt(job) {
    if (!jobLive(job)) return;
    if (!job.frags || !blockAttemptSettled(job)) return;
    let allGood = true;
    for (let i = 0; i < job.frags.length; i++) {
      if (job.frags[i].cues === null) { allGood = false; break; }
    }
    if (allGood) blockJobDone(job);
    else blockJobFailed(job);
  }

  function blockJobDone(job) {
    releaseJobRef(job);
    const win = job.window;
    const cues = mergeCues(job.frags.map((f) => f.cues || []));
    let until = win.until;
    if (cues.length) until = Math.max(until, cues[cues.length - 1].end);
    const block = {
      key: win.key,
      startIdx: win.startIdx,
      from: win.from,
      until,
      cues,
    };
    const blk = state.blk;
    blk.blocks = blk.blocks.filter((x) => x.key !== block.key && x.startIdx !== block.startIdx);
    blk.blocks.push(block);
    blk.blocks.sort((a, b) => a.from - b.from);
    blk.failed = false;
    paint();
  }

  function blockJobFailed(job) {
    if (!jobLive(job)) return;
    job.tries++;
    if (job.tries > BLOCK_RETRY_TRIES) {
      releaseJobRef(job);
      // A background prefetch failing while a resolved block still covers the
      // playhead is a gap ahead, not a translation outage: never flip the
      // global unavailable state or read the original here. Only the primary
      // job (or a prefetch with coverage absent) may exhaust the budget.
      if (job.kind === 'prefetch' && blockAt(Number(video.currentTime) || 0)) {
        schedulePrefetchRetry();
        return;
      }
      failTranslatedBlocks();
      return;
    }
    const delay = job.delay || BLOCK_RETRY_MS;
    job.delay = Math.min(BLOCK_RETRY_MAX_MS, Math.round(delay * 1.6));
    job.timer = setTimeout(() => {
      job.timer = null;
      if (!jobLive(job)) return;
      runBlockJob(job);
    }, delay);
    if (job.timer && typeof job.timer.unref === 'function') job.timer.unref();
    // Keep the loading state (and the menu's Traduzindo… line) while this
    // retry budget is still open; never the original document.
    paint();
  }

  function failTranslatedBlocks() {
    const blk = state.blk;
    if (blk.failed) return;
    cancelBlockJob(blk.primary);
    cancelBlockJob(blk.prefetch);
    blk.primary = null;
    blk.prefetch = null;
    if (blk.prefetchTimer) clearTimeout(blk.prefetchTimer);
    blk.prefetchTimer = null;
    if (blk.refreshTimer) clearTimeout(blk.refreshTimer);
    blk.refreshTimer = null;
    blk.failed = true;
    setLiveNotice('');
    setNotice(NOTICE_UNAVAILABLE);
    startFallbackOriginal();
    paint();
  }

  /* Only after the block retry budget is exhausted may the original document
     stand in: it is read now, with its own short retry schedule. */
  function startFallbackOriginal() {
    const gen = state.gen;
    const track = originalOf(state.tracks);
    if (!track) return;
    const id = String(track.id);
    if (state.fbTarget === id && (state.fallback || state.fbPending || state.fbTimer)) return;
    state.fbTarget = id;
    state.fbTries = 0;
    state.fbDelay = 0;
    readFallback(gen, id);
  }

  function schedulePrefetchRetry() {
    const blk = state.blk;
    if (blk.prefetchTimer) return;
    const epoch = blk.epoch;
    blk.prefetchTimer = setTimeout(() => {
      blk.prefetchTimer = null;
      if (epoch !== state.blk.epoch) return;
      if (!isTranslatedId(state.choice) || translatedDocConfirmed() || blk.failed) return;
      ensureTranslatedBlock();
    }, BLOCK_RETRY_MAX_MS);
    if (blk.prefetchTimer && typeof blk.prefetchTimer.unref === 'function') blk.prefetchTimer.unref();
  }

  /* The known playlist can still be growing (the engine appends fragments as
     it translates): when there is no window ahead of the current block, refresh
     the playlist on a bounded backoff instead of giving up on prefetch. */
  function schedulePlaylistRefresh() {
    const blk = state.blk;
    if (blk.refreshTimer) return;
    const delay = blk.refreshDelay || BLOCK_REFRESH_MS;
    blk.refreshDelay = Math.min(BLOCK_REFRESH_MAX_MS, Math.round(delay * 1.6));
    const epoch = blk.epoch;
    blk.refreshTimer = setTimeout(() => {
      blk.refreshTimer = null;
      if (epoch !== state.blk.epoch) return;
      if (!isTranslatedId(state.choice) || translatedDocConfirmed() || blk.failed) return;
      const covering = blockAt(Number(video.currentTime) || 0);
      if (!covering) return;
      api.text(segmentPlaylistPath('translated')).then((body) => {
        if (epoch !== state.blk.epoch) return;
        if (!isTranslatedId(state.choice) || translatedDocConfirmed() || blk.failed) return;
        const rows = parseSubtitlePlaylist(body);
        const prev = blk.rows || [];
        const signature = (list) => list.map((r) => r.uri + ':' + r.start + ':' + r.duration).join('|');
        const grown = !rows.length ? false : (signature(rows) !== signature(prev));
        if (rows.length) {
          blk.rows = rows;
          if (grown) blk.refreshDelay = 0;
        }
        const fresh = blockAt(Number(video.currentTime) || 0);
        if (fresh) ensureBlockPrefetch(fresh);
      }).catch((err) => {
        if (epoch !== state.blk.epoch) return;
        if (err && (err.name === 'AbortError' || err.aborted)) return;
        if (blk.failed || translatedDocConfirmed() || !isTranslatedId(state.choice)) return;
        if (blockAt(Number(video.currentTime) || 0)) schedulePlaylistRefresh();
      });
    }, delay);
    if (blk.refreshTimer && typeof blk.refreshTimer.unref === 'function') blk.refreshTimer.unref();
  }

  function ensureBlockPrefetch(block) {
    const blk = state.blk;
    const target = block.until;
    if (blk.failed || translatedDocConfirmed()) return;
    if (blockAt(target)) return;
    if (blk.prefetch && jobCovers(blk.prefetch, target)) return;
    if (blk.primary && jobCovers(blk.primary, target)) return;
    if (blk.prefetchTimer) return;
    // With the known playlist, do not prefetch a window that is the same
    // block again (end of the rendition) or one already behind the playhead.
    // When the playlist ends at/inside this block, refresh it on a backoff:
    // the rendition grows while the engine translates, and the next block may
    // only become visible on the next read.
    if (blk.rows) {
      const next = blockWindow(blk.rows, target);
      const noAhead = !next || next.key === block.key ||
        next.startIdx <= block.startIdx || next.from < block.until - 0.01;
      if (noAhead) {
        schedulePlaylistRefresh();
        return;
      }
    }
    const epoch = blk.epoch;
    blk.prefetchTimer = setTimeout(() => {
      blk.prefetchTimer = null;
      if (epoch !== state.blk.epoch) return;
      if (!isTranslatedId(state.choice) || translatedDocConfirmed() || state.blk.failed) return;
      if (blockAt(target)) return;
      if (blk.prefetch && jobCovers(blk.prefetch, target)) return;
      startBlockJob(target, 'prefetch');
    }, BLOCK_PREFETCH_DELAY_MS);
    if (blk.prefetchTimer && typeof blk.prefetchTimer.unref === 'function') blk.prefetchTimer.unref();
  }

  function ensureTranslatedBlock() {
    if (!isTranslatedId(state.choice)) return;
    const blk = state.blk;
    if (translatedDocConfirmed() || blk.failed) return;
    const at = Number(video.currentTime) || 0;
    const covering = blockAt(at);
    if (covering) {
      ensureBlockPrefetch(covering);
      return;
    }
    if (blk.primary && jobCovers(blk.primary, at)) return;
    if (blk.prefetch && jobCovers(blk.prefetch, at)) return;
    // Outside every loaded block (initial selection, seek, or the playhead
    // moved past coverage): the old prefetch belongs elsewhere; load a primary
    // block around the new position.
    if (blk.prefetch) { cancelBlockJob(blk.prefetch); blk.prefetch = null; }
    if (blk.prefetchTimer) { clearTimeout(blk.prefetchTimer); blk.prefetchTimer = null; }
    if (blk.refreshTimer) { clearTimeout(blk.refreshTimer); blk.refreshTimer = null; }
    startBlockJob(at, 'primary');
  }

  function readFallback(gen, id) {
    if (state.fbPending) return;
    state.fbPending = id;
    api.text(docPath(id)).then((body) => {
      if (state.fbPending === id) state.fbPending = '';
      if (gen !== state.gen || state.fbTarget !== id) return;
      const cues = parseVtt(body);
      // An empty document is not a subtitle yet: the original is written on
      // demand too, so this can answer before it has any cue in it.
      if (!cues.length) { retryFallback(gen, id); return; }
      state.fallback = { id, cues };
      state.pending = '';                          // the row is not "loading" an empty screen
      ctx.ui.markSelection();
      paint();
    }).catch((err) => {
      if (state.fbPending === id) state.fbPending = '';
      if (gen !== state.gen || state.fbTarget !== id) return;
      if (err && (err.name === 'AbortError' || err.aborted)) return;
      retryFallback(gen, id);
    });
  }

  function retryFallback(gen, id) {
    if (state.fbTimer) return;
    if (state.fbTries >= FALLBACK_RETRY_TRIES) return;
    const delay = state.fbDelay || FALLBACK_RETRY_MS;
    state.fbDelay = Math.min(FALLBACK_RETRY_MAX_MS, Math.round(delay * 1.6));
    state.fbTries++;
    state.fbTimer = setTimeout(() => {
      state.fbTimer = null;
      if (gen !== state.gen || state.fbTarget !== id) return;
      readFallback(gen, id);
    }, delay);
    if (state.fbTimer && typeof state.fbTimer.unref === 'function') state.fbTimer.unref();
  }

  /* Back to the chosen document alone: the translation arrived, the viewer
     picked another track, or the subtitles were turned off. */
  function stopStandby() {
    if (state.fbTimer) clearTimeout(state.fbTimer);
    state.fbTimer = null;
    state.fbTarget = '';
    state.fbPending = '';
    state.fbTries = 0;
    state.fbDelay = 0;
    state.fallback = null;
    resetSegmentBridge();
    clearTranslatedBlocks();
  }

  /* The bridge belongs to one translated track and one mount: a new selection
     starts it from the fast cadence with no closed window. */
  function resetSegmentBridge() {
    state.seg = null;
    state.segBusy = false;
    state.segAt = 0;
    state.segDelay = SEGMENT_READ_MS;
    state.segClosed = false;
  }

  /* The translated track uses the live-block loader above (spec 45). The
     embedded rendition of a partial file keeps the older adaptive bridge: its
     cues are the track's own Portuguese, and they can appear progressively
     while the whole document cannot be written yet. */
  function readSegments() {
    const kind = segmentedKind();
    if (!kind) return;
    if (state.doc && String(state.doc.id) === String(state.choice)) return;
    if (kind === 'translated') { ensureTranslatedBlock(); return; }
    if (state.segBusy || state.segClosed) return;
    const at = Number(video.currentTime) || 0;
    const now = Date.now();
    if (now - state.segAt < state.segDelay) return;
    // What is already read is enough while it still covers the playhead with
    // headroom; a seek outside it asks for the fragments around the new spot.
    if (state.seg && state.seg.until - at > SEGMENT_HEADROOM && at >= state.seg.from - 2) return;
    state.segAt = now;
    state.segBusy = true;
    api.text(segmentPlaylistPath(kind)).then((body) => {
      const rows = parseSubtitlePlaylist(body);
      if (!rows.length) { noteSegment(false); return null; } // no rendition yet
      const window = segmentsFor(rows, at, SEGMENT_WINDOW);
      return Promise.all(window.map((row) => api.text(segmentPath(row.uri))
        .then((fragment) => parseVtt(fragment))
        .catch(() => []))).then((lists) => {
        const cues = mergeCues(lists);
        if (!cues.length) { noteSegment(false); return; }
        const from = cues[0].start;
        const until = cues[cues.length - 1].end;
        const previous = state.seg;
        // New coverage — not merely a non-empty answer — is what buys the fast
        // cadence: the same window read twice is a miss like any other.
        const gained = !previous || from < previous.from - 0.5 || until > previous.until + 0.5;
        noteSegment(gained);
        state.seg = { cues, from, until };
        state.pending = '';
        ctx.ui.markSelection();
        paint();
      });
    }).catch(() => { noteSegment(false); /* no segmented rendition on this host: the document path still runs */ })
      .then(() => { state.segBusy = false; });
  }

  function noteSegment(gained) {
    state.segDelay = segmentCadence(state.segDelay, gained);
  }

  /* A seek is the viewer asking for another part of the file: the cadence
     belongs to the stretch they left, so the new position is asked for at
     once instead of waiting out a backoff earned somewhere else. */
  function onSeek() {
    state.segAt = 0;
    state.segDelay = SEGMENT_READ_MS;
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
    const cfg = state.style;
    const h = stageHeight();
    const w = ctx.win.innerWidth || 0;
    if (cfg && Number(cfg.size) > 0) {
      // An explicit size is a TV size: the same number reads smaller on a
      // 1080p panel, so it scales with the stage instead of being absolute.
      const scale = (h >= 700 || w >= 1200) ? 1.35 : 1;
      return Math.round(Number(cfg.size) * scale) + 'px';
    }
    return (w >= 1200 || h >= 700) ? CAPTION_FONT_BIG : CAPTION_FONT;
  }

  /* The style the viewer chose in the settings modal: colour, font, shadow and
     the plate behind the text. Applied to the layer itself, so a repaint never
     has to know about it. */
  function styleLayer(layer) {
    const cfg = state.style || {};
    layer.style.color = cfg.color || '#fff';
    if (cfg.font) layer.style.fontFamily = cfg.font;
    layer.style.textShadow = cfg.textShadow || CAPTION_SHADOW;
    const bg = String(cfg.bg || 'none');
    layer.style.background = bg === 'none' ? 'transparent'
      : (bg === 'solid' ? 'rgba(0, 0, 0, 0.72)' : 'rgba(0, 0, 0, 0.42)');
    layer.style.padding = bg === 'none' ? '0 8px' : '2px 12px';
    layer.style.borderRadius = bg === 'none' ? '0' : '8px';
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
    s.textShadow = CAPTION_SHADOW;
    s.display = 'none';
    // Before the chrome: over the picture, under the HUD and the menus.
    const hud = stage.querySelector('.pl-top');
    if (hud && hud.parentNode === stage) stage.insertBefore(layer, hud);
    else stage.appendChild(layer);
    state.layer = layer;
    styleLayer(layer);
    return layer;
  }

  /* The discreet line that says the text on screen is the original while the
     translation is written. It is ours, not the player's hint: the engine
     writes that hint on every manifest and fragment event, and a status line
     that vanishes on the next fragment is not a notice. It sits one caption
     line above the caption box, where the eye already is. */
  function ensureNote() {
    if (state.note && state.note.parentNode) return state.note;
    const stage = video.parentNode;
    if (!stage) return null;
    const el = ctx.doc.createElement('div');
    el.className = 'pl-captions-note';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    const s = el.style;
    s.position = 'absolute';
    s.left = '0';
    s.right = '0';
    s.maxWidth = '88%';
    s.margin = '0 auto';
    s.boxSizing = 'border-box';
    s.pointerEvents = 'none';
    s.zIndex = '1';
    s.transition = 'bottom 180ms ease-out';
    s.textAlign = 'center';
    s.color = '#fff';
    s.fontFamily = 'system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
    s.fontWeight = '500';
    s.fontSize = 'clamp(12px, 1.6vh, 20px)';
    s.lineHeight = '1.2';
    s.textShadow = CAPTION_SHADOW;
    s.opacity = '0.85';
    s.display = 'none';
    // Right after the caption box when it is already there, otherwise where it
    // would go: over the picture, under the HUD and the menus.
    const layer = state.layer;
    if (layer && layer.parentNode === stage) stage.insertBefore(el, layer.nextSibling);
    else {
      const hud = stage.querySelector('.pl-top');
      if (hud && hud.parentNode === stage) stage.insertBefore(el, hud);
      else stage.appendChild(el);
    }
    state.note = el;
    return el;
  }

  function paintNote() {
    if (!state.noticeLive) {
      if (!state.note) return;
      state.note.textContent = '';
      state.note.style.display = 'none';
      return;
    }
    const el = ensureNote();
    if (!el) return;
    el.textContent = state.noticeLive;
    el.style.display = 'block';
    place();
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
    let stageHeightPx = 0;
    try {
      const stageRect = stage.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      stageHeightPx = stageRect.height;
      if (stageRect.height > 0 && barRect.height > 0) {
        const gap = stageRect.height < 480 ? 2 : 4;
        bottom = Math.max(12, Math.round(stageRect.bottom - barRect.top + gap));
      }
    } catch (e) { /* keep the fallback */ }
    // "Posição na tela" in the settings modal overrides the bar anchor: the
    // viewer asked for a fraction of the picture, not for a gap under the HUD.
    const pct = state.style ? state.style.bottomPct : null;
    if (pct !== null && pct !== undefined && stageHeightPx > 0) {
      bottom = Math.max(12, Math.round((stageHeightPx * Number(pct)) / 100));
    }
    layer.style.bottom = bottom + 'px';
    layer.style.fontSize = captionFont();
    styleLayer(layer);
    // The live notice rides one caption line above the text, whatever the
    // settings did to the caption size or to its position on screen.
    if (state.note && state.note.parentNode === stage) {
      const fontPx = parseFloat(layer.style.fontSize) || 24;
      state.note.style.bottom = Math.round(bottom + fontPx * 1.35) + 'px';
    }
  }

  function clear() {
    const layer = state.layer;
    state.painted = null;
    if (!layer) return;
    layer.textContent = '';
    layer.classList.remove('is-loading');
    layer.removeAttribute('aria-busy');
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

  /* What the layer paints for the chosen track: the confirmed document wins,
     then the translated live block covering the playhead (a silent stretch
     inside that block is an empty layer, never loading and never the original),
     then the embedded rendition. The original document is considered only
     after the persistent-failure budget has ended. */
  function captionAt(time) {
    if (state.doc && state.doc.cues) {
      const cue = cueAt(state.doc.cues, time);
      if (cue) return { text: cue.text, translated: true };
      if (isTranslatedId(state.choice)) return { text: '', translated: true };
    }
    if (isTranslatedId(state.choice)) {
      if (translatedDocConfirmed()) return { text: '', translated: true };
      const block = blockAt(time);
      if (block) {
        const cue = cueAt(block.cues, time);
        return { text: cue ? cue.text : '', translated: true };
      }
      if (state.blk.failed && state.fallback && state.fallback.cues) {
        const cue = cueAt(state.fallback.cues, time);
        if (cue) return { text: cue.text, translated: false };
      }
      return { text: '', translated: false };
    }
    if (state.seg && state.seg.cues) {
      const cue = cueAt(state.seg.cues, time);
      if (cue) return { text: cue.text, translated: true };
    }
    return { text: '', translated: false };
  }

  /* Loading is the state of a translated track whose document has not arrived
     and whose loaded block does not cover the playhead. A silent gap inside a
     loaded block is not loading; a seek outside coverage is. */
  function blockLoading(time) {
    if (!isTranslatedId(state.choice)) return false;
    if (translatedDocConfirmed()) return false;
    if (state.blk.failed) return false;
    return !blockAt(time);
  }

  function paint() {
    hideNativeTracks();
    readSegments();
    const at = Number(video.currentTime) || 0;
    const loading = blockLoading(at);
    const shown = loading ? { text: BLOCK_LOADING, translated: true } : captionAt(at);
    const layer = ensureLayer();
    if (layer) {
      const key = loading ? 'L' : (shown.text ? 'C:' + shown.text : 'N');
      if (key !== state.painted) {
        state.painted = key;
        if (loading) {
          place();
          layer.textContent = BLOCK_LOADING;
          layer.classList.add('is-loading');
          layer.setAttribute('aria-busy', 'true');
          layer.style.display = 'block';
        } else if (shown.text) {
          place();
          layer.textContent = shown.text;
          layer.classList.remove('is-loading');
          layer.removeAttribute('aria-busy');
          layer.style.display = 'block';
        } else {
          layer.textContent = '';
          layer.classList.remove('is-loading');
          layer.removeAttribute('aria-busy');
          layer.style.display = 'none';
        }
      }
    }
    // The menu/caption line follows the loading state: `Traduzindo…` (never
    // "mostrando a legenda original"). The stall line wins: it explains why
    // there is no track to translate at all.
    setLiveNotice(state.notice === NOTICE_HEAD_STALLED ? NOTICE_HEAD_STALLED
      : (loading ? NOTICE_TRANSLATING : ''));
  }

  function destroy() {
    stopClock();
    cancelDoc();
    clearListRetry();
    stopStandby();
    state.translatePending = null;
    clear();
    state.cache = {};
    state.tracks = [];
    state.note = null;
    unlistenAll();
  }

  listen(video, 'timeupdate', paint);
  // A seek resets the fragment bridge first: the read that follows this paint
  // belongs to the new position, not to the cadence of the one left behind.
  listen(video, 'seeking', onSeek);
  listen(video, 'seeked', onSeek);
  listen(video, 'seeking', paint);
  listen(video, 'seeked', paint);
  listen(video, 'play', startClock);
  listen(video, 'playing', startClock);
  listen(video, 'pause', () => { paint(); stopClock(); });
  listen(video, 'ended', stopClock);

  /* The caption style comes from the settings modal and is a style, not a
     document: it is applied to the layer we already own, and a null config
     restores the built-in one. */
  function setStyle(style) {
    state.style = style || null;
    place();
  }

  return {
    state,
    load,
    choose,
    cycle,
    togglePair,
    activeId,
    confirmedId,
    pendingId,
    enableTranslation,
    setProgress,
    paint,
    place,
    setStyle,
    destroy,
    pair,
  };
}
