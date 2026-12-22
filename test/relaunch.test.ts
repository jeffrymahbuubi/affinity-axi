// Relaunch core: every launcher branch with its exact command, and the wait for the MCP server.
// No process is started and no connection is opened: LaunchIo and connect are fakes.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  RELAUNCH_TIMING, defaultLauncher, relaunchAffinity, relaunchLine, supportsRelaunch,
  type LaunchIo, type RelaunchDeps,
} from "../src/affinity/relaunch.js";
import { ConnectError, type AffinityClient, type ConnectFn, type ConnectOptions, type ConnectStage } from "../src/mcp/types.js";
import { failingRelaunch, fakeRelaunch } from "./helpers/relaunch-fake.js";

const LOCAL = "L";
const APPS = join(LOCAL, "Microsoft", "WindowsApps");
const FAMILY = "Canva.Affinity_8a0j1tnjnt4a4";

function io(platform: NodeJS.Platform, o: { env?: Record<string, string>; names?: string[]; exists?: boolean; status?: number | null; spawnError?: string } = {}) {
  const runs: Array<[string, string[]]> = [];
  const spawns: Array<[string, string[]]> = [];
  const dirs: string[] = [];
  const fake: LaunchIo = {
    platform,
    env: { LOCALAPPDATA: LOCAL, ...o.env },
    readdir: (d) => (dirs.push(d), o.names ?? []),
    exists: () => o.exists ?? true,
    runSync: (c, a) => (runs.push([c, a]), o.status === undefined ? 0 : o.status),
    spawnDetached: (c, a) => {
      spawns.push([c, a]);
      if (o.spawnError) throw new Error(o.spawnError);
    },
  };
  return { fake, runs, spawns, dirs, launch: () => defaultLauncher(fake)() };
}

describe("supportsRelaunch", () => {
  it("is macOS and Windows", () => {
    expect([supportsRelaunch("darwin"), supportsRelaunch("win32"), supportsRelaunch("linux")]).toEqual([true, true, false]);
    expect(supportsRelaunch()).toBe(supportsRelaunch(process.platform));
  });
});

describe("defaultLauncher", () => {
  it("macOS opens the bundle id", () => {
    const t = io("darwin");
    expect(t.launch()).toEqual({ ok: true, how: "open -b com.canva.affinity" });
    expect(t.runs).toEqual([["open", ["-b", "com.canva.affinity"]]]);
    expect(t.spawns).toEqual([]);
  });

  it("macOS reports the exit status, and a command that did not run", () => {
    expect(io("darwin", { status: 1 }).launch()).toEqual({
      ok: false, detail: "open -b com.canva.affinity exited 1; set AFFINITY_AXI_APP to the Affinity.app path",
    });
    expect(io("darwin", { status: null }).launch()).toEqual({
      ok: false, detail: "could not start Affinity: open -b com.canva.affinity did not run or timed out",
    });
  });

  it("AFFINITY_AXI_APP overrides both platforms", () => {
    const mac = io("darwin", { env: { AFFINITY_AXI_APP: "/Apps/A.app" } });
    expect(mac.launch()).toEqual({ ok: true, how: "AFFINITY_AXI_APP" });
    expect(mac.runs).toEqual([["open", ["-a", "/Apps/A.app"]]]);
    const win = io("win32", { env: { AFFINITY_AXI_APP: "C:\\A\\Affinity.exe" }, names: ["Affinity.exe"] });
    expect(win.launch()).toEqual({ ok: true, how: "AFFINITY_AXI_APP" });
    expect(win.spawns).toEqual([["C:\\A\\Affinity.exe", []]]);
    expect(win.dirs).toEqual([]);
  });

  it("AFFINITY_AXI_APP that names nothing starts nothing; an empty value is ignored", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const t = io(platform, { env: { AFFINITY_AXI_APP: "nowhere" }, exists: false, names: ["Affinity.exe"] });
      expect(t.launch()).toEqual({ ok: false, detail: "AFFINITY_AXI_APP names no existing file or folder" });
      expect([t.runs, t.spawns]).toEqual([[], []]);
    }
    expect(io("darwin", { env: { AFFINITY_AXI_APP: "" } }).launch()).toEqual({ ok: true, how: "open -b com.canva.affinity" });
  });

  it("Windows starts the alias, found without regard to case", () => {
    const t = io("win32", { names: [FAMILY, "affinity.EXE"] });
    expect(t.launch()).toEqual({ ok: true, how: "Affinity.exe alias" });
    expect(t.dirs).toEqual([APPS]);
    expect(t.spawns).toEqual([[join(APPS, "Affinity.exe"), []]]);
    expect(t.runs).toEqual([]);
  });

  it("Windows falls back to the start-menu entry when only the package folder is there", () => {
    const t = io("win32", { names: [FAMILY.toUpperCase()] });
    expect(t.launch()).toEqual({ ok: true, how: "Start-menu entry" });
    expect(t.spawns).toEqual([["explorer.exe", [`shell:AppsFolder\\${FAMILY}!Canva.Affinity`]]]);
  });

  it("Windows without either, or without LOCALAPPDATA, says Affinity was not found", () => {
    const detail = "Affinity was not found for this user; set AFFINITY_AXI_APP to the full path of Affinity.exe";
    const t = io("win32", { names: ["other.exe"] });
    expect(t.launch()).toEqual({ ok: false, detail });
    const bare = io("win32", { env: { LOCALAPPDATA: "" }, names: ["Affinity.exe"] });
    expect(bare.launch()).toEqual({ ok: false, detail });
    expect([t.spawns, bare.spawns, bare.dirs]).toEqual([[], [], []]);
  });

  it("a throwing spawnDetached is a failed start", () => {
    expect(io("win32", { names: ["Affinity.exe"], spawnError: "spawn  EACCES\nx" }).launch()).toEqual({
      ok: false, detail: "could not start Affinity: spawn EACCES x",
    });
  });

  it("other platforms start nothing", () => {
    const t = io("linux");
    expect(t.launch().ok).toBe(false);
    expect([t.runs, t.spawns]).toEqual([[], []]);
  });
});

const refused = (stage: ConnectStage, message = `refused (${stage})`): ConnectError => {
  const e = new ConnectError(message);
  e.stage = stage;
  return e;
};

/** A connect that fails with `errors` in order, then answers. */
function scripted(errors: Error[], forever?: Error) {
  const opts: Array<ConnectOptions | undefined> = [];
  let closed = 0;
  const connect: ConnectFn = async (o) => {
    opts.push(o);
    const err = errors[opts.length - 1] ?? forever;
    if (err) throw err;
    return { close: () => void closed++ } as unknown as AffinityClient;
  };
  return { connect, opts, closed: () => closed };
}

describe("relaunchAffinity", () => {
  it("waits, launches, polls until connect answers, closes the probe client and waits again", async () => {
    const slept: number[] = [];
    let clock = 0;
    const deps: RelaunchDeps = {
      launch: () => ({ ok: true, how: "fake" }),
      sleep: async (ms) => void (slept.push(ms), (clock += ms)),
      now: () => clock,
    };
    const c = scripted([refused("closed"), refused("silent")]);
    const r = await relaunchAffinity(c.connect, "http://x", deps);
    expect(r).toEqual({ ok: true, ms: 2000, how: "fake", detail: "" });
    expect(slept).toEqual([1000, 1000, 1000, 2000]);
    expect(c.opts).toEqual(Array(3).fill({ url: "http://x", timeoutMs: 5000 }));
    expect(c.closed()).toBe(1);
    expect(RELAUNCH_TIMING).toEqual({ graceMs: 1000, budgetMs: 120000, retryMs: 1000, connectTimeoutMs: 5000, readyMs: 2000 });
  });

  it("a launch failure makes no connect", async () => {
    const c = scripted([]);
    const f = failingRelaunch("no app");
    expect(await relaunchAffinity(c.connect, undefined, f)).toEqual({ ok: false, ms: 0, how: "", detail: "no app" });
    expect([c.opts.length, f.launches()]).toEqual([0, 1]);
  });

  const budget = async (err: Error) => {
    let clock = 0;
    const c = scripted([], err);
    const r = await relaunchAffinity(c.connect, undefined, {
      launch: () => ({ ok: true, how: "fake" }), sleep: async (ms) => void (clock += ms), now: () => clock,
      timing: { graceMs: 0, readyMs: 0, budgetMs: 3000 },
    });
    return { r, connects: c.opts.length };
  };

  it("a used-up budget on a closed port says the server did not listen", async () => {
    const { r, connects } = await budget(refused("closed"));
    expect(connects).toBe(3);
    expect(r).toEqual({
      ok: false, ms: 3000, how: "fake", stage: "closed",
      detail: "Affinity was started (fake) but its MCP server did not listen within 3 s: check Affinity for a crash or recovery dialog, and that Settings > Model Context Protocol > Enable MCP server is on (it takes effect after a restart)",
    });
  });

  it("a used-up budget on a silent server says it listens but did not answer", async () => {
    const { r } = await budget(refused("silent", "no answer"));
    expect(r.stage).toBe("silent");
    expect(r.detail).toBe("Affinity was started (fake) and listens, but did not answer within 3 s (no answer): check Affinity for a dialog and the internet connection");
  });

  it.each(["foreign", "invalid-url"] as const)("%s ends after one connect", async (stage) => {
    const c = scripted([], refused(stage, "not Affinity"));
    const r = await relaunchAffinity(c.connect, undefined, fakeRelaunch());
    expect(r).toMatchObject({ ok: false, stage, detail: "not Affinity" });
    expect(c.opts.length).toBe(1);
  });

  it("never throws", async () => {
    const r = await relaunchAffinity(scripted([]).connect, undefined, {
      ...fakeRelaunch(), launch: () => { throw new Error("boom"); },
    });
    expect(r).toMatchObject({ ok: false, detail: "boom" });
  });

  it("the fake launcher counts and calls onLaunch", async () => {
    let seen = 0;
    const f = fakeRelaunch(() => void seen++);
    expect((await relaunchAffinity(scripted([]).connect, undefined, f)).ok).toBe(true);
    expect([f.launches(), seen]).toEqual([1, 1]);
  });
});

describe("relaunchLine", () => {
  it("names how and the whole seconds, or the failure", () => {
    expect(relaunchLine({ ok: true, ms: 7400, how: "Affinity.exe alias", detail: "" })).toBe(
      "relaunch: Affinity restarted (Affinity.exe alias); its MCP server answered after 7 s",
    );
    expect(relaunchLine({ ok: false, ms: 0, how: "", detail: "no app" })).toBe("relaunch: failed: no app");
  });
});
