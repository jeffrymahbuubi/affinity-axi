// `webassets --out-dir` inside a dot-folder: the files go through a temp folder on the Desktop.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  root = mkdtempSync(join(tmpdir(), "axi-wst-"));
  desktop = join(root, "Desktop");
  out = join(desktop, ".site", "assets");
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

/** A PNG header; `alpha` sets colour type 6 (RGBA). */
function pngBuf(width: number, height: number, alpha = false): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[24] = 8;
  b[25] = alpha ? 6 : 2;
  return b;
}

const field = (script: string, name: string): any => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(script)![1]!);
const areaCalls = (): string[] =>
  server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"])).filter((s) => s.includes("affinity-axi:area-export"));
const outPaths = (): string[] => areaCalls().map((s) => field(s, "outPath") as string);
const slashed = (p: string): string => p.replace(/\\/g, "/");

function stub(reply?: (script: string, outPath: string) => string | undefined): void {
  server.onScript("affinity-axi:list-presets", JSON.stringify(PRESETS));
  server.onScript("affinity-axi:app-info", JSON.stringify({ version: "3.3.1", desktop }));
  server.onScript(
    "affinity-axi:list-documents",
    JSON.stringify({ current: FIXTURE_UUID, documents: [{ uuid: FIXTURE_UUID, title: "site.af", dirty: false, units: "Pixel", path: "" }] }),
  );
  server.onScript("affinity-axi:list-artboards", JSON.stringify({ spreads: 1, artboards: BOARDS.map(({ index, name }) => ({ index, name })) }));
  server.onScript("affinity-axi:area-export", (script) => {
    const outPath = field(script, "outPath") as string;
    const custom = reply?.(script, outPath);
    if (custom !== undefined) return custom;
    const area = field(script, "area") as { index: number };
    const size = field(script, "outSize") as { width: number; height: number } | null;
    const b = BOARDS[area.index]!;
    const dim = size ?? { width: b.w, height: b.h };
    writeFileSync(outPath, outPath.endsWith(".svg") ? "<svg xmlns='http://www.w3.org/2000/svg'/>" : pngBuf(dim.width, dim.height));
    return "{}";
  });
}

const stageDirs = (): string[] => readdirSync(desktop).filter((n) => n.startsWith("affinity-axi-stage-"));

describe("webassets --out-dir in a dot-folder", () => {
  it("lands every file in the dot-folder through a Desktop stage folder", async () => {
    stub();
    const r = await runCommand(cmd, ["current", "--out-dir", out, "--href", "https://example.com/"]);
    expect(r.code, r.stdout).toBe(0);
    const files = readdirSync(out).sort();
    expect(files).toEqual(
      ["apple-touch-icon.png", "favicon-16.png", "favicon-32.png", "favicon-48.png", "favicon.ico", "head.html", "icon-192.png", "icon-512.png", "icon.svg", "og.png", "site.webmanifest", "webassets.json", "x-card.png"].sort(),
    );
    // Affinity wrote inside affinity-axi-stage-*, never inside the dot-folder
    expect(outPaths().length).toBeGreaterThan(0);
    for (const p of outPaths()) {
      expect(slashed(p)).toContain("/Desktop/affinity-axi-stage-");
      expect(slashed(p)).not.toContain("/.site/");
    }
    expect(stageDirs()).toEqual([]);
    expect(readdirSync(desktop)).toEqual([".site"]);
    expect(r.stdout).toContain("staged: via a temp file on the Desktop (Affinity cannot write inside dot-folders); the temp file was removed");
    expect(r.stdout).not.toContain("leftover:");
    expect(r.stdout).not.toContain("affinity-axi-stage-");
    expect(r.stdout).toContain(`manifest: ${slashed(join(out, "webassets.json"))}`);
    expect(r.stdout).toContain(`head: ${slashed(join(out, "head.html"))}`);
    for (const f of ["head.html", "webassets.json", "site.webmanifest"]) {
      expect(readFileSync(join(out, f), "utf8"), f).not.toContain("affinity-axi-stage");
    }
    expect(readFileSync(join(out, "favicon.ico")).length).toBeGreaterThan(0);
  });

  it("a visible --out-dir writes straight into it and prints no staged line", async () => {
    stub();
    const visible = join(desktop, "site");
    const r = await runCommand(cmd, ["current", "--out-dir", visible]);
    expect(r.code, r.stdout).toBe(0);
    for (const p of outPaths()) expect(slashed(p)).toContain("/Desktop/site/");
    expect(r.stdout).not.toContain("staged:");
    expect(stageDirs()).toEqual([]);
  });

  it("--svg-clean and the opaque apple-touch re-export still work when staged", async () => {
    let touchCalls = 0;
    stub((script, outPath) => {
      if (!outPath.endsWith("apple-touch-icon.png")) return undefined;
      touchCalls++;
      writeFileSync(outPath, pngBuf(180, 180, !script.includes("affinity-axi:touch-opaque")));
      return "{}";
    });
    const r = await runCommand(cmd, ["current", "--out-dir", out, "--svg-clean"]);
    expect(r.code, r.stdout).toBe(0);
    expect(touchCalls).toBe(2);
    expect(r.stdout).toContain("exported opaque");
    expect(r.stdout).toContain("note: svg:");
    expect(existsSync(join(out, "icon.svg"))).toBe(true);
    expect(stageDirs()).toEqual([]);
  });

  it("a failing job leaves the dot-folder without Affinity files and removes the stage folder", async () => {
    stub((_s, outPath) => (outPath.endsWith("og.png") ? "ERROR: export failed" : undefined));
    const r = await runCommand(cmd, ["current", "--out-dir", out]);
    expect(r.code).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(stageDirs()).toEqual([]);
  });

  it("a failure never touches files that are already in the dot-folder", async () => {
    mkdirSync(out, { recursive: true });
    const mine = join(out, "index.html");
    writeFileSync(mine, "mine");
    stub((_s, outPath) => (outPath.endsWith("og.png") ? "ERROR: export failed" : undefined));
    // before the stage folder exists: unknown document, missing artboard; after it: a failing export
    for (const args of [["DEADBEEF", "--out-dir", out], ["current", "--out-dir", out, "--mark", "nope"], ["current", "--out-dir", out]]) {
      const r = await runCommand(cmd, args);
      expect(r.code, args.join(" ")).not.toBe(0);
      expect(readFileSync(mine, "utf8"), args.join(" ")).toBe("mine");
      expect(stageDirs()).toEqual([]);
    }
  });

  it("a Desktop that is itself inside a dot-folder is refused with exit 2", async () => {
    const hidden = join(root, ".desk", "Desktop");
    mkdirSync(hidden, { recursive: true });
    desktop = hidden;
    stub();
    const r = await runCommand(cmd, ["current", "--out-dir", join(hidden, ".site")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("the Desktop folder is inside a hidden folder");
    expect(areaCalls()).toHaveLength(0);
  });

  it("an --out-dir outside the Desktop is still refused", async () => {
    stub();
    const r = await runCommand(cmd, ["current", "--out-dir", join(root, ".elsewhere")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("outside the Desktop folder");
    expect(areaCalls()).toHaveLength(0);
  });
});
