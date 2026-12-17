// AI guard: best-effort textual scan for SDK generative-AI APIs.
//
// Matches whole identifiers only (so `generateImageX` is not a hit) and does
// not look at comment/string context: a mention in a comment is still refused.
// It cannot see dynamically built property names; Affinity's own "Use Canva AI
// Studio features" setting is the enforcement of last resort.
//
// Policy: generative
// APIs are refused by default and allowed for one run with --allow-generative,
// which also writes a provenance record (see provenance.ts). The ML-assisted
// ones (background removal, subject selection, depth detection, colourise)
// are not listed here and are always allowed.

import type { AiHit } from "../mcp/types.js";
import { isSafeCloseReceiver } from "./close-receiver.js";
import { maskScript } from "./script-mask.js";

export const AI_IDENTIFIERS: readonly string[] = [
  "generateImage",
  "generativeEditImage",
  "createGenerateImage",
  "createGenerativeEditImage",
  "createGenerateImageCommand",
  "createGenerativeEditImageCommand",
  // The safe wrapper (helpers-patch.ts) calls the generative edit, so it is generative too.
  "axiGenerativePatch",
];

// A helper's own `function axi...(` declaration is a definition, not a call: the
// helper block (HELPERS_SOURCE) must stay free of hits, so declarations are skipped.
const PATTERNS: Array<{ identifier: string; re: RegExp }> = AI_IDENTIFIERS.map((identifier) => ({
  identifier,
  // JS identifier characters are [A-Za-z0-9_$]; \b would treat `$` as a boundary.
  re: new RegExp(`${identifier.startsWith("axi") ? "(?<!function\\s+)" : ""}(?<![\\w$])${identifier}(?![\\w$])`, "g"),
}));

/** The one-line refusal reason shared by `run` and `library save`. */
export function refusalMessage(hit: AiHit): string {
  return `script references SDK AI API ${hit.identifier} at line ${hit.line}`;
}

/** Suggestion for a refusal; `cmd` is the command line to re-run with the flag. */
export function refusalSuggestion(cmd: string): string {
  return `generative AI is opt-in per run: re-run with --allow-generative (${cmd}), which logs provenance; or remove the call. ML features (removeBackground, selectSubject, detectDepth, colourise) need no flag`;
}

/** Returns every occurrence with its 1-based line, sorted by line (then column). */
export function scanForAi(source: string): AiHit[] {
  const hits: Array<AiHit & { col: number }> = [];
  const lines = source.split(/\r\n|\r|\n/);
  lines.forEach((text, i) => {
    for (const { identifier, re } of PATTERNS) {
      re.lastIndex = 0;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        hits.push({ identifier, line: i + 1, col: m.index });
      }
    }
  });
  hits.sort((a, b) => a.line - b.line || a.col - b.col);
  return hits.map(({ identifier, line }) => ({ identifier, line }));
}

// Blocking-call guard: calls that can open a modal prompt in Affinity. Scripts
// run on Affinity's UI thread, so a prompt nobody answers blocks the call until
// it times out and can leave the app hung (2026-10-24: Document.close() on an
// unsaved document had to be force-quit). The scan runs on a masked copy of the
// script (script-mask.ts): comments and string text are blanked, so a mention in
// either is not a hit. `.close(` is a hit unless its receiver is proven to be a
// CurveBuilder or an SDK File from `require('/fs.js')` (close-receiver.ts, which
// gets the masked text copy to read the module string); `.closeAsync(` and
// `/dialog.js` are never exempt. Still textual: dynamic property access is not seen.
const CLOSE_RE = /\.close\s*\(/g;
const CLOSE_ASYNC_RE = /\.closeAsync\s*\(/g;
const DIALOG_RE = /require\s*\(\s*(['"`])\/dialog\.js\1\s*\)/g;

/** Calls that may open a modal prompt, with their 1-based line, sorted by line. */
export function scanForBlocking(source: string): AiHit[] {
  const { code, text } = maskScript(source);
  const found: Array<{ identifier: string; index: number }> = [];
  for (const m of code.matchAll(CLOSE_RE)) {
    if (!isSafeCloseReceiver(code, m.index, text)) found.push({ identifier: "close()", index: m.index });
  }
  for (const m of code.matchAll(CLOSE_ASYNC_RE)) found.push({ identifier: "closeAsync()", index: m.index });
  for (const m of text.matchAll(DIALOG_RE)) {
    if (code.startsWith("require", m.index)) found.push({ identifier: "/dialog.js", index: m.index });
  }
  const hits: AiHit[] = [];
  const seen = new Set<string>();
  for (const { identifier, index } of found) {
    const line = 1 + (source.slice(0, index).match(/\r\n|\r|\n/g) ?? []).length;
    if (seen.has(`${identifier}@${line}`)) continue;
    seen.add(`${identifier}@${line}`);
    hits.push({ identifier, line });
  }
  return hits.sort((a, b) => a.line - b.line); // stable: close, closeAsync, dialog within a line
}
