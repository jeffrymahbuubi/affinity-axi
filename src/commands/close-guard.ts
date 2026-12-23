// What `run`, `doc close` and `batch` share around closing a document: the --settle wait (Affinity can crash
// while it closes a document), the --relaunch flag, the quit test and the quit texts.

import type { Parsed } from "../cli/args.js";
import type { FlagSpec } from "../cli/spec.js";
import { supportsRelaunch, type RelaunchDeps } from "../affinity/relaunch.js";
import { ConnectError, type ConnectFn, type ConnectStage } from "../mcp/types.js";
import { UsageError } from "../output/errors.js";
import { realSleep, type Sleep } from "./batch-resume.js";
import type { LeftOpenResult } from "./left-open.js";

export const SETTLE_DEFAULT_MS = 500;
export const SETTLE_ENV = "AFFINITY_AXI_SETTLE_MS";
const SETTLE_LIMIT_MS = 60_000;

export const SETTLE_FLAG: FlagSpec = {
  name: "settle",
  type: "string",
  description:
    "wait this many milliseconds before and after each document close (default 500, 0 = off, up to 60000; AFFINITY_AXI_SETTLE_MS changes the default); works around an Affinity crash in close",
};
export const RELAUNCH_FLAG: FlagSpec = {
  name: "relaunch",
  type: "boolean",
  description:
    "when Affinity quits or crashes during this command: start it again, wait for its MCP server (up to 120 s) and continue; macOS and Windows",
};

export interface CloseDeps { sleep?: Sleep; relaunch?: RelaunchDeps }

export type RelaunchCommand = "run" | "doc close" | "doc close --mine";
const RELAUNCH_USAGE: Record<RelaunchCommand, string> = {
  run: "run <file.js>",
  "doc close": "doc close <doc>",
  "doc close --mine": "doc close --mine",
};

/** Help line for a quit report; undefined when --relaunch was given or the platform has none. */
export function relaunchHelp(command: RelaunchCommand, given: boolean, platform: NodeJS.Platform = process.platform): string | undefined {
  if (given || !supportsRelaunch(platform)) return undefined;
  return `affinity-axi ${RELAUNCH_USAGE[command]} --relaunch   # next time: starts Affinity again after a quit or crash and continues`;
}

const inRange = (text: string): boolean => /^\d+$/.test(text) && Number(text) <= SETTLE_LIMIT_MS;

/** The wait in ms. `closes` false: 0, and a --settle above 0 is a usage error naming `needs`. */
export function settleMs(parsed: Parsed, o: { closes: boolean; needs: string; why: string }, env: NodeJS.ProcessEnv = process.env): number {
  const raw = parsed.flags["settle"];
  if (raw !== undefined) {
    const text = String(raw);
    if (!inRange(text)) throw new UsageError(`invalid --settle '${text}'`, "use whole milliseconds from 0 to 60000, e.g. --settle 500");
    const ms = Number(text);
    if (ms > 0 && !o.closes) throw new UsageError(`--settle needs ${o.needs}`, o.why);
    return ms;
  }
  // Nothing closes: the variable is only a default for a wait that does not happen, so it is not read.
  if (!o.closes) return 0;
  const fallback = env[SETTLE_ENV];
  if (!fallback) return SETTLE_DEFAULT_MS;
  if (!inRange(fallback)) throw new UsageError(`invalid ${SETTLE_ENV} '${fallback}'`, "use whole milliseconds from 0 to 60000, or unset it");
  return Number(fallback);
}

/** --relaunch; a usage error on a platform without support. */
export function wantsRelaunch(parsed: Parsed, platform: NodeJS.Platform = process.platform): boolean {
  if (parsed.flags["relaunch"] !== true) return false;
  if (!supportsRelaunch(platform)) throw new UsageError("--relaunch works on macOS and Windows only", "restart Affinity by hand");
  return true;
}

export const isQuit = (r: LeftOpenResult): boolean => r.status === "unreachable" && r.stage === "closed";

export interface QuitProbe { quit: boolean; detail: string; stage?: ConnectStage }

/** Three connects (8 s timeout, 2 s apart; LEFT_OPEN_TIMING values): quit when all are refused with stage "closed". Sends no script. Never throws. */
export async function probeQuit(connect: ConnectFn, url: string | undefined, deps: { sleep?: Sleep } = {}): Promise<QuitProbe> {
  try {
    // Loaded here: a static import would close a module cycle through run.ts, which uses the flags above at load time.
    const { LEFT_OPEN_TIMING: t } = await import("./left-open.js");
    const sleep = deps.sleep ?? realSleep;
    let detail = "";
    for (let attempt = 1; attempt <= t.deadStrikes; attempt++) {
      if (attempt > 1) await sleep(t.waitMs);
      try {
        const client = await connect({ url, timeoutMs: t.callTimeoutMs });
        client.close();
        return { quit: false, detail: "" };
      } catch (err) {
        detail = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
        const stage = err instanceof ConnectError ? err.stage : undefined;
        if (stage !== "closed") return { quit: false, detail, ...(stage !== undefined ? { stage } : {}) };
      }
    }
    return { quit: true, detail, stage: "closed" };
  } catch (err) {
    return { quit: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

export type QuitStep = "script" | "save" | "lint" | "export" | "close";

export function closeQuitLine(step: QuitStep, message: string, doc?: string): string {
  const where = step !== "close" ? `during the ${step} step` : doc ? `while closing document ${doc}` : "while closing the document";
  return `quit: Affinity quit or crashed ${where} (${message.replace(/\s+/g, " ").trim()})`;
}

export const HOME_AFTER_QUIT = "affinity-axi   # home view, after restarting Affinity: check that it answers again";
