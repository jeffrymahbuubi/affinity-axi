// `batch`: the row type, the run context and the pieces of one record that do not need the whole command:
// note helpers, left-open bookkeeping, the out-dir cleanup, provenance, the skip rule, the settle wait and the help lines.

import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { BrandKit } from "../affinity/brand.js";
import { finalizeFile, type Credit, type MetaOutcome } from "../affinity/metadata.js";
import { markOwned } from "../affinity/owned.js";
import { appendProvenance, extractUuids, sha256 } from "../affinity/provenance.js";
import type { BrandRef } from "../affinity/manifest-types.js";
import { shown } from "../affinity/paths.js";
import { dropStaged, landDir, stagedDirFor, stagingReason, sweepStaged } from "../affinity/stage.js";
import type { AffinityClient, AiHit, ConnectFn } from "../mcp/types.js";
import type { RecordTimer, StepTimer } from "./timing.js";
import { quitHelps, type QuitAt, type Sleep } from "./batch-resume.js";
import { FatalRecord } from "./fill-parts.js";
import { leftOpenNotes, leftOpenReport, leftOpenStatusLine, listLeftOpen } from "./left-open.js";
import type { DocListing } from "./run.js";

const BIN = "affinity-axi";
const NOTE_LIMIT = 200;

/** Above this many records, a batch without --save-dir needs --keep-open (each record's document stays open). */
export const KEEP_OPEN_LIMIT = 10;

export interface Row {
  key: string;
  status: "ok" | "failed" | "skipped";
  doc: string;
  ms: number;
  note: string;
  steps?: string; // the --timing cell
  timer?: RecordTimer; // never printed: listRow prints only the listed fields
}

export const ROW_FIELDS = ["key", "status", "doc", "ms", "note"];

export function oneLine(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > NOTE_LIMIT ? t.slice(0, NOTE_LIMIT - 3) + "..." : t;
}

/** Joins row note parts with "; ", dropping empty ones. */
export function joinNotes(parts: string[]): string {
  return parts.filter((p) => p !== "").join("; ");
}

/** Documents a failed record left behind: not in `known` (upper-cased UUIDs), plus `reported` when it is listed and dirty. */
export function strayDocs(known: ReadonlySet<string>, listing: DocListing | null, reported?: string): DocListing["documents"] {
  if (!listing) return [];
  const rep = reported?.toUpperCase();
  return listing.documents.filter((d) => {
    const id = d.uuid.toUpperCase();
    return !known.has(id) || (rep !== undefined && id === rep && d.dirty);
  });
}

/** `left open: 6681ED67 (unsaved)` | `(unsaved changes in welcome.af)` | `(welcome.af)`. */
export function leftOpenNote(d: { uuid: string; path: string; dirty: boolean }): string {
  const name = d.path === "" ? "" : (d.path.split(/[\\/]/).pop() ?? d.path);
  const what = name === "" ? "unsaved" : d.dirty ? `unsaved changes in ${name}` : name;
  return `left open: ${d.uuid.slice(0, 8).toUpperCase()} (${what})`;
}

/** Raster files in --out-dir finalized so far, and the mtime each had afterwards (a file is not redone until it changes). */
export interface Cleaned {
  n: number;
  seen: Map<string, number>;
}

/** A dot-folder --out-dir: files are written in a Desktop stage folder and moved by Node after each record. */
export interface Stage {
  dir: string | null; // null until stagedDirFor returned; only this folder is ever removed
  landed: number;
  leftovers: string[]; // temp paths that could not be removed (old sweep leftovers, export temp files)
  keep: boolean; // keep the stage folder (a script call failed, or .af files stay in it)
  noted: Set<string>; // .af files already named in a row note
}

export interface Ctx {
  flags: string[]; // replayable flags, for the run log
  force: boolean;
  client: AffinityClient;
  source: string; // the template as read (guard-scanned once)
  hits: AiHit[];
  file: string;
  helpers: boolean;
  timeoutMs: number;
  outDir: string | undefined;
  desktop: string | undefined; // the Desktop folder, read when --out-dir or --save-dir is given
  workDir: string | undefined; // where Affinity and the template write: outDir, or the stage folder for a dot-folder outDir
  stage?: Stage; // set only for a dot-folder --out-dir
  saveDir: string | undefined;
  brand: { kit: BrandKit; ref: BrandRef } | undefined;
  refused: Array<{ key: string; path: string }>; // targets checkOverwrite refused, for the help block
  credit: Credit | undefined; // the kit's credit, embedded into the rasters a template wrote to --out-dir
  cleaned: Cleaned;
  known: Set<string>; // upper-cased UUIDs of documents already open or already accounted for
  leftOpen: string[]; // UUIDs of documents a failed record left open, for the leftOpen: line
  leftClean: Set<string>; // UUIDs (as listed) of left-open documents the listing showed without unsaved changes
  preexisting: ReadonlySet<string>; // upper-cased UUIDs open when the batch started; never changed
  exportTo: { preset: string; ext: string; width: number | undefined } | undefined;
  skipExisting: boolean; // --on-exists skip
  exported: number;
  okDocs: Set<string>; // upper-cased UUIDs of the documents ok records reported, for the stillOpen line
  timing: boolean; // --timing: print the steps cell and the timing list
  timer: StepTimer; // the current record's timer
  recovery?: string; // the status line of a recovery that did not finish (not "done")
  recoveryHelps?: string[]; // the help lines that go with it
  quit?: boolean; // the recovery found Affinity gone (nothing accepts connections): no left-open report, a resume line instead
  settleMs: number; // --settle: wait before and after each document close
  sleep: Sleep;
  settled: number; // waits made
}

/** The --settle wait next to a document close, timed as step `settle`. */
export async function settle(c: Ctx, t: RecordTimer): Promise<void> {
  if (c.settleMs <= 0) return;
  await t.run("settle", () => c.sleep(c.settleMs));
  c.settled++;
}

const RASTER_EXT = /\.(png|jpe?g|webp)$/i;

/** Finalizes the rasters at the top level of `dir` written since `since` (ms) and not yet finalized; returns the outcomes. */
export function cleanOutDir(dir: string, since: number, credit: Credit | undefined, seen: Map<string, number>): MetaOutcome[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const file = join(dir, name);
    try {
      const st = statSync(file);
      if (!st.isFile() || !RASTER_EXT.test(name) || st.mtimeMs < since - 1000 || seen.get(file) === st.mtimeMs) return [];
      const o = finalizeFile(file, credit ? { credit } : {});
      seen.set(file, statSync(file).mtimeMs);
      return [o];
    } catch {
      return [];
    }
  });
}

/** Provenance for one generative record, with that record's args. */
export function logGenerative(c: Ctx, args: unknown, outcome: string, text: string, current: string | undefined): string | undefined {
  const documents = extractUuids(text);
  if (current && !documents.includes(current)) documents.push(current);
  try {
    appendProvenance({ time: new Date().toISOString(), script: c.file, sha256: sha256(c.source), identifiers: c.hits, args, outcome, documents });
    return undefined;
  } catch (err) {
    return `provenance NOT LOGGED (${err instanceof Error ? err.message : String(err)}); record this run by hand`;
  }
}

/** Records a document this batch created and left open (never one open before the batch started). */
export function ownIfNew(c: Ctx, uuid: string | undefined): void {
  if (uuid !== undefined && !c.preexisting.has(uuid.toUpperCase())) markOwned([uuid], "batch");
}

/** `--on-exists skip`: true when every file this batch would write for the record already exists. */
export function filesExist(c: Ctx, key: string): boolean {
  if (!c.skipExisting) return false;
  const af = c.saveDir === undefined ? true : existsSync(join(c.saveDir, `${key}.af`));
  const exp = c.exportTo === undefined || c.outDir === undefined ? true : existsSync(join(c.outDir, `${key}.${c.exportTo.ext}`));
  return af && exp;
}

/** The export file of a record. */
export function exportPath(c: Ctx, key: string): string {
  return join(c.outDir!, `${key}.${c.exportTo!.ext}`);
}

/** Records the unsaved documents a failed record created as left open (nothing is closed). Returns the row note parts. */
export function handleStrays(c: Ctx, strays: DocListing["documents"]): string[] {
  const notes: string[] = [];
  for (const d of strays) {
    c.known.add(d.uuid.toUpperCase());
    c.leftOpen.push(d.uuid);
    if (!d.dirty) c.leftClean.add(d.uuid);
    ownIfNew(c, d.uuid);
    notes.push(leftOpenNote(d));
  }
  return notes;
}

/**
 * After a fatal record (the call threw, or the state is unknown): reconnect, read one listing and name the documents
 * the record left open. Returns the row note parts. Closes nothing. Never throws.
 */
export async function recoverRecord(c: Ctx, connect: ConnectFn, url: string | undefined, err: FatalRecord): Promise<string[]> {
  const uuid = err.uuid?.toUpperCase();
  const r = await listLeftOpen({
    connect,
    url,
    known: c.known,
    also: uuid !== undefined && !c.preexisting.has(uuid) ? [uuid] : [],
    by: "batch",
  });
  for (const d of r.remaining) {
    c.leftOpen.push(d.uuid);
    if (!d.dirty) c.leftClean.add(d.uuid);
    c.known.add(d.uuid.toUpperCase());
  }
  if (r.status === "unreachable" && r.stage === "closed") {
    c.quit = true;
    return [];
  }
  if (r.status !== "listed") {
    c.recovery = leftOpenStatusLine(r);
    c.recoveryHelps = leftOpenReport(r).helps;
  }
  return leftOpenNotes(r);
}

const AF_FILE = /\.af(\.axi\.json)?$/i;

/** For a dot-folder --out-dir: sweeps old temp files once and creates the stage folder; workDir becomes that folder. */
export function openStage(c: Ctx, desktop: string): void {
  if (c.outDir === undefined || stagingReason(c.outDir, desktop) === null) return;
  const stage: Stage = { dir: null, landed: 0, leftovers: sweepStaged(desktop).stuck, keep: false, noted: new Set() };
  c.stage = stage;
  const dir = stagedDirFor(desktop);
  stage.dir = dir;
  c.workDir = dir;
}

/** The stage folder, only when it is a folder this run created (never the real --out-dir). */
function ownStageDir(c: Ctx): string | null {
  const dir = c.stage?.dir ?? null;
  if (dir === null || c.outDir === undefined) return null;
  if (resolve(dir) === resolve(c.outDir) || !/^affinity-axi-stage-[0-9a-f]{6}$/.test(basename(dir))) return null;
  return dir;
}

/** Moves the files of the stage folder to --out-dir (.af files stay). Returns row notes; a move error keeps the folder and is returned in `error`. */
export function landRecord(c: Ctx): { notes: string[]; error?: string } {
  const dir = ownStageDir(c);
  if (dir === null || c.stage === undefined) return { notes: [] };
  try {
    const r = landDir(dir, c.outDir!, { skip: (rel) => AF_FILE.test(rel) });
    c.stage.landed += r.landed.length;
    c.stage.leftovers.push(...r.leftovers);
    const fresh = r.skipped.filter((f) => /\.af$/i.test(f) && !c.stage!.noted.has(f));
    for (const f of r.skipped) c.stage.noted.add(f);
    if (r.skipped.length > 0) c.stage.keep = true;
    return { notes: fresh.length > 0 ? [`${fresh.length} .af left in ${shown(dir)}: a saved document stays bound to its path, use --save-dir`] : [] };
  } catch (err) {
    c.stage.keep = true;
    return { notes: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** After the last record: one more landing (best effort), removes the stage folder unless kept; returns summary lines. Never throws. */
export function closeStage(c: Ctx): string[] {
  const s = c.stage;
  if (s === undefined) return [];
  const left = [...s.leftovers];
  const dir = ownStageDir(c);
  if (dir !== null) {
    landRecord(c);
    if (!s.keep) left.push(...dropStaged([dir]));
    else if (existsSync(dir)) left.push(dir);
  }
  const uniq = [...new Set(left)];
  const out = [`staged: --out-dir is in a dot-folder, so files go through a temp location on the Desktop; ${s.landed} written by the template were moved`];
  if (uniq.length > 0) {
    const names = uniq.slice(0, 3).map((p) => shown(p)).join(", ") + (uniq.length > 3 ? ` and ${uniq.length - 3} more` : "");
    const why = s.keep && dir !== null ? "a timed-out script may still write there or it holds .af files; delete it when Affinity is idle" : "could not be removed while Affinity holds them; delete them after quitting Affinity";
    out.push(`leftover: ${names} (${why})`);
  }
  return out;
}

export interface HelpInput {
  file: string;
  dataFile: string;
  keyField: string | undefined;
  saveDir: string | undefined;
  rawSave: string; // --save-dir as typed
  rows: Row[];
  quit: { at: QuitAt; resume: string } | undefined;
  open: string[]; // UUIDs of left-open documents
  leftClean: ReadonlySet<string>;
  recoveryHelps: string[] | undefined;
  refused: Ctx["refused"];
}

/** The lines of the help block after a batch. */
export function batchHelps(h: HelpInput): string[] {
  const { file, dataFile, keyField, saveDir, rows, quit, open, leftClean, refused } = h;
  const helps: string[] = quit ? quitHelps(quit.at, quit.resume) : [];
  if (!quit && rows.some((r) => r.status === "skipped" && r.note.startsWith("not run:"))) helps.push(`${BIN} batch ${shown(file)} --data ${shown(dataFile)} --continue-on-error   # process the records after a failure`);
  const firstDoc = rows.find((r) => r.status === "ok" && r.doc);
  if (firstDoc && saveDir === undefined && !quit) helps.push(`${BIN} render ${firstDoc.doc}`, `${BIN} doc save ${firstDoc.doc} <path-under-Desktop>.af   # documents stay open; use --save-dir to save and close them`);
  if (firstDoc && saveDir !== undefined && !quit) helps.push(`${BIN}   # home view: confirm no documents are left open`);
  for (const uuid of open.slice(0, 3)) {
    const id = uuid.slice(0, 8).toUpperCase();
    if (leftClean.has(uuid)) helps.push(`${BIN} doc close ${id}   # left open by a failed record; it has no unsaved changes`);
    else helps.push(`${BIN} doc save ${id} <path-under-Desktop>.af   # left open with unsaved changes`, `${BIN} doc close ${id}   # after the save, or close it in Affinity with Don't Save`);
  }
  if (open.length > 3) helps.push(`${BIN}   # home view: lists the other ${open.length - 3} left-open documents`);
  helps.push(...(h.recoveryHelps ?? []));
  if (refused.length > 0) {
    const names = refused.slice(0, 5).map((r) => `${r.key}.af`).join(", ") + (refused.length > 5 ? ", ..." : "");
    helps.push(
      `${BIN} batch ${shown(file)} --data ${shown(dataFile)}${keyField ? ` --key ${keyField}` : ""} --save-dir ${shown(h.rawSave)} --force   # replace the ${refused.length} refused .af: ${names}`,
      `${BIN} doc open ${shown(refused[0]!.path)}   # work on the existing file instead`,
    );
  }
  return helps;
}
