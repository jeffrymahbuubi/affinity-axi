// `batch --timing` (issue #18, U2): the steps cell on each row and the timing list after the summary. Fake MCP server.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/batch.js";
import { parseToon } from "../src/output/toon.js";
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
function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([1, 2, 3, 4])), chunk("IEND", Buffer.alloc(0))]);
}

const uuidFor = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const TEMPLATE = "/* TEMPLATE_MARK */\nconst d = axiDoc(10, 10);\nconsole.log(JSON.stringify({uuid: String(d.sessionUuid)}));\n";
const POSTS = JSON.stringify([{ slug: "a" }, { slug: "b" }]);
const batch = make(fakeConnect());
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let server: FakeServer;
let root: string;
let work: string;
let desktop: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-batch-timing-"));
  work = join(root, "work");
  desktop = join(root, "Desktop");
  mkdirSync(work);
  mkdirSync(desktop);
  process.chdir(work);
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
const quoted = (script: string, name: string): string => JSON.parse(new RegExp(`const ${name} = (".*");`).exec(script)![1]!) as string;
const argsOf = (script: string): Record<string, unknown> => JSON.parse(/^const ARGS = (.*?); /.exec(script)![1]!) as Record<string, unknown>;
const batchArgs = (extra: string[], data = POSTS, template = TEMPLATE): string[] => [write("t.js", template), "--data", write("d.json", data), "--key", "slug", ...extra];
const out = (): string => join(desktop, "out");
const af = (): string => join(desktop, "af");

interface Opts { fail?: (key: string) => boolean; saveMs?: number; exportMs?: number; closeStatus?: (script: string) => string; noUuid?: boolean }

function stub(o: Opts = {}): void {
  let n = 0;
  server.onScript("TEMPLATE_MARK", (script) => {
    const key = String(argsOf(script)["key"]);
    if (o.fail?.(key)) return `building...\nError: boom ${key}\n    at main:3:1`;
    return o.noUuid ? "made it" : JSON.stringify({ uuid: uuidFor(++n), key });
  });
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG", "JPEG (High quality)", "PDF"]));
  server.onScript("affinity-axi:doc-save", async (script) => {
    if (o.saveMs) await sleep(o.saveMs);
    const path = quoted(script, "outPath");
    writeFileSync(path, "af");
    return JSON.stringify({ status: "saved", uuid: "x", path, dirty: false });
  });
  server.onScript("affinity-axi:doc-close", (script) => JSON.stringify({ status: o.closeStatus?.(script) ?? "closed", uuid: "x" }));
  server.onScript("affinity-axi:export", async (script) => {
    if (o.exportMs) await sleep(o.exportMs);
    const path = quoted(script, "outPath");
    writeFileSync(path, png(100, 50));
    return JSON.stringify({ exported: path });
  });
}

const lines = (stdout: string): string[] => stdout.split("\n");
const rowOf = (stdout: string, key: string): string => lines(stdout).find((l) => l.trimStart().startsWith(`${key},`)) ?? "";
/** The steps cell of a row as step -> ms (first number of `name=ms` or `name=ms/calls`). */
function cellOf(row: string): Record<string, number> {
  const cell = row.split(",")[4] ?? "";
  const m: Record<string, number> = {};
  for (const [, name, ms] of cell.matchAll(/([a-z][a-z0-9-]*)=(\d+)(?:\/\d+)?/g)) m[name!] = Number(ms);
  return m;
}
const msOf = (row: string): number => Number(row.split(",")[3]);
const FULL = ["--export", "PNG", "--out-dir", "OUT", "--save-dir", "AF"];
const full = (): string[] => FULL.map((a) => (a === "OUT" ? out() : a === "AF" ? af() : a));

describe("batch --timing", () => {
  it("without --timing the header has no steps cell and there is no timing list", async () => {
    stub();
    const r = await runCommand(batch, batchArgs(full()));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("batch[2]{key,status,doc,ms,note}:");
    expect(r.stdout).not.toContain("timing[");
    expect(r.stdout).not.toContain("steps");
  });

  it("--timing adds a steps cell with the leaf steps of every ok row", async () => {
    stub();
    const r = await runCommand(batch, batchArgs([...full(), "--timing"]));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("batch[2]{key,status,doc,ms,steps,note}:");
    for (const key of ["a", "b"]) {
      const cell = rowOf(r.stdout, key).split(",")[4]!;
      expect(cell).toMatch(/^script=\d+ .*save=\d+ .*export=\d+ .*close=\d+ other=\d+$/);
      for (const step of ["manifest=", "meta=", "record=", "clean="]) expect(cell).toContain(step);
    }
  });

  it("measures the mocked delays: save, export, and the parts sum to at most the row ms", async () => {
    stub({ saveMs: 80, exportMs: 40 });
    const r = await runCommand(batch, batchArgs([...full(), "--timing"]));
    const row = rowOf(r.stdout, "a");
    const cell = cellOf(row);
    expect(cell["save"]).toBeGreaterThanOrEqual(70);
    expect(cell["export"]).toBeGreaterThanOrEqual(30);
    expect(cell["save"]).toBeGreaterThan(cell["close"]!);
    const sum = Object.values(cell).reduce((a, b) => a + b, 0);
    expect(sum).toBeLessThanOrEqual(msOf(row) + 1);
  });

  it("a template that prints no uuid lists the open documents (list=)", async () => {
    stub({ noUuid: true });
    const r = await runCommand(batch, batchArgs(["--timing"]));
    expect(r.code).toBe(0);
    expect(rowOf(r.stdout, "a")).toContain("list=");
  });

  it("--discard --export times discard-close (and discard-save when dirty), not save or close", async () => {
    let closes = 0;
    stub({ closeStatus: () => (++closes % 2 === 1 ? "dirty" : "closed") });
    const r = await runCommand(batch, batchArgs(["--export", "PNG", "--out-dir", out(), "--discard", "--limit", "1", "--timing"]));
    expect(r.code).toBe(0);
    const cell = rowOf(r.stdout, "a").split(",")[4]!;
    expect(cell).toContain("discard-close=");
    expect(cell).toContain("discard-save=");
    expect(cell).not.toMatch(/(^| )save=/);
    expect(cell).not.toMatch(/(^| )close=/);
  });

  it("the timing list follows the summary, precedes help, ends with other and total, and parses", async () => {
    stub();
    const r = await runCommand(batch, batchArgs([...full(), "--timing"]));
    const ls = lines(r.stdout);
    const summary = ls.findIndex((l) => l.startsWith("summary:"));
    const head = ls.findIndex((l) => l.startsWith("timing["));
    const help = ls.findIndex((l) => l.startsWith("help["));
    expect(head).toBeGreaterThan(summary);
    if (help !== -1) expect(help).toBeGreaterThan(head);
    expect(r.stdout).toContain("timing[");
    expect(r.stdout).toMatch(/timing\[\d+\]\{step,n,mean,median,min,max,total\}:/);
    const count = Number(/timing\[(\d+)\]/.exec(ls[head]!)![1]);
    const rows = ls.slice(head + 1, head + 1 + count).map((l) => l.trim().split(","));
    expect(rows.at(-2)![0]).toBe("other");
    expect(rows.at(-1)![0]).toBe("total");
    expect(rows.at(-1)![1]).toBe("2");
    expect(rows.find((x) => x[0] === "script")![1]).toBe("2");
    expect(parseToon(r.stdout).ok).toBe(true);
  });

  it("a failed record keeps its steps cell but is not counted; a skipped row has an empty cell", async () => {
    stub({ fail: (k) => k === "b" });
    const data = JSON.stringify([{ slug: "a" }, { slug: "b" }, { slug: "c" }]);
    const r = await runCommand(batch, batchArgs(["--timing", "--continue-on-error"], data));
    expect(r.code).toBe(1);
    expect(rowOf(r.stdout, "b").split(",")[4]).toMatch(/^script=\d+ .*other=\d+$/);
    const ls = lines(r.stdout);
    const head = ls.findIndex((l) => l.startsWith("timing["));
    const scriptRow = ls.slice(head + 1).find((l) => l.trim().startsWith("script,"))!;
    expect(scriptRow.trim().split(",")[1]).toBe("2");

    // skipped: the .af and export of record a exist
    mkdirSync(af(), { recursive: true });
    mkdirSync(out(), { recursive: true });
    writeFileSync(join(af(), "a.af"), "old");
    writeFileSync(join(out(), "a.png"), png(1, 1));
    const s = await runCommand(batch, batchArgs([...full(), "--timing", "--on-exists", "skip"], JSON.stringify([{ slug: "a" }, { slug: "x" }])));
    const skipped = rowOf(s.stdout, "a");
    expect(skipped).toContain("skipped");
    expect(skipped.split(",")[4]).toBe("");
  });

  it("--timing with no records: the header has steps and there is no timing list", async () => {
    stub();
    const r = await runCommand(batch, batchArgs(["--timing"], "[]"));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("{key,status,doc,ms,steps,note}");
    expect(r.stdout).not.toContain("timing[");
  });
});
