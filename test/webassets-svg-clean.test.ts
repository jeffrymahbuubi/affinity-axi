// `webassets --svg-clean`: opt-in cleaning of the SVG favicon.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/webassets.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_UUID } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

const PRESETS = ["PNG", "SVG (for export)", "WebP (High Quality)"];
const BOARDS = [
  { index: 0, name: "mark", w: 512, h: 512 },
  { index: 1, name: "og", w: 1200, h: 630 },
  { index: 2, name: "x-card", w: 1200, h: 600 },
];

let server: FakeServer;
let root: string;
let desktop: string;
let out: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];
const cmd = make(fakeConnect());

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-wsc-"));
  desktop = join(root, "Desktop");
  out = join(desktop, "site");
  mkdirSync(desktop);
  process.chdir(root);
});

afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function pngBuf(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

const FIXTURE = readFileSync(new URL("./fixtures/svg/artboard-offset.svg", import.meta.url));
const field = (script: string, name: string): any => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(script)![1]!);

function stub(svg = true): void {
  server.onScript("affinity-axi:list-presets", JSON.stringify(PRESETS));
  server.onScript("affinity-axi:app-info", JSON.stringify({ version: "3.3.1", desktop }));
  server.onScript(
    "affinity-axi:list-documents",
    JSON.stringify({ current: FIXTURE_UUID, documents: [{ uuid: FIXTURE_UUID, title: "site.af", dirty: false, units: "Pixel", path: "" }] }),
  );
  server.onScript("affinity-axi:list-artboards", JSON.stringify({ spreads: 1, artboards: BOARDS.map(({ index, name }) => ({ index, name })) }));
  server.onScript("affinity-axi:area-export", (script) => {
    const area = field(script, "area") as { index: number };
    const size = field(script, "outSize") as { width: number; height: number } | null;
    const b = BOARDS[area.index]!;
    const dim = size ?? { width: b.w, height: b.h };
    const outPath = field(script, "outPath") as string;
    writeFileSync(outPath, svg && outPath.endsWith(".svg") ? FIXTURE : pngBuf(dim.width, dim.height));
    return "{}";
  });
}

const ARGS = (extra: string[] = []): string[] => ["current", "--out-dir", out, ...extra];

describe("webassets --svg-clean", () => {
  it("cleans the SVG favicon, notes it and records the cleaned size", async () => {
    stub();
    const r = await runCommand(cmd, ARGS(["--svg-clean"]));
    expect(r.code, r.stdout).toBe(0);
    const text = readFileSync(join(out, "icon.svg"), "utf8");
    expect(text).not.toMatch(/<g transform=/);
    expect(text).toContain("<rect");
    expect(r.stdout).toMatch(/note: svg: cleaned \(offset /);
    const rec = JSON.parse(readFileSync(join(out, "webassets.json"), "utf8"));
    expect(rec.notes.some((n: string) => n.startsWith("svg: cleaned"))).toBe(true);
    expect(rec.files.find((f: { file: string }) => f.file === "icon.svg").bytes).toBe(readFileSync(join(out, "icon.svg")).length);
    expect(readFileSync(join(out, "icon.svg")).length).toBeLessThan(FIXTURE.length);
  });

  it("works with --svg-name", async () => {
    stub();
    const r = await runCommand(cmd, ARGS(["--svg-clean", "--svg-name", "favicon.svg"]));
    expect(r.code, r.stdout).toBe(0);
    expect(readFileSync(join(out, "favicon.svg"), "utf8")).not.toMatch(/<g transform=/);
    expect(existsSync(join(out, "icon.svg"))).toBe(false);
  });

  it("leaves the file byte-identical without the flag", async () => {
    stub();
    const r = await runCommand(cmd, ARGS());
    expect(r.code, r.stdout).toBe(0);
    expect(readFileSync(join(out, "icon.svg")).equals(FIXTURE)).toBe(true);
    expect(r.stdout).not.toContain("note: svg:");
  });

  it("reports unparsed for a non-SVG body and still succeeds", async () => {
    stub(false);
    const r = await runCommand(cmd, ARGS(["--svg-clean"]));
    expect(r.code, r.stdout).toBe(0);
    expect(r.stdout).toMatch(/note: svg: unparsed/);
  });

  it("is a usage error with --no-favicons, before any connection", async () => {
    stub();
    const r = await runCommand(cmd, ARGS(["--svg-clean", "--no-favicons"]));
    expect(r.code).not.toBe(0);
    expect(server.calls).toHaveLength(0);
  });
});
