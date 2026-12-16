// `webassets --svg-name`: offline name check, head.html link, command output.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SVG_NAME, checkSvgName, headHtml, planJobs } from "../src/affinity/webassets.js";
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
  root = mkdtempSync(join(tmpdir(), "axi-wsn-"));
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

const field = (script: string, name: string): any => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(script)![1]!);

function stub(): void {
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
    writeFileSync(field(script, "outPath") as string, pngBuf(dim.width, dim.height));
    return "{}";
  });
}

const ARGS = (extra: string[] = []): string[] => ["current", "--out-dir", out, ...extra];

describe("checkSvgName", () => {
  it("accepts plain .svg names", () => {
    expect(checkSvgName("favicon.svg")).toBe("favicon.svg");
    expect(checkSvgName("Logo-2.SVG")).toBe("Logo-2.SVG");
    expect(DEFAULT_SVG_NAME).toBe("icon.svg");
  });

  it.each(["favicon", "a/b.svg", "..svg", "x.png", "", "a b.svg", 'a".svg', ".svg"])("rejects %j", (name) => {
    expect(() => checkSvgName(name)).toThrow(/--svg-name/);
  });
});

describe("svg name in planning and head.html", () => {
  it("planJobs names the SVG job from the flag", () => {
    const boards = BOARDS.map(({ index, name }) => ({ index, name }));
    const base = { mark: "mark", og: "og", x: "x-card", explicit: { mark: false, og: false, x: false }, responsive: [], noFavicons: false, spread: 0 };
    expect(planJobs(boards, { ...base, svgName: "favicon.svg" }).jobs.filter((j) => j.preset === "SVG (for export)").map((j) => j.file)).toEqual(["favicon.svg"]);
    expect(planJobs(boards, base).jobs.filter((j) => j.preset === "SVG (for export)").map((j) => j.file)).toEqual(["icon.svg"]);
  });

  it("headHtml links the custom name and nothing when there is no icon svg", () => {
    const w = (file: string, role = "icon") => ({ role, file, size: "", bytes: 1 });
    expect(headHtml([w("favicon.svg")], "/s/")).toContain('<link rel="icon" type="image/svg+xml" href="/s/favicon.svg">');
    expect(headHtml([w("favicon-32.png", "favicon")], "/")).not.toContain("svg+xml");
  });
});

describe("webassets --svg-name", () => {
  it("writes favicon.svg instead of icon.svg and links it", async () => {
    stub();
    const r = await runCommand(cmd, ARGS(["--svg-name", "favicon.svg"]));
    expect(r.code, r.stdout).toBe(0);
    expect(existsSync(join(out, "favicon.svg"))).toBe(true);
    expect(existsSync(join(out, "icon.svg"))).toBe(false);
    expect(existsSync(join(out, "favicon.ico"))).toBe(true);
    expect(readFileSync(join(out, "head.html"), "utf8")).toContain('href="/favicon.svg"');
    const rec = JSON.parse(readFileSync(join(out, "webassets.json"), "utf8"));
    expect(rec.files.find((f: { file: string }) => f.file === "favicon.svg").role).toBe("icon");
  });

  it("is a usage error with a bad name or --no-favicons, before any connection", async () => {
    stub();
    for (const extra of [["--svg-name", "favicon"], ["--svg-name", "a.svg", "--no-favicons"], ["--svg-name", "a/b.svg"]]) {
      const r = await runCommand(cmd, ARGS(extra));
      expect(r.code).not.toBe(0);
    }
    expect(server.calls).toHaveLength(0);
  });
});
