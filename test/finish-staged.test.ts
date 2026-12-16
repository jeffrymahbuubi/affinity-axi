// exportTo into a dot-folder: the export goes through a temp file on a fake Desktop and lands by Node.
// Fake MCP server; the Desktop is a temp folder (never the real one).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fakeStuck = vi.hoisted(() => ({ paths: [] as string[], calls: 0 }));
vi.mock("../src/affinity/stage.js", async (orig) => {
  const real = await orig<typeof import("../src/affinity/stage.js")>();
  return {
    ...real,
    sweepStaged: (...a: Parameters<typeof real.sweepStaged>) => {
      fakeStuck.calls++;
      const r = real.sweepStaged(...a);
      return { ...r, stuck: [...r.stuck, ...fakeStuck.paths] };
    },
  };
});
import { exportTo } from "../src/commands/finish.js";
import { FatalRecord } from "../src/commands/fill-parts.js";
import { imageSize } from "../src/affinity/export-area.js";
import { fakeConnect } from "./fake-mcp/client.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import type { AffinityClient } from "../src/mcp/types.js";

const UUID = "12345678-ABCD-4ABC-8ABC-123456789ABC";

let server: FakeServer;
let client: AffinityClient;
let root: string;
let desktop: string;
const origUrl = process.env["AFFINITY_MCP_URL"];

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-finish-staged-"));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
  client = await fakeConnect()();
  fakeStuck.paths = [];
  fakeStuck.calls = 0;
});

afterEach(async () => {
  client.close();
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const outPathOf = (s: string): string => JSON.parse(/const outPath = (".*");/.exec(s)![1]!) as string;
const scripts = (): string[] => server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"]));

function png(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([1, 2, 3, 4])), chunk("IEND", Buffer.alloc(0))]);
}

function stubExport(): void {
  server.onScript("affinity-axi:export", (s) => {
    writeFileSync(outPathOf(s), png(100, 50));
    return JSON.stringify({ exported: "x" });
  });
  server.onScript("affinity-axi:area-export", (s) => {
    const size = JSON.parse(/const outSize = (.*);/.exec(s)![1]!) as { width: number; height: number };
    writeFileSync(outPathOf(s), png(size.width, size.height));
    return JSON.stringify({ exported: "x" });
  });
}

describe("exportTo into a dot-folder", () => {
  it("exports on the Desktop, lands in the dot-folder and leaves the Desktop clean", async () => {
    stubExport();
    const path = join(desktop, ".hid", "out.png");
    const r = await exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5000, desktop });
    const work = outPathOf(scripts()[0]!);
    expect(work.startsWith(desktop)).toBe(true);
    expect(work).toMatch(/affinity-axi-export-[0-9a-f]{6}\.png$/);
    expect(r).toMatchObject({ path, size: "100x50", staged: true, leftover: null, note: "exported out.png", entry: { path } });
    expect(r.bytes).toBe(readFileSync(path).length);
    expect(readdirSync(desktop)).toEqual([".hid"]);
    expect(readdirSync(join(desktop, ".hid"))).toEqual(["out.png"]);
  });

  it("with --width both exports use the same work file", async () => {
    stubExport();
    const path = join(desktop, ".hid", "out.png");
    const r = await exportTo(client, UUID, { preset: "PNG", path, width: 50, timeoutMs: 5000, desktop });
    const all = scripts().map(outPathOf);
    expect(all).toHaveLength(2);
    expect(all[0]).toBe(all[1]);
    expect(imageSize(readFileSync(path))).toEqual({ width: 50, height: 25 });
    expect(r.note).toBe("exported out.png (50x25)");
    expect(readdirSync(desktop)).toEqual([".hid"]);
  });

  it("a visible path is not staged and needs no Desktop", async () => {
    stubExport();
    const path = join(desktop, "out.png");
    const r = await exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5000 });
    expect(outPathOf(scripts()[0]!)).toBe(path);
    expect(r).toMatchObject({ staged: false, leftover: null });
  });

  it("a staged path without the Desktop is an internal error", async () => {
    await expect(exportTo(client, UUID, { preset: "PNG", path: join(desktop, ".hid", "o.png"), timeoutMs: 5000 })).rejects.toThrow(/internal: staged export without the Desktop path/);
  });

  it("a script error leaves an older target untouched and the Desktop clean", async () => {
    const path = join(desktop, ".hid", "out.png");
    mkdirSync(join(desktop, ".hid"));
    writeFileSync(path, "old");
    server.onScript("affinity-axi:export", "TypeError: boom\n    at x:1\n");
    await expect(exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5000, desktop })).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(desktop)).toEqual([".hid"]);
  });

  it("a timeout keeps its class, names the late file and removes the half-written one", async () => {
    stubExport();
    const orig = client.callTool.bind(client);
    client.callTool = (n, a, opts) => {
      const s = String(a["script"] ?? "");
      if (s.includes("affinity-axi:export")) {
        writeFileSync(outPathOf(s), "half");
        return Promise.reject(new Error("execute_script timed out after 5 ms"));
      }
      return orig(n, a, opts);
    };
    const path = join(desktop, ".hid", "out.png");
    const err = await exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5, desktop }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FatalRecord);
    expect((err as Error).message).toMatch(/timed out/);
    expect((err as Error).message).toMatch(/Affinity may still write .*affinity-axi-export-[0-9a-f]{6}\.png later, delete it when it appears/);
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(desktop)).toEqual([]);
  });

  it("returns the old temp files the sweep could not delete, and sweep:false skips the sweep", async () => {
    stubExport();
    fakeStuck.paths = [join(desktop, "affinity-axi-export-aaaaaa.png")];
    const path = join(desktop, ".hid", "out.png");
    const r = await exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5000, desktop });
    expect(r.stuck).toEqual(fakeStuck.paths);
    expect(r.leftover).toBeNull();
    const calls = fakeStuck.calls;
    const r2 = await exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5000, desktop, sweep: false });
    expect(r2.stuck).toEqual([]);
    expect(fakeStuck.calls).toBe(calls);
  });

  it("a failed move keeps the finished file the error names", async () => {
    stubExport();
    // the target folder is a file, so Node cannot create it
    writeFileSync(join(desktop, ".blocked"), "x");
    const path = join(desktop, ".blocked", "out.png");
    const err = await exportTo(client, UUID, { preset: "PNG", path, timeoutMs: 5000, desktop }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const named = /(\S*affinity-axi-export-[0-9a-f]{6}\.png)/.exec((err as Error).message + " " + String((err as { suggestion?: string }).suggestion ?? ""));
    expect(named).not.toBeNull();
    expect(readdirSync(desktop).some((n) => /^affinity-axi-export-[0-9a-f]{6}\.png$/.test(n))).toBe(true);
  });
});
