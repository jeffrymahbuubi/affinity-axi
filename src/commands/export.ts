// `export <doc> <preset> <path>` and `presets`, plus export area
// (artboard, all artboards, selection, spread), pixel size and embedded AI
// metadata for generative documents. The area, report and manifest helpers
// live in export-parts.ts.

import { mkdirSync } from "node:fs";
import { dirname, extname } from "node:path";
import type { CommandModule } from "../cli/router.js";
import type { Parsed } from "../cli/args.js";
import { NO_ALT_FLAG } from "../affinity/alt-text.js";
import { BRAND_FLAG, loadBrand, resolveBrandRef } from "../affinity/brand.js";
import { resolveDocRef } from "../affinity/docref.js";
import { EXPORT_AREA, imageSize, parseSizeFlags, targetSize } from "../affinity/export-area.js";
import {
  budgetFor,
  fitBudget,
  ladderFor,
  MAX_KB_FLAG,
  MIN_SCALE_FLAG,
  noFitMessage,
  NO_FIT_SUGGESTION,
  scaledDim,
  type Attempt,
} from "../affinity/export-budget.js";
import { decodePngAlpha, safeCircle, type SafeResult } from "../affinity/png-alpha.js";
import { pageFilesFor, pageRows, pagesReport } from "../affinity/export-pages.js";
import { cleanSvgFile } from "../affinity/svg-clean-file.js";
import type { SvgCleanReport } from "../affinity/svg-clean.js";
import { dropStaged, stagedPairs, stagingReason, sweepStaged, type BeforeLand } from "../affinity/stage.js";
import { requireUnderDesktop, shown, userPath } from "../affinity/paths.js";
import { aiSpecFor, COPYRIGHT_FLAG, creditFor, CREATOR_FLAG, finalizeFile, KEEP_FLAG, tagExports, type MetaOutcome, type MetaSpec } from "../affinity/metadata.js";
import { APP_INFO, EXPORT, LIST_DOCUMENTS, LIST_PRESETS } from "../affinity/scripts.js";
import { AxiError, UsageError } from "../output/errors.js";
import { helpBlock } from "../output/suggest.js";
import { emitKV, emitList, print } from "../output/toon.js";
import { BASE_FLAG, DENSITIES_FLAG, parseSafeZone, parseSizePlan, probePath, SAFE_ZONE_FLAG, safePairs, sizedTargets, SIZES_FLAG, sizesReport, type SizedTarget } from "./export-sizes.js";
import { parseSvgClean, SVG_CLEAN_FLAGS, svgCleanTags } from "./export-svg.js";
import { briefFlags, briefLine, briefList, isBrief } from "./brief.js";
import type { ConnectFn, DocInfo } from "../mcp/types.js";
import { callJson } from "./run.js";
import { afterTimeout, altStubs, artboardTargets, BIN, EXPORT_TIMEOUT_MS, parseExportTimeout, planArea, readBytes, recordExports, report, runScript, settleExport, workNameFor, type Target, type Written } from "./export-parts.js";

const SIZE_EXTS = [".png", ".jpg", ".jpeg", ".webp"];

function urlFlag(parsed: Parsed): string | undefined {
  const u = parsed.flags["url"];
  return typeof u === "string" ? u : undefined;
}

export function makePresets(connect: ConnectFn): CommandModule {
  return {
    spec: {
      name: "presets",
      summary: "List the export preset names available in this Affinity install",
      flags: [{ name: "url", type: "string", description: "Affinity MCP URL (AFFINITY_MCP_URL wins; default http://[::1]:6767)" }],
      examples: ["affinity-axi presets", "affinity-axi presets --url http://127.0.0.1:6767"],
    },
    async run(parsed: Parsed): Promise<number> {
      const client = await connect({ url: urlFlag(parsed) });
      let names: string[];
      try {
        names = await callJson<string[]>(client, LIST_PRESETS, "listing export presets");
      } finally {
        client.close();
      }
      print(
        [
          emitList("presets", names.map((name) => ({ name })), ["name"]),
          helpBlock([`${BIN} export current <preset> <path-under-Desktop>`]),
        ].join("\n"),
      );
      return 0;
    },
  };
}

export function makeExport(connect: ConnectFn): CommandModule {
  return {
    spec: {
      name: "export",
      summary: "Export a document with a named preset to a path under the Desktop folder (Affinity's XMP is stripped; --creator embeds yours)",
      args: [
        { name: "doc", required: true, description: "session UUID, unique UUID prefix (8+ chars) or 'current'" },
        { name: "preset", required: true, description: "exact preset name (see 'affinity-axi presets')" },
        { name: "path", required: true, description: "output file path inside the Desktop folder; a dot-folder such as .work/stage/ works (the file goes through a temp file on the Desktop); {name} stands for the artboard name" },
      ],
      flags: [
        { name: "url", type: "string", description: "Affinity MCP URL (AFFINITY_MCP_URL wins; default http://[::1]:6767)" },
        { name: "artboard", type: "string", description: "export one artboard by name" },
        { name: "all-artboards", type: "boolean", description: "one file per artboard; <path> must contain {name}" },
        { name: "selection", type: "boolean", description: "export the current selection" },
        { name: "spread", type: "string", description: "spread index from 0: the spread itself, or the spread holding the artboards" },
        { name: "width", type: "string", description: "output width in px (height follows the aspect ratio)" },
        { name: "height", type: "string", description: "output height in px (width follows the aspect ratio)" },
        { name: "scale", type: "string", description: "output scale factor, e.g. 2 for @2x" },
        { name: "square", type: "string", description: "fit the longer side to <px> keeping the aspect ratio, e.g. 512" },
        { ...SIZES_FLAG },
        { ...DENSITIES_FLAG },
        { ...BASE_FLAG },
        { ...MAX_KB_FLAG },
        { ...MIN_SCALE_FLAG },
        { ...SAFE_ZONE_FLAG },
        ...SVG_CLEAN_FLAGS,
        { name: "timeout", type: "string", default: String(EXPORT_TIMEOUT_MS), description: "export timeout in milliseconds; the export goes to a temp file next to the path (on the Desktop when the path is in a dot-folder) and is renamed when done; on a timeout the target is untouched" },
        { ...NO_ALT_FLAG },
        BRAND_FLAG,
        CREATOR_FLAG,
        COPYRIGHT_FLAG,
        KEEP_FLAG,
        ...briefFlags("print one line per written file (bytes, pixel size, first 16 hex characters of its sha256, path); no doc block, attempts, alt or help lines"),
      ],
      examples: [
        "affinity-axi export current PNG ~/Desktop/logo.png",
        "affinity-axi export current PNG ~/Desktop/out/{name}.png --all-artboards",
        "affinity-axi export current PNG ~/Desktop/og@2x.png --artboard og --scale 2",
        'affinity-axi export current "JPEG (High quality)" ~/Desktop/ad.jpg --artboard ad-300x250 --max-kb 150',
        "affinity-axi export current PNG ~/Desktop/icons/icon-{size}.png --artboard maskable --sizes 192,512",
        "affinity-axi export current PNG ~/Desktop/res/mipmap-{density}/ic_launcher_{name}.png --all-artboards --densities mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi --base 108",
        'affinity-axi export current "SVG (for export)" ~/Desktop/icons/{name}.svg --all-artboards --svg-clean --svg-no-background --svg-current-color',
      ],
    },
    async run(parsed: Parsed): Promise<number> {
      const [ref, preset, rawPath] = parsed.positionals as [string, string, string];
      const template = userPath(rawPath);
      const probe = probePath(template).split("{name}").join("x");
      const plan = planArea(parsed, rawPath);
      const sizes = parseSizePlan(parsed, rawPath);
      const safe = parseSafeZone(parsed, rawPath, plan.mode === "all");
      const size = parseSizeFlags(parsed);
      const budget = budgetFor(parsed);
      const timeoutMs = parseExportTimeout(parsed);
      const svgOpts = parseSvgClean(parsed, template);
      const wantAlt = parsed.flags["no-alt"] !== true;
      const brandPath = resolveBrandRef(typeof parsed.flags["brand"] === "string" ? parsed.flags["brand"] : undefined, process.env, process.cwd());
      const keep = parsed.flags["keep-metadata"] === true;
      if (keep && (typeof parsed.flags["creator"] === "string" || typeof parsed.flags["copyright"] === "string")) {
        throw new UsageError("--keep-metadata cannot be combined with --creator or --copyright", "drop --keep-metadata to strip Affinity's XMP and embed your credit");
      }
      const credit = keep ? undefined : creditFor(parsed, brandPath ? loadBrand(brandPath).kit : undefined);
      const spec: Omit<MetaSpec, "ai"> = { ...(credit ? { credit } : {}), ...(keep ? { keep } : {}) };
      if ((size || budget) && !SIZE_EXTS.includes(extname(template).toLowerCase())) {
        const flagsText = budget ? "--max-kb" : "size flags";
        throw new UsageError(
          `${flagsText} need a raster output path (${SIZE_EXTS.join(", ")}), got '${extname(template) || "no extension"}'`,
          "use a PNG, JPEG or WebP preset and file name, or drop --width, --height, --scale, --square and --max-kb",
        );
      }
      if (budget) ladderFor(preset, [preset], budget.minScale); // a non-raster preset is a usage error, before connecting

      const client = await connect({ url: urlFlag(parsed) });
      let doc: DocInfo;
      let targets: Target[];
      const budgeted = new Map<string, Attempt[]>();
      const finished = new Map<string, MetaOutcome>();
      let alts: Array<string | null> | null = null;
      let staged = false; // some target went through a Desktop temp file
      const leftovers: string[] = [];
      const cleaned = new Map<string, SvgCleanReport>(); // by final target path; the last run of a path wins
      let pages: string[] | null = null; // page files of a multi-page document, instead of the asked path
      try {
        const presets = await callJson<string[]>(client, LIST_PRESETS, "listing export presets");
        if (!presets.includes(preset)) {
          const q = preset.toLowerCase();
          const close = presets.filter((p) => p.toLowerCase().includes(q));
          const hint = close.length > 0 ? `closest: ${close.join(", ")}; ` : "";
          throw new UsageError(`unknown export preset '${preset}'`, `${hint}run '${BIN} presets' to list all names`);
        }

        const app = await callJson<{ version: string; desktop: string }>(client, APP_INFO, "reading Affinity app info");
        requireUnderDesktop(app.desktop, probe, "export path", "write-file");

        const listing = await callJson<{ current: string | null; documents: DocInfo[] }>(
          client,
          LIST_DOCUMENTS,
          "listing documents",
        );
        doc = resolveDocRef(ref, listing.documents, listing.current);

        if (plan.mode === "all" || plan.mode === "artboard") targets = await artboardTargets(client, doc, plan, template);
        else if (plan.mode === "selection") targets = [{ name: "", path: template, area: { kind: "selection" } }];
        else if (plan.mode === "spread") targets = [{ name: "", path: template, area: { kind: "spread", spread: plan.spread } }];
        else targets = [{ name: "", path: template, area: null }];
        if (sizes) {
          targets = sizedTargets(targets, sizes);
          for (const t of targets) {
            requireUnderDesktop(app.desktop, t.path, "export path", "write-file");
            mkdirSync(dirname(t.path), { recursive: true });
          }
        }

        const plain = plan.mode === "whole" && !size;
        const full: MetaSpec = { ...spec, ai: aiSpecFor(doc.uuid, doc.path) };
        const finish = (path: string): void => void finished.set(path, finalizeFile(path, full));
        const pageMode = plan.mode === "whole" || plan.mode === "spread" ? plan.mode : null;
        // --svg-clean runs on each finished work file before it moves, so every size read afterwards is the cleaned file's.
        const beforeLand: BeforeLand | undefined = svgOpts ? (file, info) => void cleaned.set(info.target, cleanSvgFile(file, svgOpts)) : undefined;
        // Runs one export script into a work file (a sibling temp, or a Desktop temp for a dot-folder target), then
        // moves it onto `path`; a timeout never touches `path`. On a multi-page document Affinity writes
        // <tmpstem>_<k><ext>; those pages land as <stem>_<k><ext>.
        const exportTo = async (build: (out: string) => string, path: string, what: string): Promise<string[] | null> => {
          const isStaged = stagingReason(path, app.desktop) !== null;
          if (isStaged && !staged) {
            staged = true;
            leftovers.push(...sweepStaged(app.desktop).stuck);
          }
          const tmp = workNameFor(path, app.desktop);
          const started = Date.now();
          try {
            await runScript(client, build(tmp), what, { timeoutMs });
          } catch (err) {
            const out = afterTimeout(err, path, tmp, pageMode, started, timeoutMs);
            if (!(out instanceof AxiError && /^timeout: /.test(out.message))) {
              dropStaged([tmp, ...(pageMode === null ? [] : pageFilesFor(tmp, started))]);
            }
            throw out;
          }
          // Outside the cleanup above: when the move fails, the finished file stays at the path the error names.
          return settleExport(tmp, path, pageMode, started, { before: beforeLand, leftovers });
        };
        const pageError = (files: string[]): UsageError =>
          new UsageError(
            `size flags, --sizes, --densities, --safe-zone and --max-kb cannot be used with a multi-page export (Affinity wrote ${files.length} page files: ${files.map((p) => shown(p)).join(", ")})`,
            "export one page with --spread <n> (0-based), or drop the size flags, --sizes, --densities, --safe-zone and --max-kb",
          );
        let areaNat: { width: number; height: number } | null = null;
        for (const [i, t] of targets.entries()) {
          const what = t.name === "" ? "export failed" : `export of artboard '${t.name}' failed`;
          if (sizes) {
            // Per area: export the natural size into its first file, read it, then one export per size.
            const j = i % sizes.items.length;
            if (j === 0) {
              pages = await exportTo((out) => (plain ? EXPORT(doc.uuid, preset, out) : EXPORT_AREA(doc.uuid, preset, out, t.area, null)), t.path, what);
              if (pages !== null) {
                pages.forEach(finish);
                throw pageError(pages);
              }
              areaNat = imageSize(readBytes(t.path));
              if (!areaNat) {
                throw new AxiError(`cannot read the pixel size of ${shown(t.path)}`, "size lists support PNG, JPEG and WebP presets only");
              }
            }
            const want = targetSize(areaNat!, { square: (t as SizedTarget).px });
            if (j > 0 || want.width !== areaNat!.width || want.height !== areaNat!.height) {
              await exportTo((out) => EXPORT_AREA(doc.uuid, preset, out, t.area, want), t.path, what);
            }
            finish(t.path);
            continue;
          }
          pages = await exportTo((out) => (plain ? EXPORT(doc.uuid, preset, out) : EXPORT_AREA(doc.uuid, preset, out, t.area, null)), t.path, what);
          if (pages !== null) {
            pages.forEach(finish); // clean every page file before anything can fail
            if (size || budget) throw pageError(pages);
            break;
          }
          if (!size && !budget) {
            finish(t.path);
            continue;
          }
          // The SDK takes an absolute pixel size, so export at natural size first and read it back.
          const natural = imageSize(readBytes(t.path));
          if (!natural) {
            throw new AxiError(`cannot read the pixel size of ${shown(t.path)}`, "size and budget flags support PNG, JPEG and WebP presets only");
          }
          const want = size ? targetSize(natural, size) : natural;
          if (want.width !== natural.width || want.height !== natural.height) {
            await exportTo((out) => EXPORT_AREA(doc.uuid, preset, out, t.area, want), t.path, what);
          }
          if (!budget) {
            finish(t.path);
            continue;
          }
          // The first step is the file just written; later steps re-export lower quality, then smaller.
          const steps = ladderFor(preset, presets, budget.minScale);
          const fitted = await fitBudget(steps, budget.bytes, async (s) => {
            if (s !== steps[0]) {
              const dim = s.scale === 1 && !size ? null : scaledDim(want, s.scale);
              await exportTo((out) => EXPORT_AREA(doc.uuid, s.preset, out, t.area, dim), t.path, what);
            }
            finish(t.path); // the metadata pass first, so the verdict measures the final file
            const buf = readBytes(t.path);
            const dim = imageSize(buf);
            return { bytes: buf.length, size: dim ? `${dim.width}x${dim.height}` : "" };
          });
          budgeted.set(t.path, fitted.attempts);
        }
        if (wantAlt && pages === null) alts = await altStubs(client, doc.uuid, plan, targets);
      } finally {
        client.close();
      }

      if (pages !== null) {
        const tags = tagExports(doc.uuid, pages, spec, pages.map((p) => finished.get(p)!), doc.path);
        tags.push(...svgCleanTags([...cleaned].map(([path, report]) => ({ path, report }))));
        if (staged) tags.push(...stagedPairs(leftovers));
        const rows = pageRows(pages);
        recordExports(doc, plan, preset, rows, tags.some(([k]) => k === "provenance"));
        if (isBrief(parsed)) {
          print(briefList("exports", rows));
          if (tags.length > 0) print(emitKV(tags));
        } else print(pagesReport(doc.uuid, preset, rows, tags));
        return 0;
      }

      // The files are final (stripped, credited, labelled); the sidecars and the note come next, then measure what is on disk.
      const tags = tagExports(doc.uuid, targets.map((t) => t.path), spec, targets.map((t) => finished.get(t.path)!), doc.path);
      tags.push(...svgCleanTags([...cleaned].map(([path, report]) => ({ path, report }))));
      if (staged) tags.push(...stagedPairs(leftovers));
      const provenance = tags.some(([k]) => k === "provenance");
      let safeResult: SafeResult | null = null;
      let safePath = "";
      if (safe) {
        const checked = sizes ? (targets as SizedTarget[]).reduce((a, b) => (b.px > a.px ? b : a)) : targets[0]!;
        safePath = checked.path;
        safeResult = safeCircle(decodePngAlpha(readBytes(safePath)), safe.fraction);
        tags.push(...safePairs(safePath, safe.label, safeResult));
      }
      const written: Written[] = targets.map((t, i) => {
        const buf = readBytes(t.path);
        const dim = imageSize(buf);
        const w: Written = { ...t, bytes: buf.length, size: dim ? `${dim.width}x${dim.height}` : "" };
        const tried = budgeted.get(t.path);
        if (tried) Object.assign(w, { attempts: tried, preset: tried[tried.length - 1]!.preset, fit: tried[tried.length - 1]!.fit });
        const alt = alts?.[i];
        if (alt !== undefined && alt !== null) w.alt = alt;
        return w;
      });

      recordExports(doc, plan, preset, written, provenance);
      if (isBrief(parsed)) {
        print(plan.mode === "all" || sizes ? briefList("exports", written) : briefLine("export", written[0]!));
        if (tags.length > 0) print(emitKV(tags));
      } else if (sizes) print(sizesReport(doc.uuid, plan, preset, sizes, written as Array<Written & { px: number; density?: string }>, tags, wantAlt));
      else print(report(doc.uuid, plan, preset, written, tags, budget?.kb ?? null, wantAlt));
      const misses = written.filter((w) => w.fit === false);
      if (budget && misses.length > 0) {
        const m = misses[0]!;
        const more = misses.length > 1 ? ` (and ${misses.length - 1} more)` : "";
        throw new AxiError(`${noFitMessage(m.path, budget.kb, m.attempts![m.attempts!.length - 1]!)}${more}`, NO_FIT_SUGGESTION);
      }
      if (safe && safeResult && !safeResult.ok) {
        throw new AxiError(
          `safe zone: painted pixels reach ${safeResult.farthest.toFixed(1)} px from the centre of ${shown(safePath)}, ${(safeResult.farthest - safeResult.limit).toFixed(1)} px outside the ${safe.label} circle (limit ${safeResult.limit.toFixed(1)} px)`,
          "move or shrink the artwork, or delete guide overlays (axiSafeZoneClear), then export again",
        );
      }
      return 0;
    },
  };
}

/** Both commands hosted by this module, for the registry. */
export function make(connect: ConnectFn): { export: CommandModule; presets: CommandModule } {
  return { export: makeExport(connect), presets: makePresets(connect) };
}
