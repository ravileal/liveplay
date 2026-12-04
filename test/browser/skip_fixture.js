/* test/browser/skip_fixture.js — a controllable HLS producer for the
 * skip-intro measurements.
 *
 * The production symptom is "the opening pill only jumps as far as the
 * download got": a seek to `intro.end` is clamped to the produced frontier of
 * an EVENT playlist. Reproducing it needs a producer whose frontier can be
 * frozen and then advanced on command, which a real torrent does not give us.
 *
 * This server answers the three routes the player asks for (`/markers`,
 * `/hls/<hash>/<idx>/master.m3u8`, `/hls/<hash>/<idx>/index.m3u8`) plus the
 * media segments, and exposes `/ctl/*` so the harness can decide how much has
 * been "produced".
 *
 * Media comes from `test/browser/skip_fixture_media.sh` (1422 s, 4 s
 * fragments). Nothing here is used by the product: it is a harness, not a
 * feature.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const HASH = 'a'.repeat(40);
const INDEX = 0;
const DURATION = 1422;            // what the probe would say (ffprobe)
const INTRO = { start: 78, end: 162 };
const OUTRO = { start: 1300, end: 1382 };
const FILES = [
  { index: 0, name: 'Fixture 01 [1080p].mkv', length: 1422 },
];

function readMedia(dir) {
  const text = fs.readFileSync(path.join(dir, 'index.m3u8'), 'utf8');
  const segs = [];
  let target = 4;
  text.split(/\r?\n/).forEach((line) => {
    const t = line.trim();
    if (!t) return;
    if (t.startsWith('#EXT-X-TARGETDURATION:')) target = Number(t.split(':')[1]) || 4;
    if (t && !t.startsWith('#')) segs.push(t);
  });
  return { dir, segs, target };
}

function playlist(media, frontier) {
  const n = Math.max(0, Math.min(media.segs.length, frontier));
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:' + media.target,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-MAP:URI="init.mp4"',
  ];
  for (let i = 0; i < n; i++) {
    lines.push('#EXTINF:' + media.target.toFixed(6) + ',');
    lines.push(media.segs[i]);
  }
  if (n === media.segs.length) lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

const PAGE = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<title>skip fixture</title>
<link rel="stylesheet" href="/static/liveplay/player-ui.css">
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
#host{position:fixed;inset:0}</style>
</head><body><div id="host"></div>
<script src="/static/hls.min.js"></script>
<script type="module">
import { mount } from '/static/liveplay/player-ui.js';
const q = new URLSearchParams(location.search);
window.FIXTURE = { mounted: false, player: null };
window.FIXTURE.player = mount(document.getElementById('host'), {
  baseUrl: '',
  target: { kind: 'torrent', hash: q.get('hash') || '${HASH}', index: ${INDEX} },
  title: 'Fixture 01',
  onClose() {},
});
window.FIXTURE.mounted = true;
</script></body></html>`;

function createFixture({ mediaDir, root, frontier: startFrontier }) {
  const media = readMedia(mediaDir);
  const state = {
    frontier: startFrontier == null ? media.segs.length : Math.max(0, Math.min(media.segs.length, startFrontier)),
    // Transmission reports 0..1; the harness keeps it in step with production
    // so the ring's label is honest.
    percentDone: 0,
    rate: 900000,
    status: 4,
    requests: [],
  };

  function total() { return DURATION; }

  function json(res, code, body) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
  }

  const MIME = {
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.m3u8': 'application/vnd.apple.mpegurl',
    '.mp4': 'video/mp4',
    '.m4s': 'video/iso.segment',
  };

  function file(res, full) {
    fs.stat(full, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
      const type = MIME[path.extname(full)] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      fs.createReadStream(full).pipe(res);
    });
  }

  function staticFile(res, urlPath) {
    const rel = urlPath.replace(/^\/static\//, '');
    const map = {
      'liveplay/player-ui.js': path.join(root, 'packages/player-ui/dist/player-ui.js'),
      'liveplay/player-ui.css': path.join(root, 'packages/player-ui/dist/player-ui.css'),
      'hls.min.js': path.join(root, 'web/hls.min.js'),
    };
    const full = map[rel];
    if (!full) { res.writeHead(404); res.end('not found'); return; }
    file(res, full);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    state.requests.push({ path: p, status: null });

    if (p === '/') {
      const data = Buffer.from(PAGE);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      res.end(data);
      return;
    }
    if (p.startsWith('/static/')) { staticFile(res, p); return; }

    if (p === '/api/torrents') {
      json(res, 200, {
        torrents: [{
          hash: HASH, name: 'Fixture', status: state.status, percentDone: state.percentDone,
          rateDownload: state.rate, peersConnected: 12, files: FILES,
        }],
      });
      return;
    }
    if (p === '/api/health') { json(res, 200, { ok: true, version: 'fixture', contract: 2 }); return; }
    if (p.startsWith('/api/')) { json(res, 200, {}); return; }

    if (p === '/markers/' + HASH + '/' + INDEX) {
      json(res, 200, {
        duration: total(),
        markers: [
          { start: 0, end: INTRO.start, name: 'Part A' },
          { start: INTRO.start, end: INTRO.end, name: 'Opening' },
          { start: INTRO.end, end: OUTRO.start, name: 'Part B' },
          { start: OUTRO.start, end: OUTRO.end, name: 'Ending' },
        ],
        chapters: [
          { start: 0, end: INTRO.start, title: 'Part A' },
          { start: INTRO.start, end: INTRO.end, title: 'Opening' },
          { start: INTRO.end, end: OUTRO.start, title: 'Part B' },
          { start: OUTRO.start, end: OUTRO.end, title: 'Ending' },
        ],
        intro: INTRO,
        outro: OUTRO,
        source: 'chapters',
      });
      return;
    }

    const base = '/hls/' + HASH + '/' + INDEX + '/';
    if (p === base + 'master.m3u8') {
      const body = [
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.42c01e"',
        'index.m3u8',
      ].join('\n') + '\n';
      const data = Buffer.from(body);
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      res.end(data);
      return;
    }
    if (p === base + 'index.m3u8') {
      const data = Buffer.from(playlist(media, state.frontier));
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
      res.end(data);
      return;
    }
    if (p === base + 'init.mp4') { file(res, path.join(media.dir, 'init.mp4')); return; }
    const seg = /^\/hls\/[a-f0-9]{40}\/\d+\/(seg\d+\.m4s)$/.exec(p);
    if (seg) { file(res, path.join(media.dir, seg[1])); return; }

    /* The probe's thumbnails are not part of this measurement; answering 404
     * keeps the ffmpeg-less fixture honest (the player already tolerates it). */
    if (p.startsWith('/thumb/')) { res.writeHead(404); res.end(); return; }

    if (p === '/ctl/state') {
      json(res, 200, {
        frontier: state.frontier,
        segments: media.segs.length,
        producedSeconds: state.frontier * media.target,
        percentDone: state.percentDone,
        requests: state.requests.filter((r) => r.path.startsWith('/hls/')).length,
        segmentRequests: state.requests.filter((r) => /seg\d+\.m4s$/.test(r.path)).length,
      });
      return;
    }
    if (p === '/ctl/frontier') {
      const n = Number(url.searchParams.get('n'));
      if (!Number.isFinite(n)) { json(res, 400, { error: 'n required' }); return; }
      state.frontier = Math.max(0, Math.min(media.segs.length, n));
      state.percentDone = state.frontier / media.segs.length;
      json(res, 200, { frontier: state.frontier, producedSeconds: state.frontier * media.target });
      return;
    }
    if (p === '/ctl/torrent') {
      const q = url.searchParams;
      if (q.has('percent')) state.percentDone = Number(q.get('percent'));
      if (q.has('status')) state.status = Number(q.get('status'));
      if (q.has('rate')) state.rate = Number(q.get('rate'));
      json(res, 200, { percentDone: state.percentDone, status: state.status, rate: state.rate });
      return;
    }

    res.writeHead(404); res.end('not found');
  });

  return {
    HASH, INDEX, DURATION, INTRO, server, state,
    listen(port) {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
    },
    close() { return new Promise((resolve) => server.close(resolve)); },
  };
}

module.exports = { createFixture, HASH, INDEX, DURATION, INTRO, OUTRO };

if (require.main === module) {
  const dir = process.env.SKIP_MEDIA_DIR || path.join(process.env.TMPDIR || '/tmp', 'liveplay-skip-fixture');
  const root = path.resolve(__dirname, '../..');
  const frontier = process.env.SKIP_FRONTIER ? Number(process.env.SKIP_FRONTIER) : undefined;
  const fx = createFixture({ mediaDir: dir, root, frontier });
  fx.listen(Number(process.env.SKIP_PORT || 8544)).then((port) => {
    console.log('skip fixture on http://127.0.0.1:' + port + ' (media ' + dir + ', frontier ' + fx.state.frontier + ')');
  });
}
