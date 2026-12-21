// listLeftOpen (unit): a hand-made client and ConnectFn, a no-op sleep and a fake clock.

import { beforeEach, describe, expect, it } from "vitest";
import { markOwned, readOwned } from "../src/affinity/owned.js";
import { ConnectError, type AffinityClient, type ConnectFn } from "../src/mcp/types.js";
import { TransportError } from "../src/mcp/client.js";
import { listLeftOpen, leftOpenNotes, leftOpenReport, leftOpenStatusLine, LEFT_OPEN_TIMING, type LeftOpenInput, type LeftOpenResult } from "../src/commands/left-open.js";

interface Doc { uuid: string; path: string; dirty: boolean; title?: string }
const U = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
const UP = (n: number): string => U(n).toUpperCase();
const unsaved = (n: number): Doc => ({ uuid: U(n), path: "", dirty: true, title: `Untitled ${n}` });

let sent: string[];
beforeEach(() => {
  sent = [];
});

const TIMING = { budgetMs: 1000, waitMs: 100, callTimeoutMs: 50, deadStrikes: 3 };

function mockClient(listing: Doc[] | Error | string): AffinityClient {
  return {
    baseUrl: "mock",
    serverInfo: { name: "mock", version: "0" },
    close: () => {},
    async callTool(_name, args) {
      sent.push(String(args["script"]));
      if (listing instanceof Error) throw listing;
      const text = typeof listing === "string" ? listing : JSON.stringify({ current: null, documents: listing });
      return { isError: false, content: [{ type: "text" as const, text }] };
    },
  };
}

function rig(listing: Doc[] | Error | string, over: Partial<LeftOpenInput> = {}, connectFail?: (n: number) => Error | undefined) {
  let connects = 0;
  const clock = { t: 0 };
  const sleeps: number[] = [];
  const connect: ConnectFn = async () => {
    ++connects;
    const f = connectFail?.(connects);
    if (f) throw f;
    return mockClient(listing);
  };
  const input: LeftOpenInput = {
    connect,
    url: undefined,
    known: new Set(),
    by: "run",
    timing: TIMING,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    now: () => clock.t,
    ...over,
  };
  return { input, connects: () => connects, sleeps };
}
const refused = (stage?: ConnectError["stage"]): ConnectError => {
  const e = new ConnectError("cannot reach Affinity [ECONNREFUSED]", "start it");
  if (stage !== undefined) e.stage = stage;
  return e;
};
const onlyListing = (): boolean => sent.length > 0 && sent.every((s) => s.includes("affinity-axi:list-documents"));

describe("listLeftOpen", () => {
  it("lists one new unsaved document: in remaining and recorded in the ledger", async () => {
    const r = rig([unsaved(1)]);
    const res = await listLeftOpen(r.input);
    expect(res.status).toBe("listed");
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(1)]);
    expect(readOwned().get(UP(1))?.by).toBe("run");
    expect(onlyListing()).toBe(true);
  });

  it("a document in known is left out", async () => {
    const res = await listLeftOpen(rig([unsaved(1), unsaved(2)], { known: new Set([UP(1)]) }).input);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(2)]);
    expect(readOwned().has(UP(1))).toBe(false);
  });

  it("also counts a known document only when it is dirty", async () => {
    const clean: Doc = { uuid: U(3), path: "", dirty: false };
    const res = await listLeftOpen(rig([unsaved(1), clean], { known: new Set([UP(1), UP(3)]), also: [UP(1), UP(3)] }).input);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(1)]);
  });

  it("a new document with a path is in remaining but not recorded", async () => {
    const saved: Doc = { uuid: U(4), path: "C:/x/a.af", dirty: true };
    const res = await listLeftOpen(rig([saved]).input);
    expect(res.remaining).toHaveLength(1);
    expect(readOwned().has(UP(4))).toBe(false);
  });

  it("a document the ledger already holds keeps its record", async () => {
    markOwned([U(1)], "doc new");
    await listLeftOpen(rig([unsaved(1)]).input);
    expect(readOwned().get(UP(1))?.by).toBe("doc new");
  });

  it("the first connect is refused, the second works", async () => {
    const r = rig([unsaved(1)], {}, (n) => (n === 1 ? refused() : undefined));
    const res = await listLeftOpen(r.input);
    expect(res.status).toBe("listed");
    expect(r.sleeps).toEqual([100]);
  });

  it("busy: the listing times out until the budget ends", async () => {
    const r = rig(new TransportError("tools/call timed out after 10 ms"));
    const res = await listLeftOpen(r.input);
    expect(res.status).toBe("busy");
    expect(res.detail).toMatch(/timed out/);
    expect(res.remaining).toEqual([]);
    expect(r.connects()).toBeGreaterThan(3);
  });

  it("a dead server ends after deadStrikes refused connects", async () => {
    const r = rig([], {}, () => refused());
    const res = await listLeftOpen(r.input);
    expect(res.status).toBe("unreachable");
    expect(r.connects()).toBe(3);
  });

  it("stage is closed after refused connects and silent for a silent stage", async () => {
    const closed = await listLeftOpen(rig([], {}, () => refused()).input);
    expect(closed).toMatchObject({ status: "unreachable", stage: "closed" });
    const silent = await listLeftOpen(rig([], {}, () => refused("silent")).input);
    expect(silent).toMatchObject({ status: "unreachable", stage: "silent" });
  });

  it("stage is absent when listed and for an error that is not a ConnectError", async () => {
    expect("stage" in (await listLeftOpen(rig([unsaved(1)]).input))).toBe(false);
    const plain = await listLeftOpen(rig(new Error("boom")).input);
    expect(plain.status).toBe("unreachable");
    expect("stage" in plain).toBe(false);
    const listedAfterRefusal = await listLeftOpen(rig([unsaved(1)], {}, (n) => (n === 1 ? refused() : undefined)).input);
    expect("stage" in listedAfterRefusal).toBe(false);
  });

  it("never throws on a plain Error or an unparsable listing", async () => {
    expect((await listLeftOpen(rig(new Error("boom")).input)).status).toBe("unreachable");
    expect((await listLeftOpen(rig("not json").input)).status).toBe("unreachable");
  });

  it("the default timing is the 20 s budget", () => {
    expect(LEFT_OPEN_TIMING).toEqual({ budgetMs: 20_000, waitMs: 2_000, callTimeoutMs: 8_000, deadStrikes: 3 });
  });
});

describe("report helpers", () => {
  const listed: LeftOpenResult = { status: "listed", detail: "", remaining: [unsaved(1)] };
  const busy: LeftOpenResult = { status: "busy", detail: "timed out", remaining: [] };
  const dead: LeftOpenResult = { status: "unreachable", detail: "refused", remaining: [] };

  it("listed: status line, leftOpen list and help lines", () => {
    const { lines, helps } = leftOpenReport(listed);
    expect(lines[0]).toBe("recovery: reconnected to Affinity after the failed call");
    expect(lines.join("\n")).toMatch(/leftOpen/);
    expect(helps.join("\n")).toMatch(/doc save 00000001/);
    expect(helps.at(-1)).toMatch(/home view: a timed-out script keeps running/);
    expect(helps.join("\n")).not.toMatch(/discard/);
  });

  it("listed with nothing left: no leftOpen block", () => {
    expect(leftOpenReport({ status: "listed", detail: "", remaining: [] }).lines).toHaveLength(1);
  });

  it("busy and unreachable", () => {
    expect(leftOpenReport(busy).lines).toEqual(["recovery: gave up: timed out"]);
    expect(leftOpenReport(dead).lines).toEqual(["recovery: cannot reach Affinity: refused"]);
    for (const r of [busy, dead]) {
      const { helps } = leftOpenReport(r);
      expect(helps).toHaveLength(2);
      expect(helps[0]).toMatch(/once Affinity answers/);
      expect(helps[1]).toMatch(/Don't Save/);
    }
  });

  it("leftOpenNotes and leftOpenStatusLine", () => {
    expect(leftOpenNotes(listed)).toEqual(["left open: 00000001 (unsaved)"]);
    expect(leftOpenNotes(busy)).toEqual(["gave up: timed out"]);
    expect(leftOpenStatusLine(listed)).toBeUndefined();
    expect(leftOpenStatusLine(dead)).toBe("recovery: cannot reach Affinity: refused");
  });
});
