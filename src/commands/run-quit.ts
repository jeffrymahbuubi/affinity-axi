// What `run` prints and does when Affinity quits or crashes during it (#25): what was already saved and exported,
// what is left, and with --relaunch one restart. The whole command runs again only when no file had been written
// and the script calls no generative AI.

import { relaunchAffinity, relaunchLine, type RelaunchDeps } from "../affinity/relaunch.js";
import { shown } from "../affinity/paths.js";
import type { ConnectFn } from "../mcp/types.js";
import { helpBlock } from "../output/suggest.js";
import { print } from "../output/toon.js";
import { HOME_AFTER_QUIT, closeQuitLine, relaunchHelp } from "./close-guard.js";
import type { Interrupted } from "./run-finish.js";
import { fontHint } from "./run-parts.js";

const BIN = "affinity-axi";

export interface QuitRun {
  connect: ConnectFn;
  url: string | undefined;
  relaunch: RelaunchDeps | undefined;
  /** --relaunch was given. */
  wanted: boolean;
  /** 1, or 2 for the run after a restart. */
  attempt: number;
  generative: boolean;
}

export interface Quit {
  /** The report lines printed before the quit line. */
  head: string[];
  interrupted: Interrupted;
  /** The script's output (for the font help). */
  text: string;
  /** --out as parsed. */
  out?: string;
}

function doneLine(i: Interrupted): string {
  const parts = [...(i.saved !== undefined ? [`saved ${i.saved}`] : []), ...(i.exported !== undefined ? [`exported ${i.exported}`] : [])];
  return `done: ${parts.length > 0 ? parts.join("; ") : "nothing was saved or exported"}`;
}

function leftLine(i: Interrupted, generative: boolean): string {
  if (i.step === "close") return "closed: false (the document is gone with Affinity; nothing to redo)";
  if (i.saved !== undefined) return `todo: the ${i.step} was not done; the script and the save are not run again`;
  if (generative) return "todo: not run again automatically (the script calls generative AI); check the provenance log first";
  return "todo: run this command again after restarting Affinity";
}

function quitHelps(q: Quit): string[] {
  const { saved, exported, preset } = q.interrupted;
  const helps = [HOME_AFTER_QUIT];
  if (saved === undefined) return helps;
  helps.push(`${BIN} doc open ${saved}`);
  if (preset !== undefined && q.out !== undefined && exported === undefined && !q.interrupted.lintFailed) {
    helps.push(`${BIN} export <doc> "${preset}" ${shown(q.out)}   # with the uuid doc open prints; then doc close <doc>`);
  }
  return helps;
}

/** Prints the report; returns the exit code, or "rerun" when the caller has to run the command once more. */
export async function quitReport(q: Quit, run: QuitRun): Promise<number | "rerun"> {
  const i = q.interrupted;
  print([...q.head, closeQuitLine(i.step, i.error.message)].join("\n"));

  let restarted = false;
  if (run.wanted && run.attempt > 1) print("relaunch: not repeated (1 per command)");
  else if (run.wanted) {
    const r = await relaunchAffinity(run.connect, run.url, run.relaunch);
    print(relaunchLine(r));
    restarted = r.ok;
  }

  const nothingWritten = i.saved === undefined && i.exported === undefined;
  if (restarted && i.step !== "close" && nothingWritten && !run.generative) {
    print("rerun: attempt 2 of 2");
    return "rerun";
  }

  // A restart heals a quit in the close step: the files exist and the document is gone.
  const healed = restarted && i.step === "close";
  const helps = healed ? [...(i.saved !== undefined ? [`${BIN} doc open ${i.saved}`] : []), ...i.fontHelps, ...fontHint(q.text)] : quitHelps(q);
  const tip = healed ? undefined : relaunchHelp("run", run.wanted);
  if (tip !== undefined) helps.push(tip);
  const left = healed ? "closed: true (gone with Affinity)" : leftLine(i, run.generative);
  print([doneLine(i), left, ...(helps.length > 0 ? [helpBlock([...new Set(helps)])] : [])].join("\n"));
  return healed && !i.lintFailed ? 0 : 1;
}
