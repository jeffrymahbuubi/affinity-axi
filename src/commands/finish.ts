// Shared helpers for finishing a document in `run`, `batch` and `doc`: the uuid a script reported, the
// export target checks and a one-document export with an optional width. Nothing here decides ownership.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
import { EXPORT_AREA, imageSize, targetSize } from "../affinity/export-area.js";
import { extFor } from "../affinity/fill-script.js";
import { finalizeFile, metadataNote, type MetaOutcome } from "../affinity/metadata.js";
import { shown } from "../affinity/paths.js";
import { dropStaged, lateNote, settleFile, stagedFileFor, stagingReason, sweepStaged } from "../affinity/stage.js";
import { LIST_PRESETS } from "../affinity/scripts.js";
import type { BrandKit } from "../affinity/brand.js";
import type { BrandRef } from "../affinity/manifest-types.js";
import { AxiError, UsageError } from "../output/errors.js";
import type { AffinityClient } from "../mcp/types.js";
import { exportDoc, type ExportEntry } from "./fill-export.js";
import { FatalRecord } from "./fill-parts.js";
import { TransportError } from "../mcp/client.js";
import { callJson } from "./run.js";
import { NO_TIMER, type StepTimer } from "./timing.js";

const BIN = "affinity-axi";
const UUID_RE = /\b[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}\b/;

/** The document UUID a script reported: a `{"uuid":...}` line from the end first, else the first UUID in the output. Upper-case. */
export function reportedUuid(text: string): string | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const v = (JSON.parse(line) as { uuid?: unknown }).uuid;
      if (typeof v === "string" && UUID_RE.test(v)) return v.toUpperCase();
    } catch {
      // not JSON
    }
  }
  return UUID_RE.exec(text)?.[0].toUpperCase();
}

/** Lists the live presets and returns them; an unknown name is a UsageError with the closest matches (as `fill --export`). */
export async function requirePreset(client: AffinityClient, preset: string): Promise<string[]> {
  const presets = await callJson<string[]>(client, LIST_PRESETS, "listing export presets");
  if (!presets.includes(preset)) {
    const q = preset.toLowerCase();
    const near = presets.filter((p) => p.toLowerCase().includes(q));
    throw new UsageError(`unknown export preset '${preset}'`, `${near.length > 0 ? `closest: ${near.join(", ")}; ` : ""}run '${BIN} presets' to list all names`);
  }
  return presets;
}

const same = (a: string, b: string): boolean => a === b || (a === "jpg" && b === "jpeg") || (a === "jpeg" && b === "jpg");

/** Offline checks of an export target (a dot-folder is fine: it is staged): a known preset type, a matching extension, --width only for raster types. */
export function checkExportTarget(preset: string, path: string, width: number | undefined): void {
  const want = extFor(preset);
  if (want === undefined) {
    throw new UsageError(`cannot tell the file type of preset '${preset}'`, `run '${BIN} presets' and pick a PNG, JPEG, WebP, SVG or PDF preset`);
  }
  const got = extname(path).slice(1).toLowerCase();
  if (!same(got, want)) {
    throw new UsageError(`--out must end in .${want} for preset '${preset}': ${shown(path)}`, "rename the file, or pick the preset that writes that type");
  }
  if (width !== undefined && !["png", "jpg", "jpeg", "webp"].includes(want)) {
    throw new UsageError("--width needs a PNG, JPEG or WebP export", "drop --width, or use a raster preset");
  }
}

export interface ExportToOptions {
  preset: string;
  path: string;
  width?: number;
  timeoutMs: number;
  brand?: { kit: BrandKit; ref: BrandRef };
  /** Times the leaf steps of the export (`--timing`); absent = nothing recorded. */
  timer?: StepTimer;
  /** The Desktop folder; needed when the path has a dot-prefixed folder (the export goes through a Desktop temp file). */
  desktop?: string;
  /** Sweep old Desktop temp files first (default true); batch sweeps once itself. */
  sweep?: boolean;
}

export interface ExportToResult {
  path: string;
  bytes: number;
  size: string;
  entry: ExportEntry;
  note: string;
  metaNote: string | null;
  /** True when the export went through a Desktop temp file. */
  staged: boolean;
  /** The temp file when it could not be deleted, else null. */
  leftover: string | null;
  /** Old Desktop temp files the sweep could not delete. */
  stuck: string[];
}

const sizeText = (path: string): string => {
  const dim = imageSize(readFileSync(path));
  return dim ? `${dim.width}x${dim.height}` : "";
};

/** Appends the late-file note to a timed-out failure, keeping its class (and uuid). */
function withLateNote(err: unknown, work: string): unknown {
  if (!(err instanceof Error) || !/timed out/.test(err.message)) return err;
  const msg = `${err.message}; ${lateNote(work)}`;
  if (err instanceof FatalRecord) return new FatalRecord(msg, err.uuid);
  if (err instanceof TransportError) return new TransportError(msg);
  return err;
}

/**
 * Exports the whole document to one file; with `width`, re-exports at that width when the natural size differs.
 * A path inside a dot-folder is exported to a Desktop temp file first and moved there by Node.
 */
export async function exportTo(client: AffinityClient, uuid: string, o: ExportToOptions): Promise<ExportToResult> {
  const staged = stagingReason(o.path, o.desktop ?? "") !== null;
  if (staged && o.desktop === undefined) throw new AxiError("internal: staged export without the Desktop path", "report this");
  const work = staged ? stagedFileFor(o.desktop!, o.path) : o.path;
  const stuck = staged && o.sweep !== false ? sweepStaged(o.desktop!).stuck : [];
  let r: Omit<ExportToResult, "path" | "staged" | "leftover" | "stuck">;
  try {
    r = await exportToWork(client, uuid, o, work);
  } catch (err) {
    if (staged) {
      dropStaged([work]);
      throw withLateNote(err, work);
    }
    throw err;
  }
  const landed = settleFile(work, o.path);
  const bytes = readFileSync(o.path).length;
  return { ...r, path: o.path, bytes, staged, leftover: landed.leftover, stuck };
}

async function exportToWork(client: AffinityClient, uuid: string, o: ExportToOptions, work: string): Promise<Omit<ExportToResult, "path" | "staged" | "leftover" | "stuck">> {
  const timer = o.timer ?? NO_TIMER;
  const ext = extname(work).slice(1);
  const key = basename(work, extname(work));
  const done = await exportDoc(
    { client, outDir: dirname(work), timeoutMs: o.timeoutMs, preset: o.preset, ext, allBoards: false, brand: o.brand, budget: undefined, ...(o.timer ? { timer: o.timer } : {}) },
    uuid,
    key,
  );
  let metaNote = done.metaNote;
  if (o.width !== undefined) {
    const natural = imageSize(readFileSync(work));
    if (!natural) throw new AxiError(`cannot read the pixel size of ${shown(o.path)}`, "--width supports PNG, JPEG and WebP presets only");
    const want = targetSize(natural, { width: o.width });
    if (want.width !== natural.width || want.height !== natural.height) {
      await timer.run("export-resize", () =>
        callJson<{ exported: string }>(client, EXPORT_AREA(uuid, o.preset, work, null, want), `export of ${basename(o.path)} at ${want.width} px`, { timeoutMs: o.timeoutMs }),
      );
      if (!existsSync(work)) throw new AxiError(`export reported success but ${shown(o.path)} was not written`, "check the folder and preset");
      const outcome: MetaOutcome = timer.runSync("meta", () => finalizeFile(work, { credit: o.brand?.kit.credit }));
      metaNote = metadataNote([outcome]);
    }
  }
  const size = sizeText(work);
  return {
    bytes: 0,
    size,
    entry: { path: o.path, preset: o.preset, size },
    note: o.width === undefined ? `exported ${basename(o.path)}` : `exported ${basename(o.path)} (${size})`,
    metaNote,
  };
}
