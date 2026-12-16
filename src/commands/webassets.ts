// `webassets <doc> --out-dir <dir>`: the launch files of a website from named
// artboards (favicons, apple-touch-icon, site icons, OG and X cards, @1x/@2x
// responsive sets) plus head.html, site.webmanifest and webassets.json.
// Planning is pure (affinity/webassets.ts); this module runs the exports.

import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandModule } from "../cli/router.js";
import type { Parsed } from "../cli/args.js";
import { resolveDocRef } from "../affinity/docref.js";
import { ALT_TEXT_CHARS, NO_ALT_FLAG, altFor } from "../affinity/alt-text.js";
import { EXPORT_AREA, LIST_ARTBOARDS, imageSize, type Dim } from "../affinity/export-area.js";
import { INSPECT } from "../affinity/inspect-script.js";
import { cleanSvgFile, svgCleanLine } from "../affinity/svg-clean-file.js";
import { finalizeFile, metadataNote, type MetaOutcome } from "../affinity/metadata.js";
import { readManifest, writeManifest } from "../affinity/manifest.js";
import type { Inventory } from "../affinity/manifest-types.js";
import { requireUnderDesktop, shown } from "../affinity/paths.js";
import { dropStaged, settleFile, stagedDirFor, stagedPairs, stagingReason, sweepStaged } from "../affinity/stage.js";
import { recordsFor } from "../affinity/provenance.js";
import { classify, resultText } from "../affinity/result.js";
import { APP_INFO, LIST_DOCUMENTS, LIST_PRESETS } from "../affinity/scripts.js";
import {
  DEFAULT_APPLE,
  DEFAULT_MARK,
  DEFAULT_OG,
  DEFAULT_X,
  DEFAULT_SVG_NAME,
  FAVICON_PNGS,
  ICO_EDGES,
  PRESET_PNG,
  headHtml,
  icoFromPngs,
  planJobs,
  presetsNeeded,
  recordJson,
  selectBoards,
  webManifestJson,
  type BoardRef,
  type Job,
  type WebFlags,
  type Written,
} from "../affinity/webassets.js";
import { AxiError, UsageError } from "../output/errors.js";
import { TransportError } from "../mcp/client.js";
import { helpBlock } from "../output/suggest.js";
import { emitKV, emitList, print } from "../output/toon.js";
import type { AffinityClient, ConnectFn, DocInfo } from "../mcp/types.js";
import { callJson } from "./run.js";
import { parseOptions } from "./webassets-options.js";

const BIN = "affinity-axi";

async function runScript(client: AffinityClient, script: string, what: string): Promise<string> {
  const result = await client.callTool("execute_script", { script });
  if (classify(result).kind !== "ok") {
    const first = resultText(result).split("\n").find((l) => l.trim() !== "") ?? "unknown failure";
    throw new AxiError(`${what}: ${first}`, `check the out dir is writable and the preset suits this document; list presets with '${BIN} presets'`);
  }
  return resultText(result);
}

function readBytes(path: string, what: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new AxiError(`${what}: the export reported success but ${shown(path)} was not written`, "check the folder exists and retry");
  }
}

async function listBoards(client: AffinityClient, doc: DocInfo, spread: number): Promise<BoardRef[]> {
  const out = await runScript(client, LIST_ARTBOARDS(doc.uuid, spread), "listing artboards failed");
  try {
    const boards = (JSON.parse(out.trim().split("\n").pop() ?? "") as { artboards: BoardRef[] }).artboards;
    if (Array.isArray(boards)) return boards;
  } catch {
    // fall through to the error below
  }
  throw new AxiError("could not read the artboard list from Affinity", "retry; check the document with 'affinity-axi render'");
}

/** Alt-text stubs keyed by artboard name; best effort, so an unreadable inventory yields no stubs and a note. */
async function altStubs(client: AffinityClient, doc: DocInfo, boards: string[], notes: string[]): Promise<Map<string, string>> {
  const alts = new Map<string, string>();
  try {
    const inv = await callJson<Inventory>(client, INSPECT(doc.uuid, { textChars: ALT_TEXT_CHARS }), "reading the document text for alt text");
    if (!Array.isArray(inv.nodes)) throw new Error("no nodes");
    for (const name of boards) alts.set(name, altFor(inv, { kind: "artboard", name }));
  } catch {
    notes.push("alt text skipped: could not read the document text (retry, or pass --no-alt)");
  }
  return alts;
}

const TOUCH_FILE = "apple-touch-icon.png";

/**
 * The area-export script with the document's transparency off for the export only
 * (the DocumentProperties calls of axiTransparent(doc, false)); it is switched back
 * on right after, also when the export throws. Only used for a document whose first
 * apple-touch export carried alpha, which means its background was transparent.
 */
export function TOUCH_OPAQUE_EXPORT(base: string): string {
  const lines = base.split("\n");
  const at = lines.findIndex((l) => l.startsWith("doc.export("));
  if (at < 0) throw new AxiError("internal: export script has no export call", "report this");
  const exportCall = lines[at]!;
  lines.splice(
    at,
    1,
    "const { DocumentProperties } = require('/documentproperties.js');",
    "const setTransparent = (on) => { const p = DocumentProperties.create(); p.isTransparent = on; doc.setDocumentProperties(p); };",
    "/* affinity-axi:touch-opaque */",
    "setTransparent(false);",
    "try {",
    `  ${exportCall}`,
    "} finally {",
    "  setTransparent(true);",
    "}",
  );
  return lines.join("\n");
}

/** True when a PNG has an alpha channel: colour type 4 or 6 in IHDR, or a tRNS chunk. */
export function pngHasAlpha(buf: Buffer): boolean {
  if (buf.length < 26 || buf.readUInt32BE(0) !== 0x89504e47) return false;
  if (buf[25] === 4 || buf[25] === 6) return true;
  let at = 8;
  while (at + 8 <= buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    if (type === "tRNS") return true;
    if (type === "IDAT" || type === "IEND") return false;
    at += 12 + len;
  }
  return false;
}

const isRaster = (file: string): boolean => /\.(png|webp)$/i.test(file);

const dimText = (d: Dim): string => `${d.width}x${d.height}`;

/** Natural-size probe of each picked artboard; the probe files are removed. */
async function probe(client: AffinityClient, doc: DocInfo, boards: BoardRef[], spread: number, dir: string): Promise<Map<number, Dim>> {
  const natural = new Map<number, Dim>();
  for (const b of boards) {
    const file = join(dir, `probe-${b.index}.png`);
    try {
      await runScript(client, EXPORT_AREA(doc.uuid, PRESET_PNG, file, { kind: "artboard", spread, index: b.index }, null), `export of artboard '${b.name}' failed`);
      const dim = imageSize(readBytes(file, `probe of artboard '${b.name}'`));
      if (!dim) throw new AxiError(`cannot read the pixel size of artboard '${b.name}'`, "the PNG preset should produce a PNG; check 'presets'");
      natural.set(b.index, dim);
    } finally {
      rmSync(file, { force: true });
    }
  }
  return natural;
}

/** Appends the written files to `exports` in the saved document's manifest; best effort and silent. */
function recordExports(doc: DocInfo, jobs: Job[], written: Written[], dir: string, generated: boolean): void {
  if (!doc.path) return;
  try {
    const m = readManifest(doc.path);
    if (!m) return;
    const now = new Date().toISOString();
    const byFile = new Map(jobs.map((j) => [j.file, j]));
    m.exports = [
      ...(m.exports ?? []),
      ...written.flatMap((w) => {
        const j = byFile.get(w.file);
        if (!j) return [];
        return [{ time: now, path: join(dir, w.file), preset: j.preset, area: `artboard:${j.artboard}`, size: w.size, bytes: w.bytes, aiGenerated: generated }];
      }),
    ];
    writeManifest(doc.path, m);
  } catch {
    // the exports succeeded; a manifest problem must not fail them
  }
}

export function make(connect: ConnectFn): CommandModule {
  return {
    spec: {
      name: "webassets",
      summary: "Export website launch files from named artboards: favicons, OG and X cards, @1x/@2x sets, head.html",
      args: [{ name: "doc", required: true, description: "session UUID, unique UUID prefix (8+ chars) or 'current'" }],
      flags: [
        { name: "out-dir", type: "string", description: "folder for the files; must be inside the Desktop folder (created if missing, files overwritten); a dot-folder works: the files go through a temp folder on the Desktop" },
        { name: "mark", type: "string", description: `square mark artboard for the favicon set (default '${DEFAULT_MARK}')` },
        { name: "og", type: "string", description: `Open Graph card artboard (default '${DEFAULT_OG}')` },
        { name: "x", type: "string", description: `X card artboard (default '${DEFAULT_X}')` },
        { name: "apple", type: "string", description: `artboard for apple-touch-icon.png, used when it exists (default '${DEFAULT_APPLE}'; else the mark)` },
        { name: "svg-name", type: "string", description: `file name of the SVG favicon (default ${DEFAULT_SVG_NAME}); head.html links it` },
        { name: "svg-clean", type: "boolean", description: "clean the SVG favicon: artboard-local coordinates and presentation attributes; the artboard fill is kept" },
        { name: "responsive", type: "string", description: "comma list of artboards exported as name.png, name@2x.png, name.webp, name@2x.webp" },
        { name: "href", type: "string", description: "URL prefix written into head.html and site.webmanifest (default /)" },
        { name: "theme", type: "string", description: "theme colour for site.webmanifest, hex (default #ffffff)" },
        { name: "no-favicons", type: "boolean", description: "skip the favicon set (cards and responsive sets only)" },
        { name: "spread", type: "string", description: "spread index from 0 that holds the artboards (default 0)" },
        NO_ALT_FLAG,
        { name: "url", type: "string", description: "Affinity MCP URL (AFFINITY_MCP_URL wins; default http://[::1]:6767)" },
      ],
      examples: [
        `${BIN} webassets current --out-dir ~/Desktop/site`,
        `${BIN} webassets 70E876CB --out-dir ~/Desktop/site --responsive hero --href https://example.com/`,
        `${BIN} webassets current --out-dir ~/Desktop/site --no-favicons --og social`,
        `${BIN} webassets current --out-dir ~/Desktop/site --svg-name favicon.svg`,
      ],
    },
    async run(parsed: Parsed): Promise<number> {
      const [ref] = parsed.positionals as [string];
      const opts = parseOptions(parsed);
      const { flags } = opts;

      const client = await connect({ url: opts.url });
      let doc: DocInfo;
      let jobs: Job[];
      let skipped: string[];
      const written: Written[] = [];
      const notes: string[] = [];
      const bytesOf = new Map<string, Buffer>();
      const outcomes: MetaOutcome[] = [];
      let touchOpaque = false;
      let markName: string | undefined;
      // work = where Affinity and Node write first: the real folder, or a temp folder on the Desktop for a dot-folder
      let work = opts.outDir;
      let staged = false;
      let stageDir: string | null = null; // the temp folder this run created; the only folder a failure may remove
      const leftovers: string[] = [];
      try {
        const presets = await callJson<string[]>(client, LIST_PRESETS, "listing export presets");
        for (const need of presetsNeeded(flags)) {
          if (!presets.includes(need)) {
            throw new AxiError(`export preset '${need}' is not installed`, `webassets needs ${presetsNeeded(flags).join(", ")}; list presets with '${BIN} presets'`);
          }
        }
        const app = await callJson<{ version: string; desktop: string }>(client, APP_INFO, "reading Affinity app info");
        requireUnderDesktop(app.desktop, opts.outDir, "--out-dir", "write-folder");
        staged = stagingReason(opts.outDir, app.desktop) !== null;
        const listing = await callJson<{ current: string | null; documents: DocInfo[] }>(client, LIST_DOCUMENTS, "listing documents");
        doc = resolveDocRef(ref, listing.documents, listing.current);
        const boards = await listBoards(client, doc, flags.spread);
        const picked = selectBoards(boards, flags).picks;
        markName = picked.find((q) => q.kind === "mark")?.board.name;

        if (staged) {
          leftovers.push(...sweepStaged(app.desktop).stuck);
          stageDir = stagedDirFor(app.desktop);
          work = stageDir;
        } else mkdirSync(opts.outDir, { recursive: true });
        const unique = [...new Map(picked.map((p) => [p.board.index, p.board])).values()];
        const natural = await probe(client, doc, unique, flags.spread, work);
        for (const p of picked) {
          const dim = natural.get(p.board.index)!;
          if (p.kind === "mark" && dim.width !== dim.height) {
            throw new UsageError(`mark artboard '${p.board.name}' is ${dimText(dim)}, not square`, "resize the artboard to a square (e.g. 512x512) or pass --mark <name> for another one");
          }
          if (p.kind === "apple" && dim.width !== dim.height) {
            if (flags.explicit.apple) throw new UsageError(`apple artboard '${p.board.name}' is ${dimText(dim)}, not square`, "resize the artboard to a square (e.g. 180x180) or pass --apple <name> for another one");
            notes.push(`artboard '${p.board.name}' is ${dimText(dim)}, not square; apple-touch-icon uses '${markName}'`);
          }
          if (p.kind === "og" && (dim.width !== 1200 || dim.height !== 630)) notes.push(`og artboard '${p.board.name}' is ${dimText(dim)}; Open Graph cards are 1200x630`);
          if (p.kind === "x" && (dim.width !== 1200 || (dim.height !== 600 && dim.height !== 630))) {
            notes.push(`x-card artboard '${p.board.name}' is ${dimText(dim)}; X cards are 1200x600 or 1200x630`);
          }
        }

        ({ jobs, skipped } = planJobs(boards, flags, natural));
        if (jobs.length === 0) throw new UsageError("nothing to export: no mark, og, x-card or responsive artboard found", "name artboards mark, og and x-card, or pass --responsive <name>");
        const alts = opts.noAlt ? new Map<string, string>() : await altStubs(client, doc, [...new Set(jobs.map((j) => j.artboard))], notes);
        for (const j of jobs) {
          const file = join(work, j.file);
          const script = EXPORT_AREA(doc.uuid, j.preset, file, j.area, j.size);
          const what = `export of ${j.file} (artboard '${j.artboard}') failed`;
          await runScript(client, script, what);
          outcomes.push(finalizeFile(file, {})); // strip Affinity's XMP; webassets embeds no credit
          if (opts.svgClean && /\.svg$/i.test(j.file)) notes.push(`svg: ${svgCleanLine(cleanSvgFile(file, {}))}`);
          let buf = readBytes(file, `export of ${j.file}`);
          if (j.file === TOUCH_FILE && pngHasAlpha(buf)) {
            // Alpha means the document background is transparent, and iOS paints that black: export again opaque.
            await runScript(client, TOUCH_OPAQUE_EXPORT(script), what);
            outcomes.pop();
            outcomes.push(finalizeFile(file, {}));
            buf = readBytes(file, `export of ${j.file}`);
            touchOpaque = !pngHasAlpha(buf);
          }
          bytesOf.set(j.file, buf);
          const dim = imageSize(buf);
          if (j.size && (!dim || dim.width !== j.size.width || dim.height !== j.size.height)) {
            throw new AxiError(
              `${j.file} came out ${dim ? dimText(dim) : "unreadable"}, expected ${dimText(j.size)}`,
              "the export size argument was not honoured for this preset; export it with 'export --artboard … --width/--height' instead",
            );
          }
          const alt = isRaster(j.file) ? alts.get(j.artboard) : undefined;
          written.push({
            role: j.role,
            file: j.file,
            size: dim ? dimText(dim) : j.file.endsWith(".svg") ? "vector" : "",
            bytes: buf.length,
            artboard: j.artboard,
            ...(alt !== undefined ? { alt } : {}),
          });
        }
      } catch (err) {
        throw stageDir !== null ? afterFailure(err, stageDir, false) : err;
      } finally {
        client.close();
      }

      const put = (role: string, file: string, text: string | Buffer): void => {
        writeFileSync(join(work, file), text);
        written.push({ role, file, size: "", bytes: Buffer.byteLength(text) });
      };
      if (!flags.noFavicons) {
        const ico = icoFromPngs(ICO_EDGES.map((edge) => ({ size: edge, png: bytesOf.get(FAVICON_PNGS.find((f) => f.edge === edge)!.file)! })));
        writeFileSync(join(work, "favicon.ico"), ico);
        written.push({ role: "favicon", file: "favicon.ico", size: ICO_EDGES.join("+"), bytes: ico.length });
        put("webmanifest", "site.webmanifest", webManifestJson(written, opts.href, opts.theme, siteName(doc.title)));
        const touchJob = jobs.find((j) => j.file === TOUCH_FILE);
        if (touchJob && touchJob.artboard !== markName) {
          notes.push(
            touchOpaque
              ? `apple-touch-icon comes from artboard '${touchJob.artboard}', exported opaque (iOS shows transparency as black); fill the artboard edge to edge`
              : `apple-touch-icon comes from artboard '${touchJob.artboard}' (full bleed; iOS rounds the corners itself)`,
          );
        } else notes.push(
          touchOpaque
            ? "apple-touch-icon is exported opaque (iOS shows transparency as black); its ground is the mark artboard fill, else the document background"
            : "apple-touch-icon uses the artboard fill as its ground; give the mark artboard a fill",
        );
      }
      put("head", "head.html", headHtml(written, opts.href));
      const metaNote = metadataNote(outcomes);
      if (metaNote !== null) notes.push(`metadata: ${metaNote}`);
      const generated = recordsFor(doc.uuid, process.cwd(), { docPath: doc.path }).length > 0;
      if (generated) notes.push("document has generative provenance; webassets writes no metadata or sidecars, use 'export' for tagged files");
      const jsonPath = join(opts.outDir, "webassets.json");
      const workJson = join(work, "webassets.json");
      try {
        writeFileSync(workJson, recordJson(doc.uuid, new Date().toISOString(), written, skipped, notes));
      } catch (err) {
        throw stageDir !== null ? afterFailure(err, stageDir, false) : err;
      }
      const files = [...written, { role: "record", file: "webassets.json", size: "", bytes: statBytes(workJson) }];
      if (stageDir !== null) {
        // every export succeeded: land all files together, then remove the temp folder
        try {
          for (const f of readdirSync(work)) settleFile(join(work, f), join(opts.outDir, f));
        } catch (err) {
          throw afterFailure(err, stageDir, true);
        }
        leftovers.push(...dropStaged([stageDir]));
      }

      recordExports(doc, jobs, written, opts.outDir, generated);

      const parts = [
        emitKV([["doc", doc.uuid]]),
        emitList("files", files.map((f) => ({ ...f })), ["role", "file", "size", "bytes"]),
        emitKV([["manifest", shown(jsonPath)], ["head", shown(join(opts.outDir, "head.html"))]]),
      ];
      if (staged) parts.push(emitKV(stagedPairs(leftovers)));
      if (skipped.length > 0) parts.push(`skipped[${skipped.length}]: ${skipped.join("; ")}`);
      for (const n of notes) parts.push(`note: ${n}`);
      if (!/^https?:\/\//.test(opts.href) && written.some((w) => w.file === "og.png" || w.file === "x-card.png")) {
        parts.push(
          "warning: --href is not an absolute URL, so og:image and twitter:image are relative; Meta and X previews need absolute URLs (pass --href https://your-site/)",
        );
      }
      const card = jobs.find((j) => j.role === "og");
      const help = [`copy the tags in ${shown(join(opts.outDir, "head.html"))} into the <head> of your page`];
      if (written.some((w) => w.alt)) help.push("edit the alt text in webassets.json and head.html before publishing");
      if (card) help.push(`${BIN} export ${doc.uuid.slice(0, 8)} PNG ${shown(join(opts.outDir, "og@2x.png"))} --artboard ${card.artboard} --scale 2`);
      parts.push(helpBlock(help));
      print(parts.join("\n"));
      return 0;
    },
  };
}

/**
 * The error to throw after a failure while the files sit in the Desktop temp folder: the folder is removed,
 * except after a timed-out call (Affinity may still write into it) or a failed move (it holds the finished files).
 */
function afterFailure(err: unknown, work: string, keep: boolean): unknown {
  if (err instanceof TransportError && /timed out/.test(err.message)) {
    return new AxiError(`${err.message}; Affinity may still write into ${shown(work)} later, delete that folder when it is idle`, "retry once Affinity is idle");
  }
  if (!keep) dropStaged([work]);
  return err;
}

/** Document title without the .af suffix; empty for an untitled document ("<Untitled>"). */
function siteName(title: string): string {
  const t = title.replace(/\.af$/i, "").trim();
  return /^<.*>$/.test(t) ? "" : t;
}

function statBytes(path: string): number {
  return readFileSync(path).length;
}
