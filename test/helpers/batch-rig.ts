// A fake-MCP rig for the batch tests of the quit message, --from and --settle: template, app info, presets, save,
// close and export stubs, plus a connect function that can drop one call and refuse the reconnects.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { ConnectError, type ConnectFn, type ConnectStage } from "../../src/mcp/types.js";
import { fakeConnect } from "../fake-mcp/client.js";
import { FIXTURE_APP } from "../fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "../fake-mcp/server.js";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}
export function png(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", Buffer.from([1, 2, 3, 4])), chunk("IEND", Buffer.alloc(0))]);
}

export const TEMPLATE = "/* TEMPLATE_MARK */\nconst d = axiDoc(10, 10);\nconsole.log(JSON.stringify({uuid: String(d.sessionUuid)}));\n";
export const uuidFor = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const records = (...keys: string[]): string => JSON.stringify(keys.map((slug) => ({ slug })));

const quoted = (script: string, name: string): string => JSON.parse(new RegExp(`const ${name} = (".*");`).exec(script)![1]!) as string;

export interface Rig {
  server: FakeServer;
  work: string;
  desktop: string;
  af: string;
  out: string;
  write(name: string, body: string): string;
  /** `<template> --data <file> --key slug ...extra`; the data defaults to records a, b. */
  args(extra: string[], data?: string): string[];
  /** Every execute_script call so far. */
  scripts(): string[];
  /** Keys whose template call ends in a script exception. */
  failKeys: Set<string>;
  /** Template calls so far, as the keys they were given. */
  ran(): string[];
  /** What a close answers; a test may change it. */
  closeStatus: string;
  /** The full save / export flags of a batch. */
  full(): string[];
  close(): Promise<void>;
}

export async function openRig(prefix: string): Promise<Rig> {
  const server = await startFakeServer();
  const origUrl = process.env["AFFINITY_MCP_URL"];
  const origCwd = process.cwd();
  process.env["AFFINITY_MCP_URL"] = server.url;
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const work = join(root, "work");
  const desktop = join(root, "Desktop");
  mkdirSync(work);
  mkdirSync(desktop);
  process.chdir(work);
  const ran: string[] = [];
  const failKeys = new Set<string>();
  let n = 0;
  server.onScript("TEMPLATE_MARK", (script) => {
    const key = String((JSON.parse(/^const ARGS = (.*?); /.exec(script)![1]!) as Record<string, unknown>)["key"]);
    ran.push(key);
    if (failKeys.has(key)) return `building...\nError: boom ${key}\n    at main:3:1`;
    return JSON.stringify({ uuid: uuidFor(++n), key });
  });
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(["PNG"]));
  server.onScript("affinity-axi:doc-save", (script) => {
    const path = quoted(script, "outPath");
    writeFileSync(path, "af");
    return JSON.stringify({ status: "saved", uuid: "x", path, dirty: false });
  });
  server.onScript("affinity-axi:doc-close", () => JSON.stringify({ status: rig.closeStatus, uuid: "x" }));
  server.onScript("affinity-axi:export", (script) => {
    const path = quoted(script, "outPath");
    writeFileSync(path, png(100, 50));
    return JSON.stringify({ exported: path });
  });
  const rig: Rig = {
    server,
    closeStatus: "closed",
    failKeys,
    work,
    desktop,
    af: join(desktop, "af"),
    out: join(desktop, "out"),
    write(name, body) {
      const p = join(work, name);
      writeFileSync(p, body);
      return p;
    },
    args: (extra, data = records("a", "b")) => [rig.write("t.js", TEMPLATE), "--data", rig.write("d.json", data), "--key", "slug", ...extra],
    scripts: () => server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"])),
    ran: () => [...ran],
    full: () => ["--export", "PNG", "--out-dir", rig.out, "--save-dir", rig.af],
    async close() {
      process.chdir(origCwd);
      if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
      else process.env["AFFINITY_MCP_URL"] = origUrl;
      await server.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return rig;
}

export type DropAt = "template" | "save" | "export" | "close";
const MARK: Record<DropAt, string> = { template: "TEMPLATE_MARK", save: "affinity-axi:doc-save", export: "affinity-axi:export", close: "affinity-axi:doc-close" };

export interface DropOptions {
  /** The call that rejects: the nth script (1-based) whose text holds this step's marker. */
  at: DropAt;
  nth: number;
  error: Error;
  /** Reconnects after the first connection: "works", or the stage of the ConnectError they are refused with. */
  reconnect: "works" | ConnectStage;
}

/** A ConnectFn whose first connection rejects one call; later connections work or are refused. `connects()` counts them. */
export function dropConnect(o: DropOptions): { connect: ConnectFn; connects: () => number } {
  let connects = 0;
  let seen = 0;
  const connect: ConnectFn = async (opts) => {
    connects++;
    if (connects > 1 && o.reconnect !== "works") {
      const e = new ConnectError(`cannot reach Affinity at http://[::1]:6767 (${o.reconnect})`, "start Affinity");
      e.stage = o.reconnect;
      throw e;
    }
    const c = await fakeConnect()(opts);
    if (connects > 1) return c;
    const orig = c.callTool.bind(c);
    c.callTool = (name, a, cOpts) => (String(a["script"] ?? "").includes(MARK[o.at]) && ++seen === o.nth ? Promise.reject(o.error) : orig(name, a, cOpts));
    return c;
  };
  return { connect, connects: () => connects };
}
