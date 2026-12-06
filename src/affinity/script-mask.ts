// Script masking for the blocking-call guard (see guard.ts).
//
// A single-pass lexer, not a parser. It returns two copies of the source with the
// same length and the same line breaks, so an index maps straight to a line:
//   text: comments blanked (spaces);
//   code: comments blanked, and the text of '...', "..." and `...` blanked
//         (the quotes stay; `${ ... }` expressions are code and lexed in place).
// It fails closed: regex bodies are never blanked, an unterminated quote is left
// as is to the line end, an unterminated template or block comment to the file end.

export interface MaskedScript {
  code: string;
  text: string;
}

const REGEX_PREV_CHARS = "(,=:[!&|?{};+-*%<>~^";
const REGEX_PREV_WORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);

const isNl = (c: string | undefined): boolean => c === "\n" || c === "\r";
const isIdChar = (c: string | undefined): boolean => c !== undefined && /[\w$]/.test(c);

export function maskScript(source: string): MaskedScript {
  const n = source.length;
  const code = source.split("");
  const text = source.split("");

  const blank = (arr: string[], from: number, to: number): void => {
    for (let k = from; k < to; k++) if (!isNl(arr[k])) arr[k] = " ";
  };
  const restore = (from: number, to: number): void => {
    for (let k = from; k < to; k++) {
      code[k] = source[k]!;
      text[k] = source[k]!;
    }
  };

  /** Index just past a regex literal that starts at i, or -1 when the slash is a division. */
  const regexEnd = (i: number): number => {
    let inClass = false;
    for (let j = i + 1; j < n; j++) {
      const c = source[j]!;
      if (isNl(c)) return -1;
      if (c === "\\") j++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) return j + 1;
    }
    return -1;
  };

  /** Template at i (a backtick). Returns the index after it, or n when unterminated. */
  const lexTemplate = (i: number): number => {
    let part = i + 1;
    for (let j = i + 1; j < n; j++) {
      const c = source[j]!;
      if (c === "\\") j++;
      else if (c === "`") {
        blank(code, part, j);
        return j + 1;
      } else if (c === "$" && source[j + 1] === "{") {
        blank(code, part, j);
        const close = lexRange(j + 2, true);
        if (close >= n) break;
        j = close;
        part = close + 1;
      }
    }
    restore(i, n);
    return n;
  };

  /** Lexes from start; with stopAtBrace returns the index of the unmatched `}` (n when none). */
  function lexRange(start: number, stopAtBrace: boolean): number {
    let i = start;
    let depth = 0;
    let prevChar = "";
    let prevWord = "";
    while (i < n) {
      const c = source[i]!;
      if (c === "/" && source[i + 1] === "/") {
        let j = i;
        while (j < n && !isNl(source[j])) j++;
        blank(code, i, j);
        blank(text, i, j);
        i = j;
      } else if (c === "/" && source[i + 1] === "*") {
        const end = source.indexOf("*/", i + 2);
        if (end < 0) return n; // unterminated: left as is to the end of the file
        blank(code, i, end + 2);
        blank(text, i, end + 2);
        i = end + 2;
      } else if (c === "'" || c === '"') {
        let j = i + 1;
        while (j < n && source[j] !== c && !isNl(source[j])) j += source[j] === "\\" ? 2 : 1;
        if (j < n && source[j] === c) blank(code, i + 1, j);
        i = j + 1; // unterminated: left as is up to the line end
        prevChar = c;
        prevWord = "";
      } else if (c === "`") {
        i = lexTemplate(i);
        prevChar = "`";
        prevWord = "";
      } else if (c === "/") {
        const regexPrev = prevWord ? REGEX_PREV_WORDS.has(prevWord) : prevChar === "" || REGEX_PREV_CHARS.includes(prevChar);
        const end = regexPrev ? regexEnd(i) : -1;
        if (end > 0) {
          i = end;
          prevChar = ")";
        } else {
          i++;
          prevChar = c;
        }
        prevWord = "";
      } else if (isIdChar(c)) {
        let j = i;
        while (isIdChar(source[j])) j++;
        prevWord = source.slice(i, j);
        prevChar = source[j - 1]!;
        i = j;
      } else {
        if (c === "{") depth++;
        else if (c === "}") {
          if (stopAtBrace && depth === 0) return i;
          depth--;
        }
        if (!/\s/.test(c)) {
          prevChar = c;
          prevWord = "";
        }
        i++;
      }
    }
    return n;
  }

  lexRange(0, false);
  return { code: code.join(""), text: text.join("") };
}
