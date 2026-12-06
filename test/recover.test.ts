// Discard recovery (unit): a hand-made client and ConnectFn, no server, a no-op sleep and a fake clock.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markOwned, readOwned } from "../src/affinity/owned.js";
import { ConnectError, type AffinityClient, type ConnectFn } from "../src/mcp/types.js";
import { TransportError } from "../src/mcp/client.js";
import { enterRun, othersActive, recoverDiscard, recoveryNotes, recoveryReport, type RecoverInput, type RecoverResult } from "../src/commands/recover.js";

interface Doc { uuid: string; path: string; dirty: boolean; title?: string }
const U = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
const UP = (n: number): string => U(n).toUpperCase();
const run = (n: number): Doc => ({ uuid: U(n), path: "", dirty: true, title: `Untitled ${n}` });

let desktop: string;
let sent: string[];
beforeEach(() => {
  desktop = mkdtempSync(join(tmpdir(), "axi-recover-"));
  sent = [];
});
afterEach(() => rmSync(desktop, { recursive: true, force: true }));

interface Script {
  /** One entry per listing call (the last repeats); an Error is thrown. */
  listings: Array<Doc[] | Error>;
  onClose?: (uuid: string) => void;
  /** A close of this uuid rejects with a TransportError. */
  dropOn?: string;
  /** Saves leave the document dirty. */
  stuck?: boolean;
}

function mockClient(h: Script, state: { n: number }): AffinityClient {
  const clean = new Set<string>();
  return {
    baseUrl: "mock",
    serverInfo: { name: "mock", version: "0" },
    close: () => {},
    async callTool(_name, args) {
      const script = String(args["script"]);
      sent.push(script);
      const text = (t: string) => ({ isError: false, content: [{ type: "text" as const, text: t }] });
      if (script.includes("affinity-axi:list-documents")) {
        const l = h.listings[Math.min(state.n++, h.listings.length - 1)]!;
        if (l instanceof Error) throw l;
        return text(JSON.stringify({ current: null, documents: l }));
      }
      const uuid = /const targetUuid = ("[^"]*")/.exec(script)?.[1];
      const id = uuid ? (JSON.parse(uuid) as string) : "";
      if (script.includes("affinity-axi:doc-save")) {
        const out = JSON.parse(/const outPath = (".*");/.exec(script)![1]!) as string;
        writeFileSync(out, "af");
        if (!h.stuck) clean.add(id);
        return text(JSON.stringify({ status: "saved", uuid: id, path: out, dirty: h.stuck === true }));
      }
      if (script.includes("affinity-axi:doc-close")) {
        h.onClose?.(id);
        if (h.dropOn === id) throw new TransportError("Affinity closed the MCP stream (end)");
        const doc = h.listings.flat().find((d): d is Doc => !(d instanceof Error) && d.uuid === id);
        const dirty = doc?.dirty === true && !clean.has(id);
        return text(JSON.stringify({ status: dirty ? "dirty" : "closed", uuid: id }));
      }
      return text("");
    },
  };
}

const TIMING = { budgetMs: 1000, waitMs: 100, callTimeoutMs: 50, settleMs: 10, deadStrikes: 3 };

interface Rig { input: RecoverInput; connects: () => number; sleeps: number[] }
function rig(h: Script, over: Partial<RecoverInput> = {}, connectFail?: (n: number) => Error | undefined): Rig {
  const state = { n: 0 };
  let connects = 0;
  const sleeps: number[] = [];
  const clock = { t: 0 };
  const connect: ConnectFn = async () => {
    const f = connectFail?.(++connects);
    if (f) throw f;
    return mockClient(h, state);
  };
  return {
    input: {
      connect,
      url: undefined,
      known: new Set(),
      desktop,
      by: "run",
      timing: TIMING,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.t += ms;
      },
      now: () => clock.t,
      ...over,
    },
    connects: () => connects,
    sleeps,
  };
}
const refused = (): ConnectError => new ConnectError("cannot reach Affinity [ECONNREFUSED]", "start it");
const closes = (): string[] => sent.filter((s) => s.includes("affinity-axi:doc-close") || s.includes("affinity-axi:doc-save"));
const named = (n: number): boolean => closes().some((s) => s.includes(U(n)));

describe("recoverDiscard", () => {
  it("1. timeout, one new unsaved document: recorded before the first close, then discarded", async () => {
    const seen: boolean[] = [];
    const r = rig({ listings: [[run(1)]], onClose: (id) => seen.push(readOwned().has(id.toUpperCase())) });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([UP(1)]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(readOwned().get(UP(1))?.by).toBe("run");
    expect(readdirSync(desktop)).toEqual([]);
  });

  it("2. connection loss: the first connect is refused, the second works", async () => {
    const r = rig({ listings: [[run(1)]] }, {}, (n) => (n === 1 ? refused() : undefined));
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([UP(1)]);
    expect(r.sleeps.filter((s) => s === 100)).toHaveLength(1);
  });

  it("3. busy: the listing times out until the budget ends", async () => {
    const r = rig({ listings: [new TransportError("tools/call timed out after 10 ms")] });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("busy");
    expect(closes()).toEqual([]);
    expect(readOwned().size).toBe(0);
    expect(res.discarded).toEqual([]);
  });

  it("4. dead server: refused every time ends after deadStrikes attempts", async () => {
    const r = rig({ listings: [[]] }, {}, () => refused());
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("unreachable");
    expect(r.connects()).toBe(3);
    expect(sent).toEqual([]);
    expect(res.detail).toContain("cannot reach");
  });

  it("5. foreign documents are never touched", async () => {
    const withPath: Doc = { uuid: U(2), path: "/x/a.af", dirty: false };
    markOwned([U(3)], "doc new");
    const r = rig({ listings: [[run(1), withPath, run(3), run(4)]] }, { known: new Set([UP(1)]) });
    const res = await recoverDiscard(r.input);
    expect(res.discarded).toEqual([UP(4)]);
    for (const n of [1, 2, 3]) expect(named(n)).toBe(false);
    expect(readOwned().has(UP(1))).toBe(false);
    expect(readOwned().has(UP(2))).toBe(false);
    expect(readOwned().get(UP(3))?.by).toBe("doc new");
  });

  it("6. another run active: nothing marked or closed; a dead mark is removed", async () => {
    const dir = join(process.env["AFFINITY_AXI_HOME"]!, "active");
    mkdirSync(dir, { recursive: true });
    const live = join(dir, `${process.ppid}.json`);
    writeFileSync(live, "{}");
    const r = rig({ listings: [[run(1)]] });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("concurrent");
    expect(res.recorded).toBe(false);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(1)]);
    expect(closes()).toEqual([]);
    expect(readOwned().size).toBe(0);
    rmSync(live);
    const child = spawnSync(process.execPath, ["-e", ""]);
    const dead = join(dir, `${child.pid}.json`);
    writeFileSync(dead, "{}");
    expect(othersActive()).toBe(false);
    expect(existsSync(dead)).toBe(false);
  });

  it("7a. settle: a second listing with one more document, then a repeat, drops both", async () => {
    const r = rig({ listings: [[run(1)], [run(1), run(2)], [run(1), run(2)]] });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([UP(1), UP(2)]);
  });

  it("7b. settle: listings that never repeat end busy, recorded, nothing closed", async () => {
    const grow: Doc[][] = [];
    for (let i = 1; i <= 200; i++) {
      grow.push(Array.from({ length: i }, (_, k) => ({ uuid: `${String(k).padStart(8, "0")}-0000-4000-8000-000000000000`, path: "", dirty: true })));
    }
    const r = rig({ listings: grow }, { timing: { ...TIMING, budgetMs: 200 } });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("busy");
    expect(res.detail).toBe("documents were still appearing");
    expect(closes()).toEqual([]);
    expect(res.remaining.length).toBeGreaterThan(0);
    expect(res.recorded).toBe(true);
    for (const d of res.remaining) expect(readOwned().has(d.uuid.toUpperCase())).toBe(true);
  });

  it("8. a discard that fails: in failures and remaining, recorded", async () => {
    const r = rig({ listings: [[run(1)]], stuck: true });
    const res = await recoverDiscard(r.input);
    expect(res.failures).toHaveLength(1);
    expect(res.failures[0]).toMatch(/^00000001: could not save a throwaway copy/);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(1)]);
    expect(res.recorded).toBe(true);
    expect(res.leftovers).toHaveLength(1);
  });

  it("9. connection lost during a discard: the loop stops, the rest is recorded", async () => {
    const r = rig({ listings: [[run(1), run(2), run(3)]], dropOn: U(2) });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("busy");
    expect(res.discarded).toEqual([UP(1)]);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(2), U(3)]);
    expect(res.recorded).toBe(true);
    expect(res.failures[0]).toContain("00000002:");
    expect(named(3)).toBe(false);
    for (const n of [1, 2, 3]) expect(readOwned().has(UP(n))).toBe(true);
  });

  it("10. a late arrival in the final listing is recorded and named, never closed", async () => {
    const r = rig({ listings: [[run(1)], [run(1)], [run(2)]] });
    const res = await recoverDiscard(r.input);
    expect(res.discarded).toEqual([UP(1)]);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(2)]);
    expect(res.recorded).toBe(true);
    expect(readOwned().has(UP(2))).toBe(true);
    expect(named(2)).toBe(false);
  });

  it("11. never throws: a plain Error from connect, unparsable listing text", async () => {
    const a = rig({ listings: [[]] }, {}, () => new Error("boom"));
    expect((await recoverDiscard(a.input)).status).toBe("unreachable");
    const b = rig({ listings: [[]] });
    const garbage: AffinityClient = { ...mockClient({ listings: [[]] }, { n: 0 }), callTool: async () => ({ isError: false, content: [{ type: "text", text: "not json" }] }) };
    b.input.connect = async () => garbage;
    expect((await recoverDiscard(b.input)).status).toBe("unreachable");
  });

  it("12. also: a uuid that is in known and in also is discarded", async () => {
    const r = rig({ listings: [[run(1), run(2)]] }, { known: new Set([UP(1), UP(2)]), also: [UP(1)] });
    const res = await recoverDiscard(r.input);
    expect(res.discarded).toEqual([UP(1)]);
    expect(named(2)).toBe(false);
  });
});

describe("recoverDiscard quiet-window watch", () => {
  const listCount = (): number => sent.filter((x) => x.includes("affinity-axi:list-documents")).length;

  it("Q1. a document on the 3rd watch listing is marked, then discarded; the watch ends quietMs later", async () => {
    const seen: boolean[] = [];
    const r = rig({ listings: [[], [], [], [], [run(1)]], onClose: (id) => seen.push(readOwned().has(id.toUpperCase())) }, { quietMs: 300 });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([UP(1)]);
    expect(res.remaining).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(r.sleeps.filter((s) => s === 100)).toHaveLength(6); // 3 until it appears, 3 more of quiet
    expect(res.watchedMs).toBe(600);
  });

  it("Q2. nothing new: the watch ends after quietMs, about quietMs / waitMs listings", async () => {
    const r = rig({ listings: [[]] }, { quietMs: 300 });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([]);
    expect(res.watchedMs).toBe(300);
    expect(r.sleeps.filter((s) => s === 100)).toHaveLength(3);
    expect(listCount()).toBe(2 + 3);
  });

  it("Q3. the budget caps the watch", async () => {
    const r = rig({ listings: [[]] }, { quietMs: 5000 });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.watchedMs).toBeLessThan(5000);
    expect(res.watchedMs!).toBeLessThanOrEqual(TIMING.budgetMs);
    expect(res.watchedMs!).toBeGreaterThan(TIMING.budgetMs - 2 * TIMING.waitMs);
  });

  it("Q4. another run active during the watch: the late document is left, unrecorded", async () => {
    const dir = join(process.env["AFFINITY_AXI_HOME"]!, "active");
    const r = rig({ listings: [[], [], [run(1)]] }, { quietMs: 300 });
    const clock = r.input.sleep!;
    r.input.sleep = async (ms) => {
      if (ms === 100) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${process.ppid}.json`), "{}");
      }
      await clock(ms);
    };
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([]);
    expect(res.remaining.map((d) => d.uuid)).toEqual([U(1)]);
    expect(res.recorded).toBe(false);
    expect(readOwned().size).toBe(0);
    expect(named(1)).toBe(false);
  });

  it("Q5. a listing that fails during the watch ends it; done, earlier discards kept, stop line printed", async () => {
    const r = rig({ listings: [[run(1)], [run(1)], new Error("boom")] }, { quietMs: 300 });
    const res = await recoverDiscard(r.input);
    expect(res.status).toBe("done");
    expect(res.discarded).toEqual([UP(1)]);
    expect(res.watchStopped).toContain("boom");
    const lines = recoveryReport(res).lines;
    expect(lines[0]).toBe("recovery: reconnected to Affinity after the failed call");
    expect(lines[1]).toMatch(/^recovery: watched \d+\.\d s for late documents$/);
    expect(lines[2]).toContain("recovery: stopped watching for late documents: ");
  });

  it("Q6. quietMs absent or 0: no watch, same as before, and no watched line", async () => {
    for (const [k, over] of [{}, { quietMs: 0 }].entries()) {
      const x = 1 + 2 * k;
      const y = 2 + 2 * k;
      sent = [];
      const r = rig({ listings: [[run(x)], [run(x)], [run(y)]] }, over);
      const res = await recoverDiscard(r.input);
      expect(res.discarded).toEqual([UP(x)]);
      expect(res.remaining.map((d) => d.uuid)).toEqual([U(y)]);
      expect(res.watchedMs).toBeUndefined();
      expect(listCount()).toBe(3);
      expect(recoveryReport(res).lines.join("\n")).not.toContain("watched");
    }
  });
});

const base: RecoverResult = { status: "done", detail: "", discarded: [], remaining: [], recorded: true, failures: [], leftovers: [] };
const doc = { uuid: "AAAAAAAA-0000-4000-8000-000000000000", path: "", dirty: true, title: "T" };

describe("recoveryReport and recoveryNotes", () => {
  it("done", () => {
    const rep = recoveryReport({ ...base, discarded: [doc.uuid] });
    expect(rep.lines).toEqual(["recovery: reconnected to Affinity after the failed call", "discarded: AAAAAAAA   # created by the failed run"]);
    expect(rep.helps).toEqual([]);
    expect(recoveryNotes({ ...base, discarded: [doc.uuid] })).toEqual(["discarded after failure: AAAAAAAA"]);
    expect(recoveryReport(base).lines[1]).toBe("discarded: none");
  });
  it("busy", () => {
    const r: RecoverResult = { ...base, status: "busy", detail: "documents were still appearing", remaining: [doc] };
    const rep = recoveryReport(r);
    expect(rep.lines[0]).toBe("recovery: gave up: documents were still appearing");
    expect(rep.lines.join("\n")).toContain("leftOpen[1]{uuid,title,dirty}:");
    expect(rep.helps[0]).toBe("affinity-axi doc close AAAAAAAA --discard   # or drop the half-built document without saving");
    expect(rep.helps).toContain("affinity-axi doc close --mine --discard   # once Affinity answers: drops the unsaved documents affinity-axi recorded from this folder");
    expect(rep.helps).toContain("affinity-axi   # home view: a document of this run that was never listed is not recorded; close it in Affinity with Don't Save");
    const notes = recoveryNotes(r);
    expect(notes[0]).toBe("left open: AAAAAAAA (unsaved)");
    expect(notes[notes.length - 1]).toBe("gave up: documents were still appearing");
  });
  it("unreachable", () => {
    const r: RecoverResult = { ...base, status: "unreachable", detail: "cannot reach Affinity [ECONNREFUSED]" };
    expect(recoveryReport(r).lines[0]).toBe("recovery: cannot reach Affinity: cannot reach Affinity [ECONNREFUSED]");
    expect(recoveryNotes(r)).toEqual(["cannot reach Affinity: cannot reach Affinity [ECONNREFUSED]"]);
    expect(recoveryReport(r).helps).toHaveLength(2);
  });
  it("concurrent, failures and leftovers", () => {
    const r: RecoverResult = {
      ...base,
      status: "concurrent",
      remaining: [doc, { ...doc, uuid: "BBBBBBBB-0000-4000-8000-000000000000" }],
      recorded: false,
      failures: ["AAAAAAAA: nope"],
      leftovers: ["/d/x.af"],
    };
    const rep = recoveryReport(r);
    expect(rep.lines[0]).toBe("recovery: skipped: another affinity-axi run is active, so its documents cannot be told from this run's");
    expect(rep.lines).toContain("recovery: failed at discard: AAAAAAAA: nope");
    expect(rep.lines).toContain("leftover: /d/x.af");
    expect(rep.helps).toEqual(["affinity-axi   # home view: close this run's documents by id, or in Affinity with Don't Save", "delete /d/x.af: the throwaway copy could not be removed"]);
    const notes = recoveryNotes(r);
    expect(notes).toContain("discard failed: AAAAAAAA: nope");
    expect(notes[notes.length - 1]).toBe("skipped: another affinity-axi run is active, so its documents cannot be told from this run's");
  });
  it("recorded remaining with no unsaved document uses doc close --mine", () => {
    const r: RecoverResult = { ...base, remaining: [{ ...doc, path: "/x/a.af" }] };
    expect(recoveryReport(r).helps).toEqual(["affinity-axi doc close --mine   # close the documents this run left open"]);
  });
});

describe("active-run marks", () => {
  it("14. created and removed; own pid ignored; missing folder is false", () => {
    expect(othersActive()).toBe(false);
    const leave = enterRun();
    const f = join(process.env["AFFINITY_AXI_HOME"]!, "active", `${process.pid}.json`);
    expect((JSON.parse(readFileSync(f, "utf8")) as { pid: number }).pid).toBe(process.pid);
    expect(othersActive()).toBe(false);
    const again = enterRun();
    leave();
    expect(existsSync(f)).toBe(true);
    again();
    expect(existsSync(f)).toBe(false);
    leave();
  });
});
