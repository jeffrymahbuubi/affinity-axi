// `doc close`: one clean document, and `--mine`, which closes every clean open document this tool
// created from the current folder (unsaved ones are kept and listed). Ownership comes from the ledger.
// Each close call is preceded by the --settle wait, and one more wait follows the last close. A close call
// that loses Affinity is checked for a quit: it is reported, and --relaunch starts Affinity again (once).

import type { Parsed } from "../cli/args.js";
import { readOwned, pruneOwned, scopeOf } from "../affinity/owned.js";
import { relaunchAffinity, relaunchLine } from "../affinity/relaunch.js";
import { LIST_DOCUMENTS } from "../affinity/scripts.js";
import { TransportError } from "../mcp/client.js";
import { AxiError, UsageError } from "../output/errors.js";
import { helpBlock } from "../output/suggest.js";
import { emitKV, emitList, print } from "../output/toon.js";
import type { AffinityClient, ConnectFn, DocInfo } from "../mcp/types.js";
import { isStreamLost, realSleep } from "./batch-resume.js";
import { HOME_AFTER_QUIT, closeQuitLine, probeQuit, relaunchHelp, settleMs, wantsRelaunch, type CloseDeps, type RelaunchCommand } from "./close-guard.js";
import { DOC_CLOSE, resolveDoc, runDocScript, urlFlag } from "./doc.js";
import { callJson } from "./run.js";

const BIN = "affinity-axi";
const STILL_OPEN = "check Affinity for an open dialog and answer it by hand; do not re-run blindly";
const GONE = "gone with Affinity";
const UNSAVED_AT_QUIT = "unsaved when Affinity quit; Affinity may offer to recover it at its next start";
const NOT_REPEATED = "relaunch: not repeated (1 per command)";

interface Ctx {
  connect: ConnectFn;
  url: string | undefined;
  relaunch: boolean;
  deps: CloseDeps;
  /** The --settle wait; does nothing when it is 0. */
  wait: () => Promise<void>;
}

type Listing = { current: string | null; documents: DocInfo[] };

const listDocs = (client: AffinityClient): Promise<Listing> => callJson<Listing>(client, LIST_DOCUMENTS, "listing documents");
const sendClose = (client: AffinityClient, uuid: string): Promise<{ status: string }> =>
  runDocScript<{ status: string }>(client, DOC_CLOSE(uuid), "closing the document");

/** The close call may have taken Affinity with it: the stream is gone, or the call timed out. */
const isDrop = (err: unknown): err is TransportError => isStreamLost(err) || (err instanceof TransportError && /timed out/.test(err.message));

const probe = async (c: Ctx): Promise<boolean> => (await probeQuit(c.connect, c.url, { sleep: c.deps.sleep })).quit;

export async function runClose(parsed: Parsed, connect: ConnectFn, deps: CloseDeps = {}): Promise<number> {
  const ref = parsed.positionals[0];
  const mine = parsed.flags["mine"] === true;
  if (ref === undefined && !mine) {
    throw new UsageError("give a document or --mine", `e.g. ${BIN} doc close 70E876CB, or ${BIN} doc close --mine`);
  }
  if (ref !== undefined && mine) {
    throw new UsageError("<doc> and --mine cannot be combined", "--mine closes every document affinity-axi created from this folder");
  }
  const ms = settleMs(parsed, { closes: true, needs: "a close", why: "there is nothing to wait for" });
  const sleep = deps.sleep ?? realSleep;
  const ctx: Ctx = {
    connect,
    url: urlFlag(parsed),
    relaunch: wantsRelaunch(parsed),
    deps,
    wait: async () => {
      if (ms > 0) await sleep(ms);
    },
  };
  const client = await connect({ url: ctx.url });
  try {
    return mine ? await closeMine(client, ctx) : await closeOne(client, ref!, ctx);
  } finally {
    client.close();
  }
}

// ---- doc close <doc> ----

function refuseDirty(doc: DocInfo): never {
  throw new AxiError(
    `document ${doc.uuid} (${doc.title}) has unsaved changes; closing it would open a save prompt that hangs Affinity`,
    `the SDK cannot discard a document: run '${BIN} doc save ${doc.uuid.slice(0, 8)} <path-under-Desktop>.af' first, then close it; or close it in Affinity with Don't Save`,
  );
}

const stillOpen = (uuid: string): AxiError => new AxiError(`document ${uuid} is still open after close`, STILL_OPEN);

async function closeOne(client: AffinityClient, ref: string, c: Ctx): Promise<number> {
  const doc = await resolveDoc(client, ref);
  if (doc.dirty) refuseDirty(doc);
  await c.wait();
  let out: { status: string };
  try {
    out = await sendClose(client, doc.uuid);
  } catch (err) {
    if (!isDrop(err) || !(await probe(c))) throw err;
    return quitOne(c, doc, err.message);
  }
  if (out.status === "dirty") refuseDirty(doc);
  if (out.status === "missing") throw new UsageError(`no open document matches "${ref}"`, `run '${BIN}' to list open documents`);
  if (out.status !== "closed") throw stillOpen(doc.uuid);
  await c.wait();
  print(emitKV([["closed", doc.uuid]]));
  return 0;
}

/** The help block of a quit that stays unhealed; without --relaunch its last line names the flag. */
function quitHelp(command: RelaunchCommand, c: Ctx): string {
  const tip = relaunchHelp(command, c.relaunch);
  return helpBlock([HOME_AFTER_QUIT, ...(tip !== undefined ? [tip] : [])]);
}

/** The report after a quit that stays unhealed: the document went with Affinity. */
function printGone(c: Ctx, lines: string[], uuid: string): number {
  const done = `done: document ${uuid} had no unsaved changes; it is gone with Affinity, nothing to redo`;
  print([...lines, done, quitHelp("doc close", c)].join("\n"));
  return 1;
}

async function quitOne(c: Ctx, doc: DocInfo, message: string): Promise<number> {
  const id8 = doc.uuid.slice(0, 8);
  const lines = [closeQuitLine("close", message, id8)];
  if (!c.relaunch) return printGone(c, lines, doc.uuid);
  const restarted = await relaunchAffinity(c.connect, c.url, c.deps.relaunch);
  lines.push(relaunchLine(restarted));
  if (!restarted.ok) return printGone(c, lines, doc.uuid);

  let client: AffinityClient | undefined;
  try {
    let listing: Listing;
    try {
      client = await c.connect({ url: c.url });
      listing = await listDocs(client);
    } catch (err) {
      lines.push(listFailed(err));
      return printGone(c, lines, doc.uuid);
    }
    const key = doc.uuid.toUpperCase();
    const open = listing.documents.map((d) => d.uuid);
    const still = listing.documents.find((d) => d.uuid.toUpperCase() === key);
    let status = "missing";
    if (still && !still.dirty) {
      await c.wait();
      try {
        status = (await sendClose(client, still.uuid)).status;
      } catch (err) {
        if (isDrop(err) && (await probe(c))) {
          lines.push(closeQuitLine("close", err.message, id8), NOT_REPEATED);
          return printGone(c, lines, doc.uuid);
        }
        print(lines.join("\n"));
        throw err;
      }
      if (status === "closed") await c.wait();
    } else if (still) {
      status = "dirty";
    }
    const closed = status === "closed" || status === "missing";
    pruneOwned(closed ? open.filter((u) => u.toUpperCase() !== key) : open);
    if (!closed) {
      print(lines.join("\n"));
      if (status === "dirty") refuseDirty(still!);
      throw stillOpen(doc.uuid);
    }
    lines.push(emitKV([["closed", status === "closed" ? doc.uuid : `${doc.uuid} (${GONE})`]]));
    print(lines.join("\n"));
    return 0;
  } finally {
    client?.close();
  }
}

const listFailed = (err: unknown): string =>
  `note: could not list documents after the restart: ${(err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim()}`;

// ---- doc close --mine ----

interface Row extends Record<string, unknown> {
  doc: string;
}

interface Tally {
  closed: Row[];
  kept: Row[];
  /** Upper-case uuids closed by this command (not those that went with a quit Affinity). */
  gone: Set<string>;
  failed: boolean;
}

/** A close call that may have lost Affinity: `rest` is its document and the targets not tried. */
interface Drop {
  error: TransportError;
  rest: DocInfo[];
}

const shortId = (d: DocInfo): string => d.uuid.slice(0, 8);
const unsavedWhy = (id8: string): string =>
  `unsaved; doc save ${id8} <path-under-Desktop>.af then doc close ${id8}, or close it in Affinity with Don't Save`;
const keepUnsaved = (t: Tally, id8: string): void => {
  t.kept.push({ doc: id8, why: unsavedWhy(id8) });
};

/** Closes the clean targets in order. Stops at a drop; else waits once more when the last call closed. */
async function closeTargets(client: AffinityClient, targets: DocInfo[], c: Ctx, t: Tally): Promise<Drop | undefined> {
  let lastClosed = false;
  for (const [i, d] of targets.entries()) {
    const id8 = shortId(d);
    if (d.dirty) {
      keepUnsaved(t, id8);
      continue;
    }
    await c.wait();
    lastClosed = false;
    try {
      const out = await sendClose(client, d.uuid);
      lastClosed = out.status === "closed";
      if (out.status === "closed" || out.status === "missing") {
        t.closed.push({ doc: id8, how: "closed" });
        t.gone.add(d.uuid.toUpperCase());
      } else if (out.status === "dirty") {
        keepUnsaved(t, id8);
      } else {
        t.failed = true;
        t.kept.push({ doc: id8, why: `still open after close (${out.status})` });
      }
    } catch (err) {
      if (isDrop(err)) return { error: err, rest: targets.slice(i) };
      if (!(err instanceof AxiError)) throw err;
      t.failed = true;
      t.kept.push({ doc: id8, why: err.message });
    }
  }
  if (lastClosed) await c.wait();
  return undefined;
}

/** Affinity still answers: the failed target and the untried ones are kept; no further close is sent. */
function keepRest(t: Tally, drop: Drop): void {
  t.failed = true;
  const message = drop.error.message;
  drop.rest.forEach((d, i) => {
    const id8 = shortId(d);
    if (d.dirty) keepUnsaved(t, id8);
    else t.kept.push({ doc: id8, why: i === 0 || isStreamLost(drop.error) ? message : `not tried: ${message}` });
  });
}

/** Affinity quit: the clean rest went with it, and unsaved targets are reported as lost to the quit. */
function markQuit(t: Tally, drop: Drop): void {
  for (const d of drop.rest) {
    if (d.dirty) keepUnsaved(t, shortId(d));
    else t.closed.push({ doc: shortId(d), how: GONE });
  }
  t.kept = t.kept.map((row) => (row["why"] === unsavedWhy(row.doc) ? { doc: row.doc, why: UNSAVED_AT_QUIT } : row));
}

async function closeMine(client: AffinityClient, c: Ctx): Promise<number> {
  const listing = await listDocs(client);
  const ledger = readOwned();
  const scope = scopeOf();
  const mine = (d: DocInfo): boolean => ledger.get(d.uuid.toUpperCase())?.scope === scope;
  const ownedOpen = listing.documents.filter((d) => ledger.has(d.uuid.toUpperCase()));
  const targets = ownedOpen.filter(mine);
  const others = ownedOpen.length - targets.length;
  const t: Tally = { closed: [], kept: [], gone: new Set(), failed: false };
  const prune = (open: DocInfo[]): void => pruneOwned(open.map((d) => d.uuid).filter((u) => !t.gone.has(u.toUpperCase())));
  const report = (tail: string[]): void => {
    const out: string[] = [];
    if (targets.length === 0) out.push("note: no open document was created by affinity-axi from this folder");
    else out.push(emitList("closed", t.closed, ["doc", "how"]));
    if (t.kept.length > 0) out.push(emitList("kept", t.kept, ["doc", "why"]));
    if (others > 0) out.push(`others: ${others}   # created from other folders; close them by id`);
    print([...out, ...tail].join("\n"));
  };

  const drop = await closeTargets(client, targets, c, t);
  if (!drop || !(await probe(c))) {
    if (drop) keepRest(t, drop);
    prune(listing.documents);
    report([]);
    return t.failed ? 1 : 0;
  }

  // Affinity quit. The ledger is pruned only from a listing taken after a restart.
  markQuit(t, drop);
  const lines = [closeQuitLine("close", drop.error.message, shortId(drop.rest[0]!))];
  const unhealed = (): number => {
    report([...lines, quitHelp("doc close --mine", c)]);
    return 1;
  };
  if (!c.relaunch) return unhealed();
  const restarted = await relaunchAffinity(c.connect, c.url, c.deps.relaunch);
  lines.push(relaunchLine(restarted));
  if (!restarted.ok) return unhealed();

  let fresh: AffinityClient | undefined;
  try {
    let after: Listing;
    try {
      fresh = await c.connect({ url: c.url });
      after = await listDocs(fresh);
    } catch (err) {
      lines.push(listFailed(err));
      return unhealed();
    }
    // Only documents this command was already closing, still listed and still this tool's from this folder.
    const lost = new Set(drop.rest.filter((d) => !d.dirty).map((d) => d.uuid.toUpperCase()));
    const still = after.documents.filter((d) => lost.has(d.uuid.toUpperCase()) && mine(d));
    const relisted = new Set(still.map(shortId));
    t.closed = t.closed.filter((row) => !(row["how"] === GONE && relisted.has(row.doc)));
    t.failed = false; // only a retried close decides the exit code
    const again = await closeTargets(fresh, still, c, t);
    if (again) {
      if (await probe(c)) {
        markQuit(t, again);
        lines.push(closeQuitLine("close", again.error.message, shortId(again.rest[0]!)), NOT_REPEATED);
        return unhealed();
      }
      keepRest(t, again);
    }
    prune(after.documents);
    report(lines);
    return t.failed ? 1 : 0;
  } finally {
    fresh?.close();
  }
}
