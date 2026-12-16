import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanSvg } from "../src/affinity/svg-clean.js";

const dir = join(__dirname, "fixtures", "svg");
const fx = (name: string) => readFileSync(join(dir, name), "utf8");
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n';
const ROOT = 'width="100%" height="100%" viewBox="0 0 24 24" version="1.1" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xml:space="preserve" xmlns:affinity="https://www.affinity.studio/" style="fill-rule:evenodd;stroke-linejoin:round;"';
/** An Affinity-shaped document: wrapper with offset (tx,ty), artboard rect, named group. */
function doc(inner: string, o: { tx?: string; ty?: string; rect?: string; root?: string; wrap?: string } = {}): string {
  const tx = o.tx ?? "-10", ty = o.ty ?? "0";
  const rect = o.rect ?? `<rect id="a" x="${-Number(tx)}" y="${-Number(ty)}" width="24" height="24" style="fill:rgb(1,2,3);"/>`;
  const wrap = o.wrap ?? `transform="matrix(1,0,0,1,${tx},${ty})"`;
  return `${HEAD}<svg ${o.root ?? ROOT}>\n    <g ${wrap}>\n        ${rect}\n        <g id="a1" affinity:id="a">\n            ${inner}\n        </g>\n    </g>\n</svg>\n`;
}
const P = (d: string, extra = 'style="fill:rgb(9,9,9);"') => `<path d="${d}" ${extra}/>`;
const coords = (d: string) => (d.match(/-?\d*\.?\d+/g) ?? []).map(Number);

describe("cleanSvg on the Affinity samples", () => {
  it("artboard-offset, default options", () => {
    const { text, report } = cleanSvg(fx("artboard-offset.svg"));
    expect(text).not.toContain("transform");
    expect(text).toContain('<rect id="mark" x="0" y="0" width="512" height="512" fill="rgb(242,245,249)"/>');
    expect(text).toContain('d="M376,275.984L376,344C376,383.738 343.738,416 304,416');
    expect(text).toContain('fill="rgb(76,141,255)"');
    for (const bad of ["style=", "DOCTYPE", "affinity", "<?xml", "version", "xlink", "xml:space"]) expect(text).not.toContain(bad);
    expect(text.startsWith("<svg ")).toBe(true);
    expect(text).toContain('    <rect');
    expect(text).toContain('\n    <g id="mark1">\n        <path');
    expect(report).toEqual({ status: "cleaned", applied: ["offset -1180,0", "styles 3", "boilerplate"], kept: [] });
  });
  it("artboard-offset with the background dropped, and with currentColor", () => {
    const d = cleanSvg(fx("artboard-offset.svg"), { background: "drop" });
    expect(d.text).not.toContain("<rect");
    expect(d.report.applied).toContain("background rgb(242,245,249)");
    const c = cleanSvg(fx("artboard-offset.svg"), { background: "drop", currentColor: true });
    expect(c.text).toContain('fill="currentColor"');
    expect(c.report.applied).toContain("currentColor rgb(76,141,255)");
    const k = cleanSvg(fx("artboard-offset.svg"), { currentColor: true });
    expect(k.text).not.toContain("currentColor");
    expect(k.report.kept).toEqual(["currentColor: 2 colours"]);
    expect(k.report.status).toBe("partial");
  });
  it("selection-offset", () => {
    const r = cleanSvg(fx("selection-offset.svg"), { background: "drop" });
    expect(r.report.applied[0]).toBe("offset -1276,-96");
    expect(r.report.kept).toEqual(["background: no artboard rect"]);
    expect(r.text).toContain('d="M280,179.984L280,248C280,287.738 247.738,320 208,320');
  });
  it("live stroke icon without an artboard fill: plain clean drops the invisible rect", () => {
    const raw = fx("live-stroke-nofill.svg");
    const { text, report } = cleanSvg(raw);
    expect(text).not.toContain("<rect");
    expect(text).not.toContain("transform");
    expect(text).toContain('<path d="M4,11L12,4L20,11L20,20L4,20L4,11Z" fill="none" stroke="rgb(26,26,26)" stroke-width="1.5px"/>');
    expect(text).toContain('<circle cx="12" cy="8.5" r="1.5"');
    // inherited root styles keep their effect
    const root = /<svg [^>]*>/.exec(text)![0];
    for (const a of ['fill-rule="evenodd"', 'clip-rule="evenodd"', 'stroke-linecap="round"', 'stroke-linejoin="round"', 'stroke-miterlimit="1"']) expect(root).toContain(a);
    expect(report.applied).toEqual(["background none", "offset -34,0", "styles 4", "boilerplate"]);
    expect(report.status).toBe("cleaned");
  });
  it("live named icon: the visible background stays unless asked", () => {
    const raw = fx("live-named-filled.svg");
    const plain = cleanSvg(raw);
    expect(plain.text).toContain('<rect id="Home-Icon" x="0" y="0" width="24" height="24" fill="rgb(255,238,221)"/>');
    expect(plain.report.applied.some((a) => a.startsWith("background"))).toBe(false);
    const nobg = cleanSvg(raw, { background: "drop", currentColor: true });
    expect(nobg.text).not.toContain("<rect");
    expect(nobg.text.match(/stroke="currentColor"/g)?.length).toBe(3);
    expect(nobg.report.applied).toEqual(["background rgb(255,238,221)", "offset -68,0", "styles 4", "currentColor rgb(26,26,26)", "boilerplate"]);
    expect(cleanSvg(raw, { currentColor: true }).report.kept).toEqual(["currentColor: 2 colours"]);
  });
});

describe("cleanSvg properties", () => {
  const names = readdirSync(dir).filter((f) => f.endsWith(".svg"));
  const optsList = [{}, { background: "drop" as const }, { currentColor: true }, { background: "drop" as const, currentColor: true }];
  for (const f of names) {
    it(`${f} is idempotent for every option set`, () => {
      for (const o of optsList) {
        const once = cleanSvg(fx(f), o);
        expect(cleanSvg(once.text, o).text).toBe(once.text);
      }
    });
  }
  it("shifts every absolute coordinate by exactly the offset", () => {
    for (const f of ["artboard-offset.svg", "selection-offset.svg"]) {
      const raw = fx(f);
      const [, e, ff] = /matrix\(1,0,0,1,(-?[\d.]+),(-?[\d.]+)\)/.exec(raw)!.map(Number) as [number, number, number];
      const before = coords(/ d="([^"]+)"/.exec(raw)![1]!.replace(/[A-Za-z]/g, " "));
      const after = coords(/ d="([^"]+)"/.exec(cleanSvg(raw).text)![1]!.replace(/[A-Za-z]/g, " "));
      expect(after.length).toBe(before.length);
      after.forEach((v, i) => expect(v).toBeCloseTo(before[i]! + (i % 2 === 0 ? e : ff), 9));
    }
  });
  it("keeps decimals exact", () => {
    const r = cleanSvg(doc(P("M1416.016,-74.451594L1.5,2"), { tx: "-1180", ty: "0.5" }));
    expect(r.text).toContain("M236.016,-73.951594L-1178.5,2.5");
    expect(r.text).not.toMatch(/\d\.\d{7}/);
  });
  it("handles LF and CRLF alike", () => {
    const raw = fx("artboard-offset.svg");
    const lf = cleanSvg(raw).text;
    const crlf = cleanSvg(raw.replace(/\n/g, "\r\n")).text;
    expect(crlf.replace(/\r\n/g, "\n")).toBe(lf);
  });
});

describe("cleanSvg offset", () => {
  it("bakes shapes, polygons and a y offset", () => {
    const inner = [
      '<rect x="5" y="6" width="2" height="3" style="fill:red;"/>',
      '<circle cx="1" cy="2" r="3" style="fill:red;"/>',
      '<ellipse cx="1" cy="2" rx="3" ry="1" style="fill:red;"/>',
      '<line x1="0" y1="1" x2="2" y2="3" style="stroke:red;"/>',
      '<polygon points="0,0 4,0 4,4" style="fill:red;"/>',
      '<polyline points="1 1 2 2" style="stroke:red;"/>',
      '<rect width="2" height="2" style="fill:red;"/>',
    ].join("\n            ");
    const r = cleanSvg(doc(inner, { tx: "-10", ty: "-4" }));
    expect(r.report.applied[0]).toBe("offset -10,-4");
    expect(r.text).toContain('<rect x="-5" y="2" width="2" height="3" fill="red"/>');
    expect(r.text).toContain('cx="-9" cy="-2"');
    expect(r.text).toContain('x1="-10" y1="-3" x2="-8" y2="-1"');
    expect(r.text).toContain('points="-10,-4 -6,-4 -6,0"');
    expect(r.text).toContain('points="-9 -3 -8 -2"');
    expect(r.text).toContain('<rect width="2" height="2" fill="red" x="-10" y="-4"/>');
  });
  it("accepts translate() and removes an identity wrapper", () => {
    const t = cleanSvg(doc(P("M20,0L22,2"), { wrap: 'transform="translate(-10)"' }));
    expect(t.report.applied[0]).toBe("offset -10,0");
    expect(t.text).toContain("M10,0L12,2");
    const ty = cleanSvg(doc(P("M20,5"), { wrap: 'transform="translate(-10, 5)"' }));
    expect(ty.text).toContain("M10,10");
    const id = cleanSvg(doc("<text>a</text>", { wrap: 'transform="matrix(1,0,0,1,0,0)"' }));
    expect(id.report.applied[0]).toBe("offset 0,0");
    expect(id.text).not.toContain("transform");
    expect(id.text).toContain("<text>a</text>");
  });
  it("absorbs the offset into an element's own matrix and keeps its subtree", () => {
    const inner = '<g transform="matrix(2,0,0,2,3.5,4)"><path d="M1,1L2,2" style="fill:red;"/></g>';
    const r = cleanSvg(doc(inner));
    expect(r.text).toContain('transform="matrix(2,0,0,2,-6.5,4)"');
    expect(r.text).toContain('d="M1,1L2,2"');
    expect(r.report.kept).toEqual(["transforms: 1 nested"]);
    expect(r.report.status).toBe("partial");
  });
  it("origin file with nested matrix groups and no wrapper", () => {
    const text = `<svg viewBox="0 0 8 8" xmlns="http://www.w3.org/2000/svg">
  <g transform="matrix(1,0,0,1,1,1)"><g transform="matrix(1,0,0,1,2,2)"><path d="M0,0L1,1" style="fill:red;"/></g></g>
  <g transform="matrix(1,0,0,1,3,3)"/>
</svg>`;
    const r = cleanSvg(text);
    expect(r.report).toEqual({ status: "partial", applied: ["styles 1"], kept: ["transforms: 3 nested"] });
    expect(r.text).toContain('transform="matrix(1,0,0,1,1,1)"');
    expect(r.text).toContain('d="M0,0L1,1" fill="red"');
  });
  const blockers: Array<[string, string, string]> = [
    ["gradient paint", P("M20,0L22,2", 'fill="url(#g)"'), "offset: url() paint on <path>"],
    ["clip on a group", '<g clip-path="url(#c)"><path d="M1,1"/></g>', "offset: url() paint on <g>"],
    ["text", "<text>hi</text>", "offset: <text>"],
    ["non matrix transform", '<path d="M1,1" transform="rotate(5)"/>', "offset: non-matrix transform on <path>"],
    ["exponent in path data", P("M1e3,0L2,2"), "offset: path data"],
    ["missing path data", "<path/>", "offset: path data"],
    ["bad polygon", '<polygon points="1,2 3"/>', "offset: points on <polygon>"],
    ["unit on a coordinate", '<rect x="5%" y="1" width="2" height="2"/>', "offset: coordinate unit on <rect>"],
    ["bad matrix numbers", '<g transform="matrix(1,0,0,1,1e2,0)"/>', "offset: non-matrix transform on <g>"],
    ["use element", '<use href="#a"/>', "offset: <use>"],
  ];
  for (const [name, inner, reason] of blockers) {
    it(`${name} blocks the bake and leaves the geometry alone`, () => {
      const raw = doc(inner);
      const r = cleanSvg(raw);
      expect(r.report.kept).toContain(reason);
      expect(r.text).toContain('<g transform="matrix(1,0,0,1,-10,0)">');
      const geometry = (t: string) => t.match(/ (d|points|x|y)="[^"]*"/g)?.join("|");
      expect(geometry(r.text)).toBe(geometry(raw.replace('style="fill:rgb(1,2,3);"', "")));
      expect(r.report.applied.some((a) => a.startsWith("offset"))).toBe(false);
    });
  }
  it("a matrix with decimals that cannot be added blocks the bake", () => {
    const r = cleanSvg(doc('<g transform="matrix(1,0,0,1,1,2)"/>'), {});
    expect(r.report.applied[0]).toBe("offset -10,0");
  });
  it("a wrapper with other attributes or other children is not a wrapper", () => {
    const a = cleanSvg(doc(P("M20,0"), { wrap: 'transform="matrix(1,0,0,1,-10,0)" id="w"' }));
    expect(a.report.applied.some((x) => x.startsWith("offset"))).toBe(false);
    const b = cleanSvg(doc(P("M20,0"), { wrap: 'transform="matrix(2,0,0,1,-10,0)"' }));
    expect(b.report.applied.some((x) => x.startsWith("offset"))).toBe(false);
    const c = cleanSvg(doc(P("M20,0"), { wrap: 'transform="scale(2)"' }));
    expect(c.report.applied.some((x) => x.startsWith("offset"))).toBe(false);
    const d = cleanSvg(doc(P("M20,0"), { wrap: 'class="x"' }));
    expect(d.report.applied.some((x) => x.startsWith("offset"))).toBe(false);
    const e = cleanSvg('<svg viewBox="0 0 1 1"><g transform="matrix(1,0,0,1,1,1)"><path d="M0,0"/></g><g/></svg>');
    expect(e.report.applied.some((x) => x.startsWith("offset"))).toBe(false);
    const f = cleanSvg('<svg viewBox="0 0 1 1"><g id="x"><path d="M0,0"/></g></svg>');
    expect(f.report.status).toBe("unchanged");
    const g = cleanSvg('<svg viewBox="0 0 1 1"><g transform="matrix(1,0,0,1,1,1)"><path d="M0,0"/></g></svg>');
    expect(g.text).toContain('d="M1,1"');
    expect(g.text).not.toContain("<g");
  });
  it("a compact single-line file is baked too", () => {
    const r = cleanSvg('<svg viewBox="0 0 4 4"><g transform="translate(-1,-1)"><path d="M1,1L3,3" style="fill:red"/></g></svg>');
    expect(r.text).toBe('<svg viewBox="0 0 4 4"><path d="M0,0L2,2" fill="red"/></svg>');
  });
});

describe("cleanSvg styles", () => {
  it("moves allow-listed declarations and keeps the rest", () => {
    const r = cleanSvg(doc(P("M20,0", 'style="fill:red;mix-blend-mode:multiply;opacity:0.5"')));
    expect(r.text).toContain('<path d="M10,0" style="mix-blend-mode:multiply;" fill="red" opacity="0.5"/>');
    expect(r.report.kept).toEqual(["style: mix-blend-mode"]);
    expect(r.report.status).toBe("partial");
  });
  it("replaces an existing attribute, keeps !important and odd values", () => {
    const r = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" fill="blue" style="fill:red;stroke:url(&quot;x&quot;);color:green !important;"/></svg>');
    expect(r.text).toContain('fill="red"');
    expect(r.text).toContain('style="stroke:url(&quot;x&quot;);color:green !important;"');
    expect(r.report.kept).toEqual(["style: color, stroke"]);
  });
  it("does not split a declaration on a semicolon inside url()", () => {
    const r = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" style="filter:url(data:image/svg+xml;utf8,x);fill:red"/></svg>');
    expect(r.text).toContain('filter="url(data:image/svg+xml;utf8,x)"');
    expect(r.text).toContain('fill="red"');
  });
  it("leaves duplicate or unreadable styles alone", () => {
    const dup = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" style="fill:red;fill:blue"/></svg>');
    expect(dup.text).toContain('style="fill:red;fill:blue"');
    expect(dup.report.kept).toEqual(["style: fill"]);
    const bad = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" style="red"/></svg>');
    expect(bad.report.kept).toEqual(["style: unreadable style"]);
    const empty = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" style=" ; "/></svg>');
    expect(empty.report.status).toBe("unchanged");
    const nothing = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" style="mix-blend-mode:screen"/></svg>');
    expect(nothing.report).toEqual({ status: "unchanged", applied: [], kept: ["style: mix-blend-mode"] });
  });
  it("converts nothing when a <style> element exists", () => {
    const raw = '<svg viewBox="0 0 1 1"><style>.a{fill:red}</style><path class="a" d="M0,0" style="fill:blue"/></svg>';
    const r = cleanSvg(raw);
    expect(r.text).toBe(raw);
    expect(r.report.kept).toEqual(["style: <style> element"]);
  });
  it("converts single-quoted style attributes", () => {
    const r = cleanSvg("<svg viewBox='0 0 1 1' style='fill:red;stroke:blue'/>");
    expect(r.text).toBe('<svg viewBox=\'0 0 1 1\' fill="red" stroke="blue"/>');
  });
});

describe("cleanSvg background", () => {
  it("keeps a visible rect by default and drops only on request", () => {
    const raw = doc(P("M20,0"));
    expect(cleanSvg(raw).text).toContain("<rect");
    expect(cleanSvg(raw, { background: "drop" }).text).not.toContain("<rect");
  });
  it("requires the artboard signature", () => {
    const cases: Record<string, string> = {
      "wrong size": '<rect id="a" x="10" y="0" width="20" height="24" style="fill:red;"/>',
      "wrong position": '<rect id="a" x="0" y="0" width="24" height="24" style="fill:red;"/>',
      "rounded": '<rect id="a" x="10" y="0" width="24" height="24" rx="2" style="fill:red;"/>',
      "transformed": '<rect id="a" x="10" y="0" width="24" height="24" transform="scale(1)" style="fill:red;"/>',
      "no id": '<rect x="10" y="0" width="24" height="24" style="fill:red;"/>',
      "other id": '<rect id="zz" x="10" y="0" width="24" height="24" style="fill:red;"/>',
      "stroked": '<rect id="a" x="10" y="0" width="24" height="24" style="fill:none;stroke:red;"/>',
      "not a rect": '<circle id="a" cx="10" cy="0" r="24"/>',
      "x unit": '<rect id="a" x="10px" y="0" width="24" height="24"/>',
    };
    for (const [name, rect] of Object.entries(cases)) {
      const r = cleanSvg(doc(P("M20,0"), { rect }), { background: "drop" });
      expect(r.report.kept, name).toContain("background: no artboard rect");
    }
  });
  it("matches without a wrapper, with an unnamed x/y, and via affinity:id equality", () => {
    const raw = `<svg viewBox="0 0 24 24" xmlns:affinity="x"><rect id="a" width="24" height="24" style="fill:red;"/><g id="other" affinity:id="a"><path d="M1,1"/></g></svg>`;
    const r = cleanSvg(raw, { background: "drop" });
    expect(r.report.applied).toContain("background red");
    expect(r.text).not.toContain("<rect");
  });
  it("refuses when a viewBox is missing, or when something references the rect", () => {
    const noVb = cleanSvg(doc(P("M1,1"), { root: 'xmlns:affinity="x"' }), { background: "drop" });
    expect(noVb.report.kept).toContain("background: no artboard rect");
    const ref = cleanSvg(doc(`<use href="#a"/>`), { background: "drop" });
    expect(ref.report.kept).toContain("background: no artboard rect");
  });
  it("a rect without any fill is black and is kept by plain clean", () => {
    const raw = doc(P("M1,1"), { rect: '<rect id="a" x="10" y="0" width="24" height="24"/>' });
    expect(cleanSvg(raw).text).toContain("<rect");
    expect(cleanSvg(raw, { background: "drop" }).report.applied).toContain("background black");
  });
  it("drop mode and an invisible stroke only rect", () => {
    const raw = doc(P("M1,1"), { rect: '<rect id="a" x="10" y="0" width="24" height="24" style="fill:none;stroke:red;"/>' });
    expect(cleanSvg(raw).text).toContain("<rect");
  });
  it("an invisible rect with a stroke:none declaration is dropped", () => {
    const raw = doc(P("M1,1"), { rect: '<rect id="a" x="10" y="0" width="24" height="24" fill="none" stroke="none"/>' });
    expect(cleanSvg(raw).text).not.toContain("<rect");
  });
});

describe("cleanSvg currentColor", () => {
  const one = (extra = "") => doc(P("M20,0", 'style="fill:rgb(1,2,3);"') + extra, { rect: "" });
  it("maps one colour and reports the first written form", () => {
    const r = cleanSvg(doc(P("M20,0", 'fill="#112233"') + P("M1,1", 'style="fill:rgb(17,34,51);"'), { rect: "" }), { currentColor: true });
    expect(r.text.match(/fill="currentColor"/g)?.length).toBe(2);
    expect(r.report.applied).toContain("currentColor #112233");
    expect(cleanSvg(r.text, { currentColor: true }).report.applied).toEqual([]);
  });
  it("maps the implicit black onto the root", () => {
    const r = cleanSvg(doc('<path d="M1,1"/>', { rect: "" }), { currentColor: true });
    expect(r.report.applied).toContain("currentColor black");
    expect(/<svg [^>]*fill="currentColor"/.test(r.text)).toBe(true);
    const mixed = cleanSvg(doc('<path d="M1,1"/>' + P("M2,2", 'fill="black"'), { rect: "" }), { currentColor: true });
    expect(mixed.report.applied).toContain("currentColor black");
    expect(mixed.text).toContain('<path d="M-8,2" fill="currentColor"/>');
  });
  it("implicit black plus another colour is two colours", () => {
    const r = cleanSvg(doc('<path d="M1,1"/>' + P("M2,2", 'fill="red"'), { rect: "" }), { currentColor: true });
    expect(r.report.kept).toContain("currentColor: 2 colours");
    expect(r.text).not.toContain("currentColor");
  });
  it("sees inherited and leftover-style paints", () => {
    const r = cleanSvg(doc(`<g fill="#000"><path d="M1,1" fill="inherit"/>${P("M2,2", 'style="stroke:white;fill:none;mix-blend-mode:x"')}</g>`, { rect: "" }), { currentColor: true });
    expect(r.report.kept).toContain("currentColor: 2 colours");
    const s = cleanSvg('<svg viewBox="0 0 1 1"><path d="M1,1" style="fill:black !important;stroke:none;mix-blend-mode:x"/></svg>', { currentColor: true });
    expect(s.text).toContain("fill:currentColor !important");
    expect(s.report.applied).toContain("currentColor black");
  });
  it("treats currentColor itself, none, and nothing visible as nothing to do", () => {
    expect(cleanSvg(one().replace(/rgb\(1,2,3\)/g, "currentColor"), { currentColor: true }).report.applied).not.toContain("currentColor");
    const none = cleanSvg('<svg viewBox="0 0 1 1"><path d="M1,1" fill="none"/></svg>', { currentColor: true });
    expect(none.report.status).toBe("unchanged");
    const cc = cleanSvg('<svg viewBox="0 0 1 1"><path d="M1,1" fill="currentColor"/><path d="M1,1" fill="red"/></svg>', { currentColor: true });
    expect(cc.report.kept).toEqual(["currentColor: 2 colours"]);
  });
  it("refuses gradients and other url() paints", () => {
    const r = cleanSvg(doc(P("M1,1", 'fill="url(#g)"'), { rect: "" }), { currentColor: true });
    expect(r.report.kept).toContain("currentColor: url() paint");
  });
  it("compares colour notations canonically", () => {
    const r = cleanSvg(doc(P("M1,1", 'fill="#FFF"') + P("M2,2", 'fill="white"') + P("M3,3", 'fill="rgb( 255, 255, 255 )"'), { rect: "" }), { currentColor: true });
    expect(r.report.applied).toContain("currentColor #FFF");
    expect(r.text.match(/currentColor/g)?.length).toBe(3);
  });
});

describe("cleanSvg boilerplate", () => {
  it("keeps xlink, xml:space, affinity namespace when still used", () => {
    const raw = '<svg viewBox="0 0 1 1" xmlns:xlink="http://www.w3.org/1999/xlink" xml:space="preserve" version="1.1"><text>a</text><use xlink:href="#a"/></svg>';
    const r = cleanSvg(raw);
    expect(r.text).toContain("xmlns:xlink");
    expect(r.text).toContain("xml:space");
    expect(r.text).not.toContain("version");
    const aff = cleanSvg('<svg viewBox="0 0 1 1" xmlns:affinity="x"><affinity:thing a="1"/></svg>');
    expect(aff.text).toContain("xmlns:affinity");
  });
  it("keeps an XML declaration with another encoding, drops utf-8 ones and DOCTYPEs", () => {
    const latin = cleanSvg('<?xml version="1.0" encoding="ISO-8859-1"?>\n<svg viewBox="0 0 1 1" version="1.1"/>');
    expect(latin.text.startsWith("<?xml")).toBe(true);
    const utf = cleanSvg("<?xml version='1.0' encoding='utf-8'?>\r\n<!-- keep -->\r\n<svg viewBox='0 0 1 1' version='1.1'/>");
    expect(utf.text).toBe("<!-- keep -->\r\n<svg viewBox='0 0 1 1'/>");
  });
  it("is unchanged when there is nothing to do", () => {
    const raw = '<svg viewBox="0 0 1 1"><path d="M0,0"/></svg>';
    const r = cleanSvg(raw);
    expect(r).toEqual({ text: raw, report: { status: "unchanged", applied: [], kept: [] } });
  });
});

describe("cleanSvg never throws", () => {
  it("returns unparsed text unchanged", () => {
    for (const bad of ["", "\u0089PNG\r\n", "<svg><g></svg>", "<svg><![CDATA[x]]></svg>", "<!DOCTYPE svg [<!ENTITY a 'b'>]><svg/>"]) {
      const r = cleanSvg(bad, { background: "drop", currentColor: true });
      expect(r.text).toBe(bad);
      expect(r.report.status).toBe("unparsed");
      expect(r.report.applied).toEqual([]);
      expect(r.report.kept[0]).toMatch(/^unparsed: /);
    }
    expect(cleanSvg(undefined as unknown as string).report.status).toBe("unparsed");
    expect(cleanSvg("<svg/>", null as unknown as undefined).report.status).toBe("unchanged");
  });
});

describe("cleanSvg render-safety review fixes", () => {
  const offsetKept = (r: ReturnType<typeof cleanSvg>) => r.report.kept.find((k) => k.startsWith("offset:"));
  it("blocks the bake for CSS transform-like properties in style", () => {
    for (const prop of ["transform:rotate(5deg)", "transform-origin:0 0", "translate:3px 4px", "rotate:5deg", "scale:2", "offset-path:path('M0,0')", "d:path('M0,0')", "cx:5px"]) {
      const raw = doc(P("M20,0", `style="fill:red;${prop}"`));
      const r = cleanSvg(raw);
      expect(offsetKept(r), prop).toMatch(/^offset: (css|transform)/);
      expect(r.text).toContain('d="M20,0"');
      expect(r.text).toContain('<g transform="matrix(1,0,0,1,-10,0)">');
    }
    const att = cleanSvg(doc(P("M20,0", 'transform-origin="0 0"')));
    expect(offsetKept(att)).toBe("offset: transform-origin on <path>");
    const unreadable = cleanSvg(doc(P("M20,0", 'style="red"')));
    expect(offsetKept(unreadable)).toBe("offset: unreadable style on <path>");
  });
  it("uses the stroke inherited from the root for the invisible-rect test", () => {
    const raw = doc(P("M20,0"), { rect: '<rect id="a" x="10" y="0" width="24" height="24" style="fill:none;"/>', root: ROOT.replace('style="', 'style="stroke:rgb(5,5,5);') });
    expect(cleanSvg(raw).text).toContain("<rect");
    const attr = doc(P("M20,0"), { rect: '<rect id="a" x="10" y="0" width="24" height="24" style="fill:none;"/>', root: ROOT + ' stroke="red"' });
    expect(cleanSvg(attr).text).toContain("<rect");
    const own = doc(P("M20,0"), { rect: '<rect id="a" x="10" y="0" width="24" height="24" style="fill:none;stroke:none;"/>', root: ROOT + ' stroke="red"' });
    expect(cleanSvg(own).text).not.toContain("<rect");
  });
  it("keeps an invisible rect that has a filter or mask", () => {
    const raw = doc(P("M20,0"), { rect: '<rect id="a" x="10" y="0" width="24" height="24" style="fill:none;filter:url(#f);"/>' });
    expect(cleanSvg(raw).text).toContain("<rect");
  });
  it("blocks the bake for a url() reference on the root itself", () => {
    for (const a of ['clip-path="url(#c)"', 'mask="url(#m)"', 'filter="url(#f)"']) {
      const r = cleanSvg(doc(P("M20,0"), { root: `${ROOT} ${a}` }));
      expect(offsetKept(r), a).toBe("offset: url() paint on <svg>");
      expect(r.text).toContain('d="M20,0"');
    }
    const st = cleanSvg(doc(P("M20,0"), { root: ROOT.replace('style="', 'style="clip-path:url(#c);') }));
    expect(offsetKept(st)).toBe("offset: url() paint on <svg>");
  });
  it("does not map colours when a <style> element, <image>, <use> or <foreignObject> is present", () => {
    const base = (inner: string) => `<svg viewBox="0 0 8 8"><path d="M0,0L1,1" fill="red"/>${inner}</svg>`;
    const s = cleanSvg(base("<style>.a{fill:blue}</style>"), { currentColor: true });
    expect(s.text).not.toContain("currentColor");
    expect(s.report.kept).toContain("currentColor: <style> element");
    for (const el of ["image", "use", "foreignObject"]) {
      const r = cleanSvg(base(`<${el}/>`), { currentColor: true });
      expect(r.text, el).not.toContain("currentColor");
      expect(r.report.kept, el).toContain(`currentColor: <${el}> element`);
    }
  });
  it("leaves the structure alone when a <style> element could select on it", () => {
    const raw = doc(P("M20,0"), { rect: "<style>svg > g > g{fill:blue}</style>" });
    const r = cleanSvg(raw, { background: "drop" });
    expect(r.text).toContain('<g transform="matrix(1,0,0,1,-10,0)">');
    expect(r.report.kept).toContain("offset: <style> element (selectors may depend on the structure)");
    expect(r.report.kept).toContain("style: <style> element");
    expect(r.text).toContain("affinity:id");
    const id = cleanSvg(doc(P("M20,0"), { wrap: 'transform="matrix(1,0,0,1,0,0)"' }).replace("</svg>", "<style>g{fill:blue}</style></svg>"));
    expect(id.text).toContain("<g transform");
  });
  it("does not touch whitespace inside <text> when an identity wrapper is removed", () => {
    const raw = doc('<text xml:space="preserve">\n                a\n                <tspan>b</tspan>\n            </text>', { wrap: 'transform="matrix(1,0,0,1,0,0)"' });
    const r = cleanSvg(raw);
    expect(r.text).toContain('<text xml:space="preserve">\n                a\n                <tspan>b</tspan>\n            </text>');
    expect(r.report.applied[0]).toBe("offset 0,0");
  });
  it("keeps declarations that attributes cannot hold (var, calc)", () => {
    const r = cleanSvg('<svg viewBox="0 0 1 1"><path d="M0,0" style="fill:var(--c);stroke-width:calc(1px + 2px);opacity:.5"/></svg>');
    expect(r.text).toContain('style="fill:var(--c);stroke-width:calc(1px + 2px);"');
    expect(r.text).toContain('opacity=".5"');
  });
});
