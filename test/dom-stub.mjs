/*
 * Minimal DOM for the player tests.
 *
 * Why not jsdom: the repo has no node_modules (the gate has to pass offline,
 * from a checkout), and borrowing the agent's global jsdom would make the suite
 * depend on one machine. This stub implements exactly the surface the package
 * uses — element tree, classList, inline style, attributes, a small selector
 * matcher, innerHTML parsing for the bundled template, event dispatch with
 * bubbling and `once`, and a <video> that behaves like a paused one.
 *
 * It is a test double, not a browser: layout is fake (getBoundingClientRect
 * returns a fixed box), so anything that needs real pixels is asserted in the
 * browser proof, not here.
 */

import { inspect } from 'node:util';

const VOID_TAGS = new Set(['img', 'input', 'br', 'hr', 'meta', 'link', 'source']);

class ClassList {
  constructor(node) {
    this.node = node;
    this.set = new Set();
  }
  add(...names) { names.forEach((n) => n && this.set.add(n)); this.sync(); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); this.sync(); }
  contains(name) { return this.set.has(name); }
  toggle(name, force) {
    const want = force === undefined ? !this.set.has(name) : !!force;
    if (want) this.set.add(name);
    else this.set.delete(name);
    this.sync();
    return want;
  }
  sync() { this.node._className = Array.from(this.set).join(' '); }
  static from(node, value) {
    const list = new ClassList(node);
    String(value || '').split(/\s+/).filter(Boolean).forEach((n) => list.set.add(n));
    list.sync();
    return list;
  }
}

class StubNode {
  constructor(doc, tagName) {
    this.ownerDocument = doc;
    this.nodeType = 1;
    this.tagName = String(tagName || 'div').toUpperCase();
    this.nodeName = this.tagName;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = {};
    this.style = {};
    this._text = '';
    this._className = '';
    this._listeners = [];
    this.classList = ClassList.from(this, '');
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.title = '';
    this.type = '';
    this.alt = '';
    this.tabIndex = 0;
  }

  /* A failing assertion that compares two nodes only needs to say which one:
     without this, `util.inspect` walks the whole cross-linked tree
     (parentNode/ownerDocument/childNodes) and the message alone can reach
     gigabytes before the error is even thrown. */
  [inspect.custom]() {
    const classes = String(this._className || '').split(/\s+/).filter(Boolean);
    const id = this.id ? '#' + this.id : '';
    const cls = classes.length ? '.' + classes.join('.') : '';
    return '<' + this.tagName.toLowerCase() + id + cls + '>';
  }

  /* ---------------------------------------------------------- attributes */

  setAttribute(name, value) {
    const key = String(name);
    this.attributes[key] = String(value);
    if (key === 'id') this.id = String(value);
    if (key === 'class') this.className = String(value);
    if (key === 'hidden') this.hidden = true;
    if (key === 'value') this.value = String(value);
  }
  getAttribute(name) {
    const key = String(name);
    if (key === 'id') return this.attributes.id || this.id || null;
    if (key === 'class') return this._className || null;
    if (key === 'hidden') return this.hidden ? '' : null;
    if (key === 'value') return String(this.value);
    return Object.prototype.hasOwnProperty.call(this.attributes, key) ? this.attributes[key] : null;
  }
  hasAttribute(name) {
    if (name === 'id') return !!this.id;
    if (name === 'class') return !!this._className;
    if (name === 'hidden') return this.hidden;
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }
  removeAttribute(name) {
    if (name === 'id') this.id = '';
    if (name === 'class') { this.className = ''; }
    if (name === 'hidden') this.hidden = false;
    delete this.attributes[name];
  }

  get className() { return this._className; }
  set className(value) { this.classList = ClassList.from(this, value); }

  /* -------------------------------------------------------------- content */

  get textContent() {
    if (!this.childNodes.length) return this._text;
    return this.childNodes.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
    this._text = value === null || value === undefined ? '' : String(value);
  }

  get innerHTML() { return this._html || ''; }
  set innerHTML(value) {
    this._html = String(value || '');
    this.childNodes.forEach((child) => { child.parentNode = null; });
    this.childNodes = [];
    this._text = '';
    parseHtml(this._html, this, this.ownerDocument);
  }

  get children() { return this.childNodes.filter((child) => child.nodeType === 1); }

  /* ---------------------------------------------------------------- tree */

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.push(node);
    this._text = '';
    return node;
  }
  insertBefore(node, ref) {
    if (!ref) return this.appendChild(node);
    const at = this.childNodes.indexOf(ref);
    if (at < 0) return this.appendChild(node);
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    this.childNodes.splice(at, 0, node);
    return node;
  }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
  replaceChildren() { this.textContent = ''; }
  contains(node) {
    let cursor = node;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }

  get offsetParent() { return this.parentNode; }
  get offsetHeight() { return this.getBoundingClientRect().height; }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 320, bottom: 40, width: 320, height: 40, x: 0, y: 0 };
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; }
  click() { this.dispatchEvent({ type: 'click', target: this }); }

  /* -------------------------------------------------------------- events */

  addEventListener(type, fn, opts) {
    if (typeof fn !== 'function') return;
    this._listeners.push({ type: String(type), fn, opts: opts || {} });
  }
  removeEventListener(type, fn, opts) {
    const at = this._listeners.findIndex((entry) =>
      entry.type === String(type) && entry.fn === fn &&
      (!opts || entry.opts === opts || entry.opts === undefined));
    if (at >= 0) this._listeners.splice(at, 1);
  }
  listenerCount(type) {
    if (!type) return this._listeners.length;
    return this._listeners.filter((entry) => entry.type === type).length;
  }
  dispatchEvent(event) {
    const evt = event || {};
    let node = this;
    const seen = [];
    while (node) {
      const listeners = node._listeners.slice();
      for (let i = 0; i < listeners.length; i++) {
        const entry = listeners[i];
        if (entry.type !== evt.type) continue;
        const target = evt.target || this;
        entry.fn.call(node, Object.assign({
          type: evt.type,
          target,
          currentTarget: node,
          clientX: 0,
          button: 0,
          pointerType: 'mouse',
          pointerId: 1,
          preventDefault() {},
          stopPropagation() {},
        }, evt));
        if (entry.opts && entry.opts.once) node.removeEventListener(entry.type, entry.fn, entry.opts);
      }
      seen.push(node);
      node = node.parentNode;
    }
    return true;
  }

  /* ----------------------------------------------------------- selectors */

  querySelectorAll(selector) {
    const out = [];
    const parts = String(selector).trim().split(/\s+/);
    const last = parts[parts.length - 1];
    const walk = (node) => {
      node.childNodes.forEach((child) => {
        if (child.nodeType !== 1) return;
        if (matches(child, last) && ancestorsMatch(child, parts.slice(0, -1))) out.push(child);
        walk(child);
      });
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    const all = this.querySelectorAll(selector);
    return all.length ? all[0] : null;
  }
  /* Live HTMLCollection in the real DOM; the player reads `[0]` off it, so an
     array is close enough — without it every code path that releases a thumb
     threw once the drawer finished leaving. */
  getElementsByTagName(tag) {
    return this.querySelectorAll(String(tag).toLowerCase());
  }
  getElementById(id) { return this.querySelector('#' + id); }
  /* The gesture code asks "did this press start on a control?" with a
     comma-separated selector; the nearest element that matches answers. */
  closest(selector) {
    const parts = String(selector).split(',').map((part) => part.trim()).filter(Boolean);
    let cursor = this;
    while (cursor && cursor.nodeType === 1) {
      if (parts.some((part) => matches(cursor, part))) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }
}

function matches(node, part) {
  const tokens = String(part).match(/(^[a-zA-Z][\w-]*)|(#[\w-]+)|(\.[\w-]+)/g) || [];
  for (const token of tokens) {
    if (token.charAt(0) === '#') {
      if (String(node.id) !== token.slice(1)) return false;
    } else if (token.charAt(0) === '.') {
      if (!node.classList.contains(token.slice(1))) return false;
    } else if (node.tagName !== token.toUpperCase()) {
      return false;
    }
  }
  return tokens.length > 0;
}

function ancestorsMatch(node, parts) {
  let cursor = node.parentNode;
  let at = parts.length - 1;
  while (cursor && at >= 0) {
    if (cursor.nodeType === 1 && matches(cursor, parts[at])) at--;
    cursor = cursor.parentNode;
  }
  return at < 0;
}

/* Tiny HTML reader: tags with quoted attributes, text nodes and the void tags
   the player template uses. Comments are dropped. */
function parseHtml(html, parent, doc) {
  const source = String(html).replace(/<!--[\s\S]*?-->/g, '');
  const stack = [parent];
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    const text = lt < 0 ? source.slice(i) : source.slice(i, lt);
    if (text.trim()) {
      const node = doc.createTextNode(text.replace(/\s+/g, ' ').trim());
      stack[stack.length - 1].appendChild(node);
    }
    if (lt < 0) break;
    const gt = source.indexOf('>', lt);
    if (gt < 0) break;
    const raw = source.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!raw || raw.charAt(0) === '/') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const nameMatch = /^([a-zA-Z][\w:-]*)/.exec(raw);
    if (!nameMatch) continue;
    const name = nameMatch[1];
    const el = doc.createElement(name);
    const attrRe = /([\w:-]+)(?:\s*=\s*"([^"]*)"|\s*=\s*'([^']*)')?/g;
    const rest = raw.slice(name.length);
    let m;
    while ((m = attrRe.exec(rest))) {
      const value = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : '');
      el.setAttribute(m[1], value);
    }
    stack[stack.length - 1].appendChild(el);
    const selfClosing = raw.endsWith('/') || VOID_TAGS.has(name.toLowerCase());
    if (!selfClosing) stack.push(el);
  }
}

class StubText {
  constructor(text) {
    this.nodeType = 3;
    this._text = text;
    this.parentNode = null;
    this.childNodes = [];
  }
  get textContent() { return this._text; }
  [inspect.custom]() { return '<#text ' + JSON.stringify(String(this._text).slice(0, 40)) + '>'; }
}

class StubDocument {
  constructor() {
    this.nodeType = 9;
    this.activeElement = null;
    this.fullscreenElement = null;
    this.hidden = false;
    this.listeners = [];
    this.body = new StubNode(this, 'body');
    this.documentElement = new StubNode(this, 'html');
  }
  createElement(tag) {
    const node = new StubNode(this, tag);
    if (String(tag).toLowerCase() === 'video') decorateVideo(node);
    return node;
  }
  createElementNS(_ns, tag) { return this.createElement(tag); }
  createTextNode(text) { return new StubText(text); }
  querySelector(selector) { return this.body.querySelector(selector); }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
  getElementById(id) { return this.body.querySelector('#' + id); }
  addEventListener(type, fn, opts) { this.listeners.push({ type, fn, opts }); }
  removeEventListener(type, fn) {
    const at = this.listeners.findIndex((entry) => entry.type === type && entry.fn === fn);
    if (at >= 0) this.listeners.splice(at, 1);
  }
  /* A pointer that starts on the stage may end anywhere: the document is the
     only place that sees the end of the gesture, so it has to dispatch too. */
  dispatchEvent(event) {
    const evt = event || {};
    const listeners = this.listeners.slice();
    for (let i = 0; i < listeners.length; i++) {
      const entry = listeners[i];
      if (entry.type !== evt.type) continue;
      entry.fn.call(this, Object.assign({
        type: evt.type,
        target: evt.target || this,
        currentTarget: this,
        clientX: 0,
        button: 0,
        pointerType: 'mouse',
        pointerId: 1,
        preventDefault() {},
        stopPropagation() {},
      }, evt));
    }
    return true;
  }
  exitFullscreen() { this.fullscreenElement = null; }
}

function decorateVideo(video) {
  video.paused = true;
  video.ended = false;
  video.currentTime = 0;
  video.duration = NaN;
  video.volume = 1;
  video.muted = false;
  video.readyState = 0;
  video.error = null;
  video.src = '';
  video.buffered = { length: 0, start() { return 0; }, end() { return 0; } };
  // The produced timeline of an EVENT playlist: empty until a test fills it.
  video.seekable = { length: 0, start() { return 0; }, end() { return 0; } };
  video.play = function play() {
    video.paused = false;
    video.dispatchEvent({ type: 'play', target: video });
    video.dispatchEvent({ type: 'playing', target: video });
    return Promise.resolve();
  };
  video.pause = function pause() {
    if (video.paused) return;
    video.paused = true;
    video.dispatchEvent({ type: 'pause', target: video });
  };
  video.load = function load() {};
}

export function createDocument() {
  const doc = new StubDocument();
  const win = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 720,
    DeviceOrientationEvent: undefined,
    addEventListener() { throw new Error('the player must not listen on window'); },
    removeEventListener() {},
    localStorage: memoryStore(),
    matchMedia() { return { matches: false, addEventListener() {}, addListener() {} }; },
    setInterval: (...args) => setInterval(...args),
    clearInterval: (...args) => clearInterval(...args),
  };
  doc.defaultView = win;
  return { doc, win };
}

export function memoryStore() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    clear: () => map.clear(),
    get size() { return map.size; },
  };
}

export { StubNode, StubDocument };
