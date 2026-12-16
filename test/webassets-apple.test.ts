// `webassets` apple artboard: selection, planning, size check and the command.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appleUsable, planJobs, selectBoards, type Pick, type WebFlags } from "../src/affinity/webassets.js";
import { make } from "../src/commands/webassets.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_UUID } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

const PRESETS = ["PNG", "SVG (for export)", "WebP (High Quality)"];
let boards = [
  { index: 0, name: "mark", w: 512, h: 512 },
  { index: 1, name: "og", w: 1200, h: 630 },
  { index: 2, name: "x-card", w: 1200, h: 600 },
  { index: 3, name: "apple", w: 180, h: 180 },
];

let server: FakeServer;
let root: string;
let desktop: string;
let out: string;
let alpha = false;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];
const cmd = make(fakeConnect());

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-wap-"));
  desktop = join(root, "Desktop");
  out = join(desktop, "site");
  mkdirSync(desktop);
  process.chdir(root);
  alpha = false;
  boards = [
    { index: 0, name: "mark", w: 512, h: 512 },
    { index: 1, name: "og", w: 1200, h: 630 },
    { index: 2, name: "x-card", w: 1200, h: 600 },
    { index: 3, name: "apple", w: 180, h: 180 },
  ];
});

afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

function pngBuf(width: number, height: number, colour = 2): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b[25] = colour;
  return b;
}

const field = (script: string, name: string): any => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(script)![1]!);

function stub(): void {
  server.onScript("affinity-axi:list-presets", JSON.stringify(PRESETS));
  server.onScript("affinity-axi:app-info", JSON.stringify({ version: "3.3.1", desktop }));
  server.onScript(
    "affinity-axi:list-documents",
    JSON.stringify({ current: FIXTURE_UUID, documents: [{ uuid: FIXTURE_UUID, title: "site.af", dirty: false, units: "Pixel", path: "" }] }),
  );
  server.onScript("affinity-axi:list-artboards", JSON.stringify({ spreads: 1, artboards: boards.map(({ index, name }) => ({ index, name })) }));
  server.onScript("affinity-axi:area-export", (script) => {
    const area = field(script, "area") as { index: number };
    const size = field(script, "outSize") as { width: number; height: number } | null;
    const path = field(script, "outPath") as string;
    const b = boards[area.index]!;
    const dim = size ?? { width: b.w, height: b.h };
    const a = alpha && path.endsWith("apple-touch-icon.png") && !script.includes("affinity-axi:touch-opaque");
    writeFileSync(path, pngBuf(dim.width, dim.height, a ? 6 : 2));
    return "{}";
  });
}

const exportScripts = (): string[] =>
  server.calls
    .map((c) => String((c.args as { script?: string }).script ?? ""))
    .filter((s) => s.includes("affinity-axi:area-export") && !s.includes("probe-"));
const probeCount = (): number => server.calls.filter((c) => String((c.args as { script?: string }).script ?? "").includes("probe-")).length;
const ARGS = (extra: string[] = []): string[] => ["current", "--out-dir", out, "--href", "https://x.test/", ...extra];

const flags = (over: Partial<WebFlags> = {}): WebFlags => ({
  mark: "mark", og: "og", x: "x-card",
  explicit: { mark: false, og: false, x: false, apple: false },
  responsive: [], noFavicons: false, spread: 0, ...over,
});
const refs = (): Array<{ index: number; name: string }> => boards.map(({ index, name }) => ({ index, name }));

describe("apple selection and planning", () => {
  it("picks the default apple board, none when absent, none with --no-favicons", () => {
    expect(selectBoards(refs(), flags()).picks.map((p) => p.kind).sort()).toEqual(["apple", "mark", "og", "x"]);
    const noApple = refs().filter((b) => b.name !== "apple");
    const r = selectBoards(noApple, flags());
    expect(r.picks.map((p) => p.kind)).toEqual(["mark", "og", "x"]);
    expect(r.skipped).toEqual([]);
    expect(selectBoards(refs(), flags({ noFavicons: true })).picks.map((p) => p.kind)).toEqual(["og", "x"]);
  });

  it("explicit missing is an error; explicit name is used; ambiguous is an error", () => {
    const noApple = refs().filter((b) => b.name !== "apple");
    expect(() => selectBoards(noApple, flags({ apple: "touch", explicit: { mark: false, og: false, x: false, apple: true } }))).toThrow(/no artboard named 'touch' for --apple/);
    const withTouch = [...noApple, { index: 9, name: "touch" }];
    expect(selectBoards(withTouch, flags({ apple: "touch", explicit: { mark: false, og: false, x: false, apple: true } })).picks.some((p) => p.kind === "apple" && p.board.index === 9)).toBe(true);
    expect(() => selectBoards([...refs(), { index: 7, name: "APPLE" }, { index: 8, name: "Apple" }].filter((b) => b.name !== "apple"), flags())).toThrow(/ambiguous/);
  });

  it("a default-named apple listed in --responsive stays responsive only", () => {
    const kinds = selectBoards(refs(), flags({ responsive: ["apple"] })).picks.map((p) => p.kind);
    expect(kinds).not.toContain("apple");
    expect(kinds).toContain("responsive");
  });

  it("appleUsable: no pick, unknown size, square, not square", () => {
    const pick: Pick = { kind: "apple", board: { index: 3, name: "apple" } };
    expect(appleUsable(undefined, new Map())).toBe(false);
    expect(appleUsable(pick, new Map())).toBe(true);
    expect(appleUsable(pick, new Map([[3, { width: 180, height: 180 }]]))).toBe(true);
    expect(appleUsable(pick, new Map([[3, { width: 180, height: 90 }]]))).toBe(false);
  });

  it("planJobs takes only the apple-touch job from the apple board", () => {
    const { jobs } = planJobs(refs(), flags());
    const idx = (file: string): number => (jobs.find((j) => j.file === file)!.area as { index: number }).index;
    expect(idx("apple-touch-icon.png")).toBe(3);
    expect(jobs.find((j) => j.file === "apple-touch-icon.png")!.artboard).toBe("apple");
    for (const f of ["favicon-16.png", "icon-192.png", "icon.svg"]) expect(idx(f)).toBe(0);
    const bad = planJobs(refs(), flags(), new Map([[3, { width: 2, height: 1 }]])).jobs;
    expect(bad.find((j) => j.file === "apple-touch-icon.png")!.artboard).toBe("mark");
  });
});

describe("webassets with an apple artboard", () => {
  it("exports apple-touch-icon from the apple board and the rest from the mark", async () => {
    stub();
    const r = await runCommand(cmd, ARGS());
    expect(r.code, r.stdout).toBe(0);
    const scripts = exportScripts();
    const touch = scripts.filter((s) => s.includes("apple-touch-icon.png"));
    expect(touch).toHaveLength(1);
    expect(field(touch[0]!, "area").index).toBe(3);
    for (const s of scripts.filter((x) => x.includes("favicon-") || x.includes("icon-192") || x.includes("icon.svg"))) expect(field(s, "area").index).toBe(0);
    expect(probeCount()).toBe(4);
    expect(r.stdout).toContain("note: apple-touch-icon comes from artboard 'apple' (full bleed; iOS rounds the corners itself)");
    const rec = JSON.parse(readFileSync(join(out, "webassets.json"), "utf8"));
    expect(rec.files.find((f: { file: string }) => f.file === "apple-touch-icon.png").artboard).toBe("apple");
  });

  it("re-exports the apple board opaque when its first export has alpha", async () => {
    alpha = true;
    stub();
    const r = await runCommand(cmd, ARGS());
    expect(r.code, r.stdout).toBe(0);
    const touch = exportScripts().filter((s) => s.includes("apple-touch-icon.png"));
    expect(touch).toHaveLength(2);
    expect(field(touch[1]!, "area").index).toBe(3);
    expect(touch[1]).toContain("setTransparent(false)");
    expect(r.stdout).toContain("note: apple-touch-icon comes from artboard 'apple', exported opaque (iOS shows transparency as black); fill the artboard edge to edge");
  });

  it("without an apple board the run matches the old behaviour", async () => {
    boards = boards.slice(0, 3);
    stub();
    const r = await runCommand(cmd, ARGS());
    expect(r.code, r.stdout).toBe(0);
    expect(probeCount()).toBe(3);
    expect(r.stdout).toContain("note: apple-touch-icon uses the artboard fill as its ground; give the mark artboard a fill");
    expect(r.stdout).not.toContain("skipped[");
    const files = JSON.parse(readFileSync(join(out, "webassets.json"), "utf8")).files.map((f: { file: string }) => f.file);
    expect(files).toHaveLength(12);
    const touch = exportScripts().find((s) => s.includes("apple-touch-icon.png"))!;
    expect(field(touch, "area").index).toBe(0);
  });

  it("a non-square default apple board falls back to the mark with a note", async () => {
    boards[3] = { index: 3, name: "apple", w: 180, h: 90 };
    stub();
    const r = await runCommand(cmd, ARGS());
    expect(r.code, r.stdout).toBe(0);
    expect(r.stdout).toContain("note: artboard 'apple' is 180x90, not square; apple-touch-icon uses 'mark'");
    expect(field(exportScripts().find((s) => s.includes("apple-touch-icon.png"))!, "area").index).toBe(0);
  });

  it("a non-square explicit --apple board is a usage error", async () => {
    boards[3] = { index: 3, name: "touch", w: 180, h: 90 };
    stub();
    const r = await runCommand(cmd, ARGS(["--apple", "touch"]));
    expect(r.code).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("apple artboard 'touch' is 180x90, not square");
  });

  it("usage errors make no connection", async () => {
    stub();
    for (const extra of [["--apple", ""], ["--apple", "mark"], ["--apple", "OG"], ["--apple", "x", "--responsive", "x"]]) {
      expect((await runCommand(cmd, ARGS(extra))).code).not.toBe(0);
    }
    expect(server.calls).toHaveLength(0);
  });

  it("an explicit missing --apple fails after listing boards, with no export", async () => {
    stub();
    const r = await runCommand(cmd, ARGS(["--apple", "nope"]));
    expect(r.code).not.toBe(0);
    expect(exportScripts()).toHaveLength(0);
  });
});
