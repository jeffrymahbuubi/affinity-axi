// export --svg-clean, --svg-no-background, --svg-current-color: the cleaner runs on each finished work file before it lands.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make as makeExportModule } from "../src/commands/export.js";
import { manifestPath, readManifest } from "../src/affinity/manifest.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP, FIXTURE_UUID } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import { slash } from "./helpers/paths.js";

const exportCmd = makeExportModule(fakeConnect()).export;
const FIXTURE = readFileSync(join(__dirname, "fixtures", "svg", "artboard-offset.svg"), "utf8");
const TWO_COLOUR = FIXTURE.replace(
  'style="fill:rgb(76,141,255);"/>',
  'style="fill:rgb(76,141,255);"/><path id="dot" d="M1300,100L1310,100L1310,110Z" style="fill:rgb(200,10,10);"/>',
);
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];
let server: FakeServer;
let root: string;
let desktop: string;
let body: (out: string) => string | Buffer;
let outs: string[];
let boards: string[];
let pages: boolean;

const argOf = (script: string, name: string): unknown => JSON.parse(new RegExp(`const ${name} = (.*);`).exec(script)![1]!);
const calls = (): number => server.calls.length;
const pageOf = (p: string, k: number): string => join(dirname(p), `${basename(p, extname(p))}_${k}${extname(p)}`);

beforeEach(async () => {
  body = () => FIXTURE;
  outs = [];
  boards = ["mark"];
  pages = false;
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-svgclean-"));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
  mkdirSync(join(root, "work"));
  process.chdir(join(root, "work"));
  server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG", "SVG (for export)"]));
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript(
    "affinity-axi:list-documents",
    JSON.stringify({ current: FIXTURE_UUID, documents: [{ uuid: FIXTURE_UUID, title: "doc.af", dirty: false, units: "Pixel", path: join(desktop, "doc.af") }] }),
  );
  server.onScript("affinity-axi:list-artboards", () => JSON.stringify({ spreads: 1, artboards: boards.map((name, index) => ({ index, name })) }));
  const write = (script: string): string => {
    const out = argOf(script, "outPath") as string;
    outs.push(out);
    if (pages) for (const k of [1, 2]) writeFileSync(pageOf(out, k), body(out));
    else writeFileSync(out, body(out));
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

const PRESET = "SVG (for export)";
const CLEAN_LINE = "svg_clean: cleaned (offset -1180,0; styles 3; boilerplate)";

describe("export --svg-clean", () => {
  it("without a flag the file is byte-identical to what Affinity wrote and nothing is reported", async () => {
    const target = join(desktop, "a.svg");
    const r = await runCommand(exportCmd, ["current", PRESET, target, "--artboard", "mark", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(readFileSync(target, "utf8")).toBe(FIXTURE);
    expect(r.stdout).not.toContain("svg_clean");
    expect(r.stdout).toContain(`bytes: ${statSync(target).size}`);
  });

  it("cleans a single artboard and reports the cleaned size", async () => {
    const target = join(desktop, "a.svg");
    const r = await runCommand(exportCmd, ["current", PRESET, target, "--artboard", "mark", "--svg-clean", "--no-alt"]);
    expect(r.code).toBe(0);
    const text = readFileSync(target, "utf8");
    expect(text).not.toContain("transform");
    expect(text).not.toContain("DOCTYPE");
    expect(text).toContain("M376,275.984L376,344C376,383.738 343.738,416 304,416");
    expect(text.length).toBeLessThan(FIXTURE.length);
    expect(r.stdout).toContain(CLEAN_LINE);
    expect(r.stdout).toContain(`bytes: ${statSync(target).size}`);
    expect(readdirSync(desktop).filter((n) => n.includes("axi-tmp"))).toEqual([]);
  });

  it("--svg-no-background and --svg-current-color alone also clean", async () => {
    const a = join(desktop, "a.svg");
    const b = join(desktop, "b.svg");
    const ra = await runCommand(exportCmd, ["current", PRESET, a, "--artboard", "mark", "--svg-no-background", "--no-alt"]);
    expect(ra.code).toBe(0);
    expect(readFileSync(a, "utf8")).not.toContain("<rect");
    expect(ra.stdout).toContain("background rgb(242,245,249)");
    const rb = await runCommand(exportCmd, ["current", PRESET, b, "--artboard", "mark", "--svg-current-color", "--no-alt"]);
    expect(rb.code).toBe(0);
    expect(rb.stdout).toContain("kept currentColor: 2 colours");
  });

  it("--brief prints the svg_clean pair", async () => {
    const r = await runCommand(exportCmd, ["current", PRESET, join(desktop, "a.svg"), "--artboard", "mark", "--svg-clean", "--brief"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(CLEAN_LINE);
  });

  it("--all-artboards counts the results and names the file that kept something", async () => {
    boards = ["a", "b", "c"];
    body = (out) => (basename(out).startsWith("b.") || out.includes("b.axi-tmp") ? TWO_COLOUR : FIXTURE);
    const r = await runCommand(exportCmd, ["current", PRESET, join(desktop, "{name}.svg"), "--all-artboards", "--svg-no-background", "--svg-current-color", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("svg_clean: 2 cleaned, 1 partial");
    expect(r.stdout).toMatch(/svg_kept: b\.svg: currentColor: 2 colours/);
    expect(r.stdout).not.toContain("a.svg: ");
    for (const n of ["a", "b", "c"]) expect(existsSync(join(desktop, `${n}.svg`))).toBe(true);
    expect(readFileSync(join(desktop, "a.svg"), "utf8")).toContain("currentColor");
  });

  it("a dot-folder target is reported by its real name, never the temp name", async () => {
    boards = ["a", "b"];
    body = () => (outs.length === 2 ? TWO_COLOUR : FIXTURE); // temp names are random: the second export is board b
    const dir = join(desktop, ".work", "icons");
    const r = await runCommand(exportCmd, ["current", PRESET, join(dir, "{name}.svg"), "--all-artboards", "--svg-no-background", "--svg-current-color", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(outs.every((o) => dirname(o) === desktop && basename(o).startsWith("affinity-axi-export-"))).toBe(true);
    expect(readFileSync(join(dir, "a.svg"), "utf8")).not.toContain("transform");
    expect(r.stdout).not.toContain("affinity-axi-export-");
    expect(r.stdout).toContain(`${slash(join(dir, "a.svg"))},`);
    expect(r.stdout).toMatch(/svg_kept: b\.svg: currentColor: 2 colours/);
    expect(r.stdout).toContain("svg_clean: 1 cleaned, 1 partial");
    expect(readdirSync(desktop)).toEqual([".work"]);
  });

  it("a single dot-folder file reports the cleaned bytes", async () => {
    const target = join(desktop, ".work", "x.svg");
    const r = await runCommand(exportCmd, ["current", PRESET, target, "--svg-clean", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(CLEAN_LINE);
    expect(r.stdout).toContain(`bytes: ${statSync(target).size}`);
  });

  it("page files of a multi-page export are each cleaned and reported against their final names", async () => {
    pages = true;
    const target = join(desktop, "p.svg");
    const r = await runCommand(exportCmd, ["current", PRESET, target, "--svg-clean", "--no-alt"]);
    expect(r.code).toBe(0);
    for (const k of [1, 2]) expect(readFileSync(pageOf(target, k), "utf8")).not.toContain("transform");
    expect(r.stdout).toContain("svg_clean: 2 cleaned");
    expect(r.stdout).not.toContain("axi-tmp");
  });

  it("an .svg path is required: exit 2 before connecting", async () => {
    const before = calls();
    const r = await runCommand(exportCmd, ["current", "PNG", join(desktop, "a.png"), "--svg-clean"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("--svg-clean needs an .svg output path");
    expect(calls()).toBe(before);
    expect(server.requests.length).toBe(0);
  });

  it("a file that is not SVG is exported untouched, exit 0, with an unparsed line", async () => {
    body = () => "not an svg at all";
    const target = join(desktop, "n.svg");
    const r = await runCommand(exportCmd, ["current", PRESET, target, "--svg-clean", "--no-alt"]);
    expect(r.code).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("not an svg at all");
    expect(r.stdout).toMatch(/svg_clean: unparsed \(kept unparsed: /);
  });

  it("a saved document still gets its manifest entry, with the cleaned bytes", async () => {
    writeFileSync(manifestPath(join(desktop, "doc.af")), JSON.stringify({ schema: "affinity-axi/manifest/1", file: "doc.af", exports: [] }));
    const target = join(desktop, "m.svg");
    const r = await runCommand(exportCmd, ["current", PRESET, target, "--svg-clean", "--no-alt"]);
    expect(r.code).toBe(0);
    const m = readManifest(join(desktop, "doc.af"))!;
    expect(m.exports.map((e: { path: string; bytes: number }) => [e.path, e.bytes])).toEqual([[target, statSync(target).size]]);
  });
});
