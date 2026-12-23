// `run --relaunch`: one restart, what it continues and what it never repeats (#25). No process is started.

import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make } from "../src/commands/run.js";
import { shown } from "../src/affinity/paths.js";
import { TransportError } from "../src/mcp/client.js";
import { ConnectError, type ConnectFn } from "../src/mcp/types.js";
import { openRig, uuidFor, type Rig } from "./helpers/batch-rig.js";
import { fastLeftOpen } from "./helpers/left-open-fast.js";
import { failingRelaunch, fakeRelaunch } from "./helpers/relaunch-fake.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";

const DOC = { uuid: uuidFor(1), title: "Untitled", dirty: true, units: "px", path: "" };
const LOST = "Affinity closed the MCP stream (aborted)";

let rig: Rig;
let down = false;
beforeEach(async () => {
  down = false;
  onTestFinished(fastLeftOpen());
  rig = await openRig("axi-runrelaunch");
  // Before each script call the listing is empty, after it the new document is there.
  let ran = false;
  rig.server.onScript("affinity-axi:list-documents", () => {
    const documents = ran ? [DOC] : [];
    ran = false;
    return JSON.stringify({ current: null, documents });
  });
  rig.server.onScript("RUN_MARK", () => {
    ran = true;
    return JSON.stringify({ uuid: DOC.uuid });
  });
});
afterEach(() => rig.close());

/** Rejects the first `drops` calls holding `mark`; every connect is refused until the fake launcher sets `down` to false. */
function dropping(mark: string, drops = 1): { connect: ConnectFn; calls: () => number } {
  let left = drops;
  let calls = 0;
  const connect: ConnectFn = async (o) => {
    if (down) throw new ConnectError("cannot reach Affinity", "start Affinity");
    const c = await fakeConnect()(o);
    const orig = c.callTool.bind(c);
    c.callTool = (n, a, opts) => {
      if (!String(a["script"] ?? "").includes(mark)) return orig(n, a, opts);
      calls++;
      if (left === 0) return orig(n, a, opts);
      left--;
      down = true;
      return Promise.reject(new TransportError(LOST));
    };
    return c;
  };
  return { connect, calls: () => calls };
}

const restart = () => fakeRelaunch(() => void (down = false));
const af = (): string => join(rig.desktop, "a.af");
const full = (): string[] => ["--save", af(), "--export", "PNG", "--out", join(rig.desktop, "a.png"), "--close"];
const sent = (mark: string): number => rig.scripts().filter((s) => s.includes(mark)).length;
/** Runs with --relaunch; no output of such a run may name the flag as help. */
const exec = async (connect: ConnectFn, relaunch: ReturnType<typeof fakeRelaunch>, args: string[], body = "/* RUN_MARK */\n") => {
  const r = await runCommand(make(connect, { relaunch }), [rig.write("s.js", body), ...args, "--relaunch"]);
  expect(r.stdout).not.toContain("--relaunch   #");
  return r;
};

describe.skipIf(process.platform !== "win32" && process.platform !== "darwin")("run --relaunch", () => {
  it("a quit in the close is healed: exit 0, nothing is run again", async () => {
    const d = dropping("affinity-axi:doc-close");
    const launcher = restart();
    const r = await exec(d.connect, launcher, full());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("quit: Affinity quit or crashed while closing the document");
    expect(r.stdout).toContain("relaunch: Affinity restarted (fake); its MCP server answered after 0 s");
    expect(r.stdout).toContain("closed: true (gone with Affinity)");
    expect(r.stdout).toContain(`affinity-axi doc open ${shown(af())}`);
    expect(r.stdout).not.toContain("# home view");
    expect(launcher.launches()).toBe(1);
    expect([sent("RUN_MARK"), sent("affinity-axi:doc-save"), d.calls()]).toEqual([1, 1, 1]);
  });

  it("a quit in the script call runs the command once more", async () => {
    const d = dropping("RUN_MARK");
    const launcher = restart();
    const r = await exec(d.connect, launcher, full());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("rerun: attempt 2 of 2");
    expect(r.stdout).toContain("closed: true\n");
    expect(r.stdout).not.toContain("done:");
    expect(d.calls()).toBe(2);
    expect(launcher.launches()).toBe(1);
  });

  it("a quit in the save, before any file exists, runs the command once more", async () => {
    const d = dropping("affinity-axi:doc-save");
    const r = await exec(d.connect, restart(), full());
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("rerun: attempt 2 of 2");
    expect([sent("RUN_MARK"), d.calls()]).toEqual([2, 2]);
  });

  it("a second quit is not healed again", async () => {
    const d = dropping("RUN_MARK", 2);
    const launcher = restart();
    const r = await exec(d.connect, launcher, full());
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("relaunch: not repeated (1 per command)");
    expect(r.stdout).toContain("todo: run this command again after restarting Affinity");
    expect(launcher.launches()).toBe(1);
    expect(d.calls()).toBe(2);
  });

  it("a quit after a save runs no script and no save again", async () => {
    const d = dropping("affinity-axi:export");
    const r = await exec(d.connect, restart(), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("relaunch: Affinity restarted");
    expect(r.stdout).toContain("todo: the export was not done");
    expect(r.stdout).not.toContain("rerun:");
    expect([sent("RUN_MARK"), sent("affinity-axi:doc-save"), d.calls()]).toEqual([1, 1, 1]);
  });

  it("a generative script is never run again", async () => {
    const d = dropping("RUN_MARK");
    const r = await exec(d.connect, restart(), ["--allow-generative"], "/* RUN_MARK */\nconst x = Document.prototype.generateImage;\n");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("relaunch: Affinity restarted");
    expect(r.stdout).toContain("todo: not run again automatically");
    expect(d.calls()).toBe(1);
  });

  it("a failed restart is reported and exits 1", async () => {
    const d = dropping("affinity-axi:doc-close");
    const r = await exec(d.connect, failingRelaunch("no such app"), full());
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("relaunch: failed: no such app");
    expect(r.stdout).toContain("closed: false (the document is gone with Affinity; nothing to redo)");
  });

  it("lint errors stay a failure when the close quit is healed", async () => {
    const box = [0, 0, 1080, 1080];
    rig.server.onScript("affinity-axi:inspect", JSON.stringify({
      at: "2026-12-17T00:00:00.000Z",
      doc: { uuid: DOC.uuid, title: "Untitled", path: "", units: "Pixel", width: 1080, height: 1080, dpi: 72 },
      artboards: [{ name: "a", path: "0/0", box }],
      nodes: [
        { path: "0/0", type: "Artboard", name: "a", box, visible: true, fill: "#FFFFFF" },
        { path: "0/0/0", type: "ArtText", name: "", box: [100, 100, 400, 200], visible: true, artboard: "a", text: "Hello", font: "Helvetica 40", fill: "#FFFFFF" },
      ],
      counts: { nodes: 2, named: 0, text: 1, images: 0 },
    }));
    const r = await exec(dropping("affinity-axi:doc-close").connect, restart(), ["--save", af(), "--lint", "--close"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("finish: failed at lint: 1 lint error");
    expect(r.stdout).toContain("closed: true (gone with Affinity)");
  });

  it("starts nothing when Affinity did not quit", async () => {
    const launcher = restart();
    const r = await exec(dropping("NO_SUCH_MARK").connect, launcher, full());
    expect(r.code).toBe(0);
    expect(launcher.launches()).toBe(0);
  });
});

describe("run --relaunch on another platform", () => {
  it("is a usage error with no connection", async () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: "linux" });
    onTestFinished(() => void Object.defineProperty(process, "platform", real));
    let connects = 0;
    const r = await exec(async () => {
      connects++;
      throw new ConnectError("unused", "unused");
    }, restart(), []);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("--relaunch works on macOS and Windows only");
    expect(connects).toBe(0);
  });
});
