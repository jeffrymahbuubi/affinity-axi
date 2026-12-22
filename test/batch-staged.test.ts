// `batch --out-dir` inside a dot-folder: the template writes into a Desktop stage folder and Node moves
// the files after each record. Fake MCP server; the Desktop is a temp folder (never the real one).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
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
import { make } from "../src/commands/batch.js";
import { TransportError } from "../src/mcp/client.js";
import type { ConnectFn } from "../src/mcp/types.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP } from "./fake-mcp/fixtures.js";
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
function stampedPng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(100, 0);
  ihdr.writeUInt32BE(50, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const xmp = "XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta><dc:creator><rdf:Seq><rdf:li>account-handle</rdf:li></rdf:Seq></dc:creator></x:xmpmeta>";
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("iCCP", Buffer.from("sRGB\0\0profile")), chunk("iTXt", Buffer.from(xmp)), chunk("IDAT", Buffer.from([1, 2, 3, 4])), chunk("IEND", Buffer.alloc(0))]);
}

const TEMPLATE = "/* TEMPLATE_MARK */\nconst d = axiDoc(10, 10);\nconsole.log(JSON.stringify({uuid: String(d.sessionUuid)}));\n";
const argsOf = (script: string): Record<string, unknown> => JSON.parse(/const ARGS = (.*?); /.exec(script)![1]!) as Record<string, unknown>;
const uuidFor = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const stageDirs = (desktop: string): string[] => readdirSync(desktop).filter((n) => n.startsWith("affinity-axi-stage-"));

let server: FakeServer;
let root: string;
let work: string;
let desktop: string;
let out: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-batch-staged-"));
  work = join(root, "work");
  desktop = join(root, "Desktop");
  mkdirSync(work);
  mkdirSync(desktop);
  out = join(desktop, ".out");
  process.chdir(work);
  fakeStuck.paths = [];
  fakeStuck.calls = 0;
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
});

afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const write = (name: string, body: string): string => {
  const p = join(work, name);
  writeFileSync(p, body);
  return p;
};
const data = (keys: string[]): string => write("d.json", JSON.stringify(keys.map((slug) => ({ slug }))));

/** The template writes <outBase>.png (stamped) and returns a uuid; `extra` adds more files. */
function stubTemplate(seen: string[] = [], extra?: (args: Record<string, unknown>) => void): void {
  let n = 0;
  server.onScript("TEMPLATE_MARK", (script) => {
    const args = argsOf(script);
    seen.push(String(args["outDir"]));
    writeFileSync(`${String(args["outBase"])}.png`, stampedPng());
    extra?.(args);
    return JSON.stringify({ uuid: uuidFor(++n), key: args["key"] });
  });
}

describe("batch --out-dir in a dot-folder", () => {
  it("the template sees a Desktop stage folder; files land in the dot-folder, stripped, and the stage folder is gone", async () => {
    const seen: string[] = [];
    stubTemplate(seen);
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a", "b"]), "--key", "slug", "--out-dir", out]);
    expect(r.code).toBe(0);
    expect(seen).toHaveLength(2);
    for (const d of seen) expect(d).toMatch(/affinity-axi-stage-[0-9a-f]{6}$/);
    expect(seen[0]!.replace(/\\/g, "/").startsWith(desktop.replace(/\\/g, "/"))).toBe(true);
    expect(readdirSync(out).sort()).toEqual(["a.png", "b.png"]);
    expect(readFileSync(join(out, "a.png")).includes("iTXt")).toBe(false);
    expect(r.stdout).toContain("cleaned: 2");
    expect(r.stdout).toMatch(/staged: --out-dir is in a dot-folder, so files go through a temp location on the Desktop; 2 written by the template were moved/);
    expect(r.stdout).not.toContain("leftover:");
    expect(stageDirs(desktop)).toEqual([]);
    expect(readdirSync(desktop)).toEqual([".out"]);
  });

  it("sweeps once per batch and names an old temp file it could not delete once, in leftover:", async () => {
    stubTemplate();
    fakeStuck.paths = [join(desktop, "affinity-axi-export-aaaaaa.png")];
    server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
    server.onScript("affinity-axi:export", (s) => {
      writeFileSync(JSON.parse(/const outPath = (".*");/.exec(s)![1]!) as string, stampedPng());
      return JSON.stringify({ exported: "x" });
    });
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a", "b", "c"]), "--key", "slug", "--out-dir", out, "--export", "PNG"]);
    expect(fakeStuck.calls).toBe(1);
    expect(r.stdout.match(/affinity-axi-export-aaaaaa\.png/g)).toHaveLength(1);
    expect(r.stdout).toMatch(/leftover: .*affinity-axi-export-aaaaaa\.png \(could not be removed while Affinity holds them/);
  });

  it("--export PNG with a dot-folder --out-dir lands the export there", async () => {
    stubTemplate();
    server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
    server.onScript("affinity-axi:export", (s) => {
      writeFileSync(JSON.parse(/const outPath = (".*");/.exec(s)![1]!) as string, stampedPng());
      return JSON.stringify({ exported: "x" });
    });
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", out, "--export", "PNG"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("exported: 1");
    expect(existsSync(join(out, "a.png"))).toBe(true);
    expect(r.stdout).not.toContain("affinity-axi-export-");
    expect(readdirSync(desktop)).toEqual([".out"]);
  });

  it("--on-exists skip reads the real dot-folder", async () => {
    stubTemplate();
    mkdirSync(out);
    writeFileSync(join(out, "a.png"), "keep");
    server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", out, "--export", "PNG", "--on-exists", "skip"]);
    expect(r.stdout).toContain("exists: kept (--on-exists skip)");
    expect(server.calls.some((c) => String(c.args["script"] ?? "").includes("TEMPLATE_MARK"))).toBe(false);
    expect(readFileSync(join(out, "a.png"), "utf8")).toBe("keep");
  });

  it("a failing record lands nothing new and the batch goes on with --continue-on-error", async () => {
    let n = 0;
    server.onScript("TEMPLATE_MARK", (script) => {
      const args = argsOf(script);
      if (args["key"] === "a") return "building...\nError: boom\n    at main:3:1";
      writeFileSync(`${String(args["outBase"])}.png`, stampedPng());
      return JSON.stringify({ uuid: uuidFor(++n), key: args["key"] });
    });
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a", "b"]), "--key", "slug", "--out-dir", out, "--continue-on-error"]);
    expect(r.code).toBe(1);
    expect(readdirSync(out)).toEqual(["b.png"]);
    expect(stageDirs(desktop)).toEqual([]);
  });

  it("a rejected call keeps the stage folder and prints leftover:", async () => {
    stubTemplate();
    let templates = 0;
    const connect: ConnectFn = async (o) => {
      const c = await fakeConnect()(o);
      const orig = c.callTool.bind(c);
      c.callTool = (name, a, opts) => (String(a["script"] ?? "").includes("TEMPLATE_MARK") && ++templates === 2 ? Promise.reject(new TransportError("tools/call timed out after 3000 ms")) : orig(name, a, opts));
      return c;
    };
    const r = await runCommand(make(connect), [write("t.js", TEMPLATE), "--data", data(["a", "b"]), "--key", "slug", "--out-dir", out, "--continue-on-error"]);
    expect(r.code).toBe(1);
    expect(stageDirs(desktop)).toHaveLength(1);
    expect(r.stdout).toMatch(/leftover: .*affinity-axi-stage-[0-9a-f]{6}.*a timed-out script may still write there/);
    expect(existsSync(join(out, "a.png"))).toBe(true);
  });

  it(".af files the template wrote are not moved and are named", async () => {
    stubTemplate([], (args) => writeFileSync(`${String(args["outBase"])}.af`, "af"));
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", out]);
    // The row note is cut at 200 characters, so with a long temp path only its start is sure; the leftover: line names the stage folder.
    expect(r.stdout).toMatch(/[,"]1 \.af left in /);
    expect(r.stdout).toMatch(/leftover: .*affinity-axi-stage-[0-9a-f]{6} \(/);
    expect(existsSync(join(out, "a.af"))).toBe(false);
    expect(existsSync(join(out, "a.png"))).toBe(true);
    const dirs = stageDirs(desktop);
    expect(dirs).toHaveLength(1);
    expect(existsSync(join(desktop, dirs[0]!, "a.af"))).toBe(true);
    expect(r.stdout).toContain("leftover:");
  });

  it("a visible --out-dir is unchanged: no stage folder, no staged: line, ARGS.outDir is the real folder", async () => {
    const seen: string[] = [];
    stubTemplate(seen);
    const vis = join(desktop, "out");
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", vis]);
    expect(r.code).toBe(0);
    expect(seen[0]!.replace(/\\/g, "/")).toBe(vis.replace(/\\/g, "/"));
    expect(r.stdout).not.toContain("staged:");
    expect(stageDirs(desktop)).toEqual([]);
  });
});

describe("batch --out-dir in a dot-folder never touches what was already there", () => {
  const seed = (): string => {
    mkdirSync(out);
    const f = join(out, "old.png");
    writeFileSync(f, stampedPng());
    return f;
  };

  it("a run that fails before the stage folder exists leaves the folder and its files alone", async () => {
    const before = stampedPng();
    // a Desktop inside a hidden folder: stagedDirFor refuses after the stage object exists but before its folder does
    const hiddenDesktop = join(root, ".hidden-desk");
    mkdirSync(hiddenDesktop);
    server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop: hiddenDesktop }));
    const o = join(hiddenDesktop, ".out");
    mkdirSync(o);
    writeFileSync(join(o, "old.png"), before);
    stubTemplate();
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", o]);
    expect(r.code).not.toBe(0);
    expect(readFileSync(join(o, "old.png")).equals(before)).toBe(true);
    expect(readdirSync(o)).toEqual(["old.png"]);
  });

  it("a run that fails after the stage folder exists leaves the folder and its files alone (stamp included)", async () => {
    const old = seed();
    const before = readFileSync(old);
    server.onScript("TEMPLATE_MARK", () => {
      throw new Error("never reached: replaced below");
    });
    const connect: ConnectFn = async (o) => {
      const c = await fakeConnect()(o);
      const orig = c.callTool.bind(c);
      c.callTool = (name, a, opts) => (String(a["script"] ?? "").includes("TEMPLATE_MARK") ? Promise.reject(new TransportError("tools/call timed out after 3000 ms")) : orig(name, a, opts));
      return c;
    };
    const r = await runCommand(make(connect), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", out]);
    expect(r.code).toBe(1);
    expect(readdirSync(out)).toEqual(["old.png"]);
    expect(readFileSync(old).equals(before)).toBe(true);
  });

  it("a successful run does not strip or change files that were already in the dot-folder", async () => {
    const old = seed();
    const before = readFileSync(old);
    stubTemplate();
    const r = await runCommand(make(fakeConnect()), [write("t.js", TEMPLATE), "--data", data(["a"]), "--key", "slug", "--out-dir", out]);
    expect(r.code).toBe(0);
    expect(readFileSync(old).equals(before)).toBe(true);
    expect(readdirSync(out).sort()).toEqual(["a.png", "old.png"]);
  });
});
