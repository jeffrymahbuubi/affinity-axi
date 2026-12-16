// doc close (clean documents only) and doc close --mine, in-process against the fake MCP server.
// The removed flags --discard and --scratch fail with exit 2 before any connection.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/doc.js";
import { markOwned, readOwned } from "../src/affinity/owned.js";
import type { DocInfo } from "../src/mcp/types.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

const U = (n: number): string => `0000000${n}-0000-4000-8000-000000000000`;
const id8 = (n: number): string => U(n).slice(0, 8);
const doc = (n: number, dirty: boolean): DocInfo => ({ uuid: U(n), title: `<Untitled ${n}>`, dirty, units: "Pixel", path: "" });

let server: FakeServer;
let root: string;
const origUrl = process.env["AFFINITY_MCP_URL"];
const origHome = process.env["AFFINITY_AXI_HOME"];
const cmds = make(fakeConnect());
const scripts = () => server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"]));
const marked = (m: string) => scripts().filter((s) => s.startsWith(`/* affinity-axi:${m} */`));

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-close-"));
  process.env["AFFINITY_AXI_HOME"] = join(root, "state");
});

afterEach(async () => {
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  if (origHome === undefined) delete process.env["AFFINITY_AXI_HOME"];
  else process.env["AFFINITY_AXI_HOME"] = origHome;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function stub(docs: DocInfo[]): void {
  server.onScript("affinity-axi:list-documents", JSON.stringify({ current: docs[0]?.uuid ?? null, documents: docs }));
}

/** doc-close answers like Affinity: a document in `dirty` refuses, anything else closes. */
function stubClose(dirty: Set<string>): void {
  server.onScript("affinity-axi:doc-close", (s) => {
    const u = /targetUuid = "([^"]+)"/.exec(s)![1]!;
    return JSON.stringify({ status: dirty.has(u) ? "dirty" : "closed", uuid: u });
  });
}

describe("removed flags", () => {
  it("doc close <doc> --discard exits 2 with the removal text and opens no session", async () => {
    const r = await runCommand(cmds["doc close"], [id8(1), "--discard"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("--discard was removed in 0.6.0");
    expect(r.stdout).toContain("save it first with 'affinity-axi doc save <doc> <path-under-Desktop>.af'");
    expect(server.sessionsOpened()).toBe(0);
  });

  it("doc close --mine --discard exits 2 and opens no session", async () => {
    const r = await runCommand(cmds["doc close"], ["--mine", "--discard"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("--discard was removed in 0.6.0");
    expect(server.sessionsOpened()).toBe(0);
  });

  it("doc new --scratch exits 2 and opens no session", async () => {
    const r = await runCommand(cmds["doc new"], ["--width", "800", "--height", "600", "--scratch"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("--scratch was removed in 0.6.0");
    expect(r.stdout).toContain("Don't Save");
    expect(server.sessionsOpened()).toBe(0);
  });
});

describe("doc close <doc>", () => {
  it("refuses a dirty document before any close or save script, with no discard hint", async () => {
    stub([doc(1, true)]);
    markOwned([U(1)], "doc new");
    const r = await runCommand(cmds["doc close"], [id8(1)]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("unsaved changes");
    expect(r.stdout).toContain(`doc save ${id8(1)} <path-under-Desktop>.af`);
    expect(r.stdout).toContain("Don't Save");
    expect(r.stdout).not.toContain("--discard");
    expect(r.stdout).not.toContain("--mine --discard");
    expect(marked("doc-close")).toHaveLength(0);
    expect(marked("doc-save")).toHaveLength(0);
  });

  it("closes a clean document", async () => {
    stub([doc(1, false)]);
    stubClose(new Set());
    const r = await runCommand(cmds["doc close"], [id8(1)]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`closed: ${U(1)}\n`);
  });

  it("--brief is still accepted", async () => {
    stub([doc(1, false)]);
    stubClose(new Set());
    const r = await runCommand(cmds["doc close"], [id8(1), "--brief"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`closed: ${U(1)}\n`);
  });

  it("neither <doc> nor --mine, and both, are usage errors that open no session", async () => {
    const a = await runCommand(cmds["doc close"], []);
    expect(a.code).toBe(2);
    expect(a.stdout).toContain("give a document or --mine");
    const b = await runCommand(cmds["doc close"], [id8(1), "--mine"]);
    expect(b.code).toBe(2);
    expect(b.stdout).toContain("<doc> and --mine cannot be combined");
    expect(server.sessionsOpened()).toBe(0);
  });
});

describe("doc close --mine", () => {
  // 1 clean owned, 2 dirty owned, 3 foreign dirty, 4 owned from another folder
  function setup(): void {
    stub([doc(1, false), doc(2, true), doc(3, true), doc(4, false)]);
    markOwned([U(1)], "doc new");
    markOwned([U(2)], "run");
    markOwned([U(4)], "run", { cwd: root });
    stubClose(new Set([U(2), U(3)]));
  }
  const addressed = (): string[] => [...marked("doc-close"), ...marked("doc-save")];

  it("closes the clean owned one, keeps the unsaved one, counts others, never touches a foreign one", async () => {
    setup();
    const r = await runCommand(cmds["doc close"], ["--mine"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("closed[1]{doc,how}:");
    expect(r.stdout).toContain(`${id8(1)},closed`);
    expect(r.stdout).toContain("kept[1]{doc,why}:");
    expect(r.stdout).toContain(`${id8(2)},"unsaved; doc save ${id8(2)} <path-under-Desktop>.af then doc close ${id8(2)}`);
    expect(r.stdout).toContain("Don't Save");
    expect(r.stdout).toContain("others: 1");
    expect(r.stdout).not.toContain("--discard");
    for (const n of [3, 4]) expect(addressed().some((s) => s.includes(U(n)))).toBe(false);
    expect(marked("doc-save")).toHaveLength(0);
    expect(addressed().some((s) => s.includes(U(2)))).toBe(false);
  });

  it("prunes the ledger of closed documents", async () => {
    setup();
    await runCommand(cmds["doc close"], ["--mine"]);
    expect([...readOwned().keys()].sort()).toEqual([U(2), U(4)]);
  });

  it("with nothing owned prints the note", async () => {
    stub([doc(3, true)]);
    const r = await runCommand(cmds["doc close"], ["--mine"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("note: no open document was created by affinity-axi from this folder");
    expect(marked("doc-close")).toHaveLength(0);
  });

  it("a document that is still open after close exits 1", async () => {
    stub([doc(1, false)]);
    markOwned([U(1)], "doc new");
    server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "failed", uuid: U(1) }));
    const r = await runCommand(cmds["doc close"], ["--mine"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("still open after close");
  });
});
