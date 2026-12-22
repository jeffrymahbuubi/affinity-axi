// The finish steps of `run`: --save, --export, --close. Flag validation is pure (before any
// connection); the checks before the script and the steps after it need the connection. A failed script is
// never saved or exported (plan F3, F8, F9). A lost connection in a step returns what was done so far
// (`interrupted`); --close waits --settle ms before and after the close (#25).

import { mkdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { positiveFlag, type Parsed } from "../cli/args.js";
import type { FlagSpec, RemovedFlag } from "../cli/spec.js";
import type { BrandKit } from "../affinity/brand.js";
import { freshness, recordSave } from "../affinity/manifest.js";
import type { BrandRef, Inventory } from "../affinity/manifest-types.js";
import { FORCE_FLAG, checkOverwrite } from "../affinity/overwrite.js";
import { realish, requireUnderDesktop, requireVisible, shown, userPath } from "../affinity/paths.js";
import { APP_INFO } from "../affinity/scripts.js";
import { AxiError, UsageError } from "../output/errors.js";
import { stagedPairs } from "../affinity/stage.js";
import { emitKV } from "../output/toon.js";
import { fontMissingHelp } from "../affinity/font-hint.js";
import { TransportError } from "../mcp/client.js";
import type { AffinityClient } from "../mcp/types.js";
import { DOC_CLOSE, DOC_SAVE, fetchInventory, runDocScript } from "./doc.js";
import { recordExports } from "./fill-export.js";
import { checkExportTarget, exportTo, reportedUuid, requirePreset } from "./finish.js";
import { callJson, type DocListing } from "./run.js";
import { runDocHelp } from "./run-parts.js";
import type { Sleep } from "./batch-resume.js";
import type { QuitStep } from "./close-guard.js";
import { FatalRecord } from "./fill-parts.js";
import { DEFAULT_MIN_FONT, hasMissingFont, inspectForLint, lintLines, lintReport } from "./lint-core.js";

const BIN = "affinity-axi";
const id8 = (uuid: string): string => uuid.slice(0, 8).toUpperCase();

export const FINISH_FLAGS: FlagSpec[] = [
  { name: "save", type: "string", description: "after an ok run, save the document the script made as this .af (under the Desktop); writes the manifest like doc save" },
  FORCE_FLAG,
  { name: "lint", type: "boolean", description: "after an ok run, lint the document (after --save, before --export); lint errors skip the export and exit 1" },
  { name: "export", type: "string", description: "after an ok run, export the whole document with this preset to --out (see: affinity-axi presets); Affinity's metadata is stripped" },
  { name: "out", type: "string", description: "file for --export, under the Desktop (a dot-folder works: it goes through a Desktop temp file); its extension must match the preset" },
  { name: "width", type: "string", description: "with --export: output width in px (height follows)" },
  { name: "close", type: "boolean", description: "after an ok run, close the document (it must be clean: use --save, or save in the script)" },
];

export const FINISH_REMOVED: RemovedFlag[] = [
  {
    name: "discard",
    since: "0.6.0",
    instead: "keep the document with --save <path>.af --close, or leave it open and close it in Affinity with Don't Save",
  },
];

export interface FinishFlags {
  save?: string;
  force: boolean;
  preset?: string;
  out?: string;
  width?: number;
  close: boolean;
  lint: boolean;
}

/** The finish flags, validated offline; undefined when none is given. */
export function parseFinish(parsed: Parsed, generative: boolean): FinishFlags | undefined {
  const str = (n: string): string | undefined => (typeof parsed.flags[n] === "string" ? (parsed.flags[n] as string) : undefined);
  const rawSave = str("save");
  const preset = str("export");
  const rawOut = str("out");
  const rawWidth = str("width");
  const force = parsed.flags["force"] === true;
  const close = parsed.flags["close"] === true;
  const lint = parsed.flags["lint"] === true;
  if (rawSave === undefined && preset === undefined && rawOut === undefined && rawWidth === undefined && !close && !lint) {
    if (force) throw new UsageError("--force needs --save <path>.af", "--force replaces an existing .af");
    return undefined;
  }
  let save: string | undefined;
  if (rawSave !== undefined) {
    save = userPath(rawSave);
    if (!save.toLowerCase().endsWith(".af")) {
      throw new UsageError(`save path must end in .af: ${shown(save)}`, `example: ${BIN} run draw.js --save ~/Desktop/work.af`);
    }
    requireVisible(save, "save path", undefined, "save");
  }
  const eg = `e.g. ${BIN} run draw.js --export PNG --out ~/Desktop/x.png`;
  if (preset !== undefined && rawOut === undefined) throw new UsageError("--export needs --out <file>", eg);
  if (preset === undefined && rawOut !== undefined) throw new UsageError("--out needs --export <preset>", eg);
  if (preset === undefined && rawWidth !== undefined) throw new UsageError("--width needs --export <preset>", eg);
  if (force && save === undefined) throw new UsageError("--force needs --save <path>.af", "--force replaces an existing .af");
  if (preset !== undefined && generative) {
    throw new UsageError("--export cannot label AI-generated files", `drop --export and run '${BIN} export <doc> <preset> <path>' after the run: it writes the AI label and sidecar`);
  }
  const width = positiveFlag(parsed, "width", { integer: true, example: "512" });
  let out: string | undefined;
  if (preset !== undefined && rawOut !== undefined) {
    out = userPath(rawOut);
    checkExportTarget(preset, out, width);
  }
  return {
    ...(save !== undefined ? { save } : {}),
    force,
    ...(preset !== undefined ? { preset } : {}),
    ...(out !== undefined ? { out } : {}),
    ...(width !== undefined ? { width } : {}),
    close,
    lint,
  };
}

/** After connecting, before the script: the Desktop, the path checks, the stale verdict and the preset. A refusal runs no script. */
export async function preCheck(client: AffinityClient, f: FinishFlags, file: string, before: DocListing | null): Promise<string> {
  const app = await callJson<{ version: string; desktop: string }>(client, APP_INFO, "reading Affinity app info");
  if (f.save !== undefined) {
    requireUnderDesktop(app.desktop, f.save, "save path", "write-file");
    // A document already open at the target path may be saved back to it; any other existing .af needs the manifest or --force.
    const own = before?.documents.find((d) => d.path !== "" && realish(d.path) === realish(f.save!))?.path;
    const early = checkOverwrite(f.save, { force: f.force, ...(own ? { ownPath: own } : {}), cmd: `${BIN} run ${shown(file)} --save ${shown(f.save)}` });
    if (!early.ok) throw new AxiError(early.message, early.suggestion);
  }
  if (f.out !== undefined) requireUnderDesktop(app.desktop, f.out, "--out", "write-file");
  if (f.preset !== undefined) await requirePreset(client, f.preset);
  return app.desktop;
}

export interface FinishResult {
  lines: string[];
  /** Help lines that replace runDocHelp's; null keeps them. */
  helps: string[] | null;
  failed: boolean;
  /** Upper-case uuids closed by the finish (never marked owned). */
  gone: string[];
  /** Documents of a failed run that are still open (set by the failed path only). */
  remaining?: DocListing["documents"];
  /** Set when a step lost the connection; `lines` then holds what was done before it. */
  interrupted?: Interrupted;
}

export interface Interrupted {
  step: QuitStep;
  error: Error;
  /** Paths as printed, set only for what was confirmed written. */
  saved?: string;
  exported?: string;
  preset?: string;
  /** Lint errors were found before the connection was lost. */
  lintFailed: boolean;
  fontHelps: string[];
}

export interface FinishCtx {
  text: string;
  opened: DocListing["documents"];
  listing: DocListing | null;
  timeoutMs: number;
  brand: { kit: BrandKit; ref: BrandRef } | undefined;
  /** The Desktop folder (preCheck's return value); needed for an --out inside a dot-folder. */
  desktop?: string;
  /** The --settle wait around the close (0: none). */
  settleMs: number;
  sleep: Sleep;
}

class StepFailure extends Error {
  constructor(
    readonly step: QuitStep,
    message: string,
  ) {
    super(message);
  }
}

/** The finish of an ok run: save, export, then close; the first failing step stops the rest. */
export async function finishOk(client: AffinityClient, f: FinishFlags, ctx: FinishCtx): Promise<FinishResult> {
  const uuid = reportedUuid(ctx.text) ?? (ctx.opened.length === 1 ? ctx.opened[0]!.uuid.toUpperCase() : undefined);
  const lines: string[] = [];
  const helps: string[] = [];
  const gone: string[] = [];
  let step: QuitStep = f.save !== undefined ? "save" : f.lint ? "lint" : f.preset !== undefined ? "export" : f.close ? "close" : "save";
  let saved = false;
  let savedPath: string | undefined;
  let exportedPath: string | undefined;
  let afterSave: Inventory | null = null;
  let lintErrors = 0;
  let lintFonts: string[] | null = null;
  const lintHelps = (): string[] => {
    const closed = uuid !== undefined && gone.includes(uuid);
    const base =
      closed && f.save !== undefined
        ? [`${BIN} lint ${shown(f.save)}`, `${BIN} doc open ${shown(f.save)}`]
        : uuid !== undefined
          ? [`${BIN} lint ${id8(uuid)}`, `${BIN} inspect ${id8(uuid)} --named`]
          : [];
    return [...base, ...fontHelps()];
  };
  const fontHelps = (): string[] => (lintFonts !== null ? fontMissingHelp(lintFonts) : []);
  const lintFailure = (): string =>
    `finish: failed at lint: ${lintErrors} lint error${lintErrors === 1 ? "" : "s"}${f.preset !== undefined ? "; the export was skipped" : ""}`;
  try {
    if (uuid === undefined) {
      throw new StepFailure(
        step,
        `cannot tell which document to finish: the output names no uuid and the run opened ${ctx.opened.length} documents; log JSON.stringify({uuid: String(doc.sessionUuid)})`,
      );
    }
    lines.push(`doc: ${uuid}`);
    if (f.save !== undefined) {
      step = "save";
      const path = f.save;
      const own = ctx.listing?.documents.find((d) => d.uuid.toUpperCase() === uuid)?.path ?? "";
      const cmd = `${BIN} run <script> --save ${shown(path)}`;
      const fresh = freshness(path);
      const verdict = checkOverwrite(path, { force: f.force, ...(own ? { ownPath: own } : {}), cmd });
      if (!verdict.ok) throw new StepFailure(step, verdict.message);
      mkdirSync(dirname(path), { recursive: true });
      const out = await runDocScript<{ status: string; path?: string; dirty?: boolean }>(client, DOC_SAVE(uuid, path), "saving the document");
      if (out.status === "missing") throw new StepFailure(step, `document ${uuid} is no longer open`);
      try {
        statSync(path);
      } catch {
        throw new StepFailure(step, `save reported success but ${shown(path)} was not written`);
      }
      saved = true;
      savedPath = shown(out.path ?? path);
      lines.push(emitKV([["saved", savedPath]]));
      let inventory: Inventory | null = null;
      if (out.status !== "unchanged" || f.force || fresh.state === "none") inventory = await fetchInventory(client, uuid);
      afterSave = inventory;
      try {
        recordSave(path, uuid, inventory, process.cwd(), { forced: verdict.forced, ...(own ? { fromPath: own } : {}) });
        lines.push(`manifest: ${basename(path)}.axi.json${verdict.forced ? " (forced)" : ""}`);
      } catch (err) {
        lines.push(`manifest: not updated (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    if (f.lint) {
      step = "lint";
      let inv: Inventory;
      try {
        inv = afterSave ?? (await inspectForLint(client, uuid));
      } catch (err) {
        if (err instanceof TransportError) throw err;
        throw new StepFailure(step, err instanceof Error ? err.message : String(err));
      }
      const rep = lintReport(inv, { minFont: DEFAULT_MIN_FONT, strict: false, kit: ctx.brand?.kit });
      lines.push(...lintLines(rep, "lint"));
      lintErrors = rep.errors;
      if (hasMissingFont(rep)) lintFonts = (inv.missingFonts ?? []).map((m) => m.font);
    }
    if (f.preset !== undefined && f.out !== undefined && lintErrors === 0) {
      step = "export";
      let r;
      try {
        r = await exportTo(client, uuid, { preset: f.preset, path: f.out, ...(f.width !== undefined ? { width: f.width } : {}), timeoutMs: ctx.timeoutMs, ...(ctx.brand ? { brand: ctx.brand } : {}), ...(ctx.desktop !== undefined ? { desktop: ctx.desktop } : {}) });
      } catch (err) {
        if (err instanceof TransportError) throw err;
        // exportDoc turns a rejected call (timeout, lost connection) into a FatalRecord: keep it a transport failure so run recovers.
        if (err instanceof FatalRecord) throw new TransportError(err.message);
        throw new StepFailure(step, err instanceof Error ? err.message : String(err));
      }
      exportedPath = shown(r.path);
      lines.push(emitKV([["exported", exportedPath]]));
      if (r.size !== "") lines.push(`size: ${r.size}`);
      lines.push(`bytes: ${r.bytes}`);
      if (r.staged) lines.push(emitKV(stagedPairs([...new Set([...(r.leftover ? [r.leftover] : []), ...r.stuck])])));
      if (r.metaNote !== null) lines.push(`metadata: ${r.metaNote}`);
      if (saved && f.save !== undefined) {
        recordExports({ client, outDir: dirname(r.path), timeoutMs: ctx.timeoutMs, preset: f.preset, ext: undefined, allBoards: false, brand: ctx.brand, budget: undefined }, f.save, [r.entry]);
      }
    }
    if (f.close) {
      step = "close";
      if (ctx.settleMs > 0) await ctx.sleep(ctx.settleMs);
      const r = await runDocScript<{ status: string }>(client, DOC_CLOSE(uuid), "closing the document");
      if (r.status === "dirty") throw new StepFailure(step, `document ${uuid} has unsaved changes; add --save <path>.af`);
      if (r.status !== "closed" && r.status !== "missing") throw new StepFailure(step, `the document did not close (${r.status}); check Affinity for a dialog`);
      gone.push(uuid);
      lines.push("closed: true");
      if (r.status === "closed" && ctx.settleMs > 0) await ctx.sleep(ctx.settleMs);
    }
  } catch (err) {
    if (err instanceof TransportError) {
      if (lintErrors > 0) lines.push(lintFailure());
      const interrupted: Interrupted = {
        step,
        error: err,
        ...(savedPath !== undefined ? { saved: savedPath } : {}),
        ...(exportedPath !== undefined ? { exported: exportedPath } : {}),
        ...(f.preset !== undefined ? { preset: f.preset } : {}),
        lintFailed: lintErrors > 0,
        fontHelps: fontHelps(),
      };
      return { lines, helps: null, failed: true, gone, interrupted };
    }
    if (!(err instanceof StepFailure)) throw err;
    lines.push(`finish: failed at ${err.step}: ${err.message}`);
    if (lintErrors > 0) lines.push(lintFailure());
    const doc = uuid === undefined ? undefined : ctx.opened.find((d) => d.uuid.toUpperCase() === uuid);
    const all = [...new Set([...(doc ? runDocHelp(BIN, false, ctx.text, [doc]) : []), ...helps, ...(lintErrors > 0 ? lintHelps() : fontHelps())])];
    return { lines, helps: all.length > 0 ? all : null, failed: true, gone };
  }
  if (lintErrors > 0) {
    lines.push(lintFailure());
    // The export was just blocked, so no export help; a document that is still open can be closed.
    const keep = uuid !== undefined && !gone.includes(uuid) ? [`${BIN} doc close ${id8(uuid)}`] : [];
    return { lines, helps: [...new Set([...lintHelps(), ...keep])], failed: true, gone };
  }
  if (uuid !== undefined && saved && f.save !== undefined) {
    if (f.close) helps.push(`${BIN} doc open ${shown(f.save)}`);
    else helps.push(`${BIN} doc close ${id8(uuid)}`, `${BIN} export ${id8(uuid)} PNG <path-under-Desktop>`);
    return { lines, helps: [...new Set([...helps, ...fontHelps()])], failed: false, gone };
  }
  if (lintFonts !== null) return { lines, helps: [...new Set([...(helps.length > 0 ? helps : runDocHelp(BIN, true, ctx.text, ctx.opened)), ...fontHelps()])], failed: false, gone };
  return { lines, helps: helps.length > 0 ? helps : null, failed: false, gone };
}

/** The finish of a failed run: nothing is saved, exported or closed. */
export function finishFailed(opened: DocListing["documents"]): FinishResult {
  return { lines: ["finish: skipped (the run did not succeed)"], helps: null, failed: false, gone: [], remaining: opened };
}
