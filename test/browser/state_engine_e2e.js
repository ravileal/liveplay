/* test/browser/state_engine_e2e.js — real browser E2E for the state engine.
 *
 *   cd test/browser
 *   npm install puppeteer-core@23      # once; node_modules stays ignored
 *   node state_engine_e2e.js
 *
 * It boots the real app (`app/main.py`) with `LIVEPLAY_STATE_ENGINE=1`, a
 * generated local ffmpeg fixture, real ffmpeg/ffprobe wrappers that log every
 * spawn, and Chromium (the host browser). The player bundle is served from
 * `packages/player-ui/dist`; the host page translates `?stateEngine=1` into
 * the `mount()` option, exactly like the other browser harnesses.
 *
 * Every scenario runs once with `stateEngine=1` and once with
 * `stateEngine=0` (no-regression comparison), except when filtered with
 * SE_E2E_ONLY / SE_E2E_MODES while debugging. The server flag stays
 * `LIVEPLAY_STATE_ENGINE=1` in both modes by default (override with
 * SE_E2E_SERVER_FLAG=0 only for a legacy-server check); the player flag is
 * what varies. Each scenario measures before, during and after with positive
 * and negative assertions:
 *
 *   1. initial play: loading.manifest -> ready.playing, real segment 0
 *   2. forward seek inside the produced prefix: same ffmpeg pid, 0 restart
 *   3. backward seek into a gap (the 4:22 bug): target request 200, lands at
 *      the target instead of snapping back to the advanced position
 *   4. forward seek beyond the frontier: -ss / -start_number, run-1, gaps up
 *      to target, target real with init-1
 *   5. slider drag with 40 pointer moves: 1 commit / 1 POST on release
 *   6. pause/resume with the real throttle: SIGSTOP (state T), video pause/
 *      resume, unproduced-segment demand resumes the same ffmpeg pid
 *   7. seek storm: 12 rapid commits, latest target wins, one live worker
 *   8. destroy while a seek is pending: one DELETE, worker dead, output kept
 *
 * Everything is cleaned up in `finally`: browser, host static server, app
 * server, ffmpeg children and the temporary directory. No orphan processes.
 * `SE_E2E_FIXTURE_SECONDS` (default 900), `SE_E2E_FORWARD_SECONDS` (600),
 * `SE_E2E_GAP_SECONDS` (262 = 4:22), `SE_E2E_SERVER_FLAG` (default 1),
 * `SE_E2E_ONLY` and `SE_E2E_MODES` are optional debugging knobs.
 */
'use strict';

const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch (err) {
  console.error('puppeteer-core is required: cd test/browser && npm install puppeteer-core@23');
  process.exit(2);
}

const ROOT = path.resolve(__dirname, '..', '..');
const DIST = path.join(ROOT, 'packages', 'player-ui', 'dist');
const APP = path.join(ROOT, 'app', 'main.py');
const CHROME = process.env.CHROME || '/usr/bin/chromium';
const PYTHON = process.env.PYTHON || 'python3';
const SERVER_FLAG = process.env.SE_E2E_SERVER_FLAG || '1';
const REAL_FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';
const REAL_FFPROBE = process.env.FFPROBE_BIN || 'ffprobe';
const FIXTURE_SECONDS = Number(process.env.SE_E2E_FIXTURE_SECONDS || 900);
const FORWARD_SECONDS = Number(process.env.SE_E2E_FORWARD_SECONDS || 600);
const GAP_SECONDS = Number(process.env.SE_E2E_GAP_SECONDS || 262); // 4:22
const HLS_SEGMENT_SECONDS = 4;
const ONLY = process.env.SE_E2E_ONLY
  ? new Set(String(process.env.SE_E2E_ONLY).split(',').map((s) => s.trim()).filter(Boolean))
  : null;
const MODES = process.env.SE_E2E_MODES
  ? String(process.env.SE_E2E_MODES).split(',').map((s) => s.trim()).filter(Boolean)
  : ['on', 'off'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fails = [];
let checks = 0;

function check(scope, name, ok, info) {
  checks += 1;
  if (!ok) fails.push({ scope, name, info });
  const suffix = ok ? '' : ' :: ' + JSON.stringify(info);
  console.log((ok ? 'ok   ' : 'FAIL ') + '[' + scope + '] ' + name + suffix);
}

function shq(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function refOf(file) {
  return Buffer.from(file, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function localHash(file) {
  return 'local' + crypto.createHash('sha1').update(path.resolve(file)).digest('hex').slice(0, 24);
}

function procStat(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    const tail = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
    return { state: tail[0] || '', ppid: Number(tail[1] || -1) };
  } catch (err) {
    return null;
  }
}

function procState(pid) {
  const stat = procStat(pid);
  return stat ? stat.state : '';
}

function alive(pid) {
  const state = procState(pid);
  return !!state && state !== 'Z';
}

function procCmdline(pid) {
  try {
    return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replace(/\0/g, ' ');
  } catch (err) {
    return '';
  }
}

function childrenOf(pid) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync('/proc'); } catch (err) { return out; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const child = Number(name);
    const stat = procStat(child);
    if (!stat || stat.ppid !== pid || stat.state === 'Z') continue;
    out.push({ pid: child, state: stat.state, cmd: procCmdline(child) });
  }
  return out;
}

function ffmpegChildren(pid, file) {
  return childrenOf(pid).filter((child) =>
    /ffmpeg/i.test(child.cmd) && (!file || child.cmd.includes(file)));
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (err) { return ''; }
}

function spawnLines(logPath, file) {
  return readText(logPath).split('\n')
    .filter((line) => line.startsWith('se-ffmpeg ') && line.includes(' -f hls ') &&
      (!file || line.includes(file)));
}

function parseSpawnLine(line) {
  const after = (flag) => {
    const at = line.indexOf(flag);
    if (at < 0) return null;
    const rest = line.slice(at + flag.length).trim();
    return rest.split(/\s+/)[0] || null;
  };
  let runPlaylist = null;
  const runMatch = line.match(/run-(\d+)\.m3u8/);
  if (runMatch) runPlaylist = runMatch[0];
  else if (line.includes('index.m3u8')) runPlaylist = 'index.m3u8';
  return {
    raw: line,
    ss: after(' -ss '),
    startNumber: after(' -start_number '),
    init: after(' -hls_fmp4_init_filename '),
    runPlaylist,
  };
}

function spawnedPids(serverLog, key) {
  const pattern = new RegExp('started ffmpeg pid (\\d+) for ' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/0');
  const pids = [];
  for (const line of readText(serverLog).split('\n')) {
    const match = pattern.exec(line);
    if (match) pids.push(Number(match[1]));
  }
  return pids;
}

function restartCount(serverLog, key) {
  const needle = 'hls seek restart: ' + key + '/0';
  return readText(serverLog).split('\n').filter((line) => line.includes(needle)).length;
}

function pauseCount(serverLog, pid) {
  return readText(serverLog).split('\n')
    .filter((line) => line.includes('hls throttle: pausing ffmpeg pid ' + pid)).length;
}

function resumeCount(serverLog, pid) {
  return readText(serverLog).split('\n')
    .filter((line) => line.includes('hls throttle: resuming ffmpeg pid ' + pid)).length;
}

function segmentsOnDisk(outDir) {
  let names = [];
  try { names = fs.readdirSync(outDir); } catch (err) { return []; }
  const found = [];
  for (const name of names) {
    const match = /^seg(\d+)\.m4s$/.exec(name);
    if (!match) continue;
    try {
      if (fs.statSync(path.join(outDir, name)).size > 0) found.push(Number(match[1]));
    } catch (err) { /* raced with ffmpeg rename */ }
  }
  return found.sort((a, b) => a - b);
}

function parsePlaylist(text) {
  const entries = [];
  let pending = null;
  let gap = false;
  let map = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const match = /URI="([^"]+)"/.exec(line);
      map = match ? match[1] : null;
    } else if (line.startsWith('#EXTINF:')) {
      pending = line;
      gap = false;
    } else if (line === '#EXT-X-GAP') {
      gap = true;
    } else if (line.startsWith('#')) {
      continue;
    } else if (pending !== null) {
      entries.push({ uri: line, gap, map, extinf: pending });
      pending = null;
      gap = false;
    }
  }
  return entries;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function httpRequest(port, method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined || body === null
      ? null
      : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const headers = data
      ? { 'Content-Type': 'application/json', 'Content-Length': data.length }
      : {};
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('http timeout')));
    if (data) req.write(data);
    req.end();
  });
}

async function waitUntil(fn, timeout = 10000, interval = 50) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) { /* retry */ }
    await sleep(interval);
  }
  try { return await fn(); } catch (err) { return null; }
}

/* ------------------------------------------------------------------ host page */

function hostPage() {
  return String.raw`<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><title>state engine e2e host</title>
<link rel="stylesheet" href="/lib/player-ui.css">
<style>
  html, body { margin: 0; width: 100%; height: 100%; background: #101214; }
  #slot { width: 100vw; height: 100vh; }
</style></head>
<body>
<div id="slot"></div>
<script type="module">
  window.__errors = [];
  window.addEventListener('error', (e) => window.__errors.push(String((e && e.message) || e)));
  window.addEventListener('unhandledrejection', (e) => {
    const r = e && e.reason;
    window.__errors.push('unhandledrejection: ' + String((r && r.message) || r));
  });
  const params = new URLSearchParams(location.search);
  const base = params.get('base') || '';
  const token = params.get('token') || '';
  const ref = params.get('ref') || '';
  const mode = params.get('stateEngine') === '1';

  const realFetch = window.fetch.bind(window);
  window.__net = { requests: [] };
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const method = String((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body !== undefined && init.body !== null ? String(init.body) : null;
    let parsed = null;
    try { parsed = new URL(url, location.href); } catch (e) { parsed = null; }
    const rec = {
      url,
      path: parsed ? parsed.pathname : url,
      search: parsed ? parsed.search : '',
      method,
      body,
      seconds: (() => { try { return JSON.parse(body || '{}').seconds; } catch (e) { return undefined; } })(),
      ts: Date.now(),
    };
    window.__net.requests.push(rec);
    try {
      const res = await realFetch(input, init);
      rec.status = res.status;
      return res;
    } catch (err) {
      rec.error = String((err && err.name) || err);
      throw err;
    }
  };

  let markers = null;
  const markersUrl = base + '/markers/local/' + encodeURIComponent(ref) +
    (token ? '?token=' + encodeURIComponent(token) : '');
  for (let i = 0; i < 30; i++) {
    try {
      const res = await realFetch(markersUrl);
      if (res.ok) { markers = await res.json(); break; }
    } catch (e) { /* server may still be warming */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  window.__markers = markers;

  const mod = await import('/lib/player-ui.js');
  const mountOpts = {
    baseUrl: base,
    token,
    target: { kind: 'local', ref },
    autoplay: true,
    stateEngine: mode,
    storagePrefix: 'se.' + params.get('session') + '.',
    onClose() { window.__closed = (window.__closed || 0) + 1; },
  };
  window.__lp = mod.mount(document.getElementById('slot'), mountOpts);
  const video = document.querySelector('#slot video');
  window.__videoEvents = {};
  if (video) {
    for (const type of ['seeking', 'seeked', 'waiting', 'playing', 'pause', 'play', 'stalled', 'error']) {
      window.__videoEvents[type] = 0;
      video.addEventListener(type, () => { window.__videoEvents[type] += 1; });
    }
  }
  window.__resetEvents = () => {
    for (const key of Object.keys(window.__videoEvents)) window.__videoEvents[key] = 0;
  };

  window.__seSnap = function () {
    const v = document.querySelector('#slot video');
    const ring = document.querySelector('#seek-ring');
    const seek = document.querySelector('#pl-seek');
    const thumb = document.querySelector('#pl-seek-thumb');
    const played = document.querySelector('#pl-seek-played');
    const timeNow = document.querySelector('#pl-time-now');
    const timeTotal = document.querySelector('#pl-time-total');
    const waiting = document.querySelector('#pl-waiting');
    const root = document.querySelector('#player');
    const lp = window.__lp;
    let adapter = null;
    if (lp && lp.stateEngine) {
      const se = lp.stateEngine;
      const st = se.getState();
      adapter = {
        value: st.value,
        epochId: st.epochId,
        activeChannels: se.activeChannels(),
        view: se.view(),
        seekView: se.seekView(),
        loadingView: se.loadingView(),
        disposed: se.isDisposed(),
      };
    }
    let ringStyle = null;
    if (ring) {
      const st = getComputedStyle(ring);
      ringStyle = { opacity: st.opacity, visibility: st.visibility, display: st.display };
    }
    const requests = window.__net.requests;
    const seekReqs = requests.filter((r) => r.method === 'POST' && r.path === '/api/local/hls/seek');
    const deleteReqs = requests.filter((r) => r.method === 'DELETE' && r.path === '/api/local/hls');
    const ranges = (list) => {
      const out = [];
      if (!list) return out;
      for (let i = 0; i < list.length; i++) out.push([list.start(i), list.end(i)]);
      return out;
    };
    return {
      now: Date.now(),
      mounted: !!document.querySelector('#slot .lp-root'),
      player: !!root,
      adapter,
      time: v ? v.currentTime : null,
      paused: v ? v.paused : null,
      ended: v ? v.ended : null,
      seeking: v ? v.seeking : null,
      readyState: v ? v.readyState : null,
      duration: v ? v.duration : null,
      buffered: v ? ranges(v.buffered) : [],
      seekable: v ? ranges(v.seekable) : [],
      ringHidden: ring ? ring.hidden : null,
      ringSpinning: ring ? ring.classList.contains('is-spinning') : null,
      ringVisible: ring ? (!ring.hidden && ringStyle.opacity !== '0' &&
        ringStyle.visibility !== 'hidden' && ringStyle.display !== 'none') : null,
      ringClass: ring ? ring.className : null,
      thumbPct: thumb ? parseFloat(thumb.style.left) : null,
      playedPct: played ? parseFloat(played.style.width) : null,
      ariaNow: seek ? Number(seek.getAttribute('aria-valuenow')) : null,
      ariaText: seek ? seek.getAttribute('aria-valuetext') : null,
      timeNow: timeNow ? timeNow.textContent : null,
      timeTotal: timeTotal ? timeTotal.textContent : null,
      waitingHidden: waiting ? waiting.hidden : null,
      rootClass: root ? root.className : null,
      videoEvents: Object.assign({}, window.__videoEvents),
      seekPosts: seekReqs.length,
      seekSeconds: seekReqs.map((r) => r.seconds),
      deletes: deleteReqs.length,
      errors: window.__errors.slice(),
    };
  };

  window.__seTrace = [];
  window.__seTraceTimer = null;
  window.__seStartTrace = () => {
    window.__seTrace = [];
    if (window.__seTraceTimer) clearInterval(window.__seTraceTimer);
    const push = () => {
      if (window.__seTrace.length < 1200) window.__seTrace.push(window.__seSnap());
    };
    push();
    window.__seTraceTimer = setInterval(push, 25);
  };
  window.__seStopTrace = () => {
    if (window.__seTraceTimer) clearInterval(window.__seTraceTimer);
    window.__seTraceTimer = null;
    window.__seTrace.push(window.__seSnap());
    return window.__seTrace;
  };

  window.__bootSnap = window.__seSnap();
  window.__ready = true;
</script>
</body></html>`;
}

/* ------------------------------------------------------------------- network */

function attachNetwork(page, ref) {
  const requests = [];
  const byRequest = new Map();
  const consoleErrors = [];
  const pageErrors = [];
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const segPattern = new RegExp('^/hls/local/' + escape(ref) + '/seg(\\d+)\\.m4s$');

  page.on('request', (req) => {
    let parsed;
    try { parsed = new URL(req.url()); } catch (err) { return; }
    const entry = {
      url: req.url(),
      path: decodeURIComponent(parsed.pathname),
      method: req.method(),
      resourceType: req.resourceType(),
      postData: req.postData() || null,
      ts: Date.now(),
      status: undefined,
      error: null,
    };
    requests.push(entry);
    byRequest.set(req, entry);
  });
  page.on('response', (res) => {
    const entry = byRequest.get(res.request());
    if (entry) entry.status = res.status();
  });
  page.on('requestfailed', (req) => {
    const entry = byRequest.get(req);
    if (entry) entry.error = (req.failure() && req.failure().errorText) || 'failed';
  });
  page.on('pageerror', (err) => pageErrors.push(String((err && err.message) || err)));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // A 503/404 while production catches up is expected protocol (waiting).
    if (/Failed to load resource/.test(text) && /503|404/.test(text)) return;
    if (/net::ERR_ABORTED/.test(text)) return;
    consoleErrors.push(text);
  });

  return {
    requests,
    pageErrors,
    consoleErrors,
    segments: () => requests
      .map((entry) => {
        const match = segPattern.exec(entry.path);
        return match ? { index: Number(match[1]), status: entry.status, error: entry.error, ts: entry.ts, path: entry.path } : null;
      })
      .filter(Boolean),
    seekPosts: () => requests.filter((r) => r.method === 'POST' && /\/hls\/seek$/.test(r.path)),
    stops: () => requests.filter((r) => r.method === 'DELETE' && /\/api\/local\/hls$/.test(r.path)),
  };
}

/* --------------------------------------------------------------- environment */

async function startAppServer(tmp, library, wrappers) {
  const port = await freePort();
  const logPath = path.join(tmp, 'server.log');
  const env = Object.assign({}, process.env);
  for (const name of ['PLAYER_VERSION', 'PLAYER_VERSION_FILE', 'PLAYER_CONTRACT_FILE', 'PLAYER_TOKEN']) {
    delete env[name];
  }
  Object.assign(env, {
    LISTEN_PORT: String(port),
    WEB_DIR: path.join(ROOT, 'web'),
    PLAYER_UI_DIR: DIST,
    DOWNLOAD_DIR: path.join(tmp, 'downloads'),
    HLS_DIR: path.join(tmp, 'hls'),
    LIBRARY_ROOT: library,
    SELF_URL: 'http://127.0.0.1:' + port,
    TRANSMISSION_URL: 'http://127.0.0.1:1/transmission/rpc',
    HLS_WARM: '0',
    SUB_TRANSLATE: 'off',
    TRANSLATOR_MODE: 'http',
    LIVEPLAY_STATE_ENGINE: SERVER_FLAG,
    FFMPEG_BIN: wrappers.ffmpeg,
    FFPROBE_BIN: wrappers.ffprobe,
    HLS_VIDEO_TRANSCODE: 'force',
    HLS_TRANSCODE_PRESET: process.env.SE_E2E_PRESET || 'slow',
    HLS_THROTTLE: '1',
    HLS_THROTTLE_AHEAD: process.env.SE_E2E_AHEAD || '2',
    HLS_THROTTLE_RESUME: '0',
    SEGMENT_WAIT_TIMEOUT: '8',
    SEGMENT_POLL_INTERVAL: '0.05',
    SEGMENT_RETRY_AFTER: '2',
  });
  const fd = fs.openSync(logPath, 'a');
  const proc = spawn(PYTHON, [APP], {
    cwd: ROOT,
    env,
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  fs.closeSync(fd);
  const server = { proc, port, logPath, children: new Set() };
  const ready = await waitUntil(async () => {
    if (proc.exitCode !== null) return true;
    try {
      const res = await httpRequest(port, 'GET', '/api/health');
      return res.status === 200;
    } catch (err) { return false; }
  }, 15000, 100);
  if (!ready || proc.exitCode !== null) {
    const log = readText(logPath);
    await stopAppServer(server);
    throw new Error('app server did not answer /api/health:\n' + log);
  }
  const environ = readText('/proc/' + proc.pid + '/environ');
  if (!environ.includes('LIVEPLAY_STATE_ENGINE=' + SERVER_FLAG)) {
    await stopAppServer(server);
    throw new Error('app server was not started with LIVEPLAY_STATE_ENGINE=' + SERVER_FLAG);
  }
  return server;
}

async function stopAppServer(server) {
  if (!server || !server.proc) return;
  const pid = server.proc.pid;
  const kids = childrenOf(pid);
  for (const child of kids) {
    try { process.kill(child.pid, 'SIGKILL'); } catch (err) { /* gone */ }
  }
  try { process.kill(-pid, 'SIGTERM'); } catch (err) { /* gone */ }
  const exited = await waitUntil(() => server.proc.exitCode !== null || !alive(pid), 3000, 50);
  if (!exited) {
    try { process.kill(-pid, 'SIGKILL'); } catch (err) { /* gone */ }
    try { server.proc.kill('SIGKILL'); } catch (err) { /* gone */ }
  }
  const remaining = childrenOf(pid);
  for (const child of remaining) {
    try { process.kill(child.pid, 'SIGKILL'); } catch (err) { /* gone */ }
  }
}

function makeWrappers(tmp, logPath) {
  const scripts = {
    ffmpeg: path.join(tmp, 'ffmpeg-wrap'),
    ffprobe: path.join(tmp, 'ffprobe-wrap'),
  };
  fs.writeFileSync(scripts.ffmpeg,
    '#!/bin/sh\n' +
    'echo ' + shq('se-ffmpeg') + ' "$@" >> ' + shq(logPath) + '\n' +
    'exec ' + shq(REAL_FFMPEG) + ' "$@"\n');
  fs.writeFileSync(scripts.ffprobe,
    '#!/bin/sh\n' +
    'echo ' + shq('se-ffprobe') + ' "$@" >> ' + shq(logPath) + '\n' +
    'exec ' + shq(REAL_FFPROBE) + ' "$@"\n');
  fs.chmodSync(scripts.ffmpeg, 0o755);
  fs.chmodSync(scripts.ffprobe, 0o755);
  return scripts;
}

function generateFixture(file) {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=' + FIXTURE_SECONDS,
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=' + FIXTURE_SECONDS,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-force_key_frames', 'expr:gte(t,n_forced*4)',
    '-c:a', 'aac', '-b:a', '96k', file,
  ];
  const result = spawnSync(REAL_FFMPEG, args, { encoding: 'utf8', timeout: 180000 });
  if (result.status !== 0) {
    throw new Error('fixture ffmpeg failed: ' + (result.stderr || result.error || 'status ' + result.status));
  }
}

/* ------------------------------------------------------------- page helpers */

async function snap(page) {
  return page.evaluate(() => window.__seSnap());
}

async function startTrace(page) {
  await page.evaluate(() => window.__seStartTrace());
}

async function stopTrace(page) {
  return page.evaluate(() => window.__seStopTrace());
}

function sawState(trace, prefix) {
  return trace.some((entry) => entry.adapter && String(entry.adapter.value).startsWith(prefix));
}

function statesSeen(trace) {
  const seen = [];
  for (const entry of trace) {
    if (!entry.adapter) continue;
    if (seen.indexOf(entry.adapter.value) < 0) seen.push(entry.adapter.value);
  }
  return seen;
}

function sawSpinner(trace) {
  return trace.some((entry) => entry.ringVisible === true && entry.ringSpinning === true);
}

function sawSeekingEvent(trace) {
  return trace.some((entry, i) => {
    if (entry.seeking === true) return true;
    if (i === 0) return entry.videoEvents && entry.videoEvents.seeking > 0;
    return entry.videoEvents && entry.videoEvents.seeking > (trace[i - 1].videoEvents ? trace[i - 1].videoEvents.seeking : 0);
  });
}

async function revealHud(page) {
  const size = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  await page.mouse.move(Math.round(size.w / 2), Math.round(size.h / 2));
  await sleep(80);
}

async function seekBarBox(page) {
  return page.evaluate(() => {
    const el = document.getElementById('pl-seek');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  });
}

async function clickSeekRatio(page, ratio) {
  await revealHud(page);
  const box = await seekBarBox(page);
  const x = box.left + box.width * ratio;
  const y = box.top + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.up();
  return { x, y, box };
}

async function waitLanded(page, target, tolerance = 1.5, timeout = 15000) {
  let last = null;
  const found = await waitUntil(async () => {
    last = await snap(page);
    const settledState = !last.adapter || last.adapter.value === 'ready.playing' ||
      last.adapter.value === 'ready.paused';
    if (last.time !== null && Math.abs(last.time - target) <= tolerance &&
        last.seeking === false && last.ringHidden === true && settledState) return last;
    return null;
  }, timeout, 60);
  return found || last;
}

async function measureAdvance(page, ms = 1000) {
  const before = await snap(page);
  await sleep(ms);
  const after = await snap(page);
  return { before, after, delta: Number(after.time || 0) - Number(before.time || 0) };
}

async function waitPlaying(page, timeout = 30000) {
  const found = await waitUntil(async () => {
    const s = await snap(page);
    if (s.readyState >= 2 && Number(s.time) > 0.1 && s.paused === false) return s;
    return null;
  }, timeout, 100);
  return found || snap(page);
}

async function waitFfmpegPaused(ctx, timeout = 12000) {
  // The throttle owner evaluates on request paths (hls_path) and on the 5 s
  // reaper tick. A playlist GET from the harness drives the request-path
  // evaluation immediately, so the child reaches SIGSTOP deterministically
  // instead of waiting out the reaper tick (which can let a short run finish).
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      await httpRequest(ctx.server.port, 'GET', '/hls/local/' + ctx.ref + '/index.m3u8');
    } catch (err) { /* retry */ }
    const kids = ffmpegChildren(ctx.server.proc.pid, ctx.file);
    if (kids.length === 1 && procState(kids[0].pid) === 'T') return kids[0].pid;
    await sleep(80);
  }
  return null;
}

async function playlistFor(port, ref) {
  const res = await httpRequest(port, 'GET', '/hls/local/' + ref + '/index.m3u8');
  return { status: res.status, text: res.body, entries: parsePlaylist(res.body) };
}

function playlistEntry(entries, index) {
  const uri = 'seg' + String(index).padStart(5, '0') + '.m4s';
  return entries.find((entry) => entry.uri === uri) || null;
}

function entryDuration(entry) {
  const match = /#EXTINF:([0-9.]+)/.exec((entry && entry.extinf) || '');
  return match ? Number(match[1]) : NaN;
}

/* ---------------------------------------------------------------- scenarios */

async function openPlayer(ctx) {
  const url = 'http://127.0.0.1:' + ctx.hostPort + '/?base=' +
    encodeURIComponent(ctx.baseUrl) + '&token=&ref=' + encodeURIComponent(ctx.ref) +
    '&stateEngine=' + (ctx.mode === 'on' ? '1' : '0') +
    '&session=' + encodeURIComponent(ctx.mode + '-' + ctx.name);
  await ctx.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
  const ready = await waitUntil(async () => {
    try { return await ctx.page.evaluate(() => window.__ready === true); } catch (err) { return false; }
  }, 30000, 25);
  if (!ready) throw new Error('host page did not become ready');
}

function scopeOf(ctx) {
  return ctx.mode + ':' + ctx.name;
}

function assertModeShape(ctx, snapValue, boot) {
  const scope = scopeOf(ctx);
  if (ctx.mode === 'on') {
    check(scope, 'state-engine adapter is exposed', !!snapValue.adapter, snapValue.adapter);
    check(scope, 'boot starts in loading.manifest (before first data)',
      !!boot.adapter && boot.adapter.value === 'loading.manifest',
      boot.adapter && boot.adapter.value);
    check(scope, 'boot has the manifest channel active', !!boot.adapter &&
      boot.adapter.activeChannels.indexOf('manifest') >= 0, boot.adapter && boot.adapter.activeChannels);
  } else {
    check(scope, 'flag off exposes no state-engine adapter', snapValue.adapter === null && boot.adapter === null,
      snapValue.adapter);
  }
}

async function scenarioInitialPlay(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  const markers = await ctx.page.evaluate(() => window.__markers);
  check(scope, 'markers report the fixture duration',
    !!markers && Math.abs(Number(markers.duration) - FIXTURE_SECONDS) <= 1.5,
    markers && markers.duration);

  await startTrace(ctx.page);
  const playing = await waitPlaying(ctx.page, 30000);
  const during = await stopTrace(ctx.page);
  check(scope, 'video is playing after boot (readyState>=2, time>0.1)', playing.readyState >= 2 &&
    playing.time > 0.1 && playing.paused === false,
    { readyState: playing.readyState, time: playing.time, paused: playing.paused });
  if (ctx.mode === 'on') {
    check(scope, 'state reaches ready.playing', sawState(during, 'ready.playing'),
      statesSeen(during));
    check(scope, 'ready.playing has no spinner and no pending seek',
      playing.adapter && playing.adapter.value === 'ready.playing' &&
      playing.adapter.view.spinner === false && playing.adapter.seekView.pending === false,
      playing.adapter);
    check(scope, 'epoch stays 1 across boot/manifest',
      playing.adapter && playing.adapter.epochId === 1, playing.adapter && playing.adapter.epochId);
  }
  check(scope, 'ring is hidden and not spinning while playing',
    playing.ringHidden === true && playing.ringSpinning === false && playing.ringVisible === false,
    { hidden: playing.ringHidden, spinning: playing.ringSpinning, visible: playing.ringVisible });
  check(scope, 'waiting overlay is not shown for a library file', playing.waitingHidden === true,
    playing.waitingHidden);

  const advance = await measureAdvance(ctx.page, 1200);
  check(scope, 'picture advances', advance.delta > 0.3, advance.delta);

  const spawns = spawnLines(ctx.wrapperLog, ctx.file);
  check(scope, 'one remuxer spawned for initial play', spawns.length === 1, spawns.length);
  check(scope, 'initial spawn uses no -ss and starts at segment 0',
    spawns.length === 1 && parseSpawnLine(spawns[0]).ss === null &&
    parseSpawnLine(spawns[0]).startNumber === '0',
    spawns.length === 1 ? parseSpawnLine(spawns[0]) : spawns);
  check(scope, 'no seek POST and no DELETE during initial play',
    advance.after.seekPosts === 0 && advance.after.deletes === 0,
    { posts: advance.after.seekPosts, deletes: advance.after.deletes });
  const seg0 = ctx.net.segments().find((entry) => entry.index === 0 && entry.status === 200);
  check(scope, 'segment 0 was served 200', !!seg0, ctx.net.segments().slice(0, 5));
  check(scope, 'no run-1 playlist exists', !fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')),
    fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')));
  check(scope, 'no page/console errors', ctx.net.pageErrors.length === 0 &&
    ctx.net.consoleErrors.length === 0 && advance.after.errors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors, runtime: advance.after.errors });
}

async function scenarioForwardInside(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  const pausedPid = await waitFfmpegPaused(ctx);
  check(scope, 'real throttle pauses the ffmpeg child (state T)', !!pausedPid, pausedPid);

  const segments = await waitUntil(() => {
    const found = segmentsOnDisk(ctx.outDir);
    return found.length >= 2 ? found : null;
  }, 8000, 80);
  check(scope, 'at least two segments produced before the seek', !!segments && segments.length >= 2,
    segments);
  if (!segments) return;
  const targetSeg = segments[segments.length - 1];
  const target = targetSeg * HLS_SEGMENT_SECONDS + 1;
  const before = await snap(ctx.page);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  const pidBefore = pausedPid;

  await ctx.page.evaluate(() => window.__resetEvents());
  await startTrace(ctx.page);
  await clickSeekRatio(ctx.page, target / FIXTURE_SECONDS);
  const immediate = await snap(ctx.page);
  const after = await waitLanded(ctx.page, target, 1.0, 12000);
  const advance = await measureAdvance(ctx.page, 1000);
  const trace = await stopTrace(ctx.page);

  check(scope, 'before: playing at the start with the adapter ready',
    before.readyState >= 2 && before.paused === false &&
    (ctx.mode === 'off' || (before.adapter && before.adapter.value === 'ready.playing')),
    { time: before.time, adapter: before.adapter && before.adapter.value });
  if (ctx.mode === 'on') {
    check(scope, 'during: immediate seek state is seeking.* with a new epoch',
      !!immediate.adapter && String(immediate.adapter.value).startsWith('seeking') &&
      immediate.adapter.epochId === before.adapter.epochId + 1,
      immediate.adapter);
    check(scope, 'after: state returns to ready.playing and releases the seek channel',
      !!after.adapter && after.adapter.value === 'ready.playing' &&
      after.adapter.activeChannels.indexOf('seek') < 0 && after.adapter.seekView.pending === false,
      after.adapter);
  }
  check(scope, 'after: playhead landed on the produced target', after.time !== null &&
    Math.abs(after.time - target) <= 1.2 && after.seeking === false,
    { target, time: after.time, seeking: after.seeking });
  check(scope, 'after: picture advances', advance.delta > 0.3, advance.delta);
  check(scope, 'after: ring is hidden', after.ringHidden === true && after.ringVisible === false,
    { hidden: after.ringHidden, visible: after.ringVisible });
  check(scope, 'during: a seeking signal was observed',
    sawState(trace, 'seeking') || sawSeekingEvent(trace),
    { states: statesSeen(trace), events: after.videoEvents });
  const targetRequests = ctx.net.segments().filter((entry) => entry.index === targetSeg && entry.status === 200);
  check(scope, 'target segment was served 200', targetRequests.length >= 1,
    ctx.net.segments().filter((entry) => entry.index === targetSeg));
  const spawnsAfter = spawnLines(ctx.wrapperLog, ctx.file);
  check(scope, 'same ffmpeg pid, zero new spawn, no run-1',
    spawnsAfter.length === spawnsBefore &&
    ffmpegChildren(ctx.server.proc.pid, ctx.file).map((c) => c.pid).includes(pidBefore) &&
    !fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')),
    { spawnsBefore, spawnsAfter: spawnsAfter.length, children: ffmpegChildren(ctx.server.proc.pid, ctx.file) });
  check(scope, 'no page/console errors', ctx.net.pageErrors.length === 0 && ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  console.log('MEASURE [' + scope + '] forward-inside targetSeg=' + targetSeg +
    ' target=' + target.toFixed(1) + ' landed=' + Number(after.time).toFixed(2) +
    ' spawns=' + spawnsAfter.length + ' run1=' + fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')) +
    ' seekPosts=' + after.seekPosts + ' spinner=' + sawSpinner(trace));
}

async function seekForwardTo(ctx, targetSeconds) {
  const ratio = targetSeconds / FIXTURE_SECONDS;
  await clickSeekRatio(ctx.page, ratio);
  const post = await waitUntil(async () => {
    const found = ctx.net.seekPosts().filter((entry) =>
      entry.postData && Math.abs(Number(JSON.parse(entry.postData).seconds) - targetSeconds) <= 4);
    return found.length ? found[found.length - 1] : null;
  }, 5000, 50);
  const seconds = post ? Number(JSON.parse(post.postData).seconds) : targetSeconds;
  const landed = await waitLanded(ctx.page, seconds, 1.8, 18000);
  return { post, seconds, landed };
}

async function scenarioForwardBeyond(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  const pausedPid = await waitFfmpegPaused(ctx);
  check(scope, 'real throttle pauses the ffmpeg child (state T)', !!pausedPid, pausedPid);

  const before = await snap(ctx.page);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  const targetSeg = Math.floor(FORWARD_SECONDS / HLS_SEGMENT_SECONDS);
  check(scope, 'before: target segment is absent and there is no run-1',
    !segmentsOnDisk(ctx.outDir).includes(targetSeg) &&
    !fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')) && spawnsBefore === 1,
    { segments: segmentsOnDisk(ctx.outDir), spawnsBefore });

  await ctx.page.evaluate(() => window.__resetEvents());
  await startTrace(ctx.page);
  const beforeRequestTs = Date.now();
  await clickSeekRatio(ctx.page, FORWARD_SECONDS / FIXTURE_SECONDS);
  const immediate = await snap(ctx.page);
  const moved = await waitUntil(() => {
    const lines = spawnLines(ctx.wrapperLog, ctx.file);
    return lines.length >= 2 && !alive(pausedPid) ? lines : null;
  }, 8000, 80);
  const post = await waitUntil(() => {
    const found = ctx.net.seekPosts().filter((entry) =>
      entry.postData && Math.abs(Number(JSON.parse(entry.postData).seconds) - FORWARD_SECONDS) <= 4);
    return found.length ? found[found.length - 1] : null;
  }, 5000, 50);
  const seconds = post ? Number(JSON.parse(post.postData).seconds) : FORWARD_SECONDS;
  const landed = await waitLanded(ctx.page, seconds, 1.8, 20000);
  const advance = await measureAdvance(ctx.page, 1000);
  const trace = await stopTrace(ctx.page);

  const spawns = spawnLines(ctx.wrapperLog, ctx.file);
  const lastSpawn = spawns.length ? parseSpawnLine(spawns[spawns.length - 1]) : null;
  check(scope, 'before: playing with no seek state',
    before.paused === false && (ctx.mode === 'off' || before.adapter.value === 'ready.playing'),
    before.adapter && before.adapter.value);
  check(scope, 'during: immediate seek state is seeking.*', ctx.mode === 'off' ||
    (immediate.adapter && String(immediate.adapter.value).startsWith('seeking') &&
      immediate.adapter.epochId === before.adapter.epochId + 1), immediate.adapter);
  check(scope, 'during: spinner spins while waiting for the target',
    sawSpinner(trace), { ringVisible: trace.filter((e) => e.ringVisible).length, states: statesSeen(trace) });
  check(scope, 'during: state passes through seeking', sawState(trace, 'seeking') || ctx.mode === 'off',
    statesSeen(trace));
  check(scope, 'POST /api/local/hls/seek carries the target seconds',
    !!post && Math.abs(seconds - FORWARD_SECONDS) <= 2, post && seconds);
  check(scope, 'old ffmpeg child died and exactly one new run started',
    !!moved && spawns.length === 2 && alive(pausedPid) === false,
    { spawns: spawns.length, oldPid: pausedPid, oldAlive: alive(pausedPid) });
  check(scope, 'new run restarts at -ss/-start_number/run-1/init-1',
    !!lastSpawn && lastSpawn.runPlaylist === 'run-1.m3u8' &&
    lastSpawn.init === 'init-1.mp4' && lastSpawn.startNumber === String(targetSeg) &&
    Math.abs(Number(lastSpawn.ss) - targetSeg * HLS_SEGMENT_SECONDS) < 0.01,
    lastSpawn);
  check(scope, 'after: playhead landed on the target and advances',
    landed.time !== null && Math.abs(landed.time - seconds) <= 1.8 &&
    advance.delta > 0.3 && landed.seeking === false,
    { seconds, time: landed.time, delta: advance.delta, seeking: landed.seeking });
  check(scope, 'after: ring hidden and state ready.playing with no active channel',
    landed.ringHidden === true && (ctx.mode === 'off' ||
      (landed.adapter.value === 'ready.playing' && landed.adapter.activeChannels.indexOf('seek') < 0)),
    { ringHidden: landed.ringHidden, adapter: landed.adapter });
  const targetRequests = ctx.net.segments().filter((entry) => entry.index === targetSeg && entry.status === 200);
  check(scope, 'target segment request answered 200', targetRequests.length >= 1,
    ctx.net.segments().filter((entry) => entry.index === targetSeg));
  const playlist = await playlistFor(ctx.server.port, ctx.ref);
  const targetEntry = playlistEntry(playlist.entries, targetSeg);
  const preGaps = playlist.entries.filter((entry) => entry.gap);
  const gapIndexes = new Set(preGaps.map((entry) => Number(entry.uri.slice(3, 8))));
  const gapRequests = ctx.net.segments().filter((entry) =>
    gapIndexes.has(entry.index) && entry.ts >= beforeRequestTs - 50);
  check(scope, 'no request for any gap segment behind the target',
    preGaps.length > 0 && gapRequests.length === 0, { gapRequests, gaps: preGaps.length });
  check(scope, 'playlist has #EXT-X-GAP entries before the target',
    playlist.status === 200 && preGaps.length > 0 &&
    preGaps.every((entry) => Number(entry.uri.slice(3, 8)) < targetSeg),
    { gaps: preGaps.slice(0, 5), status: playlist.status });
  check(scope, 'playlist target is real with init-1 map',
    !!targetEntry && targetEntry.gap === false && targetEntry.map === 'init-1.mp4',
    targetEntry);
  check(scope, 'old first segment remains real', !!playlistEntry(playlist.entries, 0) &&
    playlistEntry(playlist.entries, 0).gap === false &&
    playlistEntry(playlist.entries, 0).map === 'init.mp4',
    playlistEntry(playlist.entries, 0));
  const segResp = await httpRequest(ctx.server.port, 'GET',
    '/hls/local/' + ctx.ref + '/seg' + String(targetSeg).padStart(5, '0') + '.m4s');
  check(scope, 'target segment is real on disk/HTTP 200', segResp.status === 200 && segResp.body.length > 1000,
    { status: segResp.status, bytes: segResp.body.length });
  check(scope, 'no run-2 playlist', !fs.existsSync(path.join(ctx.outDir, 'run-2.m3u8')),
    fs.existsSync(path.join(ctx.outDir, 'run-2.m3u8')));
  check(scope, 'no page/console errors', ctx.net.pageErrors.length === 0 && ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  console.log('MEASURE [' + scope + '] forward-beyond target=' + seconds.toFixed(1) +
    ' seg=' + targetSeg + ' landed=' + Number(landed.time).toFixed(2) +
    ' spawns=' + spawns.length + ' ss=' + (lastSpawn && lastSpawn.ss) +
    ' start=' + (lastSpawn && lastSpawn.startNumber) + ' gaps=' + preGaps.length +
    ' spinner=' + sawSpinner(trace) + ' states=' + statesSeen(trace).join('>'));
}

async function scenarioGapBackward(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  const initialPid = await waitFfmpegPaused(ctx);
  check(scope, 'real throttle pauses the initial ffmpeg child (state T)', !!initialPid, initialPid);

  // Build a real gap behind the frontier: forward restart at FORWARD_SECONDS.
  const forward = await seekForwardTo(ctx, FORWARD_SECONDS);
  const forwardPid = await waitFfmpegPaused(ctx);
  check(scope, 'forward seek created run-1 and landed', !!forwardPid && forwardPid !== initialPid &&
    forward.landed.time !== null && Math.abs(forward.landed.time - forward.seconds) <= 1.8 &&
    fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')),
    { forwardPid, initialPid, time: forward.landed.time, seconds: forward.seconds });

  const gapSeg = Math.floor(GAP_SECONDS / HLS_SEGMENT_SECONDS); // 65 for 4:22
  const gapUri = 'seg' + String(gapSeg).padStart(5, '0') + '.m4s';
  const before = await snap(ctx.page);
  const playlistBefore = await playlistFor(ctx.server.port, ctx.ref);
  const gapBefore = playlistEntry(playlistBefore.entries, gapSeg);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  const segRequestsBefore = ctx.net.segments().length;
  const shortRealsBefore = playlistBefore.entries.filter((entry) => {
    const index = Number(entry.uri.slice(3, 8));
    return index >= 0 && index < gapSeg && !entry.gap &&
      entryDuration(entry) < HLS_SEGMENT_SECONDS - 0.000001;
  });
  const shortBefore = shortRealsBefore.length ? shortRealsBefore[shortRealsBefore.length - 1] : null;
  const shortIndex = shortBefore ? Number(shortBefore.uri.slice(3, 8)) : -1;
  const shortDuration = shortBefore ? entryDuration(shortBefore) : NaN;
  const absorbedEntry = shortBefore ? playlistEntry(playlistBefore.entries, shortIndex + 1) : null;
  const absorbedDuration = absorbedEntry ? entryDuration(absorbedEntry) : NaN;
  const expectedAbsorbed = HLS_SEGMENT_SECONDS + (HLS_SEGMENT_SECONDS - shortDuration);
  const prefixEntries = playlistBefore.entries.filter((entry) => Number(entry.uri.slice(3, 8)) < gapSeg);
  const prefixSeconds = prefixEntries.reduce((sum, entry) => sum + entryDuration(entry), 0);
  check(scope, 'before: playlist exercises drift absorption (short real <4s, next gap >4s, prefix aligned)',
    !!shortBefore && !!absorbedEntry && absorbedEntry.gap === true &&
    shortDuration < HLS_SEGMENT_SECONDS - 0.000001 &&
    absorbedDuration > HLS_SEGMENT_SECONDS + 0.000001 &&
    Math.abs(absorbedDuration - expectedAbsorbed) <= 0.001 &&
    Math.abs(prefixSeconds - gapSeg * HLS_SEGMENT_SECONDS) <= 0.01,
    { shortIndex, shortDuration, absorbedEntry, absorbedDuration, expectedAbsorbed,
      prefixSeconds, targetStart: gapSeg * HLS_SEGMENT_SECONDS });
  check(scope, 'before: gap target 4:22 is an absent #EXT-X-GAP segment',
    gapBefore && gapBefore.gap === true && !fs.existsSync(path.join(ctx.outDir, gapUri)),
    { gapBefore, exists: fs.existsSync(path.join(ctx.outDir, gapUri)), entries: playlistBefore.entries.length });
  check(scope, 'before: playhead is parked at the advanced position',
    before.time !== null && Math.abs(before.time - forward.seconds) <= 12 &&
    Number(before.time) > GAP_SECONDS + 50,
    { time: before.time, advanced: forward.seconds });
  check(scope, 'before: no gap segment was requested yet',
    !ctx.net.segments().some((entry) => entry.index === gapSeg), ctx.net.segments().slice(0, 8));
  check(scope, 'before: two runs exist (run-0 + run-1)', spawnsBefore === 2 &&
    fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')),
    { spawnsBefore, run1: fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')) });

  await ctx.page.evaluate(() => window.__resetEvents());
  await startTrace(ctx.page);
  await clickSeekRatio(ctx.page, GAP_SECONDS / FIXTURE_SECONDS);
  const immediate = await snap(ctx.page);
  const moved = await waitUntil(() => {
    const lines = spawnLines(ctx.wrapperLog, ctx.file);
    if (lines.length < 3) return null;
    const last = parseSpawnLine(lines[lines.length - 1]);
    if (last.runPlaylist !== 'run-2.m3u8' || last.startNumber !== String(gapSeg)) return null;
    return lines;
  }, 8000, 80);
  const post = await waitUntil(() => {
    const found = ctx.net.seekPosts().filter((entry) =>
      entry.postData && Math.abs(Number(JSON.parse(entry.postData).seconds) - GAP_SECONDS) <= 4);
    return found.length ? found[found.length - 1] : null;
  }, 5000, 50);
  const seconds = post ? Number(JSON.parse(post.postData).seconds) : GAP_SECONDS;
  const landed = await waitLanded(ctx.page, seconds, 1.8, 15000);
  const targetRequest = await waitUntil(() => {
    const found = ctx.net.segments().filter((entry) => entry.index === gapSeg && entry.status === 200);
    return found.length ? found[found.length - 1] : null;
  }, 2000, 60);
  const advance = await measureAdvance(ctx.page, 1200);
  const trace = await stopTrace(ctx.page);
  const spawnsAfter = spawnLines(ctx.wrapperLog, ctx.file);
  const lastSpawn = spawnsAfter.length ? parseSpawnLine(spawnsAfter[spawnsAfter.length - 1]) : null;

  check(scope, 'during: immediate seek state is seeking.* with new epoch',
    ctx.mode === 'off' || (immediate.adapter &&
      String(immediate.adapter.value).startsWith('seeking') &&
      immediate.adapter.epochId === before.adapter.epochId + 1), immediate.adapter);
  check(scope, 'during: spinner spins while the backward gap seek is pending',
    sawSpinner(trace), { visible: trace.filter((e) => e.ringVisible).length, states: statesSeen(trace) });
  check(scope, 'during: state passes through seeking', ctx.mode === 'off' || sawState(trace, 'seeking'),
    statesSeen(trace));
  check(scope, 'during: target POST /hls/seek carries 4:22', !!post &&
    Math.abs(seconds - GAP_SECONDS) <= 2, post && seconds);
  check(scope, 'during: server restarted at the gap target (run-2, -ss 260, -start_number 65)',
    !!moved && spawnsAfter.length === 3 && lastSpawn.runPlaylist === 'run-2.m3u8' &&
    lastSpawn.init === 'init-2.mp4' && lastSpawn.startNumber === '65' &&
    Math.abs(Number(lastSpawn.ss) - 260) < 0.01, lastSpawn);
  check(scope, 'during: forward run ffmpeg child died',
    !!forwardPid && alive(forwardPid) === false, { forwardPid, alive: alive(forwardPid) });
  check(scope, 'during: target segment was requested after the click and answered 200',
    !!targetRequest && targetRequest.ts !== undefined &&
    ctx.net.segments().filter((entry) => entry.index === gapSeg && entry.status === 200).length >= 1 &&
    ctx.net.segments().filter((entry) => entry.index === gapSeg).some((entry) => entry.ts >= immediate.now - 50),
    ctx.net.segments().filter((entry) => entry.index === gapSeg));
  check(scope, 'after: playhead landed on 4:22 and did NOT snap back to the advanced position',
    landed.time !== null && Math.abs(landed.time - seconds) <= 1.8 && landed.seeking === false &&
    Math.abs(Number(landed.time) - forward.seconds) > 50,
    { target: seconds, time: landed.time, advanced: forward.seconds });
  check(scope, 'after: picture advances from 4:22', advance.delta > 0.3, advance.delta);
  check(scope, 'after: state ready.playing, no active channel, ring hidden',
    landed.ringHidden === true && (ctx.mode === 'off' ||
      (landed.adapter.value === 'ready.playing' && landed.adapter.activeChannels.indexOf('seek') < 0)),
    { ringHidden: landed.ringHidden, adapter: landed.adapter });
  check(scope, 'after: only three spawns and no run-3', spawnsAfter.length === 3 &&
    !fs.existsSync(path.join(ctx.outDir, 'run-3.m3u8')),
    { spawns: spawnsAfter.length, run3: fs.existsSync(path.join(ctx.outDir, 'run-3.m3u8')) });
  const playlistAfter = await playlistFor(ctx.server.port, ctx.ref);
  const gapAfter = playlistEntry(playlistAfter.entries, gapSeg);
  const forwardAfter = playlistEntry(playlistAfter.entries, Math.floor(FORWARD_SECONDS / HLS_SEGMENT_SECONDS));
  const seg0After = playlistEntry(playlistAfter.entries, 0);
  check(scope, 'after: gap target is now real with init-2 map',
    !!gapAfter && gapAfter.gap === false && gapAfter.map === 'init-2.mp4', gapAfter);
  check(scope, 'after: old run-0 and run-1 segments stay real with their maps',
    !!seg0After && seg0After.gap === false && seg0After.map === 'init.mp4' &&
    !!forwardAfter && forwardAfter.gap === false && forwardAfter.map === 'init-1.mp4',
    { seg0After, forwardAfter });
  check(scope, 'after: unrelated gaps remain gaps', playlistAfter.entries.some((entry) => entry.gap),
    playlistAfter.entries.filter((e) => e.gap).slice(0, 4));
  const segResp = await httpRequest(ctx.server.port, 'GET',
    '/hls/local/' + ctx.ref + '/' + gapUri);
  check(scope, 'after: gap target segment HTTP 200', segResp.status === 200 && segResp.body.length > 1000,
    { status: segResp.status, bytes: segResp.body.length });
  check(scope, 'no page/console errors', ctx.net.pageErrors.length === 0 && ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  console.log('MEASURE [' + scope + '] gap-backward gap=' + gapSeg +
    ' target=' + seconds.toFixed(1) + ' before=' + Number(before.time).toFixed(2) +
    ' landed=' + Number(landed.time).toFixed(2) + ' spawns=' + spawnsAfter.length +
    ' ss=' + lastSpawn.ss + ' start=' + lastSpawn.startNumber +
    ' targetReq=' + (targetRequest ? targetRequest.status : 'none') +
    ' shortReal=' + shortIndex + ':' + Number(shortDuration).toFixed(6) +
    ' absorbedGap=' + absorbedDuration.toFixed(6) +
    ' prefixToTarget=' + prefixSeconds.toFixed(3) +
    ' segRequestsBefore=' + segRequestsBefore + ' spinner=' + sawSpinner(trace) +
    ' states=' + statesSeen(trace).join('>'));
}

async function scenarioDrag(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  await waitFfmpegPaused(ctx);
  await waitUntil(async () => {
    const s = await snap(ctx.page);
    return s.timeTotal && s.timeTotal !== '--:--';
  }, 5000, 50);

  const duration = FIXTURE_SECONDS;
  const startRatio = 0.02;
  const endRatio = 0.125; // 12.5% of fixture (112.5 s = seg 28 at 900 s), beyond produced
  const target = duration * endRatio;
  const targetSeg = Math.floor(target / HLS_SEGMENT_SECONDS);
  const before = await snap(ctx.page);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  const seekPostsBefore = before.seekPosts;

  await ctx.page.evaluate(() => window.__resetEvents());
  await revealHud(ctx.page);
  const box = await seekBarBox(ctx.page);
  const y = box.top + box.height / 2;
  const xAt = (ratio) => box.left + box.width * ratio;
  await startTrace(ctx.page);
  await ctx.page.mouse.move(xAt(startRatio), y);
  await ctx.page.mouse.down();
  let midSnap = null;
  let midPostCount = null;
  for (let i = 1; i <= 40; i++) {
    const ratio = startRatio + (endRatio - startRatio) * (i / 40);
    await ctx.page.mouse.move(xAt(ratio), y);
    if (i === 20 || i === 40) {
      const s = await snap(ctx.page);
      if (i === 20) {
        midSnap = s;
        midPostCount = s.seekPosts - seekPostsBefore;
      }
      const pointerPct = ratio * 100;
      check(scope, 'drag step ' + i + ': thumb follows the pointer',
        s.thumbPct !== null && Math.abs(s.thumbPct - pointerPct) <= 1.0,
        { pointerPct, thumbPct: s.thumbPct });
      check(scope, 'drag step ' + i + ': aria-valuenow/timeNow follow the drag',
        s.ariaNow !== null && Math.abs(s.ariaNow - pointerPct) <= 1.2 &&
        s.timeNow !== before.timeNow,
        { ariaNow: s.ariaNow, pointerPct, timeNow: s.timeNow, beforeTimeNow: before.timeNow });
    }
    if (i % 4 === 0) await sleep(10);
  }
  const duringDrag = await snap(ctx.page);
  check(scope, 'during drag: zero /hls/seek POSTs after 20 moves and after all 40',
    midPostCount === 0 && (duringDrag.seekPosts - seekPostsBefore) === 0,
    { midPostCount, after: duringDrag.seekPosts - seekPostsBefore });
  check(scope, 'during drag: video did not seek or jump to the target',
    (duringDrag.videoEvents.seeking || 0) === 0 &&
    Number(duringDrag.time) < before.time + 3 && Math.abs(Number(duringDrag.time) - target) > 20,
    { beforeTime: before.time, time: duringDrag.time, target, events: duringDrag.videoEvents });
  check(scope, 'during drag: no new ffmpeg spawn and no run-1',
    spawnLines(ctx.wrapperLog, ctx.file).length === spawnsBefore &&
    !fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')),
    { spawns: spawnLines(ctx.wrapperLog, ctx.file).length, spawnsBefore });

  const releaseAt = Date.now();
  await ctx.page.mouse.up();
  const immediate = await snap(ctx.page);
  const post = await waitUntil(() => {
    const found = ctx.net.seekPosts().concat([]).filter((entry) => {
      if (!entry.postData) return false;
      const seconds = Number(JSON.parse(entry.postData).seconds);
      return Math.abs(seconds - target) <= 2;
    });
    return found.length ? found[found.length - 1] : null;
  }, 3000, 40);
  const seconds = post ? Number(JSON.parse(post.postData).seconds) : target;
  const landed = await waitLanded(ctx.page, seconds, 1.8, 18000);
  const advance = await measureAdvance(ctx.page, 1200);
  const trace = await stopTrace(ctx.page);

  const spawnsAfter = spawnLines(ctx.wrapperLog, ctx.file);
  const lastSpawn = spawnsAfter.length ? parseSpawnLine(spawnsAfter[spawnsAfter.length - 1]) : null;
  const allPosts = ctx.net.seekPosts();
  const releasePosts = allPosts.filter((entry) => entry.ts >= releaseAt - 150 && entry.ts <= releaseAt + 1500);
  const postBodies = allPosts.map((entry) => Number(JSON.parse(entry.postData || '{}').seconds));
  check(scope, 'release: immediate state is seeking.* with a new epoch',
    ctx.mode === 'off' || (immediate.adapter &&
      String(immediate.adapter.value).startsWith('seeking') &&
      immediate.adapter.epochId === before.adapter.epochId + 1), immediate.adapter);
  check(scope, 'release: exactly one POST /hls/seek on the release (one commit, no move POSTs)',
    releasePosts.length === 1 && !!post && Math.abs(seconds - target) <= 1.5,
    { releasePosts: releasePosts.length, seconds, target, releaseAt });
  check(scope, 'release: any later guard resend repeats the same target (no second commit)',
    postBodies.length >= 1 && postBodies.every((value) => Math.abs(value - target) <= 1.5) &&
    restartCount(ctx.server.logPath, ctx.key) === 1,
    { postBodies, restarts: restartCount(ctx.server.logPath, ctx.key), target });
  check(scope, 'release: exactly one restart at the release target (run-1)',
    spawnsAfter.length === spawnsBefore + 1 && lastSpawn &&
    lastSpawn.runPlaylist === 'run-1.m3u8' &&
    lastSpawn.startNumber === String(Math.floor(seconds / HLS_SEGMENT_SECONDS)) &&
    Math.abs(Number(lastSpawn.ss) - Math.floor(seconds / HLS_SEGMENT_SECONDS) * HLS_SEGMENT_SECONDS) < 0.01,
    { spawnsBefore, spawnsAfter: spawnsAfter.length, lastSpawn });
  check(scope, 'after: playhead landed on the release target and advances',
    landed.time !== null && Math.abs(landed.time - seconds) <= 1.8 && landed.seeking === false &&
    advance.delta > 0.3,
    { seconds, time: landed.time, delta: advance.delta, seeking: landed.seeking });
  check(scope, 'after: ring hidden, adapter ready.playing, no active channels',
    landed.ringHidden === true && (ctx.mode === 'off' ||
      (landed.adapter.value === 'ready.playing' && landed.adapter.activeChannels.indexOf('seek') < 0)),
    { ringHidden: landed.ringHidden, adapter: landed.adapter });
  const targetRequests = ctx.net.segments().filter((entry) =>
    entry.index === targetSeg && entry.status === 200);
  check(scope, 'after: release target segment answered 200', targetRequests.length >= 1,
    ctx.net.segments().filter((entry) => entry.index === targetSeg));
  check(scope, 'during release wait: spinner observed', sawSpinner(trace),
    { states: statesSeen(trace), visibleSamples: trace.filter((e) => e.ringVisible).length });
  check(scope, 'no page/console errors', ctx.net.pageErrors.length === 0 && ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  console.log('MEASURE [' + scope + '] drag steps=40 target=' + seconds.toFixed(1) +
    ' seg=' + targetSeg + ' postsDuring=0 postsRelease=' + releasePosts.length +
    ' postsTotal=' + (allPosts.length - seekPostsBefore) +
    ' restarts=' + restartCount(ctx.server.logPath, ctx.key) +
    ' landed=' + Number(landed.time).toFixed(2) + ' spawns=' + spawnsAfter.length +
    ' thumbMid=' + (midSnap && midSnap.thumbPct) + ' spinner=' + sawSpinner(trace));
}

async function scenarioThrottle(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  const pid = await waitFfmpegPaused(ctx);
  check(scope, 'throttle SIGSTOPs the real ffmpeg child (state T)', !!pid, pid);
  if (!pid) return;
  const producedBefore = await waitUntil(() => {
    const found = segmentsOnDisk(ctx.outDir);
    return found.length >= 2 ? found : null;
  }, 8000, 80);
  check(scope, 'throttled ffmpeg produced a small prefix and paused',
    !!producedBefore && producedBefore.length >= 2 && pushCount() >= 1,
    { segments: producedBefore, pauseLog: pushCount() });
  if (!producedBefore) return;
  function pushCount() { return pauseCount(ctx.server.logPath, pid); }

  const before = await snap(ctx.page);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  check(scope, 'before: video playing, ring hidden, ffmpeg frozen, no DELETE/POST',
    before.paused === false && before.ringHidden === true &&
    procState(pid) === 'T' && spawnsBefore === 1 &&
    before.seekPosts === 0 && before.deletes === 0 &&
    (ctx.mode === 'off' || before.adapter.value === 'ready.playing'),
    { pa: before.paused, ring: before.ringHidden, state: procState(pid), spawns: spawnsBefore });

  // Pause and resume the video: state only, no ffmpeg demand yet.
  await ctx.page.evaluate(() => document.getElementById('pl-play').click());
  const paused = await waitUntil(async () => {
    const s = await snap(ctx.page);
    if (s.paused !== true) return null;
    if (ctx.mode === 'on' && (!s.adapter || s.adapter.value !== 'ready.paused')) return null;
    return s;
  }, 3000, 40);
  const frozenA = await snap(ctx.page);
  await sleep(500);
  const frozenB = await snap(ctx.page);
  check(scope, 'video pause enters ready.paused (or paused DOM) and freezes the frame',
    !!paused && frozenB.paused === true && Math.abs(Number(frozenB.time) - Number(frozenA.time)) < 0.15 &&
    (ctx.mode === 'off' || (paused.adapter.value === 'ready.paused' &&
      paused.adapter.view.spinner === false)),
    { paused: !!paused, adapter: paused && paused.adapter, delta: Number(frozenB.time) - Number(frozenA.time) });
  check(scope, 'video pause keeps the ffmpeg frozen and spawns no request',
    procState(pid) === 'T' && spawnLines(ctx.wrapperLog, ctx.file).length === spawnsBefore &&
    frozenB.seekPosts === 0 && frozenB.deletes === 0,
    { state: procState(pid), posts: frozenB.seekPosts, deletes: frozenB.deletes });

  await ctx.page.evaluate(() => document.getElementById('pl-play').click());
  const resumed = await waitUntil(async () => {
    const s = await snap(ctx.page);
    if (s.paused !== false || !(s.time > paused.time + 0.15)) return null;
    if (ctx.mode === 'on' && (!s.adapter || s.adapter.value !== 'ready.playing')) return null;
    return s;
  }, 4000, 50);
  check(scope, 'video resume returns to ready.playing and advances',
    !!resumed && procState(pid) === 'T' &&
    (ctx.mode === 'off' || resumed.adapter.value === 'ready.playing'),
    { resumed: !!resumed, state: resumed && resumed.adapter && resumed.adapter.value, proc: procState(pid) });
  check(scope, 'video pause/resume emits zero POST/DELETE',
    (resumed || frozenB).seekPosts === 0 && (resumed || frozenB).deletes === 0,
    { posts: (resumed || frozenB).seekPosts, deletes: (resumed || frozenB).deletes });

  // Demand the first unproduced segment: resumes the same ffmpeg pid.
  const producedNow = segmentsOnDisk(ctx.outDir);
  const nextSeg = producedNow.length ? Math.max.apply(null, producedNow) + 1 : producedBefore.length;
  const targetSeconds = nextSeg * HLS_SEGMENT_SECONDS + 2;
  check(scope, 'target segment is the first unproduced one',
    !producedNow.includes(nextSeg) && Math.abs(targetSeconds - GAP_SECONDS) > 10,
    { nextSeg, targetSeconds, producedNow });
  await ctx.page.evaluate(() => window.__resetEvents());
  await startTrace(ctx.page);
  await clickSeekRatio(ctx.page, targetSeconds / FIXTURE_SECONDS);
  const immediate = await snap(ctx.page);
  const post = await waitUntil(() => {
    const found = ctx.net.seekPosts().filter((entry) => {
      if (!entry.postData) return false;
      const seconds = Number(JSON.parse(entry.postData).seconds);
      return Math.abs(seconds - targetSeconds) <= 3;
    });
    return found.length ? found[found.length - 1] : null;
  }, 4000, 40);
  const seconds = post ? Number(JSON.parse(post.postData).seconds) : targetSeconds;
  const resumedPid = await waitUntil(() => {
    const state = procState(pid);
    return state && state !== 'T' ? state : null;
  }, 5000, 40);
  const targetReady = await waitUntil(() => {
    const found = ctx.net.segments().filter((entry) =>
      entry.index === Math.floor(seconds / HLS_SEGMENT_SECONDS) && entry.status === 200);
    return found.length ? found[found.length - 1] : null;
  }, 12000, 80);
  const landed = await waitLanded(ctx.page, seconds, 1.8, 18000);
  const advance = await measureAdvance(ctx.page, 1200);
  const trace = await stopTrace(ctx.page);
  const spawnsAfter = spawnLines(ctx.wrapperLog, ctx.file);
  const producedAfter = segmentsOnDisk(ctx.outDir);

  check(scope, 'demand: immediate seek state is seeking.* with new epoch',
    ctx.mode === 'off' || (immediate.adapter &&
      String(immediate.adapter.value).startsWith('seeking') &&
      immediate.adapter.epochId === before.adapter.epochId + 1), immediate.adapter);
  check(scope, 'demand: POST carries the unproduced target seconds',
    !!post && Math.abs(seconds - targetSeconds) <= 2.5, post && seconds);
  check(scope, 'demand: throttle resumes the SAME ffmpeg pid (SIGCONT, no new spawn)',
    !!resumedPid && resumeCount(ctx.server.logPath, pid) >= 1 &&
    spawnsAfter.length === spawnsBefore && alive(pid),
    { state: resumedPid, resumes: resumeCount(ctx.server.logPath, pid), spawns: spawnsAfter.length, pid });
  check(scope, 'demand: no restart playlist (still same run)', !fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')) &&
    restartCount(ctx.server.logPath, ctx.key) === 0,
    { run1: fs.existsSync(path.join(ctx.outDir, 'run-1.m3u8')), restarts: restartCount(ctx.server.logPath, ctx.key) });
  check(scope, 'demand: target segment produced and served 200',
    !!targetReady && producedAfter.includes(Math.floor(seconds / HLS_SEGMENT_SECONDS)),
    { targetReady, producedAfter });
  check(scope, 'demand: playhead lands on target and advances',
    landed.time !== null && Math.abs(landed.time - seconds) <= 1.8 &&
    landed.seeking === false && advance.delta > 0.3,
    { seconds, time: landed.time, delta: advance.delta });
  check(scope, 'demand: ring hidden and adapter ready.playing after',
    landed.ringHidden === true && (ctx.mode === 'off' ||
      (landed.adapter.value === 'ready.playing' && landed.adapter.activeChannels.indexOf('seek') < 0)),
    { ring: landed.ringHidden, adapter: landed.adapter });
  check(scope, 'demand: spinner was observed during the wait', sawSpinner(trace),
    { states: statesSeen(trace), visibleSamples: trace.filter((e) => e.ringVisible).length });
  check(scope, 'no page/console errors', ctx.net.pageErrors.length === 0 && ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  console.log('MEASURE [' + scope + '] throttle pid=' + pid +
    ' produced=' + producedBefore.length + '->' + producedAfter.length +
    ' pausedStateT=1 resumeState=' + resumedPid + ' resumes=' + resumeCount(ctx.server.logPath, pid) +
    ' target=' + nextSeg + '@' + seconds.toFixed(1) + ' landed=' + Number(landed.time).toFixed(2) +
    ' spawns=' + spawnsAfter.length + ' spinner=' + sawSpinner(trace));
}

async function scenarioStorm(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  const initialPid = await waitFfmpegPaused(ctx);
  check(scope, 'real throttle pauses the initial ffmpeg child (state T)', !!initialPid, initialPid);
  await waitUntil(async () => {
    const s = await snap(ctx.page);
    return s.timeTotal && s.timeTotal !== '--:--';
  }, 5000, 50);

  const clicks = 12;
  const ratios = [];
  for (let i = 0; i < clicks; i++) ratios.push(0.10 + (0.50 - 0.10) * (i / (clicks - 1)));
  const finalRatio = ratios[ratios.length - 1];
  const finalTarget = FIXTURE_SECONDS * finalRatio;
  const finalSeg = Math.floor(finalTarget / HLS_SEGMENT_SECONDS);
  const before = await snap(ctx.page);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  const postsBefore = before.seekPosts;

  await revealHud(ctx.page);
  const box = await seekBarBox(ctx.page);
  const y = box.top + box.height / 2;
  await ctx.page.evaluate(() => window.__resetEvents());
  await startTrace(ctx.page);
  for (const ratio of ratios) {
    await ctx.page.mouse.click(box.left + box.width * ratio, y);
    await sleep(8);
  }
  const immediate = await snap(ctx.page);
  const finalPost = await waitUntil(() => {
    const found = ctx.net.seekPosts().filter((entry) => {
      if (!entry.postData) return false;
      const seconds = Number(JSON.parse(entry.postData).seconds);
      return Math.abs(seconds - finalTarget) <= 3;
    });
    return found.length ? found[found.length - 1] : null;
  }, 3000, 40);
  const finalSeconds = finalPost ? Number(JSON.parse(finalPost.postData).seconds) : finalTarget;
  const landed = await waitLanded(ctx.page, finalSeconds, 2.0, 22000);
  const advance = await measureAdvance(ctx.page, 1500);
  const trace = await stopTrace(ctx.page);
  const spawnsAfter = spawnLines(ctx.wrapperLog, ctx.file);
  const lastSpawn = spawnsAfter.length ? parseSpawnLine(spawnsAfter[spawnsAfter.length - 1]) : null;
  const postsAfter = landed.seekPosts;
  const pids = spawnedPids(ctx.server.logPath, ctx.key);
  const livePids = pids.filter((pid) => alive(pid));
  const watch = await measureAdvance(ctx.page, 800);

  check(scope, 'storm: each of the 12 clicks produced a new intent/POST',
    postsAfter - postsBefore >= clicks && (ctx.mode === 'off' ||
      immediate.adapter.epochId >= before.adapter.epochId + clicks),
    { posts: postsAfter - postsBefore, epochBefore: before.adapter && before.adapter.epochId,
      epochDuring: immediate.adapter && immediate.adapter.epochId });
  check(scope, 'storm: during the burst a single-worker pipeline stays valid (no page errors)',
    ctx.net.pageErrors.length === 0 && ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  check(scope, 'storm: latest target wins and lands after all intermediate targets',
    landed.time !== null && Math.abs(landed.time - finalSeconds) <= 2.2 &&
    landed.seeking === false && Math.abs(Number(watch.after.time) - finalSeconds) <= 3,
    { finalTarget, finalSeconds, time: landed.time, later: watch.after.time });
  check(scope, 'storm: picture advances from the final target', advance.delta > 0.3, advance.delta);
  check(scope, 'storm: exactly one ffmpeg child is alive and it is the last spawned',
    livePids.length === 1 && pids.length >= 2 && livePids[0] === pids[pids.length - 1],
    { spawned: pids, live: livePids });
  check(scope, 'storm: last spawn starts near the final target segment',
    !!lastSpawn && lastSpawn.startNumber !== null &&
    Math.abs(Number(lastSpawn.startNumber) - Math.floor(finalSeconds / HLS_SEGMENT_SECONDS)) <= 1,
    { lastSpawn, finalSeg });
  check(scope, 'storm: final segment answered 200',
    ctx.net.segments().some((entry) => entry.index === Math.floor(finalSeconds / HLS_SEGMENT_SECONDS) &&
      entry.status === 200),
    ctx.net.segments().slice(-8));
  check(scope, 'storm: ring hidden and state ready.playing with no active channel',
    landed.ringHidden === true && (ctx.mode === 'off' ||
      (landed.adapter.value === 'ready.playing' && landed.adapter.activeChannels.indexOf('seek') < 0)),
    { ring: landed.ringHidden, adapter: landed.adapter });
  check(scope, 'storm: spinner observed while waiting for the latest target', sawSpinner(trace),
    { states: statesSeen(trace), visibleSamples: trace.filter((e) => e.ringVisible).length });
  check(scope, 'storm: no new spawn after settling', spawnLines(ctx.wrapperLog, ctx.file).length === spawnsAfter.length,
    { before: spawnsAfter.length, after: spawnLines(ctx.wrapperLog, ctx.file).length });
  console.log('MEASURE [' + scope + '] storm clicks=' + clicks +
    ' posts=' + (postsAfter - postsBefore) + ' finalSeg=' + finalSeg +
    ' target=' + finalSeconds.toFixed(1) + ' landed=' + Number(landed.time).toFixed(2) +
    ' spawns=' + spawnsAfter.length + ' live=' + livePids.length +
    ' lastSS=' + (lastSpawn && lastSpawn.ss) + ' lastStart=' + (lastSpawn && lastSpawn.startNumber) +
    ' spinner=' + sawSpinner(trace) + ' states=' + statesSeen(trace).join('>'));
}

async function scenarioDestroy(ctx) {
  const scope = scopeOf(ctx);
  const boot = await ctx.page.evaluate(() => window.__bootSnap);
  assertModeShape(ctx, await snap(ctx.page), boot);
  await waitPlaying(ctx.page);
  const pid = await waitFfmpegPaused(ctx);
  check(scope, 'real throttle pauses the ffmpeg child before destroy (state T)', !!pid, pid);
  await waitUntil(async () => {
    const s = await snap(ctx.page);
    return s.timeTotal && s.timeTotal !== '--:--';
  }, 5000, 50);

  const before = await snap(ctx.page);
  const spawnsBefore = spawnLines(ctx.wrapperLog, ctx.file).length;
  await ctx.page.evaluate(() => window.__resetEvents());
  await startTrace(ctx.page);
  await clickSeekRatio(ctx.page, FORWARD_SECONDS / FIXTURE_SECONDS);
  const pending = await waitUntil(async () => {
    const s = await snap(ctx.page);
    if (ctx.mode === 'on') {
      return s.adapter && String(s.adapter.value).startsWith('seeking') ? s : null;
    }
    return (s.seekPosts > before.seekPosts || s.seeking === true || s.ringVisible === true) ? s : null;
  }, 4000, 20);
  check(scope, 'before destroy: a seek is pending (seeking state/POST/ring)',
    !!pending, pending && { state: pending.adapter && pending.adapter.value, seeking: pending.seeking,
      posts: pending.seekPosts, ring: pending.ringVisible });
  if (ctx.mode === 'on' && pending) {
    check(scope, 'before destroy: seek channel is active and seekView.pending is true',
      pending.adapter.activeChannels.indexOf('seek') >= 0 && pending.adapter.seekView.pending === true,
      pending.adapter);
  }

  const destroyedAt = Date.now();
  await ctx.page.evaluate(() => { window.__lp.destroy(); });
  const after = await snap(ctx.page);
  check(scope, 'after destroy: player tree is removed', after.mounted === false && after.player === false,
    { mounted: after.mounted, player: after.player });
  if (ctx.mode === 'on') {
    check(scope, 'after destroy: adapter is disposed and back to idle with no active channels',
      !!after.adapter && after.adapter.disposed === true && after.adapter.value === 'idle' &&
      after.adapter.activeChannels.length === 0,
      after.adapter);
  }
  const deleteReq = await waitUntil(async () => {
    const s = await snap(ctx.page);
    return s.deletes >= 1 ? s : null;
  }, 4000, 40);
  check(scope, 'after destroy: one DELETE /api/local/hls was sent', !!deleteReq && deleteReq.deletes === 1,
    deleteReq && deleteReq.deletes);
  const dead = await waitUntil(() => {
    const left = ffmpegChildren(ctx.server.proc.pid, ctx.file);
    return left.length === 0 ? true : null;
  }, 6000, 80);
  check(scope, 'after destroy: ffmpeg worker is dead', !!dead,
    ffmpegChildren(ctx.server.proc.pid, ctx.file));
  await sleep(700);
  const settled = await snap(ctx.page);
  const segReqAfter = ctx.net.requests.filter((entry) =>
    /\/hls\/local\/[^/]+\/seg\d+\.m4s$/.test(decodeURIComponent(entry.path)) &&
    entry.ts > destroyedAt).length;
  check(scope, 'after destroy: still exactly one DELETE and no new seek POST or segment request',
    settled.deletes === 1 && settled.seekPosts === pending.seekPosts && segReqAfter === 0,
    { deletes: settled.deletes, postsBefore: pending.seekPosts, postsAfter: settled.seekPosts,
      segReqAfter });
  check(scope, 'after destroy: output is kept on disk',
    fs.existsSync(path.join(ctx.outDir, 'index.m3u8')) && segmentsOnDisk(ctx.outDir).length >= 1,
    { index: fs.existsSync(path.join(ctx.outDir, 'index.m3u8')), segs: segmentsOnDisk(ctx.outDir) });
  check(scope, 'after destroy: no new ffmpeg spawn', spawnLines(ctx.wrapperLog, ctx.file).length === spawnsBefore,
    { before: spawnsBefore, after: spawnLines(ctx.wrapperLog, ctx.file).length });
  check(scope, 'after destroy: no page/console errors', ctx.net.pageErrors.length === 0 &&
    ctx.net.consoleErrors.length === 0,
    { page: ctx.net.pageErrors, console: ctx.net.consoleErrors });
  const trace = await stopTrace(ctx.page).catch(() => []);
  console.log('MEASURE [' + scope + '] destroy pending=' +
    (pending && pending.adapter ? pending.adapter.value : (pending && pending.seeking ? 'seeking' : 'active')) +
    ' deletes=' + settled.deletes + ' spawns=' + spawnLines(ctx.wrapperLog, ctx.file).length +
    ' children=' + ffmpegChildren(ctx.server.proc.pid, ctx.file).length +
    ' outputSegs=' + segmentsOnDisk(ctx.outDir).length + ' spinner=' + sawSpinner(trace));
}

const SCENARIOS = [
  ['initial-play', scenarioInitialPlay],
  ['forward-inside', scenarioForwardInside],
  ['gap-backward', scenarioGapBackward],
  ['forward-beyond', scenarioForwardBeyond],
  ['drag', scenarioDrag],
  ['throttle', scenarioThrottle],
  ['storm', scenarioStorm],
  ['destroy', scenarioDestroy],
];

/* -------------------------------------------------------------------- runner */

async function runScenario(browser, base, hostPort, server, library, wrapperLog, mode, name, fn) {
  if (ONLY && !ONLY.has(name)) return;
  const file = path.join(library, mode + '-' + name + '.mkv');
  fs.linkSync(ctxFixture, file);
  const key = localHash(file);
  const outDir = path.join(server.hlsDir, key + '_0');
  const ctx = {
    mode, name, file, key, outDir,
    ref: refOf(file),
    baseUrl: base,
    hostPort,
    server,
    wrapperLog,
    page: null,
    net: null,
  };
  const scope = scopeOf(ctx);
  console.log('\n--- scenario ' + scope + ' ---');
  try {
    ctx.page = await browser.newPage();
    await ctx.page.setViewport({ width: 1280, height: 720 });
    ctx.net = attachNetwork(ctx.page, ctx.ref);
    await openPlayer(ctx);
    await fn(ctx);
  } catch (err) {
    check(scope, 'scenario completed without harness exception', false,
      { message: err && err.message, stack: String((err && err.stack) || '').split('\n').slice(0, 4) });
  } finally {
    if (ctx.page) {
      try {
        const alivePlayer = await ctx.page.evaluate(() => !!(window.__lp && window.__lp.mounted !== false &&
          document.querySelector('#slot .lp-root')));
        if (alivePlayer) await ctx.page.evaluate(() => { try { window.__lp.destroy(); } catch (e) {} });
      } catch (err) { /* page already gone */ }
      try {
        await httpRequest(server.port, 'DELETE', '/api/local/hls?ref=' + encodeURIComponent(ctx.ref));
      } catch (err) { /* already stopped */ }
      try { await ctx.page.close(); } catch (err) { /* already closed */ }
    }
    const left = ffmpegChildren(server.proc.pid, file);
    for (const child of left) {
      try { process.kill(child.pid, 'SIGKILL'); } catch (err) { /* gone */ }
    }
    const dead = await waitUntil(() => ffmpegChildren(server.proc.pid, file).length === 0, 3000, 50);
    if (!dead) {
      check(scope, 'cleanup left no ffmpeg child behind', false,
        ffmpegChildren(server.proc.pid, file));
    }
  }
}

let ctxFixture = null;

async function main() {
  const tmp = fs.mkdtempSync(path.join(process.env.SE_E2E_TMP || os.tmpdir(), 'se-e2e-'));
  let browser = null;
  let hostServer = null;
  let server = null;
  let exitCode = 1;
  try {
    const library = path.join(tmp, 'library');
    fs.mkdirSync(library, { recursive: true });
    const wrapperLog = path.join(tmp, 'external.log');
    const fixture = path.join(tmp, 'fixture.mkv');
    console.log('generating fixture (' + FIXTURE_SECONDS + ' s, ffmpeg ' + REAL_FFMPEG + ')');
    generateFixture(fixture);
    ctxFixture = fixture;
    const wrappers = makeWrappers(tmp, wrapperLog);
    server = await startAppServer(tmp, library, wrappers);
    server.hlsDir = path.join(tmp, 'hls');

    hostServer = http.createServer((req, res) => {
      const pathname = String(req.url || '/').split('?')[0];
      if (pathname === '/' || pathname === '/index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(hostPage());
        return;
      }
      if (pathname.startsWith('/lib/')) {
        const name = path.basename(pathname.slice('/lib/'.length));
        const file = path.join(DIST, name);
        if (!fs.existsSync(file)) { res.writeHead(404); res.end('nope'); return; }
        res.writeHead(200, {
          'Content-Type': name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
        });
        res.end(fs.readFileSync(file));
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });
    await new Promise((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
    const hostPort = hostServer.address().port;
    const base = 'http://127.0.0.1:' + server.port;
    console.log('app server on ' + base + ' (LIVEPLAY_STATE_ENGINE=' + SERVER_FLAG + '), host on ' +
      'http://127.0.0.1:' + hostPort + ', tmp ' + tmp);

    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: 'new',
      protocolTimeout: 60000,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
        '--mute-audio', '--window-size=1280,720'],
    });

    for (const mode of MODES) {
      if (mode !== 'on' && mode !== 'off') continue;
      console.log('\n================ mode stateEngine=' + (mode === 'on' ? '1' : '0') + ' ================');
      for (const [name, fn] of SCENARIOS) {
        await runScenario(browser, base, hostPort, server, library, wrapperLog, mode, name, fn);
      }
    }
    exitCode = fails.length ? 1 : 0;
  } catch (err) {
    console.error('harness error:', (err && err.stack) || err);
    exitCode = 1;
  } finally {
    if (browser) {
      try { await browser.close(); } catch (err) { /* gone */ }
    }
    if (hostServer) {
      try { hostServer.close(); } catch (err) { /* gone */ }
    }
    if (server) {
      try { await stopAppServer(server); } catch (err) { /* gone */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (err) { /* best effort */ }
  }
  console.log('\nSE_E2E: ' + (exitCode === 0 ? 'PASS' : 'FAIL') + ' (' + checks + ' checks, ' +
    fails.length + ' failed)');
  if (fails.length) {
    console.log('FAILURES ' + JSON.stringify(fails.slice(0, 20), null, 2));
  }
  process.exit(exitCode);
}

main().catch((err) => {
  console.error('fatal:', (err && err.stack) || err);
  process.exit(1);
});
