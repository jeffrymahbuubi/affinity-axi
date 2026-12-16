// SVG cleaner for Affinity's "SVG (for export)" output: bakes the artboard offset
// into the geometry, writes presentation attributes instead of `style`, drops
// inert boilerplate, and (opt-in) removes the artboard fill rectangle and maps a
// one-colour picture to currentColor. The plain clean never changes how the
// picture renders; whatever is not understood is left alone and reported.
// Pure and never throws.

import { addDecimal, shiftPathData, shiftPoints } from "./svg-path.js";
import {
  childEls, getAttr, isBlank, parseSvg, serializeSvg, setAttr, walk,
  type Attr, type Doc, type El, type Node,
} from "./svg-xml.js";

export interface SvgCleanOptions {
  background?: "keep" | "drop";
  currentColor?: boolean;
}
export type SvgCleanStatus = "cleaned" | "partial" | "unchanged" | "unparsed";
export interface SvgCleanReport {
  status: SvgCleanStatus;
  applied: string[];
  kept: string[];
}

const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const NUMS = "[+-]?(?:\\d+\\.?\\d*|\\.\\d+)";
const SEP = "\\s*[,\\s]\\s*";
const MATRIX = new RegExp(`^matrix\\(\\s*(${Array(6).fill(NUMS).join(SEP)})\\s*\\)$`);
const TRANSLATE = new RegExp(`^translate\\(\\s*(${NUMS})(?:${SEP}(${NUMS}))?\\s*\\)$`);
const ALLOW = new Set(("fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin " +
  "stroke-miterlimit stroke-dasharray stroke-dashoffset stroke-opacity opacity clip-rule clip-path mask " +
  "filter display visibility color stop-color stop-opacity paint-order vector-effect").split(" "));
const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text"]);
const COORDS: Record<string, Array<[string, "x" | "y"]>> = {
  rect: [["x", "x"], ["y", "y"]],
  circle: [["cx", "x"], ["cy", "y"]],
  ellipse: [["cx", "x"], ["cy", "y"]],
  line: [["x1", "x"], ["y1", "y"], ["x2", "x"], ["y2", "y"]],
};

interface Decl { raw: string; name: string; value: string; important: boolean }

/** Split a style attribute on top-level semicolons; null when a piece is not `name:value`. */
function parseStyle(v: string): Decl[] | null {
  const parts: string[] = [];
  let depth = 0, quote = "", cur = "";
  for (const c of v) {
    if (quote) { if (c === quote) quote = ""; }
    else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += c;
  }
  parts.push(cur);
  const out: Decl[] = [];
  for (const p of parts) {
    const raw = p.trim();
    if (!raw) continue;
    const k = raw.indexOf(":");
    if (k <= 0) return null;
    const value = raw.slice(k + 1).trim();
    out.push({ raw, name: raw.slice(0, k).trim().toLowerCase(), value, important: /!\s*important\s*$/i.test(value) });
  }
  return out;
}

const hasStyleEl = (root: El) => { let f = false; walk(root, (e) => { if (e.name === "style") f = true; }); return f; };
// CSS properties that move or replace geometry without being attributes of the element.
const GEOMETRY_CSS = new Set(["transform", "transform-origin", "transform-box", "translate", "rotate", "scale", "offset-path", "offset", "d", "x", "y", "cx", "cy"]);
/** Why an element's style makes a translation unsafe, or null. */
function cssBlocker(e: El): string | null {
  const st = getAttr(e, "style");
  const decls = st === undefined ? [] : parseStyle(st);
  if (!decls) return `unreadable style on <${e.name}>`;
  const hit = decls.find((d) => GEOMETRY_CSS.has(d.name));
  if (hit) return `css ${hit.name} on <${e.name}>`;
  const att = e.attrs.find((a) => a.name === "transform-origin" || a.name === "transform-box");
  return att ? `${att.name} on <${e.name}>` : null;
}
const hasUrl = (e: El) => e.attrs.some((a) => a.value.includes("url("));
/** Value of a property on an element: leftover style wins over the attribute. */
function propOf(e: El, prop: string): string | undefined {
  const st = getAttr(e, "style");
  const d = st ? parseStyle(st)?.filter((x) => x.name === prop).pop() : undefined;
  return d ? d.value.replace(/\s*!\s*important$/i, "") : getAttr(e, prop);
}

const nums = (v: string | undefined): string[] => (v ?? "").trim().split(/[,\s]+/);

interface Wrapper { el: El; tx: string; ty: string }
function findWrapper(root: El): Wrapper | null {
  const kids = childEls(root);
  const g = kids[0];
  if (!g || kids.length !== 1 || g.name !== "g" || g.attrs.length !== 1) return null;
  const t = getAttr(g, "transform");
  if (t === undefined) return null;
  const m = MATRIX.exec(t.trim());
  if (m) {
    const n = nums(m[1]);
    if (Number(n[0]) !== 1 || Number(n[1]) !== 0 || Number(n[2]) !== 0 || Number(n[3]) !== 1) return null;
    return { el: g, tx: n[4] ?? "0", ty: n[5] ?? "0" };
  }
  const tr = TRANSLATE.exec(t.trim());
  return tr ? { el: g, tx: tr[1] ?? "0", ty: tr[2] ?? "0" } : null;
}

// ---- step 2: artboard background ----
function backgroundStep(doc: Doc, text: string, drop: boolean, w: Wrapper | null, rep: SvgCleanReport): void {
  if (hasStyleEl(doc.root)) {
    if (drop) rep.kept.push("background: <style> element");
    return;
  }
  const host = w ? w.el : doc.root;
  const kids = childEls(host);
  const rect = kids[0];
  const group = kids[1];
  const tx = w ? w.tx : "0";
  const ty = w ? w.ty : "0";
  const vb = nums(getAttr(doc.root, "viewBox"));
  let ok = !!rect && rect.name === "rect" && !!group && group.name === "g" && vb.length === 4;
  if (ok && rect && group) {
    const id = getAttr(rect, "id");
    const aid = getAttr(group, "affinity:id");
    ok = id !== undefined && aid !== undefined && (aid === id || getAttr(group, "id") === `${id}1`) &&
      !["transform", "rx", "ry"].some((k) => getAttr(rect, k) !== undefined) &&
      !text.includes(`#${id}`);
    const eq = (x: string | null | undefined, y: string | undefined) =>
      x != null && y !== undefined && NUM.test(x) && NUM.test(y) && Number(x) === Number(y);
    if (ok) {
      ok = eq(addDecimal(getAttr(rect, "x") ?? "0", tx), vb[0]) && eq(addDecimal(getAttr(rect, "y") ?? "0", ty), vb[1]) &&
        eq(getAttr(rect, "width"), vb[2]) && eq(getAttr(rect, "height"), vb[3]);
    }
  }
  if (!ok || !rect) {
    if (drop) rep.kept.push("background: no artboard rect");
    return;
  }
  const fill = propOf(rect, "fill");
  const stroke = propOf(rect, "stroke") ?? propOf(doc.root, "stroke");
  const hasStroke = stroke !== undefined && stroke.trim() !== "none";
  const invisible = fill !== undefined && fill.trim() === "none" && !hasStroke && !hasUrl(rect);
  if (!drop && !invisible) return;
  if (drop && hasStroke) { rep.kept.push("background: no artboard rect"); return; }
  const i = host.children.indexOf(rect);
  const prev = host.children[i - 1];
  host.children.splice(prev && isBlank(prev) ? i - 1 : i, prev && isBlank(prev) ? 2 : 1);
  rep.applied.push(`background ${fill ?? "black"}`);
}

// ---- step 3: bake the wrapper offset ----
function planShift(el: El, tx: string, ty: string, ops: Array<() => void>): string | null {
  for (const c of childEls(el)) {
    const css = cssBlocker(c);
    if (css) return css;
    const tr = getAttr(c, "transform");
    if (tr !== undefined) {
      const m = MATRIX.exec(tr.trim());
      if (!m) return `non-matrix transform on <${c.name}>`;
      const n = nums(m[1]);
      const e = addDecimal(n[4] ?? "", tx), f = addDecimal(n[5] ?? "", ty);
      if (e === null || f === null) return `transform numbers on <${c.name}>`;
      ops.push(() => setAttr(c, "transform", `matrix(${n.slice(0, 4).join(",")},${e},${f})`));
      continue;
    }
    if (hasUrl(c)) return `url() paint on <${c.name}>`;
    if (c.name === "g") {
      const r = planShift(c, tx, ty, ops);
      if (r) return r;
    } else if (c.name === "path" || c.name === "polyline" || c.name === "polygon") {
      const key = c.name === "path" ? "d" : "points";
      const v = getAttr(c, key);
      const r = v === undefined ? null : (c.name === "path" ? shiftPathData : shiftPoints)(v, tx, ty);
      if (r === null) return c.name === "path" ? "path data" : `${key} on <${c.name}>`;
      ops.push(() => setAttr(c, key, r));
    } else if (COORDS[c.name] !== undefined) {
      for (const [attr, axis] of COORDS[c.name] ?? []) {
        const t = axis === "x" ? tx : ty;
        const v = getAttr(c, attr) ?? "0";
        const r = addDecimal(v, t);
        if (r === null) return `coordinate unit on <${c.name}>`;
        if (Number(t) !== 0) ops.push(() => setAttr(c, attr, r));
      }
    } else return `<${c.name}>`;
  }
  return null;
}

function dedent(nodes: Node[], step: number): void {
  for (const n of nodes) {
    if (n.kind === "el") { if (n.name !== "text") dedent(n.children, step); }
    else if (isBlank(n)) {
      const k = n.raw.lastIndexOf("\n");
      if (k >= 0 && n.raw.length - k - 1 >= step) n.raw = n.raw.slice(0, n.raw.length - step);
    }
  }
}

function offsetStep(root: El, w: Wrapper | null, rep: SvgCleanReport): void {
  if (!w) return;
  const zero = Number(w.tx) === 0 && Number(w.ty) === 0;
  const ops: Array<() => void> = [];
  const block = hasStyleEl(root) ? "<style> element (selectors may depend on the structure)" : zero ? null : hasUrl(root) ? "url() paint on <svg>" : planShift(w.el, w.tx, w.ty, ops);
  if (block) { rep.kept.push(`offset: ${block}`); return; }
  ops.forEach((f) => f());
  const at = root.children.indexOf(w.el);
  const prev = root.children[at - 1];
  const indent = (s: string) => s.length - s.lastIndexOf("\n") - 1;
  const lastKid = w.el.children[w.el.children.length - 1];
  const firstKid = w.el.children[0];
  const next = root.children[at + 1];
  let inner = [...w.el.children];
  let from = at, count = 1;
  if (prev && isBlank(prev) && firstKid && isBlank(firstKid) && next && isBlank(next)) {
    const step = indent(firstKid.raw) - indent(prev.raw);
    if (step > 0) dedent(inner, step);
    from = at - 1;
    count = 2;
    if (lastKid && isBlank(lastKid) && inner.length > 1) inner = inner.slice(0, -1);
  }
  root.children.splice(from, count, ...inner);
  rep.applied.push(`offset ${w.tx},${w.ty}`);
}

// ---- step 4: style -> attributes ----
function styleStep(root: El, rep: SvgCleanReport): void {
  if (hasStyleEl(root)) { rep.kept.push("style: <style> element"); return; }
  const left = new Set<string>();
  let count = 0;
  walk(root, (el) => {
    const idx = el.attrs.findIndex((a) => a.name === "style");
    if (idx < 0) return;
    const st = el.attrs[idx];
    const decls = st ? parseStyle(st.value) : null;
    if (!decls) { left.add("unreadable style"); return; }
    const names = decls.map((d) => d.name);
    if (names.some((n, i) => names.indexOf(n) !== i)) { decls.forEach((d) => left.add(d.name)); return; }
    const conv = decls.filter((d) => ALLOW.has(d.name) && !d.important && d.value !== "" && !/["<&]/.test(d.value) && !/\b(var|calc|env|attr)\(/i.test(d.value));
    decls.filter((d) => !conv.includes(d)).forEach((d) => left.add(d.name));
    if (!conv.length) return;
    const rest = decls.filter((d) => !conv.includes(d));
    const inserts: Attr[] = [];
    for (const c of conv) {
      const ex = el.attrs.find((a) => a.name === c.name);
      if (ex) { ex.value = c.value; ex.quote = '"'; }
      else inserts.push({ pre: " ", name: c.name, eq: "=", quote: '"', value: c.value });
    }
    st!.value = rest.map((d) => d.raw).join(";") + ";";
    el.attrs.splice(idx, 1, ...(rest.length && st ? [st] : []), ...inserts);
    count++;
  });
  if (count) rep.applied.push(`styles ${count}`);
  if (left.size) rep.kept.push(`style: ${[...left].sort().join(", ")}`);
}

// ---- step 5: currentColor ----
function canon(v: string): string {
  const t = v.trim().toLowerCase().replace(/\s+/g, "");
  const rgb = /^rgb\((\d{1,3}),(\d{1,3}),(\d{1,3})\)$/.exec(t);
  if (rgb) return "#" + rgb.slice(1).map((x) => Number(x).toString(16).padStart(2, "0")).join("");
  if (/^#[0-9a-f]{3}$/.test(t)) return "#" + [...t.slice(1)].map((x) => x + x).join("");
  if (t === "black") return "#000000";
  if (t === "white") return "#ffffff";
  return t;
}

function colourStep(root: El, rep: SvgCleanReport): void {
  let url = false;
  let other = "";
  walk(root, (e) => {
    if (hasUrl(e)) url = true;
    if (e.name === "image" || e.name === "use" || e.name === "foreignObject") other ||= e.name;
  });
  if (hasStyleEl(root)) { rep.kept.push("currentColor: <style> element"); return; }
  if (other) { rep.kept.push(`currentColor: <${other}> element`); return; }
  if (url) { rep.kept.push("currentColor: url() paint"); return; }
  const found = new Map<string, string>();
  let implicit = false;
  const visit = (el: El, fill: string | undefined, stroke: string | undefined): void => {
    const pf = propOf(el, "fill"), ps = propOf(el, "stroke");
    const f = pf && pf.trim() !== "inherit" ? pf : fill;
    const s = ps && ps.trim() !== "inherit" ? ps : stroke;
    if (SHAPES.has(el.name)) {
      if (f === undefined) implicit = true;
      for (const v of [f ?? "black", s]) {
        if (v !== undefined && v.trim() !== "none" && !found.has(canon(v))) found.set(canon(v), v.trim());
      }
    }
    for (const c of childEls(el)) visit(c, f, s);
  };
  visit(root, undefined, undefined);
  if (found.size === 0 || (found.size === 1 && found.has("currentcolor"))) return;
  if (found.size > 1) { rep.kept.push(`currentColor: ${found.size} colours`); return; }
  const [key, written] = [...found][0] as [string, string];
  const swap = (v: string) => (canon(v) === key ? "currentColor" : v);
  walk(root, (el) => {
    for (const a of el.attrs) if (a.name === "fill" || a.name === "stroke") a.value = swap(a.value);
    const st = el.attrs.find((a) => a.name === "style");
    const ds = st ? parseStyle(st.value) : null;
    if (st && ds) {
      st.value = ds.map((d) => {
        const bare = d.value.replace(/\s*!\s*important$/i, "");
        return (d.name === "fill" || d.name === "stroke") && canon(bare) === key
          ? `${d.name}:currentColor${d.important ? " !important" : ""}` : d.raw;
      }).join(";") + ";";
    }
  });
  if (implicit && getAttr(root, "fill") === undefined) setAttr(root, "fill", "currentColor");
  rep.applied.push(`currentColor ${written}`);
}

// ---- step 6: boilerplate ----
function boilerplateStep(doc: Doc, rep: SvgCleanReport): void {
  let changed = false;
  const kept: Node[] = [];
  for (let i = 0; i < doc.before.length; i++) {
    const n = doc.before[i];
    if (!n) continue;
    const next = doc.before[i + 1];
    const drop = n.kind === "tok" && ((n.type === "decl" && !/encoding\s*=\s*["'](?!utf-8["'])/i.test(n.raw)) || n.type === "doctype");
    if (drop) {
      changed = true;
      if (next && isBlank(next)) i++;
    } else kept.push(n);
  }
  doc.before = kept;
  let xlink = false, text = false, affEl = false;
  walk(doc.root, (e) => {
    if (e.name === "text") text = true;
    if (e.name.startsWith("affinity:")) affEl = true;
    if (e.attrs.some((a) => a.name.startsWith("xlink:"))) xlink = true;
  });
  const styled = hasStyleEl(doc.root);
  walk(doc.root, (e) => {
    const before = e.attrs.length;
    e.attrs = e.attrs.filter((a) => {
      if (styled) return a.name !== "version" || e !== doc.root;
      if (a.name.startsWith("affinity:")) return false;
      if (e === doc.root) {
        if (a.name === "version") return false;
        if (a.name === "xmlns:affinity" && !affEl) return false;
        if (a.name === "xmlns:xlink" && !xlink) return false;
      }
      return !(a.name === "xml:space" && !text);
    });
    if (e.attrs.length !== before) changed = true;
  });
  if (changed) rep.applied.push("boilerplate");
}

function finish(text: string, rep: SvgCleanReport): { text: string; report: SvgCleanReport } {
  rep.status = rep.applied.length === 0 ? "unchanged" : rep.kept.length ? "partial" : "cleaned";
  return { text, report: rep };
}

function run(text: string, opts: SvgCleanOptions): { text: string; report: SvgCleanReport } {
  const rep: SvgCleanReport = { status: "unchanged", applied: [], kept: [] };
  const parsed = parseSvg(text);
  if ("error" in parsed) return { text, report: { status: "unparsed", applied: [], kept: [`unparsed: ${parsed.error}`] } };
  const doc = parsed.doc;
  const w = findWrapper(doc.root);
  backgroundStep(doc, text, opts.background === "drop", w, rep);
  offsetStep(doc.root, w, rep);
  styleStep(doc.root, rep);
  if (opts.currentColor) colourStep(doc.root, rep);
  boilerplateStep(doc, rep);
  let nested = 0;
  walk(doc.root, (e) => { if (getAttr(e, "transform") !== undefined) nested++; });
  if (nested) rep.kept.push(`transforms: ${nested} nested`);
  return finish(rep.applied.length ? serializeSvg(doc) : text, rep);
}

/** Clean SVG text. Pure, never throws, idempotent on `text`. */
export function cleanSvg(text: string, opts: SvgCleanOptions = {}): { text: string; report: SvgCleanReport } {
  try {
    return run(typeof text === "string" ? text : "", opts ?? {});
  } catch {
    return { text: typeof text === "string" ? text : "", report: { status: "unparsed", applied: [], kept: ["unparsed: internal error"] } };
  }
}
