// `--timing` for `batch` and `fill`: a per-record step timer (leaf steps only), the row cell and the
// per-step summary list. Pure: no I/O. Printing is gated by the callers; the timer always runs.

import { emitList } from "../output/toon.js";

/** Times leaf steps. A step that throws is still counted, then the error is rethrown. */
export interface StepTimer {
  run<T>(name: string, fn: () => Promise<T>): Promise<T>;
  runSync<T>(name: string, fn: () => T): T;
}

/** Records nothing; the default wherever a timer is optional. */
export const NO_TIMER: StepTimer = {
  run: (_name, fn) => fn(),
  runSync: (_name, fn) => fn(),
};

interface Acc { name: string; ms: number; calls: number }

export class RecordTimer implements StepTimer {
  private readonly acc = new Map<string, Acc>();
  private readonly now: () => number;

  constructor(now?: () => number) {
    this.now = now ?? (() => performance.now());
  }

  private add(name: string, ms: number): void {
    const a = this.acc.get(name);
    if (a) {
      a.ms += ms;
      a.calls += 1;
    } else {
      this.acc.set(name, { name, ms, calls: 1 });
    }
  }

  async run<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = this.now();
    try {
      return await fn();
    } finally {
      this.add(name, this.now() - t0);
    }
  }

  runSync<T>(name: string, fn: () => T): T {
    const t0 = this.now();
    try {
      return fn();
    } finally {
      this.add(name, this.now() - t0);
    }
  }

  /** Steps in first-seen order; ms is the sum over calls (not rounded). */
  steps(): Array<{ name: string; ms: number; calls: number }> {
    return [...this.acc.values()].map((a) => ({ ...a }));
  }

  /** The row cell for a record that took `totalMs`. */
  cell(totalMs: number): string {
    const steps = this.steps();
    const sum = steps.reduce((s, a) => s + a.ms, 0);
    const parts = steps.map((a) => `${a.name}=${Math.round(a.ms)}${a.calls > 1 ? `/${a.calls}` : ""}`);
    parts.push(`other=${Math.max(0, Math.round(totalMs - sum))}`);
    return parts.join(" ");
  }
}

export interface StepStat { step: string; n: number; mean: number; median: number; min: number; max: number; total: number }

export const TIMING_FIELDS: string[] = ["step", "n", "mean", "median", "min", "max", "total"];

function stat(step: string, values: number[]): StepStat {
  const v = [...values].sort((a, b) => a - b);
  const total = v.reduce((s, x) => s + x, 0);
  const mid = Math.floor(v.length / 2);
  const median = v.length % 2 === 1 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
  return {
    step,
    n: v.length,
    mean: Math.round(total / v.length),
    median: Math.round(median),
    min: Math.round(v[0]!),
    max: Math.round(v[v.length - 1]!),
    total: Math.round(total),
  };
}

/** Per-step stats over records: steps in first-seen order, then `other`, then `total`. */
export function summarise(records: Array<{ totalMs: number; timer: RecordTimer }>): StepStat[] {
  if (records.length === 0) return [];
  const per = new Map<string, number[]>();
  const other: number[] = [];
  for (const r of records) {
    const steps = r.timer.steps();
    for (const s of steps) {
      const list = per.get(s.name);
      if (list) list.push(s.ms);
      else per.set(s.name, [s.ms]);
    }
    other.push(Math.max(0, r.totalMs - steps.reduce((x, s) => x + s.ms, 0)));
  }
  return [...[...per].map(([name, v]) => stat(name, v)), stat("other", other), stat("total", records.map((r) => r.totalMs))];
}

/** `timing[n]{step,n,mean,median,min,max,total}:` plus rows; "" when stats is empty. */
export function timingBlock(stats: StepStat[]): string {
  if (stats.length === 0) return "";
  return emitList("timing", stats as unknown as Array<Record<string, unknown>>, TIMING_FIELDS);
}

/** The row fields with "steps" inserted right after "ms". */
export function withSteps(fields: string[]): string[] {
  const i = fields.indexOf("ms");
  return i < 0 ? [...fields, "steps"] : [...fields.slice(0, i + 1), "steps", ...fields.slice(i + 1)];
}

export const TIMING_FLAG = {
  name: "timing" as const,
  type: "boolean" as const,
  description: "add a steps cell to each row (ms per step: script, save, export, close, …) and a timing list after the summary",
};
