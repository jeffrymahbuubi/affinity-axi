import { describe, expect, it } from "vitest";
import { addDecimal, shiftPathData, shiftPoints } from "../src/affinity/svg-path.js";

describe("addDecimal", () => {
  it("adds exactly", () => {
    expect(addDecimal("1416.016", "-1180")).toBe("236.016");
    expect(addDecimal("-74.451594", "0.5")).toBe("-73.951594");
    expect(addDecimal("0.1", "0.2")).toBe("0.3");
    expect(addDecimal("5", "-5")).toBe("0");
    expect(addDecimal("-0.5", "0.5")).toBe("0");
    expect(addDecimal("1.50", "1")).toBe("2.5");
    expect(addDecimal(".5", "+.25")).toBe("0.75");
    expect(addDecimal("3", "-5")).toBe("-2");
    expect(addDecimal("0", "-0.001")).toBe("-0.001");
    expect(addDecimal("12", "0")).toBe("12");
  });
  it("refuses non decimals", () => {
    for (const [a, t] of [["1e3", "1"], ["x", "1"], ["1", ""], ["1", "5%"], ["", "1"]] as const) {
      expect(addDecimal(a, t)).toBeNull();
    }
  });
});

describe("shiftPathData", () => {
  it("shifts absolute pairs, H and V, keeps separators", () => {
    expect(shiftPathData("M10,20L30 40H50V60Z", "-10", "5")).toBe("M0,25L20 45H40V65Z");
    expect(shiftPathData("M1,2C3,4 5,6 7,8S9,10 11,12Q13,14 15,16T17,18", "1", "1")).toBe(
      "M2,3C4,5 6,7 8,9S10,11 12,13Q14,15 16,17T18,19",
    );
  });
  it("shifts implicit repeats of M and C", () => {
    expect(shiftPathData("M1,1 2,2 3,3", "1", "0")).toBe("M2,1 3,2 4,3");
    expect(shiftPathData("M0,0C1,1 2,2 3,3 4,4 5,5 6,6", "10", "20")).toBe("M10,20C11,21 12,22 13,23 14,24 15,25 16,26");
  });
  it("shifts only the end point of an arc", () => {
    expect(shiftPathData("M0,0A5,5 0 0 1 10,10", "1", "2")).toBe("M1,2A5,5 0 0 1 11,12");
    expect(shiftPathData("M0,0A5 5 0 1 0 10 10", "1", "2")).toBe("M1,2A5 5 0 1 0 11 12");
  });
  it("leaves relative commands, shifts a leading m", () => {
    expect(shiftPathData("m1,2l3,4 5,6h7v8z", "10", "20")).toBe("m11,22l3,4 5,6h7v8z");
    expect(shiftPathData("M1,2l3,4a1 1 0 0 1 2 2", "10", "20")).toBe("M11,22l3,4a1 1 0 0 1 2 2");
    expect(shiftPathData("m1,2 3,4", "10", "20")).toBe("m11,22 3,4");
  });
  it("skips an axis with a zero offset", () => {
    expect(shiftPathData("M.5,1.50L2,3", "0", "1")).toBe("M.5,2.5L2,4");
    expect(shiftPathData("M.5,1.50", "0.0", "-0")).toBe("M.5,1.50");
  });
  it("handles compact numbers", () => {
    expect(shiftPathData("M1-2L.5.5", "1", "1")).toBe("M2-1L1.5 1.5");
  });
  it("refuses what it cannot shift", () => {
    for (const d of [
      "M1e3,2", "L1,2", "", "   ", "M1,2Z3", "M1,2X", "M1,2A1 1 0 00.5.5", "M1,2a1 1 0 1011 5", "M1,2 e",
      "M1,2A1 1 0 2 1 5 5", "1,2",
    ]) {
      expect(shiftPathData(d, "1", "1")).toBeNull();
    }
    expect(shiftPathData("M1,2", "1", "1x")).toBeNull();
  });
});

describe("shiftPoints", () => {
  it("shifts pairs", () => {
    expect(shiftPoints("1,2 3,4", "10", "0")).toBe("11,2 13,4");
    expect(shiftPoints("1 2 3 4", "0", "1")).toBe("1 3 3 5");
  });
  it("refuses odd counts, exponents and junk", () => {
    expect(shiftPoints("1,2 3", "1", "1")).toBeNull();
    expect(shiftPoints("1e1,2", "1", "1")).toBeNull();
    expect(shiftPoints("a,b", "1", "1")).toBeNull();
    expect(shiftPoints("", "1", "1")).toBeNull();
    expect(shiftPoints("1,2", "x", "1")).toBeNull();
  });
});

describe("separators survive the shift", () => {
  const nums = (s: string) => (s.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
  it("keeps numbers apart when a sign or leading dot disappears", () => {
    expect(shiftPathData("M0,0L10-5", "0", "10")).toBe("M0,10L10 5");
    expect(nums(shiftPathData("M0,0L10-5", "0", "10")!)).toEqual([0, 10, 10, 5]);
    expect(shiftPathData("M.5.5", "10", "10")).toBe("M10.5 10.5");
    expect(shiftPathData("M1,1L.5.5", "0", "1")).toBe("M1,2L.5 1.5");
    expect(shiftPoints("1-2", "0", "5")).toBe("1 3");
    expect(shiftPoints(".5.5", "10", "10")).toBe("10.5 10.5");
  });
  it("is value exact for random compact input (all absolute commands, mixed shifts)", () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const num = () => {
      const v = Math.round((rnd() * 40 - 20) * 100) / 100;
      const t = String(v);
      return rnd() < 0.3 ? t.replace(/^(-?)0\./, "$1.") : t;
    };
    const compact = (xs: string[]) => xs.reduce((a, x, i) => (i === 0 ? x : a + (/^[-]/.test(x) || (/^\./.test(x) && a.includes(".") && /\.\d*$/.test(a)) ? "" : rnd() < 0.5 ? " " : ",") + x), "");
    const SHIFTS: Array<[string, string]> = [["10", "10"], ["-7", "0"], ["0", "3.25"], ["-0.5", "-12"]];
    const cmds: Array<[string, number]> = [["L", 2], ["H", 1], ["V", 1], ["C", 6], ["S", 4], ["Q", 4], ["T", 2]];
    for (let n = 0; n < 300; n++) {
      const [tx, ty] = SHIFTS[n % SHIFTS.length]!;
      let d = "M" + compact([num(), num()]);
      const expected: number[] = [];
      const axes = (name: string, k: number) => Array.from({ length: k }, (_, i) => (name === "H" ? "x" : name === "V" ? "y" : i % 2 === 0 ? "x" : "y"));
      const track: string[] = ["x", "y"];
      const raw: number[] = [];
      const first = d.slice(1);
      raw.push(...nums(first));
      for (let c = 0; c < 4; c++) {
        const [name, k] = cmds[Math.floor(rnd() * cmds.length)]!;
        const body = Array.from({ length: k }, num);
        d += name + compact(body);
        raw.push(...nums(body.join(" ")));
        track.push(...axes(name, k));
      }
      const out = shiftPathData(d, tx, ty);
      expect(out, d).not.toBeNull();
      const after = nums(out!.replace(/[A-Za-z]/g, " "));
      expect(after.length, d).toBe(raw.length);
      after.forEach((v, i) => expect(v).toBeCloseTo(raw[i]! + Number(track[i] === "x" ? tx : ty), 9));
      expected.push(0);
    }
  });
  it("keeps arcs apart too", () => {
    const out = shiftPathData("M0,0A1.5.5 0 0 1 3-4", "0", "10")!;
    expect(out).toBe("M0,10A1.5 .5 0 0 1 3 6");
  });
});
