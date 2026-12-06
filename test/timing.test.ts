// The `--timing` step timer, row cell and summary list (src/commands/timing.ts). Fake clock, no I/O.

import { describe, expect, it } from "vitest";
import { parseToon } from "../src/output/toon.js";
import { NO_TIMER, RecordTimer, summarise, timingBlock, withSteps, type StepStat } from "../src/commands/timing.js";

/** A clock that returns the queued values one by one. */
const clock = (...ts: number[]): (() => number) => {
  let i = 0;
  return () => ts[i++]!;
};

describe("RecordTimer", () => {
  it("keeps steps in first-seen order and sums repeated steps with a call count", async () => {
    const t = new RecordTimer(clock(0, 10, 10, 15, 15, 40));
    await t.run("a", async () => 1);
    t.runSync("b", () => 2);
    await t.run("a", async () => 3);
    expect(t.steps()).toEqual([
      { name: "a", ms: 35, calls: 2 },
      { name: "b", ms: 5, calls: 1 },
    ]);
  });

  it("cell rounds, shows /calls and ends with other", () => {
    const t = new RecordTimer(clock(0, 412.4, 0, 5790.6, 5790.6, 5793.1));
    t.runSync("script", () => 0);
    t.runSync("export", () => 0);
    t.runSync("export", () => 0);
    expect(t.cell(6500)).toBe("script=412 export=5793/2 other=295");
  });

  it("clamps other at 0 and keeps it last", () => {
    const t = new RecordTimer(clock(0, 100));
    t.runSync("save", () => 0);
    expect(t.cell(50)).toBe("save=100 other=0");
    expect(new RecordTimer().cell(7)).toBe("other=7");
  });

  it("counts a throwing step and rethrows", async () => {
    const t = new RecordTimer(clock(0, 3, 3, 9));
    await expect(t.run("a", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(() => t.runSync("b", () => { throw new Error("bang"); })).toThrow("bang");
    expect(t.steps()).toEqual([
      { name: "a", ms: 3, calls: 1 },
      { name: "b", ms: 6, calls: 1 },
    ]);
  });

  it("uses a real clock by default", async () => {
    const t = new RecordTimer();
    await t.run("wait", () => new Promise<void>((r) => setTimeout(r, 25)));
    expect(t.steps()[0]!.ms).toBeGreaterThanOrEqual(15);
  });
});

describe("NO_TIMER", () => {
  it("returns the value and records nothing", async () => {
    expect(await NO_TIMER.run("a", async () => 7)).toBe(7);
    expect(NO_TIMER.runSync("a", () => 8)).toBe(8);
    await expect(NO_TIMER.run("a", async () => { throw new Error("x"); })).rejects.toThrow("x");
  });
});

const rec = (totalMs: number, steps: Record<string, number>): { totalMs: number; timer: RecordTimer } => {
  const names = Object.keys(steps);
  const ts: number[] = [];
  for (const n of names) ts.push(0, steps[n]!);
  const timer = new RecordTimer(clock(...ts));
  for (const n of names) timer.runSync(n, () => 0);
  return { totalMs, timer };
};
const by = (stats: StepStat[], step: string): StepStat => stats.find((s) => s.step === step)!;

describe("summarise", () => {
  it("mean, odd median, min, max, total; other and total last", () => {
    const s = summarise([rec(100, { save: 10, export: 30 }), rec(200, { save: 20, export: 50 }), rec(400, { save: 60, export: 90 })]);
    expect(s.map((x) => x.step)).toEqual(["save", "export", "other", "total"]);
    expect(by(s, "save")).toEqual({ step: "save", n: 3, mean: 30, median: 20, min: 10, max: 60, total: 90 });
    expect(by(s, "export")).toEqual({ step: "export", n: 3, mean: 57, median: 50, min: 30, max: 90, total: 170 });
    expect(by(s, "other")).toMatchObject({ n: 3, min: 60, max: 250, total: 440 });
    expect(by(s, "total")).toMatchObject({ n: 3, min: 100, max: 400, total: 700, median: 200 });
  });

  it("even median is the mean of the two middle values", () => {
    const s = summarise([rec(10, { a: 1 }), rec(10, { a: 2 }), rec(10, { a: 4 }), rec(10, { a: 10 })]);
    expect(by(s, "a").median).toBe(3);
  });

  it("n counts only records that have the step; first-seen order across records", () => {
    const s = summarise([rec(100, { a: 5 }), rec(100, { b: 7, a: 1 })]);
    expect(s.map((x) => x.step)).toEqual(["a", "b", "other", "total"]);
    expect(by(s, "a").n).toBe(2);
    expect(by(s, "b").n).toBe(1);
  });

  it("is [] for no records", () => {
    expect(summarise([])).toEqual([]);
  });
});

describe("timingBlock / withSteps", () => {
  it("renders a list that parses; empty for no stats", () => {
    const text = timingBlock(summarise([rec(100, { save: 10 }), rec(120, { save: 30 })]));
    expect(text.split("\n")[0]).toBe("timing[3]{step,n,mean,median,min,max,total}:");
    expect(parseToon(text).ok).toBe(true);
    expect(timingBlock([])).toBe("");
  });

  it("inserts steps right after ms", () => {
    expect(withSteps(["key", "status", "doc", "ms", "note"])).toEqual(["key", "status", "doc", "ms", "steps", "note"]);
  });
});
