// valign on axiParagraph and axiFitText, and axiMeasure(doc, {ink}). Plain Node with a
// stub document: the real ink box is checked live.

import { describe, expect, it } from "vitest";
import { HELPERS_SOURCE } from "../src/affinity/helpers.js";

type Fn = (...a: any[]) => any;

function load(extra = "", req: (m: string) => unknown = () => { throw new Error("SDK not available in tests"); }): Record<string, Fn> {
  const names = [...HELPERS_SOURCE.matchAll(/^function (axi\w+)\(/gm)].map((m) => m[1]!);
  const body = `${HELPERS_SOURCE}\n${extra}\nreturn { ${names.join(", ")} };`;
  return new Function("require", body)(req) as Record<string, Fn>;
}

/** Stub SDK: records every call; the node's ink box is `ink`, moved by applyTransform. */
function rig(ink: { x: number; y: number; width: number; height: number }) {
  const log: string[] = [];
  const node: any = {
    userDescription: "",
    getExactSpreadVisibleBox: (...a: unknown[]) => { log.push(`ink(${a.join(",")})`); return { ...ink }; },
  };
  const doc: any = {
    selection: { nodes: { first: node } },
    addNode: () => log.push("addNode"),
    applyTransform: (t: { dy: number }) => { log.push(`move(${t.dy})`); ink.y += t.dy; },
    deleteSelection: () => log.push("delete"),
    dpi: 72,
    rasterFormat: 0,
  };
  const sb = { applyGlyphDelta: () => {}, applyParagraphDelta: () => {}, addText: () => {}, setToFrameTextDefaultStyle: () => {}, setToArtisticTextDefaultStyle: () => {} };
  const mods: Record<string, any> = {
    "/geometry.js": { Transform: { createTranslate: (_x: number, dy: number) => ({ dy }) } },
    "/nodes.js": { FrameTextNodeDefinition: { createFromStoryBuilder: () => ({}) } },
    "/storydelta.js": new Proxy({}, { get: () => ({ createAlignX: () => 0, createLeadingType: () => 0, createParagraphDouble: () => 0 }) }),
  };
  return { log, doc, node, mods, sb };
}

const base = { x: 10, y: 100, w: 300, h: 200, text: "hello", font: "F", size: 20 };

function paragraphFns(r: ReturnType<typeof rig>) {
  const extra = `axiStyled = function () { return this_sb; }; axiSurface = function () {};`;
  const f = new Function("this_sb", "require", `${HELPERS_SOURCE}\n${extra}\nreturn { axiParagraph, axiMeasure };`);
  const req = (m: string) => {
    if (m === "/paragraphatts.js") return { ParagraphAttDoubleType: {}, ParagraphLeadingType: {}, ParagraphAlignXType: { Left: 1, Centre: 2, Right: 3, JustifyLeft: 4 } };
    return r.mods[m] ?? new Proxy({}, { get: () => ({}) });
  };
  return f(r.sb, req) as Record<string, Fn>;
}

describe("axiMeasure ink", () => {
  it("returns the ink box with (false, false) and rejects a non-boolean", () => {
    const r = rig({ x: 5, y: 6, width: 7, height: 8 });
    const h = paragraphFns(r);
    expect(h.axiMeasure!(r.doc, { ink: true })).toEqual({ x: 5, y: 6, w: 7, h: 8 });
    expect(r.log).toEqual(["ink(false,false)"]);
    expect(() => h.axiMeasure!(r.doc, { ink: "yes" })).toThrow("axiMeasure: ink must be true or false");
  });
  it("never calls the ink getter without ink", () => {
    const r = rig({ x: 0, y: 0, width: 1, height: 1 });
    r.node.baseBoxInterface = { baseBox: { x: 0, y: 0, width: 4, height: 2 } };
    r.node.transform = { applyToPoint: (p: any) => p };
    const h = paragraphFns(r);
    expect(h.axiMeasure!(r.doc)).toEqual({ x: 0, y: 0, w: 4, h: 2 });
    expect(r.log).toEqual([]);
  });
});

describe("axiParagraph valign", () => {
  const run = (valign: unknown, ink = { x: 10, y: 110, width: 100, height: 40 }) => {
    const r = rig({ ...ink });
    const h = paragraphFns(r);
    const node = h.axiParagraph!(r.doc, { ...base, valign });
    return { r, node };
  };
  it("absent and t make the same calls and no ink read", () => {
    const a = run(undefined).r.log;
    const b = run("t").r.log;
    expect(a).toEqual(b);
    expect(a.some((l) => l.startsWith("ink"))).toBe(false);
  });
  it("m moves by the centring delta, b by the bottom delta", () => {
    expect(run("m").r.log).toContain("move(70)"); // target 100 + 80 = 180, ink.y 110
    expect(run("b").r.log).toContain("move(150)"); // target 100 + 200 - 40 = 260
  });
  it("does not move on overflow, empty ink or a tiny shift", () => {
    expect(run("m", { x: 0, y: 110, width: 100, height: 201 }).r.log.some((l) => l.startsWith("move"))).toBe(false);
    expect(run("m", { x: 0, y: 110, width: 0, height: 0 }).r.log.some((l) => l.startsWith("move"))).toBe(false);
    expect(run("m", { x: 0, y: 180, width: 10, height: 40 }).r.log.some((l) => l.startsWith("move"))).toBe(false);
  });
  it("a bad valign throws before any edit", () => {
    const r = rig({ x: 0, y: 0, width: 1, height: 1 });
    const h = paragraphFns(r);
    expect(() => h.axiParagraph!(r.doc, { ...base, valign: "x" })).toThrow("axiParagraph: valign must be t, m or b");
    expect(r.log).toEqual([]);
  });
});

describe("axiFitText valign", () => {
  const stub = `
    var calls = [];
    axiParagraph = function (doc, o) { calls.push(o); return doc.selection.nodes.first; };
  `;
  const make = (ink: any) => {
    const r = rig(ink);
    const h = load(stub, (m) => r.mods[m] ?? {});
    return { r, h };
  };
  it("returns ink and dy only with m or b, and measuring frames get no valign", () => {
    const { r, h } = make({ x: 0, y: 100, width: 50, height: 40 });
    const res = h.axiFitText!(r.doc, { ...base, valign: "m" });
    expect(res.dy).toBe(80);
    expect(res.ink).toEqual({ x: 0, y: 180, w: 50, h: 40 });
    const { r: r2, h: h2 } = make({ x: 0, y: 100, width: 50, height: 40 });
    const res2 = h2.axiFitText!(r2.doc, base);
    expect("ink" in res2).toBe(false);
    expect("dy" in res2).toBe(false);
    const res3 = make({ x: 0, y: 100, width: 50, height: 40 });
    const t = res3.h.axiFitText!(res3.r.doc, { ...base, valign: "t" });
    expect("dy" in t).toBe(false);
  });
  it("rejects a bad valign before any edit", () => {
    const { r, h } = make({ x: 0, y: 0, width: 1, height: 1 });
    expect(() => h.axiFitText!(r.doc, { ...base, valign: "z" })).toThrow("axiFitText: valign must be t, m or b");
    expect(r.log).toEqual([]);
  });
});
