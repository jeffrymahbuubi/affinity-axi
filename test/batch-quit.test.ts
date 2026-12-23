// `batch` when Affinity quits or crashes during a record (issue #23): the quit message and the resume command (fake MCP server).

import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make } from "../src/commands/batch.js";
import { shown } from "../src/affinity/paths.js";
import { TransportError } from "../src/mcp/client.js";
import { runCommand } from "./fake-mcp/client.js";
import { dropConnect, openRig, records, type DropAt, type Rig } from "./helpers/batch-rig.js";
import { fastLeftOpen } from "./helpers/left-open-fast.js";

let rig: Rig;
beforeEach(async () => {
  rig = await openRig("axi-batch-quit");
  onTestFinished(fastLeftOpen());
});
afterEach(async () => {
  await rig.close();
});

const lost = (): TransportError => new TransportError("Affinity closed the MCP stream (aborted)");
const timedOut = (): TransportError => new TransportError("tools/call timed out after 3000 ms");
const ABC = records("a", "b", "c");
const NOTE = "Affinity quit or crashed during this record (";

/** Record b's call at `at` rejects; every reconnect is refused with the given stage. */
async function quitRun(at: DropAt, extra: string[], data = ABC, reconnect: "closed" | "silent" | "works" = "closed", error: Error = lost()) {
  // nth: records a and b each make one call of every step, so b's is the 2nd
  const d = dropConnect({ at, nth: 2, error, reconnect });
  const r = await runCommand(make(d.connect), rig.args(extra, data));
  expect(r.stdout).not.toContain("--relaunch");
  return { r, d };
}

describe("batch: Affinity quit during a record", () => {
  it("prints the quit note, the skipped notes, the quit line and the resume command first in the help block", async () => {
    const flags = ["--with-helpers", "--continue-on-error", "--on-exists", "overwrite", "--width", "100", ...rig.full()];
    const { r } = await quitRun("template", flags);
    expect(r.code).toBe(1);
    const lines = r.stdout.split("\n");
    expect(lines.find((l) => l.trimStart().startsWith("b,"))).toContain(`${NOTE}call failed: Affinity closed the MCP stream (aborted))`);
    expect(lines.find((l) => l.trimStart().startsWith("c,"))).toContain("skipped");
    expect(r.stdout).toContain("not run: Affinity quit during 'b'");
    expect(r.stdout).toContain("\nquit: Affinity quit or crashed during record 'b' (2 of 3); 2 records are left, starting with 'b'");
    const dataFile = rig.work + "/d.json";
    const resume = `affinity-axi batch ${shown(rig.work + "/t.js")} --data ${shown(dataFile)} --key slug --with-helpers --save-dir ${shown(rig.af)} --out-dir ${shown(rig.out)} --export PNG --width 100 --on-exists overwrite --continue-on-error --from b`;
    const helps = r.stdout.slice(r.stdout.indexOf("help[")).split("\n");
    expect(helps[1]!.trim()).toBe(`${resume}   # after restarting Affinity: runs the 2 records from 'b' on`);
    expect(helps[2]!.trim()).toBe("affinity-axi   # home view: check that Affinity answers again before resuming");
    for (const word of ["recovery:", "leftOpen:", "stillOpen:", "continue-on-error   #", "doc save", "render "]) expect(r.stdout).not.toContain(word);
  });

  it("sends no close or save script after the drop", async () => {
    const { r } = await quitRun("template", rig.full());
    expect(r.code).toBe(1);
    expect(rig.scripts().filter((s) => s.includes("doc-save") || s.includes("doc-close")).length).toBe(1 + 1); // record a's save and close only
    expect(rig.ran()).toEqual(["a"]); // the rejected call never reached Affinity
  });

  it.each<DropAt>(["save", "export", "close"])("the same when the drop is in the %s call", async (at) => {
    const { r } = await quitRun(at, [...rig.full(), "--continue-on-error"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(NOTE);
    expect(r.stdout).toContain("not run: Affinity quit during 'b'");
    expect(r.stdout).toContain("quit: Affinity quit or crashed during record 'b' (2 of 3)");
    expect(r.stdout).not.toContain("recovery:");
    expect(rig.ran()).toEqual(["a", "b"]);
  });

  it("a timeout followed by a refused reconnect is also a quit", async () => {
    const { r } = await quitRun("template", rig.full(), ABC, "closed", timedOut());
    expect(r.stdout).toContain(`${NOTE}call failed: tools/call timed out after 3000 ms)`);
    expect(r.stdout).toContain("quit: Affinity quit or crashed during record 'b' (2 of 3); 2 records are left");
    expect(r.stdout).toContain("--from b   # after restarting Affinity");
  });

  it("a quit at the last record says 1 records are left", async () => {
    const { r } = await quitRun("template", rig.full(), records("a", "b"));
    expect(r.stdout).toContain("quit: Affinity quit or crashed during record 'b' (2 of 2); 1 records are left, starting with 'b'");
  });

  it("a drop with a reconnect that works prints today's texts and no resume line", async () => {
    const { r } = await quitRun("template", [...rig.full(), "--continue-on-error"], ABC, "works");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("call failed: Affinity closed the MCP stream (aborted)");
    expect(r.stdout).toContain("not run: stopped after a fatal error at 'b'");
    for (const word of ["quit:", "--from", "Affinity quit"]) expect(r.stdout).not.toContain(word);
  });

  it("a drop whose reconnect gets no answer (stage silent) prints the recovery line and no resume line", async () => {
    const { r } = await quitRun("template", [...rig.full(), "--continue-on-error"], ABC, "silent");
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/\nrecovery: cannot reach Affinity: /);
    for (const word of ["quit:", "--from", "Affinity quit"]) expect(r.stdout).not.toContain(word);
  });
});
