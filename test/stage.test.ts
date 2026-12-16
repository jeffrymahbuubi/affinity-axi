// stage: the seam that moves an export out of a Desktop temp file into a dot-folder.
// All paths live in a fake Desktop under the system temp folder; nothing touches the real Desktop.

import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AxiError, UsageError } from "../src/output/errors.js";
import {
  dropStaged, landDir, lateNote, settleFile, stagedDirFor, stagedFileFor, stagedPairs, stagingReason, sweepStaged, type StageIo,
} from "../src/affinity/stage.js";
import { renameSync, rmSync as realRm } from "node:fs";

let root: string;
let desktop: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "axi-stage-")));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (p: string, text = "x"): string => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
  return p;
};
const age = (p: string, ms: number): void => {
  const t = new Date(Date.now() - ms);
  utimesSync(p, t, t);
};
/** A rename that fails once (another volume) and then works. */
const failFirst = (): typeof renameSync => {
  let n = 0;
  return ((a: string, b: string) => {
    if (n++ === 0) throw new Error("EXDEV");
    renameSync(a, b);
  }) as typeof renameSync;
};
const HOUR = 3_600_000;
const io = (over: Partial<StageIo>): StageIo => ({ renameSync, rmSync: realRm, ...over });

describe("stagingReason", () => {
  it("is hidden for a dot folder or a dot file name", () => {
    expect(stagingReason(join(root, "a", ".work", "x.png"), desktop)).toBe("hidden");
    expect(stagingReason(join(root, "a", ".x.png"), desktop)).toBe("hidden");
  });
  it("is null for a visible path, and . and .. never count", () => {
    expect(stagingReason(join(root, "a", "x.png"), desktop)).toBeNull();
    expect(stagingReason(join(root, "a", ".", "b", "..", "x.png"), desktop)).toBeNull();
  });
});

describe("stagedFileFor and stagedDirFor", () => {
  it("names a flat Desktop file and keeps the extension", () => {
    const f = stagedFileFor(desktop, join(root, ".d", "pic.PNG"));
    expect(f).toMatch(/affinity-axi-export-[0-9a-f]{6}\.PNG$/);
    expect(join(f, "..")).toBe(desktop);
    expect(stagedFileFor(desktop, "/x/.y/z.svg")).not.toBe(stagedFileFor(desktop, "/x/.y/z.svg"));
  });
  it("gives a visible name to a dot-file target", () => {
    expect(stagedFileFor(desktop, join(root, ".hidden.png"))).toMatch(/affinity-axi-export-[0-9a-f]{6}\.png$/);
  });
  it("throws a UsageError when the Desktop is inside a dot folder", () => {
    const hid = join(root, ".h", "Desktop");
    expect(() => stagedFileFor(hid, "/x/.y/z.png")).toThrow(UsageError);
    expect(() => stagedDirFor(hid)).toThrow(/the Desktop folder is inside a hidden folder/);
    try {
      stagedFileFor(hid, "/x.png");
    } catch (e) {
      expect((e as UsageError).exitCode).toBe(2);
    }
    expect(existsSync(hid)).toBe(false);
  });
  it("creates the stage folder", () => {
    const d = stagedDirFor(desktop);
    expect(d).toMatch(/affinity-axi-stage-[0-9a-f]{6}$/);
    expect(existsSync(d)).toBe(true);
  });
});

describe("settleFile", () => {
  it("renames the work file onto a target in a missing dot folder", () => {
    const work = put(join(desktop, "affinity-axi-export-aaaaaa.png"), "new");
    const target = join(root, "p", ".work", "w", "a.png");
    expect(settleFile(work, target)).toEqual({ leftover: null });
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(work)).toBe(false);
  });
  it("runs only the hook when work and target are the same file", () => {
    const f = put(join(desktop, "a.png"), "old");
    const seen: string[] = [];
    settleFile(f, f, (file, info) => { seen.push(file, info.target); writeFileSync(file, "hooked"); });
    expect(seen).toEqual([f, f]);
    expect(readFileSync(f, "utf8")).toBe("hooked");
  });
  it("lands the bytes the hook wrote", () => {
    const work = put(join(desktop, "w.svg"), "raw");
    const target = join(root, ".d", "t.svg");
    settleFile(work, target, (file) => writeFileSync(file, "clean"));
    expect(readFileSync(target, "utf8")).toBe("clean");
  });
  it("removes the work file and keeps an older target when the hook throws", () => {
    const work = put(join(desktop, "w.png"), "new");
    const target = put(join(root, ".d", "t.png"), "older");
    expect(() => settleFile(work, target, () => { throw new Error("nope"); })).toThrow("nope");
    expect(existsSync(work)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("older");
  });
  it("copies through a side file when the first rename fails, replacing an older target", () => {
    const work = put(join(desktop, "w.png"), "new");
    const target = put(join(root, ".d", "t.png"), "older");
    const r = settleFile(work, target, undefined, io({ renameSync: failFirst() }));
    expect(r.leftover).toBeNull();
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(readdirSync(join(root, ".d"))).toEqual(["t.png"]);
    expect(existsSync(work)).toBe(false);
  });
  it("reports a leftover and does not throw when the work file cannot be deleted", () => {
    const work = put(join(desktop, "w.png"), "new");
    const target = join(root, ".d", "t.png");
    let n = 0;
    const r = settleFile(work, target, undefined, io({
      renameSync: failFirst(),
      rmSync: ((p: string) => { n++; if (p === work) throw new Error("EBUSY"); }) as typeof realRm,
    }));
    expect(r).toEqual({ leftover: work });
    expect(readFileSync(target, "utf8")).toBe("new");
    expect(existsSync(work)).toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(readdirSync(join(root, ".d"))).toEqual(["t.png"]);
  });
  it("throws an AxiError and keeps the work file when rename and copy both fail", () => {
    const work = put(join(desktop, "w.png"), "new");
    const target = put(join(root, ".d", "t.png"), "older");
    let err: AxiError | undefined;
    try {
      settleFile(work, target, undefined, io({ renameSync: (() => { throw new Error("EPERM"); }) as typeof renameSync }));
    } catch (e) {
      err = e as AxiError;
    }
    expect(err).toBeInstanceOf(AxiError);
    expect(err?.message).toMatch(/^cannot move the finished export .*w\.png to .*t\.png$/);
    expect(err?.suggestion).toMatch(/^the finished file is kept at .*w\.png; check the folder is writable and retry$/);
    expect(existsSync(work)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("older");
    expect(readdirSync(join(root, ".d"))).toEqual(["t.png"]);
  });
});

describe("landDir and dropStaged", () => {
  it("lands nested files, honours skip and collects leftovers", () => {
    const work = join(desktop, "affinity-axi-stage-abcdef");
    put(join(work, "a.png"));
    put(join(work, "sub", "b.png"));
    put(join(work, "doc.af"));
    const target = join(root, ".o");
    const r = landDir(work, target, { skip: (rel) => rel.endsWith(".af") });
    expect(r.landed.sort()).toEqual([join(target, "a.png"), join(target, "sub", "b.png")]);
    expect(r.skipped).toEqual(["doc.af"]);
    expect(r.leftovers).toEqual([]);
    expect(existsSync(join(work, "doc.af"))).toBe(true);

    const w2 = join(desktop, "affinity-axi-stage-111111");
    put(join(w2, "c.png"));
    const r2 = landDir(w2, join(root, ".p"), {}, io({
      renameSync: failFirst(),
      rmSync: (() => { throw new Error("EBUSY"); }) as typeof realRm,
    }));
    expect(r2.leftovers).toEqual([join(w2, "c.png")]);
  });
  it("dropStaged removes files and folders and returns the stuck paths", () => {
    const f = put(join(desktop, "f.png"));
    const d = join(desktop, "affinity-axi-stage-0a1b2c");
    put(join(d, "x"));
    expect(dropStaged([f, d, join(desktop, "missing")])).toEqual([]);
    expect(existsSync(f) || existsSync(d)).toBe(false);
    const g = put(join(desktop, "g.png"));
    expect(dropStaged([g], io({ rmSync: (() => { throw new Error("EBUSY"); }) as typeof realRm }))).toEqual([g]);
  });
});

describe("dropStaged on a folder it did not name", () => {
  it("never removes it, and reports it", () => {
    const real = join(desktop, "site");
    put(join(real, "index.html"));
    expect(dropStaged([real])).toEqual([real]);
    expect(existsSync(join(real, "index.html"))).toBe(true);
  });
});

describe("sweepStaged and saved documents", () => {
  it("never removes an old stage folder that holds a .af, also in a subfolder", () => {
    const top = put(join(desktop, "affinity-axi-stage-00aa11", "work.af"));
    const deep = put(join(desktop, "affinity-axi-stage-00aa22", "sub", "work.AF"));
    const plain = put(join(desktop, "affinity-axi-stage-00aa33", "a.png"));
    const r = sweepStaged(desktop, { now: Date.now() + 10 * 3_600_000 });
    expect(r).toEqual({ removed: 1, stuck: [] });
    expect([top, deep, plain].map((p) => existsSync(p))).toEqual([true, true, false]);
  });
});

describe("sweepStaged", () => {
  it("removes old matching files and folders and keeps everything else", () => {
    const old = [
      put(join(desktop, "affinity-axi-export-a1b2c3.png")),
      put(join(desktop, "affinity-axi-export-a1b2c3_2.svg")),
      put(join(desktop, "affinity-axi-render-0a1b2c3d-ff00aa.png")),
    ];
    const oldDir = join(desktop, "affinity-axi-stage-abcdef");
    put(join(oldDir, "in.png"));
    const keep = [
      put(join(desktop, "affinity-axi-export-ffffff.png")), // young
      put(join(desktop, "affinity-axi-discard-abc.af")),
      put(join(desktop, "affinity-axi-export-a1b2c3.png.bak")),
      put(join(desktop, "affinity-axi-export-zz.png")),
      put(join(desktop, "affinity-axi-stage-ABCDEF.txt")),
      put(join(desktop, "notes.png")),
    ];
    const keepDir = join(desktop, "affinity-axi-stage-123456");
    put(join(keepDir, "young.png"));
    const wrongDir = join(desktop, "affinity-axi-stage-abc");
    put(join(wrongDir, "x"));
    for (const p of [...old, ...keep.slice(1), join(oldDir, "in.png"), oldDir, join(keepDir, "old.png"), wrongDir]) if (existsSync(p)) age(p, 2 * HOUR);
    put(join(keepDir, "young2.png"));
    age(oldDir, 2 * HOUR);
    age(join(oldDir, "in.png"), 2 * HOUR);
    const r = sweepStaged(desktop);
    expect(r).toEqual({ removed: 4, stuck: [] });
    for (const p of old) expect(existsSync(p)).toBe(false);
    expect(existsSync(oldDir)).toBe(false);
    for (const p of [...keep, keepDir, wrongDir]) expect(existsSync(p)).toBe(true);
  });
  it("honours now and maxAgeMs", () => {
    const f = put(join(desktop, "affinity-axi-export-aaaaaa.png"));
    expect(sweepStaged(desktop, { maxAgeMs: 10_000 }).removed).toBe(0);
    expect(sweepStaged(desktop, { now: Date.now() + 20_000, maxAgeMs: 10_000 }).removed).toBe(1);
    expect(existsSync(f)).toBe(false);
  });
  it("lists a stuck entry when the delete fails", () => {
    const f = put(join(desktop, "affinity-axi-export-aaaaaa.png"));
    age(f, 2 * HOUR);
    const r = sweepStaged(desktop, {}, io({ rmSync: (() => { throw new Error("EBUSY"); }) as typeof realRm }));
    expect(r).toEqual({ removed: 0, stuck: [f] });
  });
  it("never looks below the Desktop's direct children", () => {
    const nested = put(join(desktop, "sub", "affinity-axi-export-aaaaaa.png"));
    const inDot = put(join(desktop, ".h", "affinity-axi-export-bbbbbb.png"));
    age(nested, 2 * HOUR);
    age(inDot, 2 * HOUR);
    expect(sweepStaged(desktop).removed).toBe(0);
    expect(existsSync(nested) && existsSync(inDot)).toBe(true);
  });
  it("does not follow or delete a symlink or junction with a matching name", () => {
    const outside = join(root, "outside");
    put(join(outside, "precious.txt"), "keep");
    const target = put(join(root, "elsewhere.png"), "keep");
    let linked = 0;
    for (const [name, to, type] of [
      ["affinity-axi-stage-abcdef", outside, "junction"],
      ["affinity-axi-export-aaaaaa.png", target, "file"],
    ] as const) {
      try {
        symlinkSync(to, join(desktop, name), type);
        linked++;
      } catch {
        /* symlinks may need privileges; the junction case still runs */
      }
    }
    if (linked === 0) return;
    const r = sweepStaged(desktop, { now: Date.now() + 10 * HOUR });
    expect(r.removed).toBe(0);
    expect(readFileSync(join(outside, "precious.txt"), "utf8")).toBe("keep");
    expect(readFileSync(target, "utf8")).toBe("keep");
  });
  it("is a no-op when the Desktop does not exist", () => {
    expect(sweepStaged(join(root, "nope"))).toEqual({ removed: 0, stuck: [] });
  });
});

describe("stagedPairs and lateNote", () => {
  it("has the plain form without leftovers", () => {
    expect(stagedPairs([])).toEqual([
      ["staged", "via a temp file on the Desktop (Affinity cannot write inside dot-folders); the temp file was removed"],
    ]);
  });
  it("adds a leftover pair with slashes, capped at three paths", () => {
    const [a, b] = stagedPairs([join(desktop, "x.png")]);
    expect(a).toEqual(["staged", "via a temp file on the Desktop (Affinity cannot write inside dot-folders)"]);
    expect(b[0]).toBe("leftover");
    expect(b[1]).toMatch(/^[^\\]*x\.png \(could not be removed while Affinity holds them; delete them after quitting Affinity\)$/);
    const many = stagedPairs(["/d/1", "/d/2", "/d/3", "/d/4", "/d/5"])[1][1];
    expect(many.startsWith("/d/1, /d/2, /d/3 and 2 more (")).toBe(true);
    expect(stagedPairs(["/d/1", "/d/2", "/d/3"])[1][1].startsWith("/d/1, /d/2, /d/3 (")).toBe(true);
  });
  it("words the late note", () => {
    expect(lateNote("/d/w.png")).toBe("Affinity may still write /d/w.png later, delete it when it appears");
  });
});
