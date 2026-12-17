// `run --lint`: save, lint, export, close; lint errors skip the export only. Fake MCP server;
// the "Desktop" is a temp folder returned by the app-info stub.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make as makeRun } from "../src/commands/run.js";
import { TransportError } from "../src/mcp/client.js";
import type { Inventory, InventoryNode } from "../src/affinity/manifest-types.js";
import type { ConnectFn } from "../src/mcp/types.js";
import { fastLeftOpen } from "./helpers/left-open-fast.js";
import { slash } from "./helpers/paths.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP, FIXTURE_PRESETS } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

type Box = [number, number, number, number];
const N1 = { uuid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", title: "Untitled", dirty: true, units: "px", path: "" };
const KIT = resolve("examples/_brand/brand.json");

let server: FakeServer;
let root: string;
let desktop: string;
let afterDocs: Array<typeof N1> = [];
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];

const board: InventoryNode = { path: "0/0", type: "Artboard", name: "ig-square", box: [0, 0, 1080, 1080] as Box, visible: true, fill: "#FFFFFF" };
const text = (size: number, fill: string): InventoryNode => ({
  path: "0/0/0", type: "ArtText", name: "", box: [100, 100, 400, 200] as Box, visible: true, artboard: "ig-square", text: "Hello", font: `Helvetica ${size}`, fill,
});
const inv = (...nodes: InventoryNode[]): Inventory => ({
  at: "2026-12-17T00:00:00.000Z",
  doc: { uuid: N1.uuid, title: "Untitled", path: "", units: "Pixel", width: 1080, height: 1080, dpi: 72 },
  artboards: [{ name: "ig-square", path: "0/0", box: [0, 0, 1080, 1080] }],
  nodes: [board, ...nodes],
  counts: { nodes: nodes.length + 1, named: 0, text: nodes.length, images: 0 },
});
const CLEAN = inv(text(40, "#000000"));
const ERROR = inv(text(40, "#FFFFFF"));
const WARN = inv(text(12, "#000000"));
const withFont = (i: Inventory): Inventory => ({ ...i, missingFonts: [{ font: "Fancy-Bold", nodes: ["0/0/0"] }] });
const OFFKIT = inv({ path: "0/0/1", type: "Shape", name: "pill", box: [10, 10, 50, 50] as Box, visible: true, artboard: "ig-square", fill: "#FF00AA" });

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-runlint-"));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
  process.chdir(root);
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(FIXTURE_PRESETS));
  afterDocs = [N1];
  let n = 0;
  server.onScript("affinity-axi:list-documents", () => JSON.stringify({ current: null, documents: ++n === 1 ? [] : afterDocs }));
});

afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const scripts = (): string[] => server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"]));
const count = (mark: string): number => scripts().filter((s) => s.includes(mark)).length;
const outPathOf = (s: string): string => JSON.parse(/const outPath = (".*");/.exec(s)![1]!) as string;
const exec = (args: string[]) => runCommand(makeRun(fakeConnect()), args);
const lastIndex = (mark: string): number => scripts().findIndex((s) => s.includes(mark));

function script(body: string): string {
  const p = join(root, "s.js");
  writeFileSync(p, body);
  return p;
}
function reporting(uuid = N1.uuid): string {
  server.onScript("REPORT_RUNLINT", `working\n{"uuid":"${uuid}"}\n`);
  return script("/* REPORT_RUNLINT */\n");
}
function stubInspect(i: Inventory): void {
  server.onScript("affinity-axi:inspect", JSON.stringify(i));
}
function stubSave(): void {
  server.onScript("affinity-axi:doc-save", (s) => {
    writeFileSync(outPathOf(s), "af");
    return JSON.stringify({ status: "saved", uuid: "x", path: outPathOf(s), dirty: false });
  });
}
function stubExport(): void {
  server.onScript("affinity-axi:export", (s) => {
    writeFileSync(outPathOf(s), Buffer.from("png"));
    return JSON.stringify({ exported: "x" });
  });
  server.onScript("affinity-axi:area-export", (s) => {
    writeFileSync(outPathOf(s), Buffer.from("png"));
    return JSON.stringify({ exported: "x" });
  });
}
const stubClose = (dirtyUnlessSaved: boolean): void => {
  let saved = false;
  server.onScript("affinity-axi:doc-save", (s) => {
    saved = true;
    writeFileSync(outPathOf(s), "af");
    return JSON.stringify({ status: "saved", uuid: "x", path: outPathOf(s), dirty: false });
  });
  server.onScript("affinity-axi:doc-close", () => JSON.stringify({ status: dirtyUnlessSaved && !saved ? "dirty" : "closed", uuid: N1.uuid }));
};

describe("run --lint", () => {
  it("--lint alone is a finish: lints, closes nothing, exports nothing", async () => {
    stubInspect(CLEAN);
    const r = await exec([reporting(), "--lint"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`doc: ${N1.uuid}`);
    expect(r.stdout).toContain("lint: clean (2 nodes checked)");
    expect(r.stdout).not.toContain("lintSummary");
    expect(count("affinity-axi:inspect")).toBe(1);
    expect(count("affinity-axi:doc-close") + count("affinity-axi:doc-save") + count("affinity-axi:export")).toBe(0);
  });

  it("clean: save, lint, export, close in that order; the inventory after the save is reused", async () => {
    stubInspect(CLEAN);
    stubSave();
    stubExport();
    server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "closed", uuid: N1.uuid }));
    const af = join(desktop, "x.af");
    const png = join(desktop, "x.png");
    const r = await exec([reporting(), "--save", af, "--lint", "--export", "PNG", "--out", png, "--close"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("lint: clean");
    expect(r.stdout).toContain("closed: true");
    expect(count("affinity-axi:inspect")).toBe(1);
    const order = ["affinity-axi:doc-save", "affinity-axi:inspect", "affinity-axi:export", "affinity-axi:doc-close"].map(lastIndex);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(existsSync(png)).toBe(true);
  });

  it("errors with --save --export --close: saved, no export call, closed, both lines, exit 1, path help", async () => {
    stubInspect(ERROR);
    stubSave();
    stubExport();
    server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "closed", uuid: N1.uuid }));
    const af = join(desktop, "x.af");
    const png = join(desktop, "x.png");
    const r = await exec([reporting(), "--save", af, "--lint", "--export", "PNG", "--out", png, "--close"]);
    expect(r.code).toBe(1);
    expect(existsSync(af)).toBe(true);
    expect(existsSync(png)).toBe(false);
    expect(count("affinity-axi:export") + count("affinity-axi:area-export")).toBe(0);
    expect(count("affinity-axi:doc-close")).toBe(1);
    expect(r.stdout).toContain("lint[1]{severity,check,node,detail}:");
    expect(r.stdout).toContain("lintSummary: 1 errors, 0 warnings");
    expect(r.stdout).toContain("closed: true");
    expect(r.stdout).toContain("finish: failed at lint: 1 lint error; the export was skipped");
    expect(r.stdout.indexOf("closed: true")).toBeLessThan(r.stdout.indexOf("finish: failed at lint"));
    expect(r.stdout).toContain(`affinity-axi lint ${slash(af)}`);
    expect(r.stdout).toContain(`affinity-axi doc open ${slash(af)}`);
  });

  it("errors without --export: the failure line has no export part and the help names the open document", async () => {
    stubInspect(ERROR);
    const r = await exec([reporting(), "--lint"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("finish: failed at lint: 1 lint error\n");
    expect(r.stdout).toContain("affinity-axi lint AAAAAAAA");
    expect(r.stdout).toContain("affinity-axi inspect AAAAAAAA --named");
  });

  it("errors without --save and with --close: the close step fails as dirty and both failures print", async () => {
    stubInspect(ERROR);
    stubClose(true);
    const r = await exec([reporting(), "--lint", "--close"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`finish: failed at close: document ${N1.uuid} has unsaved changes; add --save <path>.af`);
    expect(r.stdout).toContain("finish: failed at lint: 1 lint error");
    expect(count("affinity-axi:doc-save")).toBe(0);
  });

  it("warnings only do not block: the export runs, exit 0, the summary is printed", async () => {
    stubInspect(WARN);
    stubExport();
    const png = join(desktop, "w.png");
    const r = await exec([reporting(), "--lint", "--export", "PNG", "--out", png]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("lintSummary: 0 errors, 1 warnings");
    expect(r.stdout).toContain("exported:");
    expect(existsSync(png)).toBe(true);
  });

  it("a failed script is skipped: no lint, finish: skipped", async () => {
    stubInspect(ERROR);
    server.onScript("FAILING_SCRIPT", "TypeError: boom\n    at s.js:1\n");
    const r = await exec([script("/* FAILING_SCRIPT */\n"), "--lint"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("finish: skipped (the run did not succeed)");
    expect(count("affinity-axi:inspect")).toBe(0);
  });

  it("no uuid to name: the existing failure with step lint", async () => {
    stubInspect(CLEAN);
    server.onScript("NOUUID_SCRIPT", "nothing useful\n");
    afterDocs = [N1, { ...N1, uuid: "BBBBBBBB-BBBB-CCCC-DDDD-EEEEEEEEEEEE", title: "Untitled 2" }];
    const r = await exec([script("/* NOUUID_SCRIPT */\n"), "--lint"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("finish: failed at lint: cannot tell which document to finish");
    expect(count("affinity-axi:inspect")).toBe(0);
  });

  it("an inspect that fails is failed at lint and stops the rest", async () => {
    server.onScript("affinity-axi:inspect", "TypeError: inspect broke\n    at i:1\n");
    stubSave();
    stubExport();
    server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "closed", uuid: N1.uuid }));
    const af = join(desktop, "f.af");
    const r = await exec([reporting(), "--lint", "--export", "PNG", "--out", join(desktop, "f.png"), "--close"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("finish: failed at lint: inspecting the document failed");
    expect(count("affinity-axi:export") + count("affinity-axi:area-export") + count("affinity-axi:doc-close")).toBe(0);
    expect(existsSync(af)).toBe(false);
  });

  it("the kit from --brand reaches the lint: an off-kit colour is reported", async () => {
    stubInspect(OFFKIT);
    const r = await exec([reporting(), "--lint", "--brand", KIT]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("off-kit");
    expect(r.stdout).toContain("#FF00AA");
  });

  it("a transport error during the lint still reaches run's recovery", async () => {
    const restore = fastLeftOpen();
    onTestFinished(restore);
    stubInspect(CLEAN);
    const failing: ConnectFn = async (o) => {
      const c = await fakeConnect()(o);
      const orig = c.callTool.bind(c);
      c.callTool = (n, a, opts) => (String(a["script"] ?? "").includes("affinity-axi:inspect") ? Promise.reject(new TransportError("connection lost")) : orig(n, a, opts));
      return c;
    };
    const r = await runCommand(makeRun(failing), [reporting(), "--lint"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("recovery:");
  });

  it("a missing-font warning with --export: exit 0, the export ran, the font help is printed", async () => {
    stubInspect(withFont(CLEAN));
    stubExport();
    const png = join(desktop, "m.png");
    const r = await exec([reporting(), "--lint", "--export", "PNG", "--out", png]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("font-missing");
    expect(existsSync(png)).toBe(true);
    expect(r.stdout).toContain("fonts --grep");
  });

  it("a missing-font warning alone keeps the default run help beside the font help", async () => {
    stubInspect(withFont(CLEAN));
    const r = await exec([reporting(), "--lint"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("fonts --grep");
    expect(r.stdout).toContain("affinity-axi render AAAAAAAA");
  });

  it("a missing font and a failing export step: the font help is still printed", async () => {
    stubInspect(withFont(CLEAN));
    // no export stub: the export script produces no file, so the step fails
    const r = await exec([reporting(), "--lint", "--export", "PNG", "--out", join(desktop, "n.png")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("finish: failed at export");
    expect(r.stdout).toContain("fonts --grep");
  });

  it("no font help when no font is missing", async () => {
    stubInspect(WARN);
    const r = await exec([reporting(), "--lint"]);
    expect(r.stdout).not.toContain("fonts --grep");
  });

  it("lint errors with --save and no --close: no export help, doc close present", async () => {
    stubInspect(ERROR);
    stubSave();
    const r = await exec([reporting(), "--save", join(desktop, "k.af"), "--lint"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("affinity-axi doc close AAAAAAAA");
    expect(r.stdout).toContain("affinity-axi inspect AAAAAAAA --named");
    expect(r.stdout).not.toMatch(/affinity-axi export /);
  });

  it("--lint is in the run help", async () => {
    const mod = makeRun(fakeConnect());
    expect(mod.spec.flags?.some((f) => f.name === "lint")).toBe(true);
  });
});
