// paraSpacing on axiParagraph: SpaceAfter is always set (default 0). Plain Node with a
// stub SDK; the real line distance is checked live.

import { describe, expect, it } from "vitest";
import { HELPERS_SOURCE } from "../src/affinity/helpers.js";

type Fn = (...a: any[]) => any;

/** Stub SDK: records addNode and every createParagraphDouble(type, value). */
function rig() {
  const log: string[] = [];
  const doubles: Array<[unknown, unknown]> = [];
  const node: any = { userDescription: "" };
  const doc: any = { selection: { nodes: { first: node } }, addNode: () => log.push("addNode") };
  const sb = { applyGlyphDelta: () => {}, applyParagraphDelta: () => {}, addText: () => {} };
  const mods: Record<string, any> = {
    "/paragraphatts.js": {
      ParagraphAttDoubleType: { RelativeLeading: "RL", SpaceAfter: "SA" },
      ParagraphLeadingType: {},
      ParagraphAlignXType: { Left: 1, Centre: 2, Right: 3, JustifyLeft: 4 },
    },
    "/nodes.js": { FrameTextNodeDefinition: { createFromStoryBuilder: () => ({}) } },
    "/storydelta.js": {
      StoryDelta: {
        createAlignX: () => 0,
        createLeadingType: () => 0,
        createParagraphDouble: (type: unknown, value: unknown) => { doubles.push([type, value]); return 0; },
      },
    },
  };
  const extra = "axiStyled = function () { return this_sb; }; axiSurface = function () {};";
  const f = new Function("this_sb", "require", `${HELPERS_SOURCE}\n${extra}\nreturn { axiParagraph };`);
  const h = f(sb, (m: string) => mods[m] ?? {}) as Record<string, Fn>;
  return { log, doubles, doc, run: (extraOpts: Record<string, unknown>) => h.axiParagraph!(doc, { x: 0, y: 0, w: 300, h: 200, text: "a", font: "F", size: 20, ...extraOpts }) };
}

const spaceAfter = (d: Array<[unknown, unknown]>) => d.filter((x) => x[0] === "SA");

describe("axiParagraph paraSpacing", () => {
  it("sets SpaceAfter 0 exactly once by default", () => {
    const r = rig();
    r.run({});
    expect(spaceAfter(r.doubles)).toEqual([["SA", 0]]);
  });

  it("records the given value", () => {
    for (const v of [12, 0, 7.5]) {
      const r = rig();
      r.run({ paraSpacing: v });
      expect(spaceAfter(r.doubles)).toEqual([["SA", v]]);
    }
  });

  it("rejects a bad value before the document is touched", () => {
    for (const v of ["12", -1, NaN, Infinity, null]) {
      const r = rig();
      expect(() => r.run({ paraSpacing: v })).toThrow("axiParagraph: paraSpacing must be a number >= 0 (px)");
      expect(r.log).toEqual([]);
    }
  });
});
