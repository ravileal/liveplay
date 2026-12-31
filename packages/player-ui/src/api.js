/*
 * Every HTTP call the player makes goes through here.
 *
 * The library never patches `window.fetch`: the host page keeps its own fetch,
 * and `baseUrl`/`token` are applied by this small wrapper instead. That is the
 * whole point of the package — mounting the player inside someone else's React
 * tree must not change how that tree talks to its own API.
 */

// Routes the engine protects with the session token. The list is the same one
// the server applies `PLAYER_TOKEN` to.
const PROTECTED = /^\/(?:api|hls|stream|markers|thumb)\//;

export function createApi(options = {}) {
  const base = String(options.baseUrl || '').replace(/\/+$/, '');
  const token = String(options.token || '');
  const fetchImpl = options.fetch || (typeof fetch === 'function' ? fetch : null);

  /* Absolute URL for a player route: `baseUrl` + path, with `?token=` added to
     the routes the server protects. A caller that already put the token in the
     query keeps it (no duplicate). */
  function url(path) {
    let out = String(path == null ? '' : path);
    if (!out) return out;
    const alreadyAbsolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(out);
    if (base && !alreadyAbsolute && out.charAt(0) === '/') out = base + out;
    if (!token || /[?&]token=/.test(out)) return out;
    const pathOnly = base && out.indexOf(base) === 0 ? out.slice(base.length) : out;
    if (!PROTECTED.test(pathOnly)) return out;
    return out + (out.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
  }

  function request(path, init) {
    if (!fetchImpl) return Promise.reject(new Error('fetch is not available'));
    const opts = Object.assign({ cache: 'no-store' }, init || {});
    const headers = Object.assign({ Accept: 'application/json' }, opts.headers || {});
    if (token) headers['X-Player-Token'] = token;
    opts.headers = headers;
    return fetchImpl(url(path), opts);
  }

  /* A failed answer carries what the player needs to say *why*: the status and,
     when the server sent one, the `error` code of the JSON body
     (`translator_unavailable`, `no_text_track`, `waiting_for_data`…). The
     message keeps the old `http <status>` shape, so every existing caller and
     every test double reads the same string it did before. */
  function failure(res, message) {
    const status = res && typeof res.status === 'number' ? res.status : 0;
    const err = new Error(message);
    err.status = status;
    if (!res || typeof res.text !== 'function') return Promise.reject(err);
    return res.text().then((body) => {
      try {
        const parsed = JSON.parse(String(body || ''));
        if (parsed && parsed.error) err.code = String(parsed.error);
      } catch (e) { /* not JSON: the status is all there is */ }
      throw err;
    }, () => { throw err; });
  }

  function json(path, init) {
    return request(path, init).then((res) => {
      if (!res || !res.ok) return failure(res, 'http ' + (res ? res.status : 0));
      return res.json();
    });
  }

  function text(path, init) {
    return request(path, init).then((res) => {
      if (!res || !res.ok) return failure(res, 'http ' + (res ? res.status : 0));
      return res.text();
    });
  }

  function post(path, body, options) {
    const extra = options && typeof options === 'object' ? options : {};
    const init = Object.assign({}, extra, { method: 'POST' });
    if (body !== undefined) {
      init.headers = Object.assign({ 'Content-Type': 'application/json' }, extra.headers || {});
      init.body = JSON.stringify(body);
    }
    return json(path, init);
  }

  return { baseUrl: base, token, url, request, json, text, post };
}
