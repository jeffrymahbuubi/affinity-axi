// `run` when Affinity quits or crashes: what was already saved and exported is listed, and a lost connection that
// is not a quit keeps the output it always had (#25).

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make } from "../src/commands/run.js";
import { relaunchHelp } from "../src/commands/close-guard.js";
import { leftOpenReport } from "../src/commands/left-open.js";
import { shown } from "../src/affinity/paths.js";
import { readOwned } from "../src/affinity/owned.js";
import { TransportError } from "../src/mcp/client.js";
import { ConnectError, type ConnectFn, type ConnectStage } from "../src/mcp/types.js";
import { renderError } from "../src/output/errors.js";
import { helpBlock } from "../src/output/suggest.js";
import { openRig, uuidFor, type Rig } from "./helpers/batch-rig.js";
import { fastLeftOpen } from "./helpers/left-open-fast.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";

const DOC = { uuid: uuidFor(1), title: "Untitled", dirty: true, units: "px", path: "" };
const LOST = "Affinity closed the MCP stream (aborted)";
const HOME = "affinity-axi   # home view, after restarting Affinity: check that it answers again";
/** The last help line of a run without --relaunch; none on a platform without it. */
const TIP = [relaunchHelp("run", false)].filter((t): t is string => t !== undefined);

let rig: Rig;
beforeEach(async () => {
  onTestFinished(fastLeftOpen());
  rig = await openRig("axi-runquit");
  let listings = 0;
  rig.server.onScript("affinity-axi:list-documents", () => JSON.stringify({ current: null, documents: ++listings === 1 ? [] : [DOC] }));
  rig.server.onScript("RUN_MARK", JSON.stringify({ uuid: DOC.uuid }));
});
afterEach(() => rig.close());

/** Rejects the call holding `mark`; later connects are refused with `stage`, or work when it is "works". */
function dropping(mark: string, stage: ConnectStage | "works" = "closed"): ConnectFn {
  let down = false;
  return async (o) => {
    if (down && stage !== "works") {
      const e = new ConnectError("cannot reach Affinity", "start Affinity");
      e.stage = stage;
      throw e;
    }
    const c = await fakeConnect()(o);
    const orig = c.callTool.bind(c);
    c.callTool = (n, a, opts) => {
      if (down || !String(a["script"] ?? "").includes(mark)) return orig(n, a, opts);
      down = true;
      return Promise.reject(new TransportError(LOST));
    };
    return c;
  };
}

const af = (): string => join(rig.desktop, "a.af");
const pic = (): string => join(rig.desktop, "a.png");
const full = (): string[] => ["--save", af(), "--export", "PNG", "--out", pic(), "--close"];
const exec = (connect: ConnectFn, args: string[]) => runCommand(make(connect), [rig.write("s.js", "/* RUN_MARK */\n"), ...args]);
const sent = (mark: string): number => rig.scripts().filter((s) => s.includes(mark)).length;
const lines = (out: string): string[] => out.trimEnd().split("\n");

describe("run when Affinity quits", () => {
  it("in the close: both paths are listed and nothing is left to do", async () => {
    const r = await exec(dropping("affinity-axi:doc-close"), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("script:");
    expect(r.stdout).toContain("status: ok");
    expect(r.stdout).toContain(`saved: ${shown(af())}`);
    expect(r.stdout).toContain(`exported: ${shown(pic())}`);
    expect(r.stdout).toContain(
      [
        `quit: Affinity quit or crashed while closing the document (${LOST})`,
        `done: saved ${shown(af())}; exported ${shown(pic())}`,
        "closed: false (the document is gone with Affinity; nothing to redo)",
        helpBlock([HOME, `affinity-axi doc open ${shown(af())}`, ...TIP]),
      ].join("\n"),
    );
    expect(r.stdout).not.toContain("recovery:");
    expect(r.stdout).not.toContain("error:");
    expect(r.stdout).not.toContain("closed: true");
    expect(readOwned().size).toBe(0);
  });

  it("in the export after a save: says what was not done and how to finish from the file", async () => {
    const r = await exec(dropping("affinity-axi:export"), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/quit: Affinity quit or crashed during the export step \(.*closed the MCP stream \(aborted\)/);
    expect(r.stdout).toContain(`done: saved ${shown(af())}\n`);
    expect(r.stdout).toContain("todo: the export was not done; the script and the save are not run again");
    expect(r.stdout).toContain(`affinity-axi doc open ${shown(af())}`);
    expect(r.stdout).toContain(`affinity-axi export <doc> "PNG" ${shown(pic())}   # with the uuid doc open prints; then doc close <doc>`);
    expect(r.stdout).toContain(
      helpBlock([
        HOME,
        `affinity-axi doc open ${shown(af())}`,
        `affinity-axi export <doc> "PNG" ${shown(pic())}   # with the uuid doc open prints; then doc close <doc>`,
        ...TIP,
      ]),
    );
    expect(sent("affinity-axi:doc-close")).toBe(0);
  });

  it("in the save: nothing was saved or exported", async () => {
    const r = await exec(dropping("affinity-axi:doc-save"), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`quit: Affinity quit or crashed during the save step (${LOST})`);
    expect(r.stdout).toContain("done: nothing was saved or exported\ntodo: run this command again after restarting Affinity");
    expect(r.stdout).toContain(helpBlock([HOME, ...TIP]));
    expect(r.stdout).not.toContain("doc open");
  });

  it("in the script call: only the script line, then the quit", async () => {
    const r = await exec(dropping("RUN_MARK"), full());
    expect(r.code).toBe(1);
    expect(lines(r.stdout)[0]).toMatch(/^script: /);
    expect(lines(r.stdout)[1]).toBe(`quit: Affinity quit or crashed during the script step (${LOST})`);
    expect(r.stdout).toContain("done: nothing was saved or exported");
    expect(r.stdout).not.toContain("status:");
    expect(r.stdout).not.toContain("error:");
  });

  it("in the script call of a generative script: no advice to run it again", async () => {
    const p = rig.write("g.js", "/* RUN_MARK */\nconst x = Document.prototype.generateImage;\n");
    const r = await runCommand(make(dropping("RUN_MARK")), [p, "--allow-generative"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("todo: not run again automatically (the script calls generative AI); check the provenance log first");
    expect(r.stdout).toContain(helpBlock([HOME, ...TIP]));
  });
});

describe("run when the connection is lost but Affinity did not quit", () => {
  const today = (status: "listed" | "unreachable", detail: string): string => {
    const rep = leftOpenReport({ status, detail, remaining: status === "listed" ? [DOC] : [], ...(status === "listed" ? {} : { stage: "silent" as const }) });
    return `${rep.lines.join("\n")}\n${helpBlock(rep.helps)}\n${renderError(new TransportError(LOST))}\n`;
  };

  it.each(["RUN_MARK", "affinity-axi:doc-close"])("a reconnect that works keeps the recovery block and the error (%s)", async (mark) => {
    const r = await exec(dropping(mark, "works"), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(today("listed", ""));
    expect(r.stdout).not.toContain("--relaunch   #");
  });

  it("a reconnect that stays silent is not a quit", async () => {
    const r = await exec(dropping("affinity-axi:doc-close", "silent"), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toBe(today("unreachable", "cannot reach Affinity"));
  });
});
