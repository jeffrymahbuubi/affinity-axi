// export into a dot-folder: the file goes through a temp file on the (fake) Desktop and lands in the target folder.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make as makeExportModule } from "../src/commands/export.js";
import { appendProvenance } from "../src/affinity/provenance.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP, FIXTURE_DOCS, FIXTURE_UUID } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import { slash } from "./helpers/paths.js";

const exportCmd = makeExportModule(fakeConnect()).export;
const PRESETS = ["PNG", "PDF", "SVG", "JPEG (High quality)", "JPEG (Medium quality)", "JPEG (Low quality)"];
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];
let server: FakeServer;
let root: string;
let desktop: string;
let outPaths: string[];
let mode: "ok" | "pages" | "fail" | "big-then-small";
let calls: number;

const argOf = (script: string, name: string): unknown => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(script)![1]!);
const pageOf = (p: string, k: number): string => join(dirname(p), `${basename(p, extname(p))}_${k}${extname(p)}`);

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function pngBuf(bytes = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(100, 0);
  ihdr.writeUInt32BE(50, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", Buffer.alloc(Math.max(4, bytes - 57))), chunk("IEND", Buffer.alloc(0))]);
}

beforeEach(async () => {
  mode = "ok";
  calls = 0;
  outPaths = [];
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-expst-"));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
  mkdirSync(join(root, "work"));
  process.chdir(join(root, "work"));
  server.onScript("affinity-axi:list-presets", JSON.stringify(PRESETS));
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-documents", JSON.stringify({ current: FIXTURE_UUID, documents: FIXTURE_DOCS }));
  const write = (script: string): string => {
    const out = argOf(script, "outPath") as string;
    outPaths.push(out);
    calls++;
    if (mode === "fail") throw new Error("boom");
    if (mode === "pages") for (const k of [1, 2]) writeFileSync(pageOf(out, k), pngBuf());
    else writeFileSync(out, extname(out) === ".png" || extname(out) === ".jpg" ? pngBuf(mode === "big-then-small" && calls === 1 ? 5000 : 200) : "data " + extname(out));
    return "{}";
  };
  server.onScript("affinity-axi:area-export", write);
  server.onScript("affinity-axi:export", write);
});
afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const deep = (): string => join(desktop, "proj", ".work", "trees", "a", "assets");
const desktopNames = (): string[] => readdirSync(desktop).sort();
const stagedTmp = (p: string): boolean => dirname(p) === desktop && /^affinity-axi-export-[0-9a-f]{6}(_\d+)?\.[a-z]+$/.test(basename(p));

describe("export into a dot-folder", () => {
  it("creates the missing folder, lands the file and prints staged", async () => {
    const target = join(deep(), "logo.png");
    const r = await runCommand(exportCmd, ["current", "PNG", target, "--no-alt"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`export: ${slash(target)}`);
    expect(r.stdout).toContain("staged: via a temp file on the Desktop (Affinity cannot write inside dot-folders); the temp file was removed");
    expect(outPaths).toHaveLength(1);
    expect(stagedTmp(outPaths[0]!)).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("works for PDF and SVG presets and keeps the extension on the temp file", async () => {
    for (const [preset, ext] of [["PDF", ".pdf"], ["SVG", ".svg"]] as const) {
      const target = join(deep(), `d${ext}`);
      const r = await runCommand(exportCmd, ["current", preset, target, "--no-alt"]);
      expect(r.code).toBe(0);
      expect(extname(outPaths.at(-1)!)).toBe(ext);
      expect(readFileSync(target, "utf8")).toBe(`data ${ext}`);
    }
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("--brief prints the staged pair", async () => {
    const r = await runCommand(exportCmd, ["current", "PNG", join(deep(), "b.png"), "--brief"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("staged: via a temp file on the Desktop");
  });

  it("a visible target prints no staged line and keeps the sibling temp", async () => {
    const r = await runCommand(exportCmd, ["current", "PNG", join(desktop, "v.png"), "--no-alt"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("staged:");
    expect(basename(outPaths[0]!)).toMatch(/^v\.axi-tmp-[0-9a-f]{6}\.png$/);
  });

  it("--max-kb tries again with a fresh Desktop temp each time and lands the final file", async () => {
    mode = "big-then-small";
    const target = join(deep(), "fit.png");
    const r = await runCommand(exportCmd, ["current", "JPEG (High quality)", target, "--max-kb", "1", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(outPaths.length).toBeGreaterThan(1);
    expect(new Set(outPaths).size).toBe(outPaths.length);
    expect(outPaths.every(stagedTmp)).toBe(true);
    expect(readFileSync(target).length).toBeLessThan(1024);
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("--sizes lands every size in the dot-folder", async () => {
    const r = await runCommand(exportCmd, ["current", "PNG", join(deep(), "icon-{size}.png"), "--sizes", "16,32", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(readdirSync(deep()).sort()).toEqual(["icon-16.png", "icon-32.png"]);
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("a multi-page export lands <stem>_1 and <stem>_2 in the dot-folder", async () => {
    mode = "pages";
    const r = await runCommand(exportCmd, ["current", "PNG", join(deep(), "doc.png"), "--no-alt"]);
    expect(r.code).toBe(0);
    expect(readdirSync(deep()).sort()).toEqual(["doc_1.png", "doc_2.png"]);
    expect(r.stdout).toContain("staged:");
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("--spread 0 with a single page lands on the asked name", async () => {
    const r = await runCommand(exportCmd, ["current", "PNG", join(deep(), "s0.png"), "--spread", "0", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(readdirSync(deep())).toEqual(["s0.png"]);
  });

  it("an AI document puts the provenance sidecar next to the final file and nothing on the Desktop", async () => {
    appendProvenance({
      time: "2026-10-24T10:00:00.000Z",
      script: "SYNTHETIC",
      sha256: "0",
      identifiers: [{ identifier: "generateImage", line: 1 }],
      args: { synthetic: true },
      outcome: "ok",
      documents: [FIXTURE_UUID],
    });
    const r = await runCommand(exportCmd, ["current", "PNG", join(deep(), "ai.png"), "--no-alt"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(deep(), "ai.png.provenance.json"))).toBe(true);
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("replaces an older target", async () => {
    mkdirSync(deep(), { recursive: true });
    const target = join(deep(), "old.png");
    writeFileSync(target, "older");
    const r = await runCommand(exportCmd, ["current", "PNG", target, "--no-alt"]);
    expect(r.code).toBe(0);
    expect(readFileSync(target).length).toBeGreaterThan(10);
  });

  it("a script error leaves an older target untouched and the Desktop clean", async () => {
    mode = "fail";
    mkdirSync(deep(), { recursive: true });
    const target = join(deep(), "keep.png");
    writeFileSync(target, "older");
    const r = await runCommand(exportCmd, ["current", "PNG", target, "--no-alt"]);
    expect(r.code).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("older");
    expect(desktopNames()).toEqual(["proj"]);
  });

  it("a failed move keeps the finished file on the Desktop and names it", async () => {
    const target = join(deep(), "blocked.png");
    mkdirSync(join(target, "inner"), { recursive: true }); // a folder in the way: neither rename nor copy can replace it
    const r = await runCommand(exportCmd, ["current", "PNG", target, "--no-alt"]);
    expect(r.code).toBe(1);
    const kept = desktopNames().filter((n) => n.startsWith("affinity-axi-export-"));
    expect(kept).toHaveLength(1);
    expect(r.stdout).toContain(kept[0]!);
    expect(existsSync(join(target, "inner"))).toBe(true);
  });

  it("a hidden path outside the Desktop is still exit 2", async () => {
    const r = await runCommand(exportCmd, ["current", "PNG", join(root, ".out", "x.png")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("outside the Desktop folder");
  });
});
