// `fill --timing`: a steps cell per row and a timing list after the summary; without the flag nothing changes.
// Fake MCP server; all files live under a temp folder.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApplyReply } from "../src/affinity/fill-script.js";
import { parseArgs } from "../src/cli/args.js";
import { make } from "../src/commands/fill.js";
import { AxiError, renderError } from "../src/output/errors.js";
import { parseToon } from "../src/output/toon.js";
import { fakeConnect } from "./fake-mcp/client.js";
import { FIXTURE_APP } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

let server: FakeServer;
let root: string;
let work: string;
let desktop: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];
const origHome = process.env["AFFINITY_AXI_HOME"];
const fill = make(fakeConnect());

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-fill-timing-"));
  work = join(root, "work");
  desktop = join(root, "Desktop");
  mkdirSync(work);
  mkdirSync(desktop);
  process.env["AFFINITY_AXI_HOME"] = join(root, "home");
  process.chdir(work);
});
afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  if (origHome === undefined) delete process.env["AFFINITY_AXI_HOME"];
  else process.env["AFFINITY_AXI_HOME"] = origHome;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

const OK_REPLY: ApplyReply = { applied: ["headline"], unknown: [], duplicate: [], mismatch: [], slots: ["slot:headline"], notes: [] };
const REFUSED: ApplyReply = { applied: [], unknown: ["nope"], duplicate: [], mismatch: [], slots: ["slot:headline"], notes: [] };
const uuidFor = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const quoted = (script: string, name: string): string => JSON.parse(new RegExp(`const ${name} = (".*");`).exec(script)![1]!) as string;
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([1, 2, 3, 4])), chunk("IEND", Buffer.alloc(0))]);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function run(args: string[]): Promise<{ code: number; out: string }> {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => {
    chunks.push(String(s));
    return true;
  }) as typeof process.stdout.write;
  let code: number;
  try {
    code = await fill.run(parseArgs(args, fill.spec));
  } catch (err) {
    if (!(err instanceof AxiError)) throw err;
    chunks.push(renderError(err) + "\n");
    code = err.exitCode;
  } finally {
    process.stdout.write = write;
  }
  return { code, out: chunks.join("") };
}

function stub(o: { apply?: (n: number) => ApplyReply; openMs?: number; saveMs?: number } = {}): void {
  let opens = 0;
  let applies = 0;
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
  server.onScript("affinity-axi:fill-open", async () => {
    opens += 1;
    if (o.openMs) await sleep(o.openMs);
    return JSON.stringify({ status: "loaded", uuid: uuidFor(opens) });
  });
  server.onScript("affinity-axi:fill-apply", () => JSON.stringify(o.apply ? o.apply(++applies) : OK_REPLY));
  server.onScript("affinity-axi:doc-save", async (script) => {
    if (o.saveMs) await sleep(o.saveMs);
    const path = quoted(script, "outPath");
    writeFileSync(path, `af:${path}`);
    return JSON.stringify({ status: "saved", uuid: "x", path, dirty: false });
  });
  server.onScript("affinity-axi:doc-close", JSON.stringify({ status: "closed", uuid: "x" }));
  server.onScript("affinity-axi:export", (script) => {
    const path = quoted(script, "outPath");
    writeFileSync(path, png(100, 50));
    return JSON.stringify({ exported: path });
  });
}

function setup(slugs: string[], extra: string[] = []): { args: string[]; out: string } {
  const template = join(desktop, "post.af");
  writeFileSync(template, "template");
  writeFileSync(join(work, "posts.json"), JSON.stringify(slugs.map((slug) => ({ slug, headline: "x" }))));
  const out = join(desktop, "out");
  return { args: [template, "--data", join(work, "posts.json"), "--key", "slug", "--out-dir", out, ...extra], out };
}

const OK_CELL = /open=\d+ apply=\d+ save=\d+ manifest=\d+ export=\d+ meta=\d+ record=\d+ close=\d+ other=\d+/;
const part = (cell: string, name: string): number => Number(new RegExp(`${name}=(\\d+)`).exec(cell)![1]);

describe("fill --timing", () => {
  it("without --timing the header has no steps column and there is no timing list", async () => {
    stub();
    const { args } = setup(["mar", "apr"]);
    const r = await run(args);
    expect(r.code).toBe(0);
    expect(r.out).toContain("records[2]{key,status,doc,ms,note}:");
    expect(r.out).not.toContain("timing[");
    expect(r.out).not.toContain("steps");
  });

  it("with --timing --export PNG each ok row carries the full step cell", async () => {
    stub();
    const { args } = setup(["mar", "apr"], ["--timing", "--export", "PNG"]);
    const r = await run(args);
    expect(r.out).toContain("records[2]{key,status,doc,ms,steps,note}:");
    const lines = r.out.split("\n").filter((l) => /^\s+(mar|apr),ok,/.test(l));
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toMatch(OK_CELL);
  });

  it("times the mock delays and the steps do not exceed the record ms", async () => {
    stub({ openMs: 60, saveMs: 80 });
    const { args } = setup(["mar"], ["--timing"]);
    const r = await run(args);
    const line = r.out.split("\n").find((l) => /^\s+mar,ok,/.test(l))!;
    const cell = /(open=\S+ .*?other=\d+)/.exec(line)![1]!;
    const ms = Number(line.trim().split(",")[3]);
    expect(part(cell, "open")).toBeGreaterThanOrEqual(50);
    expect(part(cell, "save")).toBeGreaterThanOrEqual(70);
    const sum = [...cell.matchAll(/=(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0);
    expect(sum).toBeLessThanOrEqual(ms + 1);
  });

  it("without --export there is no export, meta or record part", async () => {
    stub();
    const { args } = setup(["mar"], ["--timing"]);
    const r = await run(args);
    expect(r.out).toMatch(/open=\d+ apply=\d+ save=\d+ manifest=\d+ close=\d+ other=\d+/);
    expect(r.out).not.toMatch(/export=|meta=|record=/);
  });

  it("a refused apply row has open, apply and close; the timing list counts ok records only", async () => {
    stub({ apply: (n) => (n === 1 ? REFUSED : OK_REPLY) });
    const { args } = setup(["mar", "apr"], ["--timing", "--continue-on-error"]);
    const r = await run(args);
    const bad = r.out.split("\n").find((l) => /^\s+mar,failed,/.test(l))!;
    expect(bad).toMatch(/open=\d+ apply=\d+ close=\d+ other=\d+/);
    expect(bad).not.toContain("save=");
    expect(r.out).toContain("timing[");
    const stats = r.out.split("\n").filter((l) => /^\s+(open|apply|save|other|total),/.test(l));
    expect(stats.length).toBeGreaterThan(0);
    for (const l of stats.filter((s) => /^\s+(open|apply|save),/.test(s))) expect(l.split(",")[1]).toBe("1");
  });

  it("the timing list follows exported: and precedes help[; stdout parses; --timing is not in madeBy flags", async () => {
    stub();
    const { args, out } = setup(["mar", "apr"], ["--timing", "--export", "PNG"]);
    const r = await run(args);
    expect(() => parseToon(r.out)).not.toThrow();
    const iExp = r.out.indexOf("exported:");
    const iTim = r.out.indexOf("timing[");
    const iHelp = r.out.indexOf("help[");
    expect(iExp).toBeGreaterThan(-1);
    expect(iTim).toBeGreaterThan(iExp);
    if (iHelp !== -1) expect(iHelp).toBeGreaterThan(iTim);
    const manifest = join(out, "mar.af.axi.json");
    expect(existsSync(manifest)).toBe(true);
    expect(readFileSync(manifest, "utf8")).not.toContain("--timing");
  });
});
