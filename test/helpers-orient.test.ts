// EXIF orientation helpers (helpers-orient.ts): the in-script parser against the Node-side one,
// and axiExifOrient with a stub /fs.js and /buffer.js. No Affinity.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exifOrientation, orientationOps } from "../src/affinity/orientation.js";
import { HELPERS_SOURCE } from "../src/affinity/helpers.js";
import { scanForAi, scanForBlocking } from "../src/affinity/guard.js";
import { ORIENT_INTERNAL, ORIENT_SOURCE } from "../src/affinity/helpers-orient.js";

type Fn = (...a: any[]) => any;

/** TIFF block with one IFD0 entry (tag 0x0112, SHORT, count 1). */
function tiffBytes(o: number, le: boolean, type = 3, tag = 0x0112): number[] {
  const u16 = (v: number): number[] => (le ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const u32 = (v: number): number[] => (le ? [v, 0, 0, 0] : [0, 0, 0, v]);
  return [...(le ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8), ...u16(1), ...u16(tag), ...u16(type), ...u32(1), ...u16(o), 0, 0, ...u32(0)];
}

function jpegBytes(o: number, le: boolean): Uint8Array {
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiffBytes(o, le)];
  const len = body.length + 2;
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, len >> 8, len & 255, ...body, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
}

function load(fs: Record<string, unknown> | null, buffer?: unknown): Record<string, Fn> {
  const req = (id: string): unknown => {
    if (id === "/fs.js") {
      if (fs === null) throw new Error("no fs");
      return fs;
    }
    if (id === "/buffer.js") return buffer ?? { Buffer: { create: (n: number) => ({ array: new Uint8Array(n) }) } };
    throw new Error(`unexpected require ${id}`);
  };
  return new Function("require", `${HELPERS_SOURCE}\nreturn { axiExifParse, axiExifOrient, axiOrientOps, axiOrientFor };`)(req) as Record<string, Fn>;
}

describe("axiExifParse", () => {
  it("reads 1..8 from JPEG Exif, little and big endian", () => {
    const f = load(null);
    for (const le of [true, false]) for (let o = 1; o <= 8; o++) expect(f["axiExifParse"]!(jpegBytes(o, le))).toBe(o);
  });

  it("reads 1..8 from a bare TIFF", () => {
    const f = load(null);
    for (const le of [true, false]) for (let o = 1; o <= 8; o++) expect(f["axiExifParse"]!(Uint8Array.from(tiffBytes(o, le)))).toBe(o);
  });

  it("gives 0 for no tag, bad value, wrong type, truncation and other formats", () => {
    const f = load(null);
    const p = f["axiExifParse"]!;
    expect(p(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 0, 0, 0, 0, 0, 0]))).toBe(0);
    expect(p(jpegBytes(0, true))).toBe(0);
    expect(p(jpegBytes(9, false))).toBe(0);
    expect(p(Uint8Array.from(tiffBytes(6, true, 4)))).toBe(0);
    expect(p(Uint8Array.from(tiffBytes(6, true, 3, 0x0100)))).toBe(0);
    expect(p(jpegBytes(6, true).subarray(0, 20))).toBe(0);
    expect(p(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(0);
    expect(p(new Uint8Array(0))).toBe(0);
    expect(p(Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, 1, 0, 0, 0, 0]))).toBe(0);
  });

  it("matches exifOrientation on the same bytes written to a file, for 1..8 and for non-tags", () => {
    const dir = join("node_modules", "axitmp");
    mkdirSync(dir, { recursive: true });
    const f = load(null);
    const cases: Uint8Array[] = [];
    for (const le of [true, false]) for (let o = 0; o <= 9; o++) cases.push(jpegBytes(o, le), Uint8Array.from(tiffBytes(o, le)));
    cases.push(jpegBytes(6, true).subarray(0, 25), Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    cases.forEach((bytes, i) => {
      const p = join(dir, `parity-${i}.bin`);
      writeFileSync(p, bytes);
      expect(f["axiExifParse"]!(bytes), `case ${i}`).toBe(exifOrientation(p) ?? 0);
    });
  });
});

describe("axiOrientOps", () => {
  it("equals orientationOps for 0..9", () => {
    const f = load(null);
    for (let o = 0; o <= 9; o++) expect(f["axiOrientOps"]!(o), String(o)).toEqual(orientationOps(o));
  });
});

describe("axiExifOrient", () => {
  function stub(data: Uint8Array, opts: { throwRead?: boolean } = {}) {
    const calls = { create: [] as string[], read: [] as number[], close: 0, bufferN: [] as number[] };
    const fs = {
      File: {
        create: (p: string, m: string) => {
          calls.create.push(`${p}|${m}`);
          return {
            length: data.length,
            read: (b: { array: Uint8Array }, n: number) => {
              calls.read.push(n);
              if (opts.throwRead) throw new Error("read failed");
              const k = Math.min(n, data.length);
              b.array.set(data.subarray(0, k));
              return k;
            },
            close: () => {
              calls.close++;
            },
          };
        },
      },
    };
    const buffer = { Buffer: { create: (n: number) => (calls.bufferN.push(n), { array: new Uint8Array(n) }) } };
    return { calls, fns: load(fs, buffer) };
  }

  it("reads the tag, opens rb, and closes the file", () => {
    const s = stub(jpegBytes(6, false));
    expect(s.fns["axiExifOrient"]!("/d/a.JPG")).toBe(6);
    expect(s.calls.create).toEqual(["/d/a.JPG|rb"]);
    expect(s.calls.close).toBe(1);
  });

  it("reads at most 262144 bytes of a bigger file", () => {
    const big = new Uint8Array(1_000_000);
    big.set(jpegBytes(3, true));
    const s = stub(big);
    expect(s.fns["axiExifOrient"]!("/d/big.jpeg")).toBe(3);
    expect(s.calls.read).toEqual([262144]);
    expect(s.calls.bufferN).toEqual([262144]);
  });

  it("closes the file also when read throws, and answers 0", () => {
    const s = stub(jpegBytes(6, true), { throwRead: true });
    expect(s.fns["axiExifOrient"]!("/d/a.tif")).toBe(0);
    expect(s.calls.close).toBe(1);
  });

  it("does not open a .png, .heic or a non-string, and caches per path", () => {
    const s = stub(jpegBytes(6, true));
    for (const p of ["/d/a.png", "/d/a.heic", "/d/a", 5, null]) expect(s.fns["axiExifOrient"]!(p)).toBe(0);
    expect(s.calls.create).toEqual([]);
    expect(s.fns["axiExifOrient"]!("/d/b.jpg")).toBe(6);
    expect(s.fns["axiExifOrient"]!("/d/b.jpg")).toBe(6);
    expect(s.calls.create).toHaveLength(1);
  });

  it("accepts every listed extension in any case", () => {
    const s = stub(jpegBytes(8, true));
    for (const e of ["jpg", "JPEG", "jpe", "Jfif", "tif", "TIFF"]) expect(s.fns["axiExifOrient"]!(`/d/x.${e}`), e).toBe(8);
  });

  it("returns 0 when require('/fs.js') throws", () => {
    expect(load(null)["axiExifOrient"]!("/d/a.jpg")).toBe(0);
  });
});

describe("helper block rules", () => {
  it("lists every declared function as internal and trips neither guard", () => {
    const names = [...ORIENT_SOURCE.matchAll(/^function (axi\w+)\(/gm)].map((m) => m[1]);
    expect(names.sort()).toEqual([...ORIENT_INTERNAL].sort());
    expect(scanForBlocking(ORIENT_SOURCE)).toEqual([]);
    expect(scanForAi(ORIENT_SOURCE)).toEqual([]);
    expect(ORIENT_SOURCE).not.toMatch(/[`\\]|\$\{/);
  });
});
