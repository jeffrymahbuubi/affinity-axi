// Exact-decimal translation of SVG path data and polygon points. Numbers are
// rewritten in place; every other character is kept. Anything unexpected
// (exponents, arc flags glued to the next number, unknown tokens) returns null so
// the caller leaves the geometry untouched. Nothing here throws.

const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const NUM_G = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;

function decimals(a: string): number {
  const i = a.indexOf(".");
  return i < 0 ? 0 : a.length - i - 1;
}

function scaled(a: string, d: number): bigint {
  const neg = a.startsWith("-");
  const body = a.replace(/^[+-]/, "");
  const [ip, fp = ""] = body.split(".");
  const v = BigInt((ip || "0") + fp.padEnd(d, "0"));
  return neg ? -v : v;
}

/** Exact decimal sum of two plain decimal strings; null when either is not one. */
export function addDecimal(a: string, t: string): string | null {
  if (!NUM.test(a) || !NUM.test(t)) return null;
  const d = Math.max(decimals(a), decimals(t));
  const sum = scaled(a, d) + scaled(t, d);
  const neg = sum < 0n;
  const digits = (neg ? -sum : sum).toString().padStart(d + 1, "0");
  let out = d ? `${digits.slice(0, -d)}.${digits.slice(-d)}` : digits;
  if (d) out = out.replace(/0+$/, "").replace(/\.$/, "");
  return neg && /[1-9]/.test(out) ? `-${out}` : out;
}

/** Append a number; a separator is added when it would otherwise run into the previous number. */
function join(out: string, num: string): string {
  return /[0-9.]$/.test(out) && !/^[-+]/.test(num) ? `${out} ${num}` : out + num;
}

const isZero = (t: string) => Number(t) === 0;

const PARAMS: Record<string, number> = { M: 2, L: 2, T: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7, Z: 0 };

/** Shift absolute path coordinates by (tx, ty); relative commands are kept, except the first pair of a leading `m`. */
export function shiftPathData(d: string, tx: string, ty: string): string | null {
  let out = "";
  let i = 0;
  let cmd = "";
  let idx = 0; // parameter index within the current group
  let first = true;
  let leadingM = false;
  const n = d.length;
  while (i < n) {
    const c = d.charAt(i);
    if (/[\s,]/.test(c)) {
      out += c;
      i++;
      continue;
    }
    if (/[MmLlHhVvCcSsQqTtAaZz]/.test(c)) {
      if (first && c !== "M" && c !== "m") return null;
      leadingM = first && c === "m";
      first = false;
      cmd = c;
      idx = 0;
      out += c;
      i++;
      continue;
    }
    NUM_G.lastIndex = i;
    const m = NUM_G.exec(d);
    if (!m || !cmd) return null;
    const tok = m[0];
    if (/[eE]/.test(tok)) return null;
    const up = cmd.toUpperCase();
    const per = PARAMS[up] ?? 0;
    if (per === 0) return null;
    const k = idx % per;
    let shift: string | null = null;
    if (cmd === up) {
      if (up === "H") shift = tx;
      else if (up === "V") shift = ty;
      else if (up === "A") shift = k === 5 ? tx : k === 6 ? ty : null;
      else shift = k % 2 === 0 ? tx : ty;
      if (up === "A" && k >= 3 && k <= 4 && tok !== "0" && tok !== "1") return null;
    } else if (leadingM && idx < 2) shift = idx === 0 ? tx : ty;
    else if (up === "A" && k >= 3 && k <= 4 && tok !== "0" && tok !== "1") return null;
    if (shift !== null && !isZero(shift)) {
      const r = addDecimal(tok, shift);
      if (r === null) return null;
      out = join(out, r);
    } else out = join(out, tok);
    idx++;
    i += tok.length;
  }
  return first ? null : out;
}

/** Shift an even list of coordinates ("x,y x,y ..."). */
export function shiftPoints(points: string, tx: string, ty: string): string | null {
  let out = "";
  let i = 0;
  let count = 0;
  while (i < points.length) {
    const c = points.charAt(i);
    if (/[\s,]/.test(c)) {
      out += c;
      i++;
      continue;
    }
    NUM_G.lastIndex = i;
    const m = NUM_G.exec(points);
    if (!m || /[eE]/.test(m[0])) return null;
    const shift = count % 2 === 0 ? tx : ty;
    if (isZero(shift)) out = join(out, m[0]);
    else {
      const r = addDecimal(m[0], shift);
      if (r === null) return null;
      out = join(out, r);
    }
    count++;
    i += m[0].length;
  }
  return count > 0 && count % 2 === 0 ? out : null;
}
