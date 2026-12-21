// `batch --from <key>`: start at a record; earlier records are skipped (fake MCP server).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/batch.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { openRig, records, type Rig } from "./helpers/batch-rig.js";

let rig: Rig;
let connects: number;
beforeEach(async () => {
  rig = await openRig("axi-batch-from");
  connects = 0;
});
afterEach(async () => {
  await rig.close();
});

const batch = (): ReturnType<typeof make> => make(async (o) => (connects++, fakeConnect()(o)));
const ABCD = records("a", "b", "c", "d");
const rowOf = (stdout: string, key: string): string => stdout.split("\n").find((l) => l.trimStart().startsWith(`${key},`)) ?? "";

describe("batch --from", () => {
  it("starts at the key; earlier rows are skipped with 'before --from' and send no script", async () => {
    const r = await runCommand(batch(), rig.args(["--from", "c"], ABCD));
    expect(r.code).toBe(0);
    expect(rowOf(r.stdout, "a")).toBe("  a,skipped,,0,before --from");
    expect(rowOf(r.stdout, "b")).toBe("  b,skipped,,0,before --from");
    expect(rowOf(r.stdout, "c")).toContain(",ok,");
    expect(rowOf(r.stdout, "d")).toContain(",ok,");
    expect(rig.ran()).toEqual(["c", "d"]);
    expect(r.stdout).toContain("summary: ok=2 failed=0 skipped=2");
    expect(r.stdout).toContain("\nfrom: c (record 3 of 4; 2 earlier records skipped)");
  });

  it("the template receives the record's original index", async () => {
    await runCommand(batch(), rig.args(["--from", "c"], ABCD));
    const indexes = rig.scripts().filter((s) => s.includes("TEMPLATE_MARK")).map((s) => (JSON.parse(/^const ARGS = (.*?); /.exec(s)![1]!) as { index: number }).index);
    expect(indexes).toEqual([2, 3]);
  });

  it("a value that needs sanitizing resolves to its key", async () => {
    const r = await runCommand(batch(), rig.args(["--from", "Spring Sale"], JSON.stringify([{ slug: "x" }, { slug: "Spring Sale" }])));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("\nfrom: Spring-Sale (record 2 of 2; 1 earlier records skipped)");
    expect(r.stdout).toContain("renamed[1]");
    expect(rig.ran()).toEqual(["Spring-Sale"]);
    const again = await runCommand(batch(), rig.args(["--from", "Spring-Sale"], JSON.stringify([{ slug: "x" }, { slug: "Spring Sale" }])));
    expect(again.stdout).toContain("from: Spring-Sale (record 2 of 2");
  });

  it("an unknown key is exit 2 with no connection", async () => {
    const r = await runCommand(batch(), rig.args(["--from", "nope"], ABCD));
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("--from 'nope' matches no record key");
    expect(r.stdout + r.stderr).toContain("4 records, keys from 'a' to 'd': use a key as printed in the batch rows");
    expect(connects).toBe(0);
  });

  it("a key that --limit cut off names the limit", async () => {
    const r = await runCommand(batch(), rig.args(["--from", "d", "--limit", "2"], ABCD));
    expect(r.code).toBe(2);
    expect(r.stdout + r.stderr).toContain("2 records (after --limit 2), keys from 'a' to 'b'");
    expect(connects).toBe(0);
  });

  it("without --key the record index string works", async () => {
    const r = await runCommand(batch(), [rig.write("t.js", "/* TEMPLATE_MARK */\n"), "--data", rig.write("d.json", ABCD), "--from", "2"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("from: 2 (record 3 of 4; 2 earlier records skipped)");
  });

  it("works with --on-exists skip: both skip notes appear", async () => {
    const first = await runCommand(batch(), rig.args([...rig.full(), "--limit", "3"], ABCD));
    expect(first.code).toBe(0);
    const r = await runCommand(batch(), rig.args([...rig.full(), "--on-exists", "skip", "--from", "b"], ABCD));
    expect(r.code).toBe(0);
    expect(rowOf(r.stdout, "a")).toContain("before --from");
    expect(rowOf(r.stdout, "b")).toContain("exists: kept (--on-exists skip)");
    expect(rowOf(r.stdout, "d")).toContain(",ok,");
  });

  it("--from at the first key changes no row and prints no from: line", async () => {
    const r = await runCommand(batch(), rig.args(["--from", "a"], ABCD));
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("before --from");
    expect(r.stdout).not.toContain("from:");
    expect(rig.ran()).toEqual(["a", "b", "c", "d"]);
  });
});
