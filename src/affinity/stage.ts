// The staging seam: Affinity cannot write inside dot-prefixed folders (such as
// .git/worktrees/), so an export to one goes to a temp file on the Desktop
// first and is then moved to its real target by Node, which can write there.
//
// One module on purpose: every staged command uses these helpers for the move,
// the cleanup, the leftover handling and the before-land hook.
//
// The sweep deletes files on the user's Desktop, so it is strict: it looks only at
// direct children of the Desktop folder, matches only our own exact temp names,
// uses lstat (never follows a symlink or junction) and never touches anything else
// (files left by older versions included).
//
// Pure of Affinity: node:fs, node:crypto, node:path, paths.ts and errors only.

import { copyFileSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { AxiError, UsageError } from "../output/errors.js";
import { hiddenSegment, shown } from "./paths.js";

export type StageReason = "hidden";

/** Why Affinity cannot write `target` itself, or null. Today: hiddenSegment(target) !== null. */
export function stagingReason(target: string, _desktop: string): StageReason | null {
  return hiddenSegment(target) !== null ? "hidden" : null;
}

/** Runs on a finished export while it is still in its work file. May rewrite `file` in place. */
export type BeforeLand = (file: string, info: { target: string }) => void;

/** Injected in tests to make rename or delete fail. Default: node:fs. */
export interface StageIo {
  renameSync: typeof renameSync;
  rmSync: typeof rmSync;
}
const REAL_IO: StageIo = { renameSync, rmSync };

const hex6 = (): string => randomBytes(3).toString("hex");

function requireVisibleDesktop(desktop: string): void {
  const seg = hiddenSegment(desktop);
  if (seg !== null) {
    throw new UsageError(
      `the Desktop folder is inside a hidden folder ('${seg}'): ${shown(desktop)}`,
      "staging needs a Desktop folder whose path has no dot-prefixed folder; Affinity cannot write there",
    );
  }
}

/** `<desktop>/affinity-axi-export-<hex6><ext of target>`. UsageError when the Desktop path has a dot-prefixed segment. */
export function stagedFileFor(desktop: string, target: string): string {
  requireVisibleDesktop(desktop);
  return join(desktop, `affinity-axi-export-${hex6()}${extname(target)}`);
}

/** Creates and returns `<desktop>/affinity-axi-stage-<hex6>`. Same UsageError. */
export function stagedDirFor(desktop: string): string {
  requireVisibleDesktop(desktop);
  const dir = join(desktop, `affinity-axi-stage-${hex6()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface Landed {
  leftover: string | null;
}

/**
 * Removes temp files, and folders this module named (`affinity-axi-stage-<hex6>`); never throws. Any other folder is
 * left alone, whatever a caller passes. Returns the paths that still exist.
 */
export function dropStaged(paths: string[], io: StageIo = REAL_IO): string[] {
  const stuck: string[] = [];
  for (const p of paths) {
    try {
      io.rmSync(p, { recursive: SWEEP_DIR.test(basename(p)), force: true });
    } catch {
      /* checked below */
    }
    if (exists(p)) stuck.push(p);
  }
  return stuck;
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * before(work) if given (on a throw: remove work, rethrow). Then, when work !== target: mkdir -p the target
 * folder; rename; else copy to `<stem>.axi-tmp-<hex6><ext>` beside the target, rename that onto the target,
 * delete work. A work file that cannot be deleted is returned as `leftover`, never thrown.
 */
export function settleFile(work: string, target: string, before?: BeforeLand, io: StageIo = REAL_IO): Landed {
  if (before) {
    try {
      before(work, { target });
    } catch (err) {
      dropStaged([work], io);
      throw err;
    }
  }
  if (resolve(work) === resolve(target)) return { leftover: null };
  const fail = (): never => {
    throw new AxiError(
      `cannot move the finished export ${shown(work)} to ${shown(target)}`,
      `the finished file is kept at ${shown(work)}; check the folder is writable and retry`,
    );
  };
  try {
    mkdirSync(dirname(target), { recursive: true });
  } catch {
    fail();
  }
  try {
    io.renameSync(work, target);
    return { leftover: null };
  } catch {
    /* another volume, or a lock: copy instead */
  }
  const ext = extname(target);
  const side = join(dirname(target), `${basename(target, ext)}.axi-tmp-${hex6()}${ext}`);
  try {
    copyFileSync(work, side);
    io.renameSync(side, target);
  } catch {
    dropStaged([side], io);
    return fail();
  }
  return { leftover: dropStaged([work], io).length > 0 ? work : null };
}

function filesUnder(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...filesUnder(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** settleFile for every file under workDir (recursive, same relative path under targetDir). `skipped` holds the "/" relative paths. */
export function landDir(
  workDir: string,
  targetDir: string,
  opts: { skip?: (rel: string) => boolean; before?: BeforeLand } = {},
  io: StageIo = REAL_IO,
): { landed: string[]; skipped: string[]; leftovers: string[] } {
  const landed: string[] = [];
  const skipped: string[] = [];
  const leftovers: string[] = [];
  for (const rel of filesUnder(workDir)) {
    if (opts.skip?.(rel)) {
      skipped.push(rel);
      continue;
    }
    const target = join(targetDir, ...rel.split("/"));
    const r = settleFile(join(workDir, ...rel.split("/")), target, opts.before, io);
    landed.push(target);
    if (r.leftover) leftovers.push(r.leftover);
  }
  return { landed, skipped, leftovers };
}

const SWEEP_FILE = /^affinity-axi-(export|render)-[0-9A-Fa-f-]+(_\d{1,3})?\.[A-Za-z0-9]+$/;
const SWEEP_DIR = /^affinity-axi-stage-[0-9a-f]{6}$/;

/** Newest mtime of a real file, or of a real folder and its top-level entries; null for a link or anything else. */
function newestMtime(p: string, isDir: boolean): number | null {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return null;
  if (isDir !== st.isDirectory() || (!isDir && !st.isFile())) return null;
  let newest = st.mtimeMs;
  if (isDir) {
    for (const name of readdirSync(p)) newest = Math.max(newest, lstatSync(join(p, name)).mtimeMs);
  }
  return newest;
}

/**
 * Removes Desktop temp entries older than maxAgeMs (default 3_600_000); returns what is stuck. A stage folder that
 * holds a .af is never removed: a batch template saved a document there, and it exists nowhere else.
 */
export function sweepStaged(
  desktop: string,
  opts: { now?: number; maxAgeMs?: number } = {},
  io: StageIo = REAL_IO,
): { removed: number; stuck: string[] } {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? 3_600_000;
  const result = { removed: 0, stuck: [] as string[] };
  let names: string[];
  try {
    names = readdirSync(desktop);
  } catch {
    return result;
  }
  for (const name of names) {
    const isDir = SWEEP_DIR.test(name);
    if (!isDir && !SWEEP_FILE.test(name)) continue;
    const p = join(desktop, name);
    if (relative(desktop, p) !== name) continue;
    try {
      const newest = newestMtime(p, isDir);
      if (newest === null || now - newest <= maxAge) continue;
      if (isDir && filesUnder(p).some((f) => /\.af$/i.test(f))) continue;
    } catch {
      continue;
    }
    if (dropStaged([p], io).length > 0) result.stuck.push(p);
    else result.removed++;
  }
  return result;
}

/** The output pairs of a staged command: `staged`, plus `leftover` when the list is not empty. */
export function stagedPairs(leftovers: string[]): Array<[string, string]> {
  const base = "via a temp file on the Desktop (Affinity cannot write inside dot-folders)";
  if (leftovers.length === 0) return [["staged", `${base}; the temp file was removed`]];
  const names = leftovers.slice(0, 3).map((p) => shown(p)).join(", ");
  const more = leftovers.length > 3 ? ` and ${leftovers.length - 3} more` : "";
  return [
    ["staged", base],
    ["leftover", `${names}${more} (could not be removed while Affinity holds them; delete them after quitting Affinity)`],
  ];
}

/** `Affinity may still write <work> later, delete it when it appears` (the wording export uses). */
export function lateNote(work: string): string {
  return `Affinity may still write ${shown(work)} later, delete it when it appears`;
}
