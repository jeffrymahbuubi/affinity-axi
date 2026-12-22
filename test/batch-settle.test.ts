// `batch --settle <ms>`: a wait before and after each document close (fake MCP server).

import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make } from "../src/commands/batch.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { openRig, records, type Rig } from "./helpers/batch-rig.js";

let rig: Rig;
let sleeps: number[];
/** The close scripts sent when each wait began: shows on which side of a close it sits. */
let closesAt: number[];
beforeEach(async () => {
  rig = await openRig("axi-batch-settle");
  sleeps = [];
  closesAt = [];
});
afterEach(async () => {
  await rig.close();
});

const closes = (): number => rig.scripts().filter((s) => s.includes("affinity-axi:doc-close")).length;
const batch = (): ReturnType<typeof make> =>
  make(fakeConnect(), {
    sleep: async (ms) => {
      sleeps.push(ms);
      closesAt.push(closes());
    },
  });
const ABC = records("a", "b", "c");
const rowOf = (stdout: string, key: string): string => stdout.split("\n").find((l) => l.trimStart().startsWith(`${key},`)) ?? "";

/** AFFINITY_AXI_SETTLE_MS for one test (undefined: not set); the test setup sets it to 0. */
function withVariable(value: string | undefined): void {
  const saved = process.env["AFFINITY_AXI_SETTLE_MS"];
  if (value === undefined) delete process.env["AFFINITY_AXI_SETTLE_MS"];
  else process.env["AFFINITY_AXI_SETTLE_MS"] = value;
  onTestFinished(() => {
    process.env["AFFINITY_AXI_SETTLE_MS"] = saved;
  });
}

describe("batch --settle", () => {
  it("waits before and after each close, and counts the waits", async () => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "250"], ABC));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([250, 250, 250, 250, 250, 250]);
    expect(closesAt).toEqual([0, 1, 1, 2, 2, 3]);
    expect(r.stdout).toContain("\nsettle: 250 ms before and after each close (6 waits)");
    expect(rowOf(r.stdout, "a")).toContain(",ok,");
  });

  it("without the flag and the variable the wait is 500 ms", async () => {
    withVariable(undefined);
    const r = await runCommand(batch(), rig.args(rig.full(), records("a")));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([500, 500]);
    expect(r.stdout).toContain("settle: 500 ms before and after each close (2 waits)");
  });

  it("the variable sets the default and the flag wins over it", async () => {
    withVariable("120");
    await runCommand(batch(), rig.args(rig.full(), records("a")));
    expect(sleeps).toEqual([120, 120]);
    sleeps.length = 0;
    await runCommand(batch(), rig.args([...rig.full(), "--settle", "30", "--force"], records("a")));
    expect(sleeps).toEqual([30, 30]);
  });

  it.each([["--settle 0", ["--settle", "0"]], ["the variable set to 0", []]])("%s: no wait and no settle: line", async (_name, extra) => {
    const r = await runCommand(batch(), rig.args([...rig.full(), ...extra], ABC));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([]);
    expect(r.stdout).not.toContain("settle:");
  });

  it("the row ms includes the waits and --timing shows them as the settle step", async () => {
    const slow = make(fakeConnect(), { sleep: (ms) => new Promise<void>((done) => setTimeout(done, ms)) });
    const r = await runCommand(slow, rig.args([...rig.full(), "--settle", "60", "--timing"], records("a")));
    const cells = rowOf(r.stdout, "a").split(",");
    expect(Number(cells[3])).toBeGreaterThanOrEqual(110);
    expect(cells[4]).toMatch(/ settle=\d+\/2 close=\d+ /);
  });

  it("no wait for a record that was not closed, or for a skipped row", async () => {
    // b's template call throws in the script: failed row, nothing to close
    rig.failKeys.add("b");
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "100", "--continue-on-error"], ABC));
    expect(r.code).toBe(1);
    expect(sleeps).toHaveLength(4);
    expect(r.stdout).toContain("(4 waits)");
    sleeps.length = 0;
    const stopped = await runCommand(batch(), rig.args([...rig.full(), "--settle", "100", "--force"], ABC));
    expect(rowOf(stopped.stdout, "c")).toContain("skipped");
    expect(sleeps).toHaveLength(2);
  });

  it("only the wait before the close when the close answers dirty", async () => {
    rig.closeStatus = "dirty";
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "100"], records("a")));
    expect(r.code).toBe(1);
    expect(rowOf(r.stdout, "a")).toContain("not closed (dirty)");
    expect(sleeps).toEqual([100]);
    expect(r.stdout).toContain("(1 waits)");
  });

  it.each(["abc", "-1", "1.5", "60001"])("--settle %s is exit 2", async (bad) => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", bad], ABC));
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("use whole milliseconds from 0 to 60000, e.g. --settle 500");
    expect(rig.ran()).toEqual([]);
  });

  it("60000 is accepted", async () => {
    const r = await runCommand(batch(), rig.args([...rig.full(), "--settle", "60000"], records("a")));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([60000, 60000]);
  });

  it("--settle above 0 without --save-dir is exit 2", async () => {
    const r = await runCommand(batch(), rig.args(["--settle", "500"], ABC));
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("--settle needs --save-dir");
    expect(rig.ran()).toEqual([]);
  });

  it("without --save-dir the default waits for nothing", async () => {
    withVariable(undefined);
    const r = await runCommand(batch(), rig.args([], ABC));
    expect(r.code).toBe(0);
    expect(sleeps).toEqual([]);
  });
});
