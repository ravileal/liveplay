/* test/browser/lib_png.js — read a screenshot and compare two frames.
 *
 * Page.captureScreenshot emits 8-bit PNG, filters 0-4, no interlace. That is a
 * small enough subset to decode with node's zlib, which keeps the browser
 * proofs dependency-free (the repo has no node_modules of its own; only
 * puppeteer-core is installed by hand for these harnesses).
 *
 *   const { decodePng, changedPixels } = require('./lib_png');
 *   changedPixels(decodePng(bufA), decodePng(bufB))  // -> number of pixels
 */
'use strict';

const zlib = require('node:zlib');

function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png');
  let at = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString('ascii', at + 4, at + 8);
    const data = buffer.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error('interlaced png is not supported');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + length;
  }
  if (bitDepth !== 8) throw new Error('bit depth ' + bitDepth + ' is not supported');
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error('colour type ' + colorType + ' is not supported');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const line = raw.subarray(src, src + stride);
    src += stride;
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prior = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = prior ? prior[x] : 0;
      const upLeft = prior && x >= channels ? prior[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      row[x] = value & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

/* Pixels that differ between two frames of the same clip. The per-channel
   tolerance absorbs 8-bit rounding of the shadow, never a rotation: a turning
   arc moves whole strokes. */
function changedPixels(a, b, tolerance = 12) {
  if (a.width !== b.width || a.height !== b.height) throw new Error('frames differ in size');
  let count = 0;
  const ch = a.channels;
  for (let i = 0; i < a.data.length; i += ch) {
    if (Math.abs(a.data[i] - b.data[i]) > tolerance ||
        Math.abs(a.data[i + 1] - b.data[i + 1]) > tolerance ||
        Math.abs(a.data[i + 2] - b.data[i + 2]) > tolerance) count++;
  }
  return count;
}

module.exports = { decodePng, changedPixels };
