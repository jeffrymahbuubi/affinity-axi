// Discard recovery: after a script call that timed out or lost the connection, reconnect, find the unsaved
// documents the run created, record them in the ledger and drop them. Bounded in time, never throws, and
// only ever closes documents that pass the candidate rule. Also the active-run marks: a pid file per running
// `run`/`batch`, so a recovery (or a discard of a failed script that returned) can tell that another lane
// is running and drops nothing then.

import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { markOwned, readOwned } from "../affinity/owned.js";
import { stateDir } from "../affinity/portable.js";
import { shown } from "../affinity/paths.js";
import { LIST_DOCUMENTS } from "../affinity/scripts.js";
import { emitList } from "../output/toon.js";
import type { ConnectFn } from "../mcp/types.js";
import { discardDoc } from "./finish.js";
import { callJson, type DocListing } from "./run.js";
import { discardHelp } from "./run-finish.js";
import { leftOpenNote, leftoverNote } from "./batch-parts.js";

const BIN = "affinity-axi";
const id8 = (uuid: string): string => uuid.slice(0, 8).toUpperCase();

export interface RecoverTiming { budgetMs: number; waitMs: number; callTimeoutMs: number; settleMs: number; deadStrikes: number }
export const RECOVER_TIMING: RecoverTiming = { budgetMs: 45_000, waitMs: 2_000, callTimeoutMs: 10_000, settleMs: 1_500, deadStrikes: 3 };

export interface RecoverInput {
  connect: ConnectFn;
  url: string | undefined;
  /** Upper-case uuids that are not this run's: open before the call, or already handled. */
  known: ReadonlySet<string>;
  /** Upper-case uuids that are this run's although they are in `known` (batch: the record's own document). */
  also?: readonly string[];
  desktop: string;
  by: "run" | "batch";
  /** Quiet window (ms) to keep watching for documents the timed-out script still creates; absent or 0 = no watch. */
  quietMs?: number;
  timing?: Partial<RecoverTiming>;
  sleep?: (ms: number) => Promise<void>; // tests pass a no-op
  now?: () => number; // tests pass a fake clock
}
export type RecoverStatus = "done" | "busy" | "unreachable" | "concurrent";
export interface RecoverResult {
  status: RecoverStatus;
  detail: string; // one line, no newline
  discarded: string[]; // upper-case uuids, listing order
  remaining: DocListing["documents"]; // this run's documents that are still open
  recorded: boolean; // `remaining` are in the ledger
  failures: string[]; // "<id8>: <message>"
  leftovers: string[]; // throwaway copies that could not be deleted
  watchedMs?: number; // set when the quiet-window watch ran
  watchStopped?: string; // why a listing ended the watch early
}

type Docs = DocListing["documents"];

const msgOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();

// ---- active-run marks ----

const marks = new Map<string, number>(); // file -> holders in this process
const activeDir = (): string => join(stateDir(), "active");

/** Marks this process as an active run; the returned function removes the mark. Never throws. */
export function enterRun(): () => void {
  try {
    const dir = activeDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${process.pid}.json`);
    writeFileSync(file, JSON.stringify({ pid: process.pid, time: new Date().toISOString() }));
    marks.set(file, (marks.get(file) ?? 0) + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const n = (marks.get(file) ?? 1) - 1;
      if (n > 0) {
        marks.set(file, n);
        return;
      }
      marks.delete(file);
      try {
        rmSync(file, { force: true });
      } catch {
        // a stale mark of a live pid only makes another recovery more cautious
      }
    };
  } catch {
    return () => {};
  }
}

/** True when another live process holds an active-run mark. Removes marks of dead processes. Never throws. */
export function othersActive(): boolean {
  let alive = false;
  try {
    const dir = activeDir();
    for (const name of readdirSync(dir)) {
      const m = /^(\d+)\.json$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          try {
            rmSync(join(dir, name), { force: true });
          } catch {
            // best effort
          }
        } else alive = true; // EPERM: the process exists
      }
    }
  } catch {
    return alive;
  }
  return alive;
}

// ---- recovery ----

const keyOf = (docs: Docs): string => docs.map((d) => d.uuid.toUpperCase()).sort().join(",");

/** Never throws. */
export async function recoverDiscard(input: RecoverInput): Promise<RecoverResult> {
  const t: RecoverTiming = { ...RECOVER_TIMING, ...input.timing };
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = input.now ?? Date.now;
  const result: RecoverResult = { status: "done", detail: "", discarded: [], remaining: [], recorded: true, failures: [], leftovers: [] };
  let client: Awaited<ReturnType<ConnectFn>> | undefined;
  try {
    const deadline = now() + t.budgetMs;
    const ledgerBefore = readOwned();
    const also = new Set((input.also ?? []).map((u) => u.toUpperCase()));
    const candidatesOf = (l: DocListing): Docs =>
      l.documents.filter((d) => {
        const u = d.uuid.toUpperCase();
        return d.path === "" && (!input.known.has(u) || also.has(u)) && !ledgerBefore.has(u);
      });
    const list = async (): Promise<DocListing> => {
      const raw = await callJson<{ current?: string | null; documents?: Array<{ uuid: string; path?: string; dirty?: boolean; title?: string }> }>(
        client!, LIST_DOCUMENTS, "listing documents", { timeoutMs: t.callTimeoutMs },
      );
      return {
        current: raw.current ?? null,
        documents: (raw.documents ?? []).map((d) => ({
          uuid: String(d.uuid),
          path: d.path ?? "",
          dirty: d.dirty === true,
          ...(typeof d.title === "string" ? { title: d.title } : {}),
        })),
      };
    };

    // 2. Reach.
    let listing: DocListing | undefined;
    let strikes = 0;
    while (listing === undefined) {
      let busy = false;
      let msg = "";
      try {
        client = await input.connect({ url: input.url, timeoutMs: t.callTimeoutMs });
        listing = await list();
        break;
      } catch (err) {
        client?.close();
        client = undefined;
        msg = msgOf(err);
        busy = /timed out/.test(msg);
      }
      strikes = busy ? 0 : strikes + 1;
      if (strikes >= t.deadStrikes || now() + t.waitMs >= deadline) {
        result.status = busy ? "busy" : "unreachable";
        result.detail = msg;
        return result;
      }
      await sleep(t.waitMs);
    }

    // 3-4. Candidates, settled by two agreeing listings.
    let cands = candidatesOf(listing);
    const marked = new Set<string>();
    const mark = (docs: Docs): void => {
      if (docs.length === 0 || othersActive()) return;
      markOwned(docs.map((d) => d.uuid), input.by);
      for (const d of docs) marked.add(d.uuid.toUpperCase());
    };
    const giveUp = (detail: string): RecoverResult => {
      mark(cands);
      result.status = "busy";
      result.detail = detail;
      result.remaining = cands;
      result.recorded = cands.every((d) => marked.has(d.uuid.toUpperCase()));
      return result;
    };
    for (;;) {
      await sleep(t.settleMs);
      let next: DocListing;
      try {
        next = await list();
      } catch (err) {
        return giveUp(msgOf(err));
      }
      const nc = candidatesOf(next);
      const agreed = keyOf(nc) === keyOf(cands);
      cands = nc;
      listing = next;
      if (agreed) break;
      if (now() >= deadline) return giveUp("documents were still appearing");
    }

    // 5. Guard.
    if (othersActive()) {
      result.status = "concurrent";
      result.remaining = cands;
      result.recorded = false;
      return result;
    }

    // 6. Mark, then drop.
    mark(cands);
    const dropOne = async (d: Docs[number]): Promise<boolean> => {
      try {
        const r = await discardDoc(client!, input.desktop, d.uuid);
        if (r.status === "failed") {
          result.failures.push(`${id8(d.uuid)}: ${msgOf(r.message)}`);
          result.remaining.push(d);
        } else result.discarded.push(d.uuid.toUpperCase());
        if ("leftover" in r && r.leftover) result.leftovers.push(r.leftover);
        return false;
      } catch (err) {
        result.failures.push(`${id8(d.uuid)}: ${msgOf(err)}`);
        return true;
      }
    };
    const lost = (): void => {
      result.status = "busy";
      result.detail = "the connection was lost while dropping documents";
    };
    for (let i = 0; i < cands.length; i++) {
      if (await dropOne(cands[i]!)) {
        result.remaining.push(...cands.slice(i));
        lost();
        break;
      }
    }

    const quietMs = input.quietMs ?? 0;
    if (result.status === "done" && quietMs > 0) {
      // 7a. Watch a quiet window for documents the script still creates.
      const seen = new Set(cands.map((d) => d.uuid.toUpperCase()));
      const start = now();
      let lastNew = start;
      while (now() < deadline && now() - lastNew < quietMs) {
        await sleep(t.waitMs);
        let fresh: Docs;
        try {
          fresh = candidatesOf(await list()).filter((d) => !seen.has(d.uuid.toUpperCase()));
        } catch (err) {
          result.watchStopped = msgOf(err);
          break;
        }
        for (const d of fresh) {
          seen.add(d.uuid.toUpperCase());
          lastNew = now();
          if (othersActive()) {
            result.remaining.push(d);
            continue;
          }
          mark([d]);
          if (await dropOne(d)) {
            result.remaining.push(d);
            lost();
            break;
          }
        }
        if (result.status !== "done") break;
      }
      result.watchedMs = now() - start;
    } else {
      // 7. Late arrivals: named and recorded, never dropped.
      try {
        const last = await list();
        const seen = new Set(cands.map((d) => d.uuid.toUpperCase()));
        const late = candidatesOf(last).filter((d) => !seen.has(d.uuid.toUpperCase()));
        mark(late);
        result.remaining.push(...late);
      } catch {
        // the final listing is a bonus
      }
    }
    result.recorded = result.remaining.every((d) => marked.has(d.uuid.toUpperCase()));
    return result;
  } catch (err) {
    if (result.status === "done") {
      result.status = "unreachable";
      result.detail = msgOf(err);
    }
    return result;
  } finally {
    try {
      client?.close();
    } catch {
      // already closed
    }
  }
}

// ---- output ----

/** The two help lines a `busy` or `unreachable` recovery adds. */
export const DEAD_HELPS: readonly string[] = [
  `${BIN} doc close --mine --discard   # once Affinity answers: drops the unsaved documents affinity-axi recorded from this folder`,
  `${BIN}   # home view: a document of this run that was never listed is not recorded; close it in Affinity with Don't Save`,
];

const statusLine = (r: RecoverResult): string => {
  switch (r.status) {
    case "done":
      return "recovery: reconnected to Affinity after the failed call";
    case "busy":
      return `recovery: gave up: ${r.detail}`;
    case "unreachable":
      return `recovery: cannot reach Affinity: ${r.detail}`;
    case "concurrent":
      return "recovery: skipped: another affinity-axi run is active, so its documents cannot be told from this run's";
  }
};

/** The stdout block of `run`. */
export function recoveryReport(r: RecoverResult): { lines: string[]; helps: string[] } {
  const lines = [statusLine(r)];
  if (r.watchedMs !== undefined) lines.push(`recovery: watched ${(r.watchedMs / 1000).toFixed(1)} s for late documents`);
  if (r.watchStopped !== undefined) lines.push(`recovery: stopped watching for late documents: ${r.watchStopped}`);
  lines.push(r.discarded.length > 0 ? `discarded: ${r.discarded.map(id8).join(" ")}   # created by the failed run` : "discarded: none");
  for (const f of r.failures) lines.push(`recovery: failed at discard: ${f}`);
  for (const p of r.leftovers) lines.push(`leftover: ${shown(p)}`);
  if (r.remaining.length > 0) {
    lines.push(emitList("leftOpen", r.remaining.map((d) => ({ uuid: d.uuid, title: d.title ?? "", dirty: d.dirty })), ["uuid", "title", "dirty"]));
  }
  const helps: string[] = [];
  const home = `${BIN}   # home view: close this run's documents by id, or in Affinity with Don't Save`;
  if (r.recorded && r.remaining.length > 0) helps.push(discardHelp(r.remaining) ?? `${BIN} doc close --mine   # close the documents this run left open`);
  if (r.status === "busy" || r.status === "unreachable") {
    helps.push(...DEAD_HELPS);
  }
  if (r.status === "concurrent" || (r.remaining.length > 0 && !r.recorded)) helps.push(home);
  for (const p of r.leftovers) helps.push(`delete ${shown(p)}: the throwaway copy could not be removed`);
  return { lines, helps: [...new Set(helps)] };
}

/** The row-note parts of `batch`. */
export function recoveryNotes(r: RecoverResult): string[] {
  const notes: string[] = [];
  if (r.discarded.length > 0) notes.push(`discarded after failure: ${r.discarded.map(id8).join(" ")}`);
  for (const d of r.remaining) notes.push(leftOpenNote(d));
  for (const f of r.failures) notes.push(`discard failed: ${f}`);
  for (const p of r.leftovers) notes.push(leftoverNote(p));
  if (r.status !== "done") notes.push(statusLine(r).replace(/^recovery: /, ""));
  return notes;
}
