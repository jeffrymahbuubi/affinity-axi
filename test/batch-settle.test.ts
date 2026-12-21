// `batch --settle <ms>`: a wait after each document close, before the next record that runs (fake MCP server).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/batch.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { openRig, records, type Rig } from "./helpers/batch-rig.js";

let rig: Rig;
let sleeps: number[];
beforeEach(async () => {
  rig = await openRig("axi-batch-settle");
  sleeps = [];
});
afterEach(async () => {
  await rig.close();
});

const batch = (): ReturnType<typeof make> => make(fakeConnect(), { sleep: async (ms) => void sleeps.push(ms) });
const ABC = records("a", "b", "c");
const rowOf = (stdout: string, key: string): string => stdout.split("\n").find((l) => l.trimStart().startsWith(`${key},`)) ?? "";

describe("batch --settle", () => {
  it("by default sends no sleep and prints no settle: line", async () => {
    const r = await runCommand(batch(), rig.args(rig.full(), ABC));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([]);
    expect(r.stdout).not.toContain("settle:");
  });

  it("--settle 0 equals the default", async () => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "0"], ABC));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([]);
    expect(r.stdout).not.toContain("settle:");
  });

  it("--settle 250 with three closed records waits twice, and the row ms excludes the wait", async () => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "250"], ABC));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([250, 250]);
    expect(r.stdout).toContain("\nsettle: 250 ms after each close (2 waits)");
    expect(rowOf(r.stdout, "a")).toContain(",ok,");
  });

  it("no wait after the last record", async () => {
    await runCommand(batch(), rig.args([...rig.full(), "--settle", "100"], records("a")));
    expect(sleeps).toEqual([]);
  });

  it("no wait after a record that was not closed, or before a skipped row", async () => {
    // b's template call throws in the script: failed row, not closed; --continue-on-error runs c
    rig.failKeys.add("b");
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "100", "--continue-on-error"], ABC));
    expect(r.code).toBe(1);
    expect(sleeps).toEqual([100]); // after a (closed), before b; none after b (failed) before c
    expect(r.stdout).toContain("(1 waits)");
    // without --continue-on-error c is a skipped row: no wait before it
    sleeps.length = 0;
    const stopped = await runCommand(batch(), rig.args([...rig.full(), "--settle", "100"], ABC));
    expect(stopped.code).toBe(1);
    expect(rowOf(stopped.stdout, "c")).toContain("skipped");
    expect(sleeps).toEqual([100]);
  });

  it.each(["abc", "-1", "1.5", "60001"])("--settle %s is exit 2", async (bad) => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", bad], ABC));
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("use whole milliseconds from 0 to 60000, e.g. --settle 500");
    expect(rig.ran()).toEqual([]);
  });

  it("60000 is accepted", async () => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "60000"], records("a", "b")));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([60000]);
  });

  it("--settle above 0 without --save-dir is exit 2", async () => {
    const r = await runCommand(batch(), rig.args(["--settle", "500"], ABC));
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("--settle needs --save-dir");
    expect(rig.ran()).toEqual([]);
  });
});
