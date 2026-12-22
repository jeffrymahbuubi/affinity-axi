// doc close --settle: a wait before each close call and one after the last close, against the fake MCP server.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/doc.js";
import { markOwned } from "../src/affinity/owned.js";
import type { DocInfo } from "../src/mcp/types.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

const U = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
const id8 = (n: number): string => U(n).slice(0, 8);
const doc = (n: number, dirty: boolean): DocInfo => ({ uuid: U(n), title: `<Untitled ${n}>`, dirty, units: "Pixel", path: "" });

let server: FakeServer;
let root: string;
/** Close calls and waits, in order. */
let events: string[];
const saved = { ...process.env };
const cmds = make(fakeConnect(), {
  sleep: async (ms) => {
    events.push(`sleep ${ms}`);
  },
});
const close = (args: string[]) => runCommand(cmds["doc close"], args);

beforeEach(async () => {
  events = [];
  server = await startFakeServer();
  root = mkdtempSync(join(tmpdir(), "axi-settle-"));
  process.env["AFFINITY_MCP_URL"] = server.url;
  process.env["AFFINITY_AXI_HOME"] = join(root, "state");
});

afterEach(async () => {
  for (const k of ["AFFINITY_MCP_URL", "AFFINITY_AXI_HOME", "AFFINITY_AXI_SETTLE_MS"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function stub(docs: DocInfo[], refused: string[] = []): void {
  server.onScript("affinity-axi:list-documents", JSON.stringify({ current: docs[0]?.uuid ?? null, documents: docs }));
  server.onScript("affinity-axi:doc-close", (s) => {
    const u = /targetUuid = "([^"]+)"/.exec(s)![1]!;
    events.push(`close ${u.slice(0, 8)}`);
    return JSON.stringify({ status: refused.includes(u) ? "dirty" : "closed", uuid: u });
  });
}

describe("doc close --settle", () => {
  it("one document: a wait before and after the close", async () => {
    stub([doc(1, false)]);
    const r = await close([id8(1), "--settle", "250"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`closed: ${U(1)}\n`);
    expect(events).toEqual(["sleep 250", `close ${id8(1)}`, "sleep 250"]);
  });

  it("--mine with three clean documents waits four times", async () => {
    stub([doc(1, false), doc(2, false), doc(3, false)]);
    markOwned([U(1), U(2), U(3)], "run");
    const r = await close(["--mine", "--settle", "250"]);
    expect(r.code).toBe(0);
    expect(events).toEqual(["sleep 250", `close ${id8(1)}`, "sleep 250", `close ${id8(2)}`, "sleep 250", `close ${id8(3)}`, "sleep 250"]);
  });

  it("dirty and foreign documents add no wait", async () => {
    stub([doc(1, false), doc(2, true), doc(3, false)]);
    markOwned([U(1), U(2)], "run");
    await close(["--mine", "--settle", "250"]);
    expect(events).toEqual(["sleep 250", `close ${id8(1)}`, "sleep 250"]);
  });

  it("a refused close has no wait after it; a dirty document and an empty list have none at all", async () => {
    stub([doc(1, false), doc(2, true)], [U(1)]);
    markOwned([U(1)], "run");
    await close(["--mine", "--settle", "250"]);
    expect(events).toEqual(["sleep 250", `close ${id8(1)}`]);
    events = [];
    expect((await close([id8(2), "--settle", "250"])).code).toBe(1);
    process.env["AFFINITY_AXI_HOME"] = join(root, "empty");
    await close(["--mine", "--settle", "250"]);
    expect(events).toEqual([]);
  });

  it("the default is 500 without the variable; --settle 0 and the test default do not wait", async () => {
    stub([doc(1, false)]);
    await close([id8(1)]);
    await close([id8(1), "--settle", "0"]);
    expect(events.filter((e) => e.startsWith("sleep"))).toEqual([]);
    events = [];
    delete process.env["AFFINITY_AXI_SETTLE_MS"];
    await close([id8(1)]);
    expect(events).toEqual(["sleep 500", `close ${id8(1)}`, "sleep 500"]);
  });

  it("a bad value is a usage error that opens no session", async () => {
    for (const args of [[id8(1), "--settle", "abc"], ["--mine", "--settle", "60001"]]) {
      const r = await close(args);
      expect(r.code).toBe(2);
      expect(r.stdout).toContain("invalid --settle");
    }
    expect(server.sessionsOpened()).toBe(0);
  });
});
