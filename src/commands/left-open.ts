// After a script call that timed out or lost the connection: reconnect once (bounded), read ONE listing,
// name the documents that are new since the call started and record the unsaved ones in the ledger.
// Read-only: the only script sent is the listing; nothing is closed or saved. Never throws.
// An unreachable result carries the stage of the last refused connect: "closed" means Affinity is gone.

import { markOwned, readOwned } from "../affinity/owned.js";
import { LIST_DOCUMENTS } from "../affinity/scripts.js";
import { emitList } from "../output/toon.js";
import { ConnectError, type ConnectFn, type ConnectStage } from "../mcp/types.js";
import { leftOpenNote } from "./batch-parts.js";
import { callJson, type DocListing } from "./run.js";
import { runDocHelp } from "./run-parts.js";

const BIN = "affinity-axi";

export interface LeftOpenTiming { budgetMs: number; waitMs: number; callTimeoutMs: number; deadStrikes: number }
export const LEFT_OPEN_TIMING: LeftOpenTiming = { budgetMs: 20_000, waitMs: 2_000, callTimeoutMs: 8_000, deadStrikes: 3 };

export interface LeftOpenInput {
  connect: ConnectFn;
  url: string | undefined;
  /** Upper-case uuids that are not this call's: open before it, or already handled. */
  known: ReadonlySet<string>;
  /** Upper-case uuids in `known` that still count when the listing shows them dirty (batch: the record's document). */
  also?: readonly string[];
  by: "run" | "batch";
  timing?: Partial<LeftOpenTiming>;
  sleep?: (ms: number) => Promise<void>; // tests pass a no-op
  now?: () => number; // tests pass a fake clock
}
export type LeftOpenStatus = "listed" | "busy" | "unreachable";
export interface LeftOpenResult {
  status: LeftOpenStatus;
  detail: string; // one line; "" when listed
  remaining: DocListing["documents"]; // listing order; [] unless listed
  /** The stage of the last failed connect when that error is a ConnectError ("closed": nothing accepts connections); absent when listed. */
  stage?: ConnectStage;
}

const msgOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim();

/** Reconnects, reads ONE listing, records the unsaved new documents in the ledger. Sends no close or save script. Never throws. */
export async function listLeftOpen(input: LeftOpenInput): Promise<LeftOpenResult> {
  const t: LeftOpenTiming = { ...LEFT_OPEN_TIMING, ...input.timing };
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = input.now ?? Date.now;
  let client: Awaited<ReturnType<ConnectFn>> | undefined;
  try {
    const deadline = now() + t.budgetMs;
    let listing: DocListing | undefined;
    let strikes = 0;
    let stage: ConnectStage | undefined;
    while (listing === undefined) {
      let busy = false;
      let msg = "";
      try {
        client = await input.connect({ url: input.url, timeoutMs: t.callTimeoutMs });
        const raw = await callJson<{ current?: string | null; documents?: Array<{ uuid: string; path?: string; dirty?: boolean; title?: string }> }>(
          client, LIST_DOCUMENTS, "listing documents", { timeoutMs: t.callTimeoutMs },
        );
        listing = {
          current: raw.current ?? null,
          documents: (raw.documents ?? []).map((d) => ({
            uuid: String(d.uuid),
            path: d.path ?? "",
            dirty: d.dirty === true,
            ...(typeof d.title === "string" ? { title: d.title } : {}),
          })),
        };
        break;
      } catch (err) {
        client?.close();
        client = undefined;
        msg = msgOf(err);
        stage = err instanceof ConnectError ? err.stage : undefined;
        busy = /timed out/.test(msg);
      }
      strikes = busy ? 0 : strikes + 1;
      if (strikes >= t.deadStrikes || now() + t.waitMs >= deadline) {
        return { status: busy ? "busy" : "unreachable", detail: msg, remaining: [], ...(stage !== undefined ? { stage } : {}) };
      }
      await sleep(t.waitMs);
    }
    const also = new Set((input.also ?? []).map((u) => u.toUpperCase()));
    const remaining = listing.documents.filter((d) => {
      const u = d.uuid.toUpperCase();
      return !input.known.has(u) || (also.has(u) && d.dirty);
    });
    const held = readOwned();
    const fresh = remaining.filter((d) => d.path === "" && !held.has(d.uuid.toUpperCase()));
    markOwned(fresh.map((d) => d.uuid), input.by);
    return { status: "listed", detail: "", remaining };
  } catch (err) {
    return { status: "unreachable", detail: msgOf(err), remaining: [] };
  } finally {
    try {
      client?.close();
    } catch {
      // already closed
    }
  }
}

const statusLine = (r: LeftOpenResult): string | undefined => {
  switch (r.status) {
    case "listed":
      return undefined;
    case "busy":
      return `recovery: gave up: ${r.detail}`;
    case "unreachable":
      return `recovery: cannot reach Affinity: ${r.detail}`;
  }
};

/** The stdout block of `run`. */
export function leftOpenReport(r: LeftOpenResult): { lines: string[]; helps: string[] } {
  const lines = [statusLine(r) ?? "recovery: reconnected to Affinity after the failed call"];
  if (r.remaining.length > 0) {
    lines.push(emitList("leftOpen", r.remaining.map((d) => ({ uuid: d.uuid, title: d.title ?? "", dirty: d.dirty })), ["uuid", "title", "dirty"]));
  }
  const helps =
    r.status === "listed"
      ? [
          ...runDocHelp(BIN, false, "", r.remaining),
          `${BIN}   # home view: a timed-out script keeps running in Affinity and may still create documents; check before retrying`,
        ]
      : [
          `${BIN}   # home view, once Affinity answers: lists the documents this run left open`,
          `${BIN} doc save <doc> <path-under-Desktop>.af   # keep one, then doc close <doc>; or close it in Affinity with Don't Save`,
        ];
  return { lines, helps };
}

/** The row-note parts of `batch`. */
export function leftOpenNotes(r: LeftOpenResult): string[] {
  const notes = r.remaining.map(leftOpenNote);
  const line = statusLine(r);
  if (line !== undefined) notes.push(line.replace(/^recovery: /, ""));
  return notes;
}

/** `recovery: ...` for the batch summary; undefined when listed. */
export function leftOpenStatusLine(r: LeftOpenResult): string | undefined {
  return statusLine(r);
}
