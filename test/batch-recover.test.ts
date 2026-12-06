// `batch --discard` after a record whose call timed out or lost the connection: the recovery (fake MCP server).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make } from "../src/commands/batch.js";
import { readOwned } from "../src/affinity/owned.js";
import { TransportError } from "../src/mcp/client.js";
import { ConnectError, type ConnectFn } from "../src/mcp/types.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import { fastRecovery } from "./helpers/recover-fast.js";

const uuidFor = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const OLD = "cccccccc-0000-4000-8000-000000000001";
const HALF = "bbbbbbbb-0000-4000-8000-000000000001";
const TEMPLATE = "/* TEMPLATE_MARK */\nconst d = axiDoc(10, 10);\nconsole.log(JSON.stringify({uuid: String(d.sessionUuid)}));\n";
const POSTS = JSON.stringify([{ slug: "a" }, { slug: "b" }]);

let server: FakeServer;
let root: string;
let work: string;
let desktop: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-batch-rec-"));
  work = join(root, "work");
  desktop = join(root, "Desktop");
  mkdirSync(work);
  mkdirSync(desktop);
  process.chdir(work);
  onTestFinished(fastRecovery());
  let n = 0;
  server.onScript("TEMPLATE_MARK", () => JSON.stringify({ uuid: uuidFor(++n) }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "closed", uuid: "x" }));
  server.onScript("affinity-axi:export", (s) => {
    writeFileSync(JSON.parse(/const outPath = (".*");/.exec(s)![1]!) as string, "x");
    return "{}";
  });
});
afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const write = (name: string, body: string): string => {
  const p = join(work, name);
  writeFileSync(p, body);
  return p;
};
const scripts = (): string[] => server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"]));
const batchArgs = (extra: string[]): string[] => [write("t.js", TEMPLATE), "--data", write("d.json", POSTS), "--key", "slug", ...extra];
function stubListing(byCall: (call: number) => Array<{ uuid: string; path: string; dirty: boolean }>): void {
  let n = 0;
  server.onScript("affinity-axi:list-documents", () => {
    const documents = byCall(++n);
    return JSON.stringify({ current: documents[0]?.uuid ?? null, documents });
  });
}

/** The second template call (record b) rejects; `connects` counts connections. */
function failingSecond(err: Error, opts: { refuseAfterFirst?: boolean } = {}): { connect: ConnectFn; connects: () => number } {
  let n = 0;
  let templates = 0;
  const connect: ConnectFn = async (o) => {
    n++;
    if (opts.refuseAfterFirst && n > 1) throw new ConnectError("cannot reach Affinity [ECONNREFUSED]", "start it");
    const c = await fakeConnect()(o);
    const orig = c.callTool.bind(c);
    c.callTool = (name, a, cOpts) => (String(a["script"] ?? "").includes("TEMPLATE_MARK") && ++templates === 2 ? Promise.reject(err) : orig(name, a, cOpts));
    return c;
  };
  return { connect, connects: () => n };
}

const timeoutErr = (): TransportError => new TransportError("tools/call timed out after 3000 ms");
// listing 1 is the start listing (OLD open); later listings show the document the failed record left
const withHalf = (call: number): Array<{ uuid: string; path: string; dirty: boolean }> => (call === 1 ? [{ uuid: OLD, path: "", dirty: true }] : [{ uuid: OLD, path: "", dirty: true }, { uuid: HALF, path: "", dirty: true }]);

describe("batch --discard after a fatal record", () => {
  it("drops the document the failed record left, counts it, never touches the start document", async () => {
    stubListing(withHalf);
    const b = failingSecond(timeoutErr());
    const r = await runCommand(make(b.connect), batchArgs(["--export", "PNG", "--out-dir", join(desktop, "out"), "--discard", "--continue-on-error"]));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("call failed: tools/call timed out after 3000 ms");
    expect(r.stdout).toContain("discarded after failure: BBBBBBBB");
    expect(r.stdout).toContain("discarded: 2");
    expect(r.stdout).not.toContain("leftOpen:");
    const closes = scripts().filter((s) => s.includes("affinity-axi:doc-close"));
    expect(closes.some((s) => s.includes(HALF))).toBe(true);
    expect(closes.every((s) => !s.includes(OLD))).toBe(true);
    expect(readOwned().has(HALF.toUpperCase())).toBe(true);
    expect(b.connects()).toBe(2);
  });

  it("without --discard: one connection and today's output", async () => {
    stubListing(withHalf);
    const b = failingSecond(timeoutErr());
    const r = await runCommand(make(b.connect), batchArgs(["--continue-on-error"]));
    expect(r.code).toBe(1);
    expect(b.connects()).toBe(1);
    expect(r.stdout).toContain("call failed:");
    expect(r.stdout).not.toContain("recovery");
    expect(scripts().some((s) => s.includes("affinity-axi:doc-close"))).toBe(false);
  });

  it("recovery unreachable: the row note ends with the status, the summary shows the line and the two helps", async () => {
    stubListing(withHalf);
    const b = failingSecond(timeoutErr(), { refuseAfterFirst: true });
    const r = await runCommand(make(b.connect), batchArgs(["--export", "PNG", "--out-dir", join(desktop, "out"), "--discard", "--continue-on-error"]));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/call failed: [^\n]*cannot reach Affinity: cannot reach Affinity \[ECONNREFUSED\]/);
    expect(r.stdout).toMatch(/\nrecovery: cannot reach Affinity: cannot reach Affinity \[ECONNREFUSED\]/);
    expect(r.stdout).toContain("discarded: 1");
    expect(r.stdout).toContain("affinity-axi doc close --mine --discard   # once Affinity answers");
    expect(r.stdout).toContain("home view: a document of this run that was never listed is not recorded");
    expect(scripts().filter((s) => s.includes("affinity-axi:doc-close")).every((s) => !s.includes(HALF))).toBe(true);
  });
});
