// `batch` after a fatal record (the call timed out or lost the connection): the left-open listing (fake MCP server).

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
import { fastLeftOpen } from "./helpers/left-open-fast.js";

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
  onTestFinished(fastLeftOpen());
  let n = 0;
  server.onScript("TEMPLATE_MARK", () => JSON.stringify({ uuid: uuidFor(++n) }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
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
    if (opts.refuseAfterFirst && n > 1) {
      // stage "silent": a port that answers nothing is not a quit (the quit path is covered in batch-quit.test.ts)
      const refused = new ConnectError("cannot reach Affinity [ECONNREFUSED]", "start it");
      refused.stage = "silent";
      throw refused;
    }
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

describe("batch after a fatal record", () => {
  it("reconnects, names the document the record left in the row note and in leftOpen:, closes nothing", async () => {
    stubListing(withHalf);
    const b = failingSecond(timeoutErr());
    const r = await runCommand(make(b.connect), batchArgs(["--continue-on-error"]));
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("call failed: tools/call timed out after 3000 ms");
    expect(r.stdout).toContain("left open: BBBBBBBB");
    expect(r.stdout).toContain(`leftOpen: ${HALF}`);
    expect(r.stdout).not.toContain("recovery:");
    expect(r.stdout).not.toContain(OLD.slice(0, 8).toUpperCase());
    expect(scripts().some((s) => s.includes("affinity-axi:doc-close") || s.includes("affinity-axi:doc-save"))).toBe(false);
    expect(readOwned().has(HALF.toUpperCase())).toBe(true);
    expect(b.connects()).toBe(2);
  });

  it("an unreachable Affinity ends the row note with the status; the summary shows the recovery line and the two helps", async () => {
    stubListing(withHalf);
    const b = failingSecond(timeoutErr(), { refuseAfterFirst: true });
    const r = await runCommand(make(b.connect), batchArgs(["--continue-on-error"]));
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/call failed: [^\n]*cannot reach Affinity: cannot reach Affinity \[ECONNREFUSED\]/);
    expect(r.stdout).toMatch(/\nrecovery: cannot reach Affinity: cannot reach Affinity \[ECONNREFUSED\]/);
    expect(r.stdout).toContain("home view, once Affinity answers: lists the documents this run left open");
    expect(r.stdout).toContain("doc save <doc> <path-under-Desktop>.af");
    expect(scripts().some((s) => s.includes("affinity-axi:doc-close"))).toBe(false);
  });
});
