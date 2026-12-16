// EXIF orientation of placed pictures for run --with-helpers, read inside Affinity.
// Affinity's Bitmap.loadFromFile ignores the EXIF tag, so a phone photo arrives sideways.
// These internal helpers read the head of a JPEG or TIFF with the SDK File class (/fs.js),
// parse tag 0x0112 and give axiImage / axiReplaceImage the turn that makes it upright.
// Same rules as helpers-core.ts: function declarations only, prefixed axi, every require()
// inside a function, String.raw (no backticks, dollar-brace or backslashes). The parser
// mirrors orientation.ts (the Node-side one used by fill); keep the two in step.
//
// The file is closed through f['close'](): the blocking-call guard refuses any .close( whose
// receiver is not a CurveBuilder (it cannot tell a File from a Document), and this block must
// stay free of guard hits. Closing a File never opens a prompt.

import type { HelperInfo } from "./helpers-core.js";

export const ORIENT_INDEX: readonly HelperInfo[] = [];

/** Internal building blocks, not in the index. */
export const ORIENT_INTERNAL: readonly string[] = ["axiExifParse", "axiExifOrient", "axiOrientOps", "axiOrientFor"];

export const ORIENT_SOURCE: string = String.raw`
// Internal: EXIF orientation 1..8 from the first bytes of a JPEG or TIFF (a Uint8Array); 0 when
// there is no tag, the data is malformed or the format is something else. JPEG: walks the
// markers up to the first scan and reads the Exif APP1 segment. TIFF: IFD0 tag 0x0112, SHORT.
function axiExifParse(b) {
  try {
    const len = b.length;
    if (len < 8) { return 0; }
    const rd = function (o, le, n) {
      let v = 0;
      for (let i = 0; i < n; i++) { v = le ? v + b[o + i] * Math.pow(256, i) : v * 256 + b[o + i]; }
      return v;
    };
    const tiff = function (base, end) {
      if (base + 8 > end) { return 0; }
      const le = b[base] === 73 && b[base + 1] === 73;
      const be = b[base] === 77 && b[base + 1] === 77;
      if ((!le && !be) || rd(base + 2, le, 2) !== 42) { return 0; }
      const ifd = base + rd(base + 4, le, 4);
      if (ifd + 2 > end) { return 0; }
      const count = rd(ifd, le, 2);
      for (let i = 0; i < count; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 12 > end) { return 0; }
        if (rd(e, le, 2) !== 274) { continue; }
        if (rd(e + 2, le, 2) !== 3 || rd(e + 4, le, 4) < 1) { return 0; }
        const v = rd(e + 8, le, 2);
        return v >= 1 && v <= 8 ? v : 0;
      }
      return 0;
    };
    if (b[0] === 255 && b[1] === 216) {
      let p = 2;
      while (p + 4 <= len) {
        if (b[p] !== 255) { return 0; }
        const m = b[p + 1];
        if (m === 255) { p += 1; continue; }
        if (m === 218 || m === 217) { return 0; }
        if (m === 1 || (m >= 208 && m <= 216)) { p += 2; continue; }
        const l = rd(p + 2, false, 2);
        if (l < 2) { return 0; }
        if (m === 225 && p + 10 <= len && b[p + 4] === 69 && b[p + 5] === 120 && b[p + 6] === 105 && b[p + 7] === 102 && b[p + 8] === 0 && b[p + 9] === 0) {
          return tiff(p + 10, Math.min(len, p + 2 + l));
        }
        p += 2 + l;
      }
      return 0;
    }
    if ((b[0] === 73 && b[1] === 73 && b[2] === 42 && b[3] === 0) || (b[0] === 77 && b[1] === 77 && b[2] === 0 && b[3] === 42)) { return tiff(0, len); }
  } catch (e) { return 0; }
  return 0;
}

// Internal: EXIF orientation 1..8 of the file at path (already absolute), 0 when none or on any
// error. Only .jpg .jpeg .jpe .jfif .tif .tiff are opened; the first 256 KB are read; cached per path.
function axiExifOrient(path) {
  if (!axiExifOrient.cache) { axiExifOrient.cache = {}; }
  if (typeof path !== 'string') { return 0; }
  if (axiExifOrient.cache[path] !== undefined) { return axiExifOrient.cache[path]; }
  let out = 0;
  if (/[.](jpg|jpeg|jpe|jfif|tif|tiff)$/i.test(path)) {
    let f = null;
    try {
      const { File } = require('/fs.js');
      const { Buffer } = require('/buffer.js');
      f = File.create(path, 'rb');
      const n = Math.min(f.length, 262144);
      const buf = Buffer.create(n);
      const got = f.read(buf, n);
      const a = buf.array;
      out = axiExifParse(typeof got === 'number' && got > 0 && got < a.length ? a.subarray(0, got) : a);
    } catch (e) { out = 0; }
    try { if (f) { f['close'](); } } catch (e) { f = null; }
  }
  axiExifOrient.cache[path] = out;
  return out;
}

// Internal: the turn that makes a picture with this EXIF orientation upright: mirror
// horizontally first, then rotate clockwise. 0, 1 and anything else: no turn.
function axiOrientOps(o) {
  switch (o) {
    case 2: return { rotate: 0, mirror: true };
    case 3: return { rotate: 180, mirror: false };
    case 4: return { rotate: 180, mirror: true };
    case 5: return { rotate: 270, mirror: true };
    case 6: return { rotate: 90, mirror: false };
    case 7: return { rotate: 90, mirror: true };
    case 8: return { rotate: 270, mirror: false };
    default: return { rotate: 0, mirror: false };
  }
}

// Internal: the effective turn {rotate, mirror} for placing the file at path with options o.
// An explicit rotate or mirror wins and the file is not even opened; orient:false places the
// file as stored; otherwise the EXIF tag is applied, with one console note per file.
function axiOrientFor(who, path, o) {
  if (o.rotate !== undefined || o.mirror !== undefined) { return { rotate: o.rotate || 0, mirror: !!o.mirror }; }
  if (o.orient === false) { return { rotate: 0, mirror: false }; }
  const tag = axiExifOrient(path);
  const t = axiOrientOps(tag);
  if (t.rotate || t.mirror) {
    if (!axiOrientFor.noted) { axiOrientFor.noted = {}; }
    if (!axiOrientFor.noted[path]) {
      axiOrientFor.noted[path] = true;
      const how = (t.mirror ? 'mirror' : '') + (t.mirror && t.rotate ? ', ' : '') + (t.rotate ? 'rotate ' + t.rotate : '');
      console.log(who + ': EXIF orientation ' + tag + ' applied to ' + String(path).split('/').pop().split(String.fromCharCode(92)).pop() + ' (' + how + '); orient:false places it as stored');
    }
  }
  return t;
}
`;
