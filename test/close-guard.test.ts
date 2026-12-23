// The shared close rules: the --settle value, the --relaunch platform check, the quit probe and texts.
import { afterEach, describe, expect, it } from "vitest";
import type { Parsed } from "../src/cli/args.js";
import {
  HOME_AFTER_QUIT, RELAUNCH_FLAG, SETTLE_DEFAULT_MS, SETTLE_ENV, SETTLE_FLAG,
  closeQuitLine, isQuit, probeQuit, relaunchHelp, settleMs, wantsRelaunch, type QuitStep,
} from "../src/commands/close-guard.js";
import { LEFT_OPEN_TIMING } from "../src/commands/left-open.js";
import { ConnectError, type AffinityClient, type ConnectFn, type ConnectStage } from "../src/mcp/types.js";
import { UsageError } from "../src/output/errors.js";

const parsed = (flags: Record<string, string | boolean> = {}): Parsed => ({ positionals: [], flags, help: false });
const CLOSES = { closes: true, needs: "--close", why: "only --close closes" };
const NO_CLOSE = { ...CLOSES, closes: false };

const thrown = (fn: () => unknown): UsageError => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UsageError);
    return err as UsageError;
  }
  throw new Error("no error thrown");
};

describe("flags", () => {
  it("settle has no spec default, relaunch is a switch", () => {
    expect(SETTLE_FLAG).toMatchObject({ name: "settle", type: "string" });
    expect(SETTLE_FLAG.default).toBeUndefined();
    expect(RELAUNCH_FLAG).toMatchObject({ name: "relaunch", type: "boolean" });
  });
});

describe("settleMs", () => {
  const run = (flags: Record<string, string>, env: NodeJS.ProcessEnv = {}) => settleMs(parsed(flags), CLOSES, env);

  it("defaults to 500; flag over variable over default", () => {
    expect(SETTLE_DEFAULT_MS).toBe(500);
    expect(run({})).toBe(500);
    expect(run({}, { [SETTLE_ENV]: "" })).toBe(500);
    expect(run({ settle: "250" })).toBe(250);
    expect(run({}, { [SETTLE_ENV]: "80" })).toBe(80);
    expect(run({ settle: "250" }, { [SETTLE_ENV]: "80" })).toBe(250);
    expect(run({ settle: "250" }, { [SETTLE_ENV]: "bad" })).toBe(250);
    expect(run({ settle: "0" }, { [SETTLE_ENV]: "80" })).toBe(0);
    expect(run({}, { [SETTLE_ENV]: "0" })).toBe(0);
    expect(run({ settle: "60000" })).toBe(60000);
  });

  it("the test setup turns the wait off through the process environment", () => {
    expect(settleMs(parsed(), CLOSES)).toBe(0);
  });

  it.each(["abc", "-1", "1.5", "60001", ""])("rejects --settle '%s'", (raw) => {
    const err = thrown(() => run({ settle: raw }));
    expect(err.message).toBe(`invalid --settle '${raw}'`);
    expect(err.suggestion).toBe("use whole milliseconds from 0 to 60000, e.g. --settle 500");
  });

  it("rejects a bad variable", () => {
    const err = thrown(() => run({}, { [SETTLE_ENV]: "1.5" }));
    expect(err.message).toBe("invalid AFFINITY_AXI_SETTLE_MS '1.5'");
    expect(err.suggestion).toBe("use whole milliseconds from 0 to 60000, or unset it");
  });

  it("without a close: 0, and a --settle above 0 names what is needed", () => {
    expect(settleMs(parsed(), NO_CLOSE, {})).toBe(0);
    expect(settleMs(parsed(), NO_CLOSE, { [SETTLE_ENV]: "bad" })).toBe(0);
    expect(settleMs(parsed({ settle: "0" }), NO_CLOSE, {})).toBe(0);
    const err = thrown(() => settleMs(parsed({ settle: "250" }), NO_CLOSE, {}));
    expect(err.message).toBe("--settle needs --close");
    expect(err.suggestion).toBe("only --close closes");
  });
});

describe("wantsRelaunch", () => {
  it("is the flag on macOS and Windows", () => {
    expect(wantsRelaunch(parsed({ relaunch: true }), "darwin")).toBe(true);
    expect(wantsRelaunch(parsed({ relaunch: true }), "win32")).toBe(true);
    expect(wantsRelaunch(parsed(), "linux")).toBe(false);
  });

  it("is a usage error elsewhere", () => {
    const err = thrown(() => wantsRelaunch(parsed({ relaunch: true }), "linux"));
    expect(err.message).toBe("--relaunch works on macOS and Windows only");
    expect(err.suggestion).toBe("restart Affinity by hand");
  });
});

describe("relaunchHelp", () => {
  const tail = "   # next time: starts Affinity again after a quit or crash and continues";

  it.each(["darwin", "win32"] as const)("names --relaunch for each command on %s", (platform) => {
    expect(relaunchHelp("run", false, platform)).toBe(`affinity-axi run <file.js> --relaunch${tail}`);
    expect(relaunchHelp("doc close", false, platform)).toBe(`affinity-axi doc close <doc> --relaunch${tail}`);
    expect(relaunchHelp("doc close --mine", false, platform)).toBe(`affinity-axi doc close --mine --relaunch${tail}`);
  });

  it.each(["run", "doc close", "doc close --mine"] as const)("is nothing for %s on linux or when the flag was given", (command) => {
    expect(relaunchHelp(command, false, "linux")).toBeUndefined();
    expect(relaunchHelp(command, true, "darwin")).toBeUndefined();
    expect(relaunchHelp(command, true, "win32")).toBeUndefined();
  });
});

describe("probeQuit", () => {
  const saved = { ...LEFT_OPEN_TIMING };
  afterEach(() => void Object.assign(LEFT_OPEN_TIMING, saved));

  function probe(outcomes: Array<ConnectStage | "ok" | "other">) {
    const slept: number[] = [];
    const calls: unknown[] = [];
    let closed = 0;
    let scripts = 0;
    const connect: ConnectFn = async (o) => {
      calls.push(o);
      const next = outcomes[calls.length - 1] ?? "ok";
      if (next === "ok") return { close: () => void closed++, callTool: async () => void scripts++ } as unknown as AffinityClient;
      if (next === "other") throw new Error("something  else");
      const e = new ConnectError(`refused (${next})`);
      e.stage = next;
      throw e;
    };
    const result = probeQuit(connect, "http://x", { sleep: async (ms) => void slept.push(ms) });
    return { result, slept, calls, closed: () => closed, scripts: () => scripts };
  }

  it("three refused connects are a quit", async () => {
    const p = probe(["closed", "closed", "closed"]);
    expect(await p.result).toEqual({ quit: true, detail: "refused (closed)", stage: "closed" });
    expect(p.calls).toEqual(Array(3).fill({ url: "http://x", timeoutMs: 8000 }));
    expect(p.slept).toEqual([2000, 2000]);
  });

  it("a working connect is not a quit, its client is closed and no script is sent", async () => {
    const p = probe(["closed", "ok"]);
    expect(await p.result).toEqual({ quit: false, detail: "" });
    expect([p.calls.length, p.closed(), p.scripts()]).toEqual([2, 1, 0]);
  });

  it("silent is not a quit", async () => {
    const p = probe(["silent", "silent", "silent"]);
    expect(await p.result).toEqual({ quit: false, detail: "refused (silent)", stage: "silent" });
  });

  it("another error is not a quit", async () => {
    expect(await probe(["closed", "other"]).result).toEqual({ quit: false, detail: "something else" });
  });

  it("reads LEFT_OPEN_TIMING at call time", async () => {
    Object.assign(LEFT_OPEN_TIMING, { waitMs: 5, callTimeoutMs: 7 });
    const p = probe(["closed", "closed", "closed"]);
    await p.result;
    expect(p.slept).toEqual([5, 5]);
    expect(p.calls[0]).toEqual({ url: "http://x", timeoutMs: 7 });
  });
});

describe("quit texts", () => {
  it("isQuit needs unreachable with stage closed", () => {
    const base = { detail: "", remaining: [] };
    expect(isQuit({ ...base, status: "unreachable", stage: "closed" })).toBe(true);
    expect(isQuit({ ...base, status: "unreachable", stage: "silent" })).toBe(false);
    expect(isQuit({ ...base, status: "unreachable" })).toBe(false);
    expect(isQuit({ ...base, status: "busy", stage: "closed" })).toBe(false);
    expect(isQuit({ ...base, status: "listed" })).toBe(false);
  });

  it.each(["script", "save", "lint", "export"] as QuitStep[])("closeQuitLine for the %s step", (step) => {
    expect(closeQuitLine(step, "gone", "abcd1234")).toBe(`quit: Affinity quit or crashed during the ${step} step (gone)`);
  });

  it("closeQuitLine for the close step, with and without the document", () => {
    expect(closeQuitLine("close", "gone")).toBe("quit: Affinity quit or crashed while closing the document (gone)");
    expect(closeQuitLine("close", "gone\n away", "abcd1234")).toBe(
      "quit: Affinity quit or crashed while closing document abcd1234 (gone away)",
    );
  });

  it("the home help line", () => {
    expect(HOME_AFTER_QUIT).toBe("affinity-axi   # home view, after restarting Affinity: check that it answers again");
  });
});
