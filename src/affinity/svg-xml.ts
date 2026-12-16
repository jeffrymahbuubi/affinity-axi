// Minimal, lossless XML tree for the SVG cleaner. Parsing an unedited file and
// serialising it again reproduces the input byte for byte (line endings, attribute
// spacing, quote characters). The parser refuses (returns an error string) on
// anything it does not model: internal DTD subsets, entities, CDATA, processing
// instructions other than the XML declaration, unquoted attributes, mismatched
// tags and a root element that is not <svg>. Nothing here throws.

export interface Attr {
  pre: string; // whitespace before the name
  name: string;
  eq: string; // "=" with its surrounding whitespace
  quote: string;
  value: string; // raw, as written
}
export interface Tok {
  kind: "tok";
  type: "decl" | "doctype" | "comment" | "text";
  raw: string;
}
export interface El {
  kind: "el";
  name: string;
  attrs: Attr[];
  tail: string; // whitespace before > or />
  selfClosing: boolean;
  closeRaw: string; // the closing tag as written ("" when self-closing)
  children: Node[];
}
export type Node = Tok | El;
export interface Doc {
  before: Node[];
  root: El;
  after: Node[];
}

const BLANK = /^[\s﻿]*$/;

/** Parse an SVG document; `{ error }` names why it was refused. */
export function parseSvg(s: string): { doc: Doc } | { error: string } {
  try {
    return parseInner(s);
  } catch {
    return { error: "malformed xml" };
  }
}

function parseInner(s: string): { doc: Doc } | { error: string } {
  const err = (error: string) => ({ error });
  const n = s.length;
  const stack: El[] = [];
  const top: Node[] = [];
  let root: El | null = null;
  const push = (node: Node) => (stack.at(-1)?.children ?? top).push(node);
  const tok = (type: Tok["type"], raw: string): Tok => ({ kind: "tok", type, raw });
  let i = 0;
  while (i < n) {
    if (s[i] !== "<") {
      let j = s.indexOf("<", i);
      if (j < 0) j = n;
      const text = s.slice(i, j);
      if (!stack.length && !BLANK.test(text)) return err("text outside the root element");
      push(tok("text", text));
      i = j;
      continue;
    }
    if (s.startsWith("<!--", i)) {
      const end = s.indexOf("-->", i + 4);
      if (end < 0) return err("unterminated comment");
      push(tok("comment", s.slice(i, end + 3)));
      i = end + 3;
      continue;
    }
    if (s.startsWith("<![CDATA[", i)) return err("CDATA section");
    if (s.startsWith("<?", i)) {
      const end = s.indexOf("?>", i);
      const raw = end < 0 ? "" : s.slice(i, end + 2);
      const first = i === 0 || (i === 1 && s[0] === "﻿");
      if (!first || !/^<\?xml\s/.test(raw)) return err("processing instruction");
      push(tok("decl", raw));
      i = end + 2;
      continue;
    }
    if (s.startsWith("<!", i)) {
      if (!s.startsWith("<!DOCTYPE", i) || stack.length || root) return err("unsupported declaration");
      let j = i + 9;
      let quote = "";
      for (; j < n; j++) {
        const c = s[j];
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "[") return err("DOCTYPE with an internal subset");
        else if (c === ">") break;
      }
      if (j >= n) return err("unterminated DOCTYPE");
      push(tok("doctype", s.slice(i, j + 1)));
      i = j + 1;
      continue;
    }
    if (s[i + 1] === "/") {
      const m = /^<\/([^\s>]+)\s*>/.exec(s.slice(i, i + 200));
      const open = stack.at(-1);
      if (!m || !open || open.name !== m[1]) return err("mismatched closing tag");
      open.closeRaw = m[0];
      stack.pop();
      i += m[0].length;
      continue;
    }
    const nm = /^<([^\s/>!?=<"']+)/.exec(s.slice(i, i + 200));
    if (!nm) return err("malformed tag");
    if (!stack.length && root) return err("more than one root element");
    if (!stack.length && nm[1] !== "svg") return err("root element is not svg");
    const el: El = { kind: "el", name: nm[1] as string, attrs: [], tail: "", selfClosing: false, closeRaw: "", children: [] };
    let pos = i + nm[0].length;
    const ws = /\s*/y;
    const nameRe = /[^\s=/>"'<]+/y;
    const eqRe = /\s*=\s*/y;
    for (;;) {
      ws.lastIndex = pos;
      const pre = ws.exec(s)![0];
      pos += pre.length;
      if (s[pos] === ">") {
        el.tail = pre;
        pos += 1;
        break;
      }
      if (s.startsWith("/>", pos)) {
        el.tail = pre;
        el.selfClosing = true;
        pos += 2;
        break;
      }
      nameRe.lastIndex = pos;
      const an = nameRe.exec(s);
      if (!an) return err("malformed attribute");
      pos += an[0].length;
      eqRe.lastIndex = pos;
      const eq = eqRe.exec(s);
      if (!eq) return err("attribute without a value");
      pos += eq[0].length;
      const q = s[pos];
      if (q !== '"' && q !== "'") return err("unquoted attribute");
      const end = s.indexOf(q, pos + 1);
      if (end < 0) return err("unterminated attribute");
      const value = s.slice(pos + 1, end);
      if (value.includes("<")) return err("'<' in an attribute value");
      if (el.attrs.some((a) => a.name === an[0])) return err("duplicate attribute");
      el.attrs.push({ pre, name: an[0] as string, eq: eq[0], quote: q, value });
      pos = end + 1;
    }
    push(el);
    if (!stack.length) root = el;
    if (!el.selfClosing) stack.push(el);
    i = pos;
  }
  if (stack.length) return err("unclosed element");
  if (!root) return err("no root element");
  const at = top.indexOf(root);
  const after = top.slice(at + 1);
  if (after.some((x) => x.kind === "el")) return err("more than one root element");
  return { doc: { before: top.slice(0, at), root, after } };
}

function ser(node: Node): string {
  if (node.kind === "tok") return node.raw;
  const attrs = node.attrs.map((a) => `${a.pre}${a.name}${a.eq}${a.quote}${a.value}${a.quote}`).join("");
  const open = `<${node.name}${attrs}${node.tail}${node.selfClosing ? "/>" : ">"}`;
  return open + node.children.map(ser).join("") + node.closeRaw;
}

export function serializeSvg(doc: Doc): string {
  return [...doc.before, doc.root, ...doc.after].map(ser).join("");
}

export function getAttr(el: El, name: string): string | undefined {
  return el.attrs.find((a) => a.name === name)?.value;
}
/** Replace the value of an attribute, or append it. The value must not contain a double quote. */
export function setAttr(el: El, name: string, value: string): void {
  const a = el.attrs.find((x) => x.name === name);
  if (a) {
    a.value = value;
    a.quote = '"';
  } else el.attrs.push({ pre: " ", name, eq: "=", quote: '"', value });
}
export function delAttr(el: El, name: string): boolean {
  const i = el.attrs.findIndex((a) => a.name === name);
  if (i >= 0) el.attrs.splice(i, 1);
  return i >= 0;
}
export function childEls(el: El): El[] {
  return el.children.filter((c): c is El => c.kind === "el");
}
export function isBlank(node: Node): node is Tok {
  return node.kind === "tok" && node.type === "text" && /^\s*$/.test(node.raw);
}
/** Depth-first walk, parents before children. */
export function walk(el: El, fn: (e: El) => void): void {
  fn(el);
  for (const c of childEls(el)) walk(c, fn);
}
