// `run` after a call that timed out or lost the connection: the read-only left-open step (fake MCP server).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { make as makeRun } from "../src/commands/run.js";
import { readOwned } from "../src/affinity/owned.js";
import { runsPath } from "../src/affinity/runlog.js";
import { TransportError } from "../src/mcp/client.js";
import { ConnectError, type ConnectFn } from "../src/mcp/types.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP, FIXTURE_PRESETS } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import { fastLeftOpen } from "./helpers/left-open-fast.js";

let server: FakeServer;
let root: string;
let desktop: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];

const OLD = { uuid: "11111111-2222-3333-4444-555555555555", title: "kept", dirty: true, units: "px", path: "" };
const N1 = { uuid: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", title: "Untitled", dirty: true, units: "px", path: "" };

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-runrecover-"));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
  process.chdir(root);
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-presets", JSON.stringify(FIXTURE_PRESETS));
  onTestFinished(fastLeftOpen());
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
const activeDir = (): string => join(process.env["AFFINITY_AXI_HOME"]!, "active");
const logLines = (): string[] => (existsSync(runsPath()) ? readFileSync(runsPath(), "utf8").split("\n").filter(Boolean) : []);

function listings(before: unknown[], after: unknown[]): void {
  let n = 0;
  server.onScript("affinity-axi:list-documents", () => JSON.stringify({ current: null, documents: ++n === 1 ? before : after }));
}

function script(body: string): string {
  const p = join(root, "s.js");
  writeFileSync(p, body);
  return p;
}

/** A ConnectFn over the fake server whose calls with `marker` in the script reject with `err`; `connects` counts connections. */
function breaking(marker: string | RegExp, err: Error, opts: { refuseAfterFirst?: boolean; firstOnly?: boolean } = {}): { connect: ConnectFn; connects: () => number } {
  let n = 0;
  const connect: ConnectFn = async (o) => {
    n++;
    if (opts.refuseAfterFirst && n > 1) {
      // "silent": not a quit (a refused port with stage "closed" is one, see run-quit.test.ts).
      const e = new ConnectError("cannot reach Affinity [ECONNREFUSED]", "start it");
      e.stage = "silent";
      throw e;
    }
    const c = await fakeConnect()(o);
    const orig = c.callTool.bind(c);
    c.callTool = (name, a, cOpts) => {
      const s = String(a["script"] ?? "");
      if (opts.firstOnly && n > 1) return orig(name, a, cOpts);
      return (typeof marker === "string" ? s.includes(marker) : marker.test(s)) ? Promise.reject(err) : orig(name, a, cOpts);
    };
    return c;
  };
  return { connect, connects: () => n };
}

const timeoutErr = (): TransportError => new TransportError("tools/call timed out after 3000 ms");

const noWrites = (): number => count("affinity-axi:doc-close") + count("affinity-axi:doc-save");

describe("run after a failed call", () => {
  it("timeout without any finish flag: reconnects, lists the new document, closes nothing, then the error; two connections", async () => {
    listings([OLD], [OLD, N1]);
    const b = breaking("SLOW_SCRIPT", timeoutErr());
    const r = await runCommand(makeRun(b.connect), [script("/* SLOW_SCRIPT */\n")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("recovery: reconnected to Affinity after the failed call");
    expect(r.stdout).toContain("leftOpen[1]{uuid,title,dirty}:");
    expect(r.stdout).toContain(N1.uuid);
    expect(r.stdout.indexOf("recovery:")).toBeLessThan(r.stdout.indexOf("error:"));
    expect(r.stdout).toContain("tools/call timed out after 3000 ms");
    expect(b.connects()).toBe(2);
    expect(noWrites()).toBe(0);
    expect(readOwned().has(N1.uuid.toUpperCase())).toBe(true);
    expect(readOwned().has(OLD.uuid.toUpperCase())).toBe(false);
  });

  it("a rejected call that is not a timeout does the same", async () => {
    listings([OLD], [OLD, N1]);
    const b = breaking("SLOW_SCRIPT", new TransportError("Affinity closed the MCP stream (end)"));
    const r = await runCommand(makeRun(b.connect), [script("/* SLOW_SCRIPT */\n")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("recovery: reconnected to Affinity after the failed call");
    expect(r.stdout).toContain(N1.uuid);
    expect(r.stdout).toContain("Affinity closed the MCP stream");
    expect(b.connects()).toBe(2);
    expect(noWrites()).toBe(0);
  });

  it("a transport error in the --export step does the same (on a second connection)", async () => {
    listings([], [N1]);
    server.onScript("REPORT_RUN", `working\n{"uuid":"${N1.uuid}"}\n`);
    const b = breaking(/affinity-axi:(area-)?export/, new TransportError("tools/call timed out after 60000 ms"), { firstOnly: true });
    const r = await runCommand(makeRun(b.connect), [script("/* REPORT_RUN */\n"), "--export", "PNG", "--out", join(desktop, "x.png")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("recovery: reconnected to Affinity after the failed call");
    expect(r.stdout).toContain(N1.uuid);
    expect(r.stdout).toContain("tools/call timed out after 60000 ms");
    expect(r.stdout.indexOf("recovery:")).toBeLessThan(r.stdout.indexOf("error:"));
    expect(b.connects()).toBe(2);
    expect(noWrites()).toBe(0);
  });

  it("reconnect impossible: cannot reach Affinity, the two help lines, exit 1", async () => {
    listings([OLD], [OLD, N1]);
    const b = breaking("SLOW_SCRIPT", timeoutErr(), { refuseAfterFirst: true });
    const r = await runCommand(makeRun(b.connect), [script("/* SLOW_SCRIPT */\n")]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("recovery: cannot reach Affinity: cannot reach Affinity [ECONNREFUSED]");
    expect(r.stdout).toContain("affinity-axi   # home view, once Affinity answers");
    expect(r.stdout).toContain("affinity-axi doc save <doc> <path-under-Desktop>.af");
    expect(noWrites()).toBe(0);
    expect(readOwned().size).toBe(0);
  });

  it("the run log still holds one record with outcome timeout", async () => {
    listings([OLD], [OLD, N1]);
    const b = breaking("SLOW_SCRIPT", timeoutErr());
    await runCommand(makeRun(b.connect), [script("/* SLOW_SCRIPT */\n")]);
    const lines = logLines();
    expect(lines).toHaveLength(1);
    expect((JSON.parse(lines[0]!) as { outcome: string }).outcome).toBe("timeout");
  });

  it("no active mark file appears, on failure or on success", async () => {
    listings([OLD], [OLD, N1]);
    const b = breaking("SLOW_SCRIPT", timeoutErr());
    await runCommand(makeRun(b.connect), [script("/* SLOW_SCRIPT */\n")]);
    expect(existsSync(activeDir())).toBe(false);
    await runCommand(makeRun(fakeConnect()), [script("// fine\n")]);
    expect(existsSync(activeDir())).toBe(false);
  });
});
