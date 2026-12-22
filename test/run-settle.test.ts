// `run --close --settle`: the wait before and after the close, its default and its usage errors (#25).

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/run.js";
import { openRig, uuidFor, type Rig } from "./helpers/batch-rig.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import type { ConnectFn } from "../src/mcp/types.js";

const DOC = { uuid: uuidFor(1), title: "Untitled", dirty: true, units: "px", path: "" };

let rig: Rig;
let events: string[];
let connects: number;
/** The close call answers "dirty". */
let dirty: boolean;

beforeEach(async () => {
  rig = await openRig("axi-runclose");
  events = [];
  connects = 0;
  dirty = false;
  let listings = 0;
  rig.server.onScript("affinity-axi:list-documents", () => JSON.stringify({ current: null, documents: ++listings === 1 ? [] : [DOC] }));
  rig.server.onScript("RUN_MARK", JSON.stringify({ uuid: DOC.uuid }));
});
afterEach(async () => {
  process.env["AFFINITY_AXI_SETTLE_MS"] = "0";
  await rig.close();
});

const connect: ConnectFn = async (o) => {
  connects++;
  const c = await fakeConnect()(o);
  const orig = c.callTool.bind(c);
  c.callTool = (n, a, opts) => {
    const s = String(a["script"] ?? "");
    if (s.includes("affinity-axi:export")) events.push("export");
    if (s.includes("affinity-axi:doc-close")) {
      events.push("close");
      if (dirty) return Promise.resolve({ isError: false, content: [{ type: "text", text: JSON.stringify({ status: "dirty" }) }] });
    }
    return orig(n, a, opts);
  };
  return c;
};

const exec = (args: string[], body = "/* RUN_MARK */\n") =>
  runCommand(make(connect, { sleep: async (ms) => void events.push(`sleep ${ms}`) }), [rig.write("s.js", body), ...args]);
const full = (): string[] => ["--save", join(rig.desktop, "a.af"), "--export", "PNG", "--out", join(rig.desktop, "a.png"), "--close"];

describe("run --settle", () => {
  it("waits right before and right after the close", async () => {
    const r = await exec([...full(), "--settle", "250"]);
    expect(r.code).toBe(0);
    expect(events).toEqual(["export", "sleep 250", "close", "sleep 250"]);
    expect(r.stdout).not.toContain("settle");
  });

  it("waits 500 ms by default", async () => {
    delete process.env["AFFINITY_AXI_SETTLE_MS"];
    await exec(full());
    expect(events).toEqual(["export", "sleep 500", "close", "sleep 500"]);
  });

  it("--settle 0 and a variable of 0 make no sleep", async () => {
    delete process.env["AFFINITY_AXI_SETTLE_MS"];
    await exec([...full(), "--settle", "0"]);
    expect(events).toEqual(["export", "close"]);
  });

  it("the test default makes no sleep", async () => {
    await exec(full());
    expect(events).toEqual(["export", "close"]);
  });

  it("does not wait without --close", async () => {
    delete process.env["AFFINITY_AXI_SETTLE_MS"];
    await exec(["--save", join(rig.desktop, "a.af")]);
    expect(events).toEqual([]);
  });

  it("does not wait after a failed script", async () => {
    rig.server.onScript("FAILING", "TypeError: boom\n    at s.js:1\n");
    const r = await exec([...full(), "--settle", "250"], "/* FAILING */\n");
    expect(r.code).toBe(1);
    expect(events).toEqual([]);
  });

  it("waits only before a close that answers dirty", async () => {
    dirty = true;
    const r = await exec(["--close", "--settle", "250"]);
    expect(r.code).toBe(1);
    expect(events).toEqual(["sleep 250", "close"]);
  });

  it.each([
    [["--settle", "250"], "--settle needs --close"],
    [["--close", "--settle", "abc"], "invalid --settle 'abc'"],
    [["--close", "--settle=-1"], "invalid --settle '-1'"],
    [["--close", "--settle", "60001"], "invalid --settle '60001'"],
  ])("%j is exit 2 with no connection", async (flags, text) => {
    const r = await exec(flags);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain(text);
    expect(connects).toBe(0);
  });
});
