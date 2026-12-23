// doc close when Affinity quits during a close call: the report, the untouched ledger and --relaunch.
// The fake MCP server answers; a wrapped connect loses a chosen close call and refuses later connections.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/doc.js";
import { HOME_AFTER_QUIT, relaunchHelp, type RelaunchCommand } from "../src/commands/close-guard.js";
import { helpBlock } from "../src/output/suggest.js";
import { markOwned, ownedPath, readOwned } from "../src/affinity/owned.js";
import { TransportError } from "../src/mcp/client.js";
import { ConnectError, type ConnectFn, type DocInfo } from "../src/mcp/types.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import { failingRelaunch, fakeRelaunch, type FakeRelaunch } from "./helpers/relaunch-fake.js";

const U = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
const id8 = (n: number): string => U(n).slice(0, 8);
const doc = (n: number, dirty = false): DocInfo => ({ uuid: U(n), title: `<Untitled ${n}>`, dirty, units: "Pixel", path: "" });
const LOST = "Affinity closed the MCP stream (aborted)";
/** The help block that ends an unhealed quit report without --relaunch. */
const helpEnd = (command: RelaunchCommand): string => {
  const tip = relaunchHelp(command, false);
  return `${helpBlock([HOME_AFTER_QUIT, ...(tip !== undefined ? [tip] : [])])}\n`;
};
const NAMES_FLAG = "--relaunch   #";

let server: FakeServer;
let root: string;
/** What the listing answers; a test changes it when Affinity "restarts". */
let docs: DocInfo[];
const saved = { ...process.env };

beforeEach(async () => {
  server = await startFakeServer();
  root = mkdtempSync(join(tmpdir(), "axi-quit-"));
  process.env["AFFINITY_MCP_URL"] = server.url;
  process.env["AFFINITY_AXI_HOME"] = join(root, "state");
  server.onScript("affinity-axi:list-documents", () => JSON.stringify({ current: docs[0]?.uuid ?? null, documents: docs }));
  server.onScript("affinity-axi:doc-close", (s) => JSON.stringify({ status: "closed", uuid: /targetUuid = "([^"]+)"/.exec(s)![1] }));
});

afterEach(async () => {
  for (const k of ["AFFINITY_MCP_URL", "AFFINITY_AXI_HOME"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

interface Rig {
  connect: ConnectFn;
  /** The document of every close call, lost ones included. */
  closes: string[];
  revive: () => void;
}

/** Loses the close calls numbered in `at` (from 1). "closed": refuses connections from then until revive(). */
function rig(at: number[], after: "closed" | "silent" | "works", message = LOST): Rig {
  let dead = false;
  const out: Rig = {
    closes: [],
    revive: () => {
      dead = false;
    },
    connect: async (opts) => {
      if (dead && after !== "works") {
        const e = new ConnectError(`cannot reach Affinity (${after})`, "start Affinity");
        e.stage = after;
        throw e;
      }
      const c = await fakeConnect()(opts);
      const orig = c.callTool.bind(c);
      c.callTool = (name, a, cOpts) => {
        const script = String(a["script"] ?? "");
        if (!script.startsWith("/* affinity-axi:doc-close */")) return orig(name, a, cOpts);
        out.closes.push(/targetUuid = "([^"]+)"/.exec(script)![1]!.slice(0, 8));
        if (!at.includes(out.closes.length)) return orig(name, a, cOpts);
        dead = true;
        return Promise.reject(new TransportError(message));
      };
      return c;
    },
  };
  return out;
}

const close = (r: Rig, args: string[], relaunch?: FakeRelaunch) =>
  runCommand(make(r.connect, { sleep: async () => {}, ...(relaunch ? { relaunch } : {}) })["doc close"], args);
const ledger = (): string => readFileSync(ownedPath(), "utf8");
/** a, b, c are this folder's; 4 is another folder's and 5 is nobody's. */
function setup(extra: DocInfo[] = []): void {
  docs = [doc(1), doc(2), doc(3), ...extra, doc(4), doc(5)];
  markOwned([U(1), U(2), U(3), ...extra.map((d) => d.uuid)], "run");
  markOwned([U(4)], "run", { cwd: root });
}

describe("doc close --mine when Affinity quits", () => {
  it("reports the rest as gone, sends no further close and leaves the ledger", async () => {
    setup([doc(6, true)]);
    const before = ledger();
    const r = rig([2], "closed");
    const res = await close(r, ["--mine"]);
    expect(res.code).toBe(1);
    expect(r.closes).toEqual([id8(1), id8(2)]);
    expect(res.stdout).toContain(`${id8(1)},closed`);
    expect(res.stdout).toContain(`${id8(2)},gone with Affinity`);
    expect(res.stdout).toContain(`${id8(3)},gone with Affinity`);
    expect(res.stdout).toContain(`${id8(6)},unsaved when Affinity quit; Affinity may offer to recover it at its next start`);
    expect(res.stdout).toContain(`quit: Affinity quit or crashed while closing document ${id8(2)} (${LOST})`);
    expect(res.stdout).toContain("others: 1");
    expect(res.stdout).toContain("after restarting Affinity");
    expect(res.stdout.endsWith(helpEnd("doc close --mine"))).toBe(true);
    expect(ledger()).toBe(before);
  });

  it("a timeout followed by a closed port is a quit too", async () => {
    setup();
    const res = await close(rig([1], "closed", "tools/call timed out after 30000 ms"), ["--mine"]);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(`quit: Affinity quit or crashed while closing document ${id8(1)}`);
  });

  it("keeps the kept rows when Affinity still answers or is only silent, and tries no more closes", async () => {
    for (const after of ["works", "silent"] as const) {
      setup([doc(6, true)]);
      const r = rig([2], after);
      const res = await close(r, ["--mine"]);
      expect(res.code).toBe(1);
      expect(r.closes).toEqual([id8(1), id8(2)]);
      expect(res.stdout).toContain("kept[3]{doc,why}:");
      expect(res.stdout).toContain(`${id8(2)},${LOST}`);
      expect(res.stdout).toContain(`${id8(3)},${LOST}`);
      expect(res.stdout).toContain(`${id8(6)},"unsaved; doc save`);
      expect(res.stdout).not.toContain("quit:");
    }
  });

  it("--relaunch: one launch, exit 0, the ledger pruned from the new listing", async () => {
    setup();
    const r = rig([2], "closed");
    const relaunch = fakeRelaunch(() => {
      r.revive();
      docs = [];
    });
    const res = await close(r, ["--mine", "--relaunch"], relaunch);
    expect(res.code).toBe(0);
    expect(relaunch.launches()).toBe(1);
    expect(r.closes).toEqual([id8(1), id8(2)]);
    expect(res.stdout).toContain("relaunch: Affinity restarted (fake)");
    expect(res.stdout).toContain(`${id8(3)},gone with Affinity`);
    expect(readOwned().size).toBe(0);
  });

  it("--relaunch closes a target that is still listed and clean once more, and nothing else", async () => {
    setup();
    const r = rig([2], "closed");
    // b is gone, c is still open; a foreign document and one of another folder are listed as before.
    const relaunch = fakeRelaunch(() => {
      r.revive();
      docs = [doc(3), doc(4), doc(5)];
    });
    const res = await close(r, ["--mine", "--relaunch"], relaunch);
    expect(res.code).toBe(0);
    expect(r.closes).toEqual([id8(1), id8(2), id8(3)]);
    expect(res.stdout).toContain(`${id8(2)},gone with Affinity`);
    expect(res.stdout).toContain(`${id8(3)},closed`);
    expect(res.stdout).not.toContain(`${id8(3)},gone`);
    expect([...readOwned().keys()]).toEqual([U(4)]);
  });

  it("--relaunch keeps a target that came back with unsaved changes", async () => {
    setup();
    const r = rig([1], "closed");
    const relaunch = fakeRelaunch(() => {
      r.revive();
      docs = [doc(2, true)];
    });
    const res = await close(r, ["--mine", "--relaunch"], relaunch);
    expect(res.code).toBe(0);
    expect(r.closes).toEqual([id8(1)]);
    expect(res.stdout).toContain(`${id8(2)},"unsaved; doc save`);
    expect([...readOwned().keys()]).toEqual([U(2)]);
  });

  it("--relaunch restarts once: a second quit is reported and exits 1", async () => {
    setup();
    const before = ledger();
    const r = rig([1, 2], "closed");
    const relaunch = fakeRelaunch(r.revive);
    const res = await close(r, ["--mine", "--relaunch"], relaunch);
    expect(res.code).toBe(1);
    expect(relaunch.launches()).toBe(1);
    expect(res.stdout).toContain("relaunch: not repeated (1 per command)");
    expect(res.stdout).not.toContain(NAMES_FLAG);
    expect(ledger()).toBe(before);
  });

  it("a failed relaunch prints the quit report and exits 1", async () => {
    setup();
    const before = ledger();
    const res = await close(rig([1], "closed"), ["--mine", "--relaunch"], failingRelaunch("no app"));
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("relaunch: failed: no app");
    expect(res.stdout).not.toContain(NAMES_FLAG);
    expect(res.stdout).toContain(`${id8(1)},gone with Affinity`);
    expect(ledger()).toBe(before);
  });
});

describe("doc close <doc> when Affinity quits", () => {
  beforeEach(() => {
    docs = [doc(1)];
    markOwned([U(1)], "run");
  });
  const done = `done: document ${U(1)} had no unsaved changes; it is gone with Affinity, nothing to redo`;

  it("prints the quit line and done:, exit 1", async () => {
    const res = await close(rig([1], "closed"), [id8(1)]);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(`quit: Affinity quit or crashed while closing document ${id8(1)} (${LOST})`);
    expect(res.stdout).toContain(done);
    expect(res.stdout).toContain("after restarting Affinity");
    expect(res.stdout).not.toContain("error:");
    expect(res.stdout.endsWith(helpEnd("doc close"))).toBe(true);
  });

  it("keeps the thrown error when Affinity still answers", async () => {
    const res = await close(rig([1], "works"), [id8(1)]);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(LOST);
    expect(res.stdout).not.toContain("quit:");
    expect(res.stdout).not.toContain(NAMES_FLAG);
  });

  it("--relaunch: closed (gone with Affinity), exit 0, the ledger pruned", async () => {
    const r = rig([1], "closed");
    const relaunch = fakeRelaunch(() => {
      r.revive();
      docs = [];
    });
    const res = await close(r, [id8(1), "--relaunch"], relaunch);
    expect(res.code).toBe(0);
    expect(relaunch.launches()).toBe(1);
    expect(res.stdout).toContain("relaunch: Affinity restarted (fake)");
    expect(res.stdout).toContain(`closed: ${U(1)} (gone with Affinity)`);
    expect(readOwned().size).toBe(0);
  });

  it("--relaunch closes the document again when it is still listed", async () => {
    const r = rig([1], "closed");
    const res = await close(r, [id8(1), "--relaunch"], fakeRelaunch(r.revive));
    expect(res.code).toBe(0);
    expect(r.closes).toEqual([id8(1), id8(1)]);
    expect(res.stdout).toContain(`closed: ${U(1)}\n`);
    expect(readOwned().size).toBe(0);
  });

  it("a failed relaunch and a second quit end with done: and exit 1", async () => {
    const a = await close(rig([1], "closed"), [id8(1), "--relaunch"], failingRelaunch("no app"));
    expect(a.code).toBe(1);
    expect(a.stdout).toContain("relaunch: failed: no app");
    expect(a.stdout).toContain(done);
    expect(a.stdout).not.toContain(NAMES_FLAG);
    const r = rig([1, 2], "closed");
    const b = await close(r, [id8(1), "--relaunch"], fakeRelaunch(r.revive));
    expect(b.code).toBe(1);
    expect(b.stdout).toContain("relaunch: not repeated (1 per command)");
    expect(b.stdout).toContain(done);
    expect(b.stdout).not.toContain(NAMES_FLAG);
  });
});
