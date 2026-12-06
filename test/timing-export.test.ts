// The shared exporters time their leaf steps when given a RecordTimer (exportDoc, exportTo, discardDoc).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exportDoc } from "../src/commands/fill-export.js";
import { discardDoc, exportTo } from "../src/commands/finish.js";
import { RecordTimer } from "../src/commands/timing.js";
import type { AffinityClient } from "../src/mcp/types.js";
import { fakeConnect } from "./fake-mcp/client.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([1, 2, 3, 4])), chunk("IEND", Buffer.alloc(0))]);
}

const UUID = "00000000-0000-4000-8000-000000000001";
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quoted = (script: string, name: string): string => JSON.parse(new RegExp(`const ${name} = (".*");`).exec(script)![1]!) as string;

let server: FakeServer;
let client: AffinityClient;
let root: string;
let out: string;
const origUrl = process.env["AFFINITY_MCP_URL"];

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  client = await fakeConnect()();
  root = mkdtempSync(join(tmpdir(), "axi-timing-exp-"));
  out = join(root, "out");
  mkdirSync(out);
  server.onScript("affinity-axi:export", async (script) => {
    await wait(40);
    const path = quoted(script, "outPath");
    writeFileSync(path, png(100, 50));
    return JSON.stringify({ exported: path });
  });
  server.onScript("affinity-axi:area-export", (script) => {
    const path = quoted(script, "outPath");
    const size = JSON.parse(/const outSize = (.*);/.exec(script)![1]!) as { width: number; height: number } | null;
    writeFileSync(path, size ? png(size.width, size.height) : png(100, 50));
    return JSON.stringify({ exported: path });
  });
});
afterEach(async () => {
  await client.close();
  await server.close();
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  rmSync(root, { recursive: true, force: true });
});

const ctx = (extra: Record<string, unknown> = {}): Parameters<typeof exportDoc>[0] =>
  ({ client, outDir: out, timeoutMs: 20000, preset: "PNG", ext: "png", allBoards: false, brand: undefined, budget: undefined, ...extra }) as Parameters<typeof exportDoc>[0];
const names = (t: RecordTimer): string[] => t.steps().map((s) => s.name);

describe("exportDoc timing", () => {
  it("records export (with the call's wait) and meta once for one file", async () => {
    const timer = new RecordTimer();
    const r = await exportDoc(ctx({ timer }), UUID, "a");
    expect(r.files).toHaveLength(1);
    expect(names(timer)).toEqual(["export", "meta"]);
    const exp = timer.steps()[0]!;
    expect(exp.calls).toBe(1);
    expect(exp.ms).toBeGreaterThanOrEqual(30);
  });

  it("with a two-step budget records export once, export-step once and meta per attempt", async () => {
    const timer = new RecordTimer();
    const budget = { kb: 0, bytes: 1, steps: [{ preset: "PNG", scale: 1 }, { preset: "PNG", scale: 0.5 }] };
    await exportDoc(ctx({ timer, budget }), UUID, "a");
    const by = Object.fromEntries(timer.steps().map((s) => [s.name, s.calls]));
    expect(by).toEqual({ export: 1, meta: 2, "export-step": 1 });
  });

  it("works with no timer", async () => {
    const r = await exportDoc(ctx(), UUID, "a");
    expect(r.files).toHaveLength(1);
  });
});

describe("exportTo timing", () => {
  it("records export-resize (and a second meta) when width differs", async () => {
    const timer = new RecordTimer();
    await exportTo(client, UUID, { preset: "PNG", path: join(out, "w.png"), width: 50, timeoutMs: 20000, timer });
    expect(names(timer)).toEqual(["export", "meta", "export-resize"]);
    expect(timer.steps()[1]!.calls).toBe(2);
  });

  it("records no export-resize without width, and works with no timer", async () => {
    const timer = new RecordTimer();
    await exportTo(client, UUID, { preset: "PNG", path: join(out, "x.png"), timeoutMs: 20000, timer });
    expect(names(timer)).toEqual(["export", "meta"]);
    await exportTo(client, UUID, { preset: "PNG", path: join(out, "y.png"), timeoutMs: 20000 });
  });
});

describe("discardDoc timing", () => {
  it("a dirty document records discard-close twice and discard-save once", async () => {
    let closes = 0;
    server.onScript("affinity-axi:doc-close", () => JSON.stringify({ status: ++closes === 1 ? "dirty" : "closed", uuid: UUID }));
    server.onScript("affinity-axi:doc-save", (script) => {
      const path = quoted(script, "outPath");
      writeFileSync(path, "af");
      return JSON.stringify({ status: "saved", uuid: UUID, path, dirty: false });
    });
    const timer = new RecordTimer();
    const r = await discardDoc(client, root, UUID, timer);
    expect(r.status).toBe("discarded");
    const by = Object.fromEntries(timer.steps().map((s) => [s.name, s.calls]));
    expect(by).toEqual({ "discard-close": 2, "discard-save": 1 });
  });

  it("a clean document records one discard-close; no timer still works", async () => {
    server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "closed", uuid: UUID }));
    const timer = new RecordTimer();
    expect((await discardDoc(client, root, UUID, timer)).status).toBe("closed");
    expect(timer.steps()).toEqual([{ name: "discard-close", ms: expect.any(Number), calls: 1 }]);
    expect((await discardDoc(client, root, UUID)).status).toBe("closed");
  });
});
