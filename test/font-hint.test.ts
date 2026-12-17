// The font hint: wording of fontMissingHelp, fontHint matching, and a `run` through the fake server.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fontMissingHelp } from "../src/affinity/font-hint.js";
import { make as makeRun } from "../src/commands/run.js";
import { fontHint } from "../src/commands/run-parts.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

const LINE2 = "a font installed while Affinity was running loads only after an Affinity restart: restart Affinity, then check again";
const LINE3 = "a font the operating system lists but Affinity does not may be one Affinity hides: check affinity-axi fonts --full and pick a listed font";
const LINE4 = "if it cannot be made available: outline the text where the font works (axiOutline, run --with-helpers) and reuse the curves, or use a font that affinity-axi fonts lists";

describe("fontMissingHelp", () => {
  it("names one font and its lower-case stem", () => {
    expect(fontMissingHelp(["Wix-Bold"])).toEqual([
      "install Wix-Bold on this machine as .ttf or .otf (a .woff or .woff2 web font cannot be installed), then check: affinity-axi fonts --grep wix",
      LINE2,
      LINE3,
      LINE4,
    ]);
  });
  it("no names gives 'the font' and <name>", () => {
    const [a, b, c, d] = fontMissingHelp([]);
    expect(a).toBe("install the font on this machine as .ttf or .otf (a .woff or .woff2 web font cannot be installed), then check: affinity-axi fonts --grep <name>");
    expect(b).toBe(LINE2);
    expect(c).toBe(LINE3);
    expect(d).toBe(LINE4);
  });
  it("names at most three of four fonts", () => {
    const out = fontMissingHelp(["A-1", "B-2", "C-3", "D-4"]);
    expect(out).toHaveLength(4);
    expect(out[0]).toContain("install A-1, B-2, C-3 on this machine");
    expect(out[0]).not.toContain("D-4");
    expect(out[0]).toContain("--grep a");
  });
});

describe("fontHint", () => {
  it("matches the axiFont exception text", () => {
    const h = fontHint("Error: axiFont: no font Wix-Bold; run: affinity-axi fonts");
    expect(h).toEqual(fontMissingHelp(["Wix-Bold"]));
  });
  it("is empty without a match", () => {
    expect(fontHint("TypeError: boom")).toEqual([]);
    expect(fontHint("")).toEqual([]);
  });
});

describe("run through the fake server", () => {
  let server: FakeServer;
  let root: string;
  const origUrl = process.env["AFFINITY_MCP_URL"];
  beforeEach(async () => {
    server = await startFakeServer();
    process.env["AFFINITY_MCP_URL"] = server.url;
    root = mkdtempSync(join(tmpdir(), "axi-fonthint-"));
  });
  afterEach(async () => {
    if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
    else process.env["AFFINITY_MCP_URL"] = origUrl;
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const script = (body: string): string => {
    const p = join(root, "s.js");
    writeFileSync(p, body);
    return p;
  };

  it("a missing font ends with both help lines", async () => {
    server.onScript("wixfont()", "Error: axiFont: no font Wix-Bold; run: affinity-axi fonts --grep wix\n    at s.js:1\n");
    const r = await runCommand(makeRun(fakeConnect()), [script("wixfont();\n")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("install Wix-Bold on this machine as .ttf or .otf");
    expect(r.stdout).toContain(LINE2);
  });

  it("no help line says a font is installed or not installed", () => {
    for (const l of fontMissingHelp(["Wix-Bold"]).slice(1)) expect(l).not.toMatch(/not installed|is installed/);
  });

  it("an ok run has no font help", async () => {
    const r = await runCommand(makeRun(fakeConnect()), [script("console.log('fine');\n")]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("on this machine as .ttf");
  });
});
