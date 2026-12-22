// Start Affinity again after it quit and wait until its MCP server answers.
// Launching never goes through a shell and never stops a process: a launch while Affinity still runs only
// brings it forward. macOS and Windows only. The process runner and the file system are injected for tests.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ConnectError, type ConnectFn, type ConnectStage } from "../mcp/types.js";

export interface RelaunchTiming { graceMs: number; budgetMs: number; retryMs: number; connectTimeoutMs: number; readyMs: number }
export const RELAUNCH_TIMING: RelaunchTiming = { graceMs: 1_000, budgetMs: 120_000, retryMs: 1_000, connectTimeoutMs: 5_000, readyMs: 2_000 };
export type LaunchResult = { ok: true; how: string } | { ok: false; detail: string };
export type Launcher = () => LaunchResult; // starts Affinity and returns; does not wait for it
export interface LaunchIo {
  platform: NodeJS.Platform; env: NodeJS.ProcessEnv;
  readdir(dir: string): string[]; exists(path: string): boolean; // readdir: [] when unreadable
  runSync(cmd: string, args: string[]): number | null; // exit status; null when it could not start or timed out (15 s)
  spawnDetached(cmd: string, args: string[]): void;     // detached, stdio ignored, unref; throws when it cannot start
}

const BUNDLE_ID = "com.canva.affinity";
const PACKAGE_FAMILY = "Canva.Affinity_8a0j1tnjnt4a4";
const APP_ENV = "AFFINITY_AXI_APP";
const RUN_TIMEOUT_MS = 15_000;

const REAL_IO: LaunchIo = {
  platform: process.platform,
  env: process.env,
  readdir: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  exists: (path) => existsSync(path),
  runSync: (cmd, args) => {
    const r = spawnSync(cmd, args, { stdio: "ignore", timeout: RUN_TIMEOUT_MS });
    return r.error ? null : r.status;
  },
  spawnDetached: (cmd, args) => {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {}); // a failed start is reported below, by the missing pid
    if (child.pid === undefined) throw new Error(`${cmd} could not be started`);
    child.unref();
  },
};

const msgOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();
const couldNotStart = (message: string): LaunchResult => ({ ok: false, detail: `could not start Affinity: ${message}` });

export function supportsRelaunch(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function detached(io: LaunchIo, cmd: string, args: string[], how: string): LaunchResult {
  try {
    io.spawnDetached(cmd, args);
  } catch (err) {
    return couldNotStart(msgOf(err));
  }
  return { ok: true, how };
}

/** macOS `open`; `shownAs` is the command as named in messages. */
function opened(io: LaunchIo, args: string[], how: string, shownAs: string): LaunchResult {
  const status = io.runSync("open", args);
  if (status === 0) return { ok: true, how };
  if (status === null) return couldNotStart(`${shownAs} did not run or timed out`);
  return { ok: false, detail: `${shownAs} exited ${status}; set ${APP_ENV} to the Affinity.app path` };
}

function launch(io: LaunchIo): LaunchResult {
  if (!supportsRelaunch(io.platform)) return couldNotStart("only macOS and Windows are supported");
  const app = io.env[APP_ENV];
  if (app) {
    if (!io.exists(app)) return { ok: false, detail: `${APP_ENV} names no existing file or folder` };
    return io.platform === "darwin" ? opened(io, ["-a", app], APP_ENV, `open -a ${APP_ENV}`) : detached(io, app, [], APP_ENV);
  }
  if (io.platform === "darwin") return opened(io, ["-b", BUNDLE_ID], `open -b ${BUNDLE_ID}`, `open -b ${BUNDLE_ID}`);

  const local = io.env["LOCALAPPDATA"];
  const dir = local ? join(local, "Microsoft", "WindowsApps") : "";
  const names = new Set((dir ? io.readdir(dir) : []).map((n) => n.toLowerCase()));
  if (names.has("affinity.exe")) return detached(io, join(dir, "Affinity.exe"), [], "Affinity.exe alias");
  // explorer opens a file window for an unknown id, so the start-menu entry needs the package folder.
  if (names.has(PACKAGE_FAMILY.toLowerCase())) {
    return detached(io, "explorer.exe", [`shell:AppsFolder\\${PACKAGE_FAMILY}!Canva.Affinity`], "Start-menu entry");
  }
  return { ok: false, detail: `Affinity was not found for this user; set ${APP_ENV} to the full path of Affinity.exe` };
}

export function defaultLauncher(io: Partial<LaunchIo> = {}): Launcher {
  const all: LaunchIo = { ...REAL_IO, ...io };
  return () => {
    try {
      return launch(all);
    } catch (err) {
      return couldNotStart(msgOf(err));
    }
  };
}

export interface RelaunchDeps { launch?: Launcher; sleep?: (ms: number) => Promise<void>; now?: () => number; timing?: Partial<RelaunchTiming> }
export interface RelaunchResult { ok: boolean; ms: number; how: string; detail: string; stage?: ConnectStage }

/** Waits graceMs, launches, polls connect until it answers, waits readyMs. Closes its own probe client. Never throws. */
export async function relaunchAffinity(connect: ConnectFn, url: string | undefined, deps: RelaunchDeps = {}): Promise<RelaunchResult> {
  const t: RelaunchTiming = { ...RELAUNCH_TIMING, ...deps.timing };
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  let how = "";
  let start: number | undefined;
  const failed = (detail: string, stage?: ConnectStage): RelaunchResult => ({
    ok: false, ms: start === undefined ? 0 : now() - start, how, detail, ...(stage !== undefined ? { stage } : {}),
  });
  try {
    await sleep(t.graceMs);
    const launched = (deps.launch ?? defaultLauncher())();
    if (!launched.ok) return failed(launched.detail);
    how = launched.how;
    start = now();
    let stage: ConnectStage | undefined;
    let last = "";
    do {
      try {
        const client = await connect({ url, timeoutMs: t.connectTimeoutMs });
        const ms = now() - start;
        try {
          client.close();
        } catch {
          // already closed
        }
        await sleep(t.readyMs);
        return { ok: true, ms, how, detail: "" };
      } catch (err) {
        last = msgOf(err);
        stage = err instanceof ConnectError ? err.stage : undefined;
        if (stage === "foreign" || stage === "invalid-url") return failed(last, stage);
      }
      await sleep(t.retryMs);
    } while (now() - start < t.budgetMs);
    const s = Math.round(t.budgetMs / 1000);
    return failed(
      stage === "closed"
        ? `Affinity was started (${how}) but its MCP server did not listen within ${s} s: check Affinity for a crash or recovery dialog, and that Settings > Model Context Protocol > Enable MCP server is on (it takes effect after a restart)`
        : `Affinity was started (${how}) and listens, but did not answer within ${s} s (${last}): check Affinity for a dialog and the internet connection`,
      stage,
    );
  } catch (err) {
    return failed(msgOf(err));
  }
}

export function relaunchLine(r: RelaunchResult): string {
  return r.ok
    ? `relaunch: Affinity restarted (${r.how}); its MCP server answered after ${Math.round(r.ms / 1000)} s`
    : `relaunch: failed: ${r.detail}`;
}
