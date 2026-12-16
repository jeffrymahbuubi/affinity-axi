// axiImage / axiReplaceImage apply the EXIF orientation by default: helper block in plain Node
// with stub SDK modules and a stub /fs.js. No Affinity.

import { describe, expect, it, vi } from "vitest";
import { HELPERS_SOURCE } from "../src/affinity/helpers.js";

/** JPEG with an Exif APP1 holding orientation o (little endian). */
function jpegBytes(o: number): Uint8Array {
  const tiff = [0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, o, 0, 0, 0, 0, 0, 0, 0];
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe1, 0, body.length + 2, ...body, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
}

type Fn = (...a: any[]) => any;

function chain(s: string): any {
  return { s, multiply: (o: { s: string }) => chain(`${s}.${o.s}`), toString: () => s };
}

/** files: path -> EXIF orientation of a JPEG stored there. */
function rig(files: Record<string, number>, rasterSize: { w: number; h: number } | null = null) {
  const log: string[] = [];
  const opened: string[] = [];
  const box = { x: 0, y: 0, width: 100, height: 50 };
  const mk = (extra: Record<string, unknown>): any => ({
    baseBoxInterface: { baseBox: box },
    transform: { applyToPoint: (p: { x: number; y: number }) => p },
    userDescription: "photo",
    parent: null,
    ...extra,
  });
  const old = mk(rasterSize ? { isRasterNode: true, rasterWidth: rasterSize.w, rasterHeight: rasterSize.h } : { isImageNode: true });
  let sel: any = old;
  const doc: any = {
    get selection() {
      return { nodes: { first: sel } };
    },
    set selection(v: any) {
      sel = v;
    },
    addNode: () => {
      log.push("addNode");
      sel = mk({ isImageNode: true });
    },
    deleteSelection: () => log.push("deleteSelection"),
    executeCommand: (c: string) => log.push(`exec:${c}`),
    applyTransform: (xf: unknown) => log.push(`applyTransform:${xf}`),
    rasteriseObjects: () => log.push("rasteriseObjects"),
  };
  const modules: Record<string, unknown> = {
    "/nodes.js": { ImageNodeDefinition: { create: () => ({}) } },
    "/rasterobject.js": { Bitmap: { loadFromFile: () => ({ width: 100, height: 50 }) }, RasterFormat: { RGBA8: "RGBA8" } },
    "/geometry.js": {
      Transform: {
        createTranslate: (x: number, y: number) => chain(`T(${x},${y})`),
        createScale: (x: number, y: number) => chain(`S(${x},${y})`),
        createRotate: (r: number) => chain(`R(${r})`),
      },
    },
    "/commands.js": { DocumentCommand: { createReplaceBitmap: () => "cmd:replaceBitmap" }, AddChildNodesCommandBuilder: { create: () => ({}) }, InsertionMode: {}, NodeChildType: {} },
    "/fs.js": {
      File: {
        create: (p: string) => {
          opened.push(p);
          const data = jpegBytes(files[p] ?? 1);
          return { length: data.length, read: (b: { array: Uint8Array }, n: number) => (b.array.set(data.subarray(0, n)), Math.min(n, data.length)), close: () => {} };
        },
      },
    },
    "/buffer.js": { Buffer: { create: (n: number) => ({ array: new Uint8Array(n) }) } },
  };
  const req = (id: string) => {
    log.push(`require:${id}`);
    if (!(id in modules)) throw new Error(`unexpected require ${id}`);
    return modules[id];
  };
  const fns = new Function("require", `${HELPERS_SOURCE}\nreturn { axiImage, axiReplaceImage };`)(req) as Record<string, Fn>;
  return { log, opened, fns, doc, old };
}

const transforms = (log: string[]): string[] => log.filter((l) => l.startsWith("applyTransform:")).map((l) => l.slice("applyTransform:".length));
const PI2 = String(Math.PI / 2);
const place = (r: ReturnType<typeof rig>, extra: Record<string, unknown> = {}, path = "/d/p.jpg") =>
  r.fns["axiImage"]!(r.doc, { path, w: 100, h: 50, raster: false, ...extra });

function notes(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map((c: unknown[]) => String(c[0]));
}

describe("axiImage EXIF orientation", () => {
  it("orientation 6 and no options turns 90 degrees first and logs one note", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = rig({ "/d/p.jpg": 6 });
      place(r);
      expect(transforms(r.log)[0]).toBe(`T(50,25).R(${PI2}).T(-50,-25)`);
      expect(notes(spy)).toEqual(["axiImage: EXIF orientation 6 applied to p.jpg (rotate 90); orient:false places it as stored"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("names mirror and mirror+rotate in the note", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = rig({ "/d/a.jpg": 2, "/d/b.jpg": 7 });
      place(r, {}, "/d/a.jpg");
      place(r, {}, "/d/b.jpg");
      expect(notes(spy)).toEqual([
        "axiImage: EXIF orientation 2 applied to a.jpg (mirror); orient:false places it as stored",
        "axiImage: EXIF orientation 7 applied to b.jpg (mirror, rotate 90); orient:false places it as stored",
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it("rotate: 0 or mirror: false counts as explicit: no turn, the file is not opened", () => {
    for (const extra of [{ rotate: 0 }, { mirror: false }]) {
      const r = rig({ "/d/p.jpg": 6 });
      place(r, extra);
      expect(transforms(r.log)).toEqual(["T(0,0)", "T(0,0)"]);
      expect(r.opened).toEqual([]);
    }
  });

  it("rotate 180 on a tag 6 file turns 180 only", () => {
    const r = rig({ "/d/p.jpg": 6 });
    place(r, { rotate: 180 });
    expect(transforms(r.log)[0]).toBe(`T(50,25).R(${Math.PI}).T(-50,-25)`);
    expect(r.opened).toEqual([]);
  });

  it("orient:false places the file as stored, with no note and no file read", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = rig({ "/d/p.jpg": 6 });
      place(r, { orient: false });
      expect(transforms(r.log)).toEqual(["T(0,0)", "T(0,0)"]);
      expect(notes(spy)).toEqual([]);
      expect(r.opened).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("orientation 1 turns nothing and logs nothing", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = rig({ "/d/p.jpg": 1 });
      place(r);
      expect(transforms(r.log)).toEqual(["T(0,0)", "T(0,0)"]);
      expect(notes(spy)).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("a non-boolean orient throws before any SDK call", () => {
    for (const bad of ["no", 0, null]) {
      const r = rig({});
      expect(() => place(r, { orient: bad })).toThrow(/axiImage: orient must be true or false/);
      expect(r.log).toEqual([]);
    }
  });

  it("the second placement of the same path logs no second note", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = rig({ "/d/p.jpg": 3 });
      place(r);
      place(r);
      expect(notes(spy)).toHaveLength(1);
      expect(r.opened).toEqual(["/d/p.jpg"]);
      expect(transforms(r.log).filter((t) => t.includes(`R(${Math.PI})`))).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("axiReplaceImage EXIF orientation", () => {
  it("a tag 6 file of the same pixel size is re-placed turned, not swapped in place", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const r = rig({ "/d/y.jpg": 6 }, { w: 100, h: 50 });
      r.fns["axiReplaceImage"]!(r.doc, r.old, "/d/y.jpg", { raster: false });
      expect(r.log).not.toContain("exec:cmd:replaceBitmap");
      expect(r.log).toContain("addNode");
      expect(transforms(r.log)[0]).toBe(`T(50,25).R(${PI2}).T(-50,-25)`);
      expect(notes(spy)[0]).toMatch(/^axiReplaceImage: EXIF orientation 6 applied to y\.jpg \(rotate 90\)/);
    } finally {
      spy.mockRestore();
    }
  });

  it("orientation 1, or orient:false, still swaps in place", () => {
    for (const [tag, extra] of [[1, {}], [6, { orient: false }]] as const) {
      const r = rig({ "/d/y.jpg": tag }, { w: 100, h: 50 });
      r.fns["axiReplaceImage"]!(r.doc, r.old, "/d/y.jpg", { raster: false, ...extra });
      expect(r.log).toContain("exec:cmd:replaceBitmap");
      expect(r.log).not.toContain("addNode");
    }
  });

  it("a bad orient throws before anything is loaded", () => {
    const r = rig({}, { w: 100, h: 50 });
    expect(() => r.fns["axiReplaceImage"]!(r.doc, r.old, "/d/y.jpg", { orient: "x" })).toThrow(/axiReplaceImage: orient must be true or false/);
    expect(r.log.filter((l) => !l.startsWith("require:"))).toEqual([]);
  });
});
