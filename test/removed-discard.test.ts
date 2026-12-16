// The discard feature is gone: no source file may bring back its flags, throwaway-save helpers or file name.
// Refusal texts say "cannot discard" / "no discard option" and are allowed; only the removed identifiers are banned.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const BANNED = ["--discard", "--scratch", "affinity-axi-discard", "discardDoc", "discardPath", "throwaway"];

function walk(dir: string, keep: (name: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, keep));
    else if (keep(name)) out.push(p);
  }
  return out;
}

const hits = (files: string[], words: string[]): string[] =>
  files.flatMap((f) => {
    const text = readFileSync(f, "utf8");
    return words.filter((w) => text.includes(w)).map((w) => `${relative(ROOT, f).replaceAll("\\", "/")}: ${w}`);
  });

describe("removed discard feature", () => {
  it("src/**/*.ts holds none of the removed flags or helpers", () => {
    const files = walk(join(ROOT, "src"), (n) => n.endsWith(".ts"));
    expect(hits(files, BANNED)).toEqual([]);
  });

  it("README.md, docs/agent-guide.md and examples/_help/*.txt name neither --discard nor --scratch", () => {
    const files = [join(ROOT, "README.md"), join(ROOT, "docs", "agent-guide.md"), ...walk(join(ROOT, "examples", "_help"), (n) => n.endsWith(".txt"))];
    expect(hits(files, ["--discard", "--scratch"])).toEqual([]);
  });
});
