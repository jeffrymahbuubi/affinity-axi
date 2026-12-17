// Receiver rule of the blocking-call guard: `.close(` is a hit unless the receiver
// is proven to be a CurveBuilder or an SDK File (allowlist; unknown stays refused).
//
// Works on the `code` copy of maskScript (comments and string text blanked).
// Proof is block-scoped: the name is resolved through the enclosing `{ }` blocks,
// innermost first. Only `const NAME = new <ctor>(` counts; anything the rule does
// not model fails closed (false).
//
// A File receiver needs two proofs: its only binding is `const NAME = File.create(`,
// `File.createFromResource(` or `new File(`, and the name `File` itself has exactly
// one binding, a plain `const { ..., File, ... } = require('/fs.js')` (module string
// read from the `text` copy; `text` is required, else File proves nothing). `let`,
// `var`, `File: F`, `fs.File.create(`, parameters, a re-declared `File` and chains
// stay refused. `.closeAsync(` is never exempt.

export const SAFE_CLOSE_CONSTRUCTORS: readonly string[] = ["CurveBuilder"];

const WORD = /[\w$]/;
const SCOPE_ONLY_KEYWORDS = new Set(["if", "while", "switch", "with"]);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function skipWsBack(code: string, k: number): number {
  while (k >= 0 && /\s/.test(code[k]!)) k--;
  return k;
}

/** Index of the "(" matching the ")" at close, or -1. */
function matchingOpenParen(code: string, close: number): number {
  let depth = 0;
  for (let k = close; k >= 0; k--) {
    if (code[k] === ")") depth++;
    else if (code[k] === "(" && --depth === 0) return k;
  }
  return -1;
}

/** Reads the identifier that ends at k; returns it with its start index. */
function wordEndingAt(code: string, k: number): { word: string; start: number } {
  let s = k;
  while (s >= 0 && WORD.test(code[s]!)) s--;
  return { word: code.slice(s + 1, k + 1), start: s + 1 };
}

const hasWord = (s: string, name: string): boolean => new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`).test(s);

/** Brace pairs of `code` (open index to close index), or null when unbalanced. */
function braceMap(code: string): Map<number, number> | null {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let k = 0; k < code.length; k++) {
    if (code[k] === "{") stack.push(k);
    else if (code[k] === "}") {
      const open = stack.pop();
      if (open === undefined) return null;
      pairs.set(open, k);
    }
  }
  return stack.length ? null : pairs;
}

/** Is `name` an arrow parameter anywhere (`name =>` or `(... name ...) =>`)? */
function isArrowParam(code: string, name: string): boolean {
  const re = /=>/g;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    const k = skipWsBack(code, m.index - 1);
    if (code[k] === ")") {
      const open = matchingOpenParen(code, k);
      if (open < 0 || hasWord(code.slice(open, k + 1), name)) return true;
    } else if (wordEndingAt(code, k).word === name) return true;
  }
  return false;
}

/** Text directly in [from, to): nested blocks blanked, except destructuring patterns. */
function directText(code: string, pairs: Map<number, number>, from: number, to: number): string {
  let out = "";
  for (let k = from; k < to; k++) {
    const close = code[k] === "{" ? pairs.get(k) : undefined;
    if (close === undefined || close >= to) {
      out += code[k];
      continue;
    }
    const before = code.slice(from, k).trimEnd();
    out += /(?:^|[^\w$])(?:const|let|var)$/.test(before) ? code.slice(k, close + 1) : " ".repeat(close + 1 - k);
    k = close;
  }
  return out;
}

/** Bindings of `name` in a block's direct text: count, whether the only one is a safe builder or a File init. */
function bindings(direct: string, name: string): { count: number; safe: boolean; viaFile: boolean } {
  const n = escapeRe(name);
  const after = "(?![\\w$])";
  const count = (re: RegExp): number => (direct.match(re) ?? []).length;
  let total = count(new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+${n}${after}`, "g"));
  total += count(new RegExp(`(?<![\\w$.])function\\s*\\*?\\s*${n}${after}`, "g"));
  total += count(new RegExp(`(?<![\\w$.])class\\s+${n}${after}`, "g"));
  total += count(new RegExp(`,\\s*${n}\\s*=(?![=>])`, "g"));
  const destructure = /(?<![\w$.])(?:const|let|var)\s*[{[]/g;
  for (let m = destructure.exec(direct); m; m = destructure.exec(direct)) {
    const pattern = direct.slice(m.index + m[0].length - 1).split("=")[0]!;
    if (hasWord(pattern, name)) total++;
  }
  const ctors = SAFE_CLOSE_CONSTRUCTORS.map(escapeRe).join("|");
  const safe = new RegExp(`(?<![\\w$.])const\\s+${n}\\s*=\\s*new\\s+(?:${ctors})\\s*\\(`).test(direct);
  const fileInit = new RegExp(
    `(?<![\\w$.])const\\s+${n}\\s*=\\s*(?:File\\s*\\.\\s*(?:create|createFromResource)\\s*\\(|new\\s+File\\s*\\()`,
  ).test(direct);
  return { count: total, safe: total === 1 && safe, viaFile: total === 1 && fileInit };
}

/** Is the only binding of `File` in this direct text a plain `const { ..., File, ... } = require('/fs.js')`? */
function isFsFileImport(direct: string, textSlice: string): boolean {
  const re = /(?<![\w$.])const\s*\{([^{}]*)\}\s*=\s*require\s*\(\s*(['"])( *)\2\s*\)/dg;
  for (const m of direct.matchAll(re)) {
    if (!m[1]!.split(",").some((e) => e.trim() === "File")) continue;
    const [from, to] = m.indices![3]!;
    if (textSlice.slice(from, to) === "/fs.js") return true;
  }
  return false;
}

/** Is `File`, resolved from dotIndex like any receiver, proven to be the one from /fs.js? */
function isProvenFile(code: string, text: string, pairs: Map<number, number>, dotIndex: number): boolean {
  if (isArrowParam(code, "File")) return false;
  const blocks = [...pairs.entries()]
    .filter(([open, close]) => open < dotIndex && close > dotIndex)
    .sort((a, b) => b[0] - a[0]);
  const scopes: Array<[number, number, number]> = blocks.map(([open, close]) => [open + 1, close, open]);
  scopes.push([0, code.length, -1]);
  for (const [from, to, open] of scopes) {
    const direct = directText(code, pairs, from, to);
    const found = bindings(direct, "File");
    if (found.count > 0) return found.count === 1 && isFsFileImport(direct, text.slice(from, to));
    if (open >= 0 && headerBinds(code, open, "File")) return false;
  }
  return false;
}

/** Does the block header at `open` bind `name` (parameter, catch, for declaration)? */
function headerBinds(code: string, open: number, name: string): boolean {
  let k = skipWsBack(code, open - 1);
  if (code[k] === ">" && code[k - 1] === "=") k = skipWsBack(code, k - 2);
  else if (code[k] !== ")") return false;
  if (code[k] !== ")") return wordEndingAt(code, k).word === name;
  const paren = matchingOpenParen(code, k);
  if (paren < 0) return true; // fail closed
  const group = code.slice(paren + 1, k);
  let kw = wordEndingAt(code, skipWsBack(code, paren - 1)).word;
  if (kw === "await") kw = "for";
  if (SCOPE_ONLY_KEYWORDS.has(kw)) return false;
  if (kw === "for") {
    const decl = /(?:^|[^\w$])(?:const|let|var)\s*([^;=]*?)(?:\s+(?:of|in)\s|=|;|$)/.exec(group);
    return decl ? hasWord(decl[1]!, name) : false;
  }
  return hasWord(group, name);
}

/** code = maskScript(source).code; dotIndex = offset of the "." of ".close". */
export function isSafeCloseReceiver(code: string, dotIndex: number, text?: string): boolean {
  let k = skipWsBack(code, dotIndex - 1);
  if (code[k] === "?") k = skipWsBack(code, k - 1);
  if (k < 0) return false;

  if (code[k] === ")") return isSafeChain(code, k);
  if (!WORD.test(code[k]!)) return false;
  const { word: name, start } = wordEndingAt(code, k);
  const prev = code[skipWsBack(code, start - 1)];
  if (prev === "." || prev === ")" || prev === "]") return false;
  return isProvenBuilder(code, dotIndex, name, text);
}

/** Chain: `new CurveBuilder().a().b()` ending in `)` at k. */
function isSafeChain(code: string, k: number): boolean {
  for (;;) {
    const open = matchingOpenParen(code, k);
    if (open < 0) return false;
    const callee = skipWsBack(code, open - 1);
    if (callee < 0 || !WORD.test(code[callee]!)) return false;
    const { word, start } = wordEndingAt(code, callee);
    const before = skipWsBack(code, start - 1);
    if (SAFE_CLOSE_CONSTRUCTORS.includes(word) && /(?<![\w$])new$/.test(code.slice(0, before + 1))) return true;
    if (code[before] !== ".") return false;
    k = skipWsBack(code, before - 1);
    if (code[k] === "?") k = skipWsBack(code, k - 1);
    if (code[k] !== ")") return false;
  }
}

function isProvenBuilder(code: string, dotIndex: number, name: string, text?: string): boolean {
  const pairs = braceMap(code);
  if (!pairs || isArrowParam(code, name)) return false;
  const fileOk = (viaFile: boolean): boolean => viaFile && text !== undefined && isProvenFile(code, text, pairs, dotIndex);
  const blocks = [...pairs.entries()]
    .filter(([open, close]) => open < dotIndex && close > dotIndex)
    .sort((a, b) => b[0] - a[0]);
  for (const [open, close] of blocks) {
    const found = bindings(directText(code, pairs, open + 1, close), name);
    if (found.count > 0) return found.safe || fileOk(found.viaFile);
    if (headerBinds(code, open, name)) return false;
  }
  const found = bindings(directText(code, pairs, 0, code.length), name);
  return found.count > 0 && (found.safe || fileOk(found.viaFile));
}
