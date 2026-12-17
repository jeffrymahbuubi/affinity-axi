// `lint <doc|path.af>`: design checks before export (contrast, safe zone, minimum
// font, slot: names, off-kit colours). One document listing and one inventory
// call, then every rule runs offline in affinity/lint.ts. A path to a saved .af is
// opened for the check and closed again unless it was already open. Writes no file
// except --out; never saves.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CommandModule } from "../cli/router.js";
import type { Parsed } from "../cli/args.js";
import { BRAND_FLAG, loadBrand, resolveBrandRef, type BrandKit } from "../affinity/brand.js";
import { resolveDocRef } from "../affinity/docref.js";
import { fontMissingHelp } from "../affinity/font-hint.js";
import type { Inventory } from "../affinity/manifest-types.js";
import { requireUnderDesktop, requireVisible, shown, userPath } from "../affinity/paths.js";
import { findPlatform } from "../affinity/platforms.js";
import { APP_INFO, LIST_DOCUMENTS } from "../affinity/scripts.js";
import { AxiError, UsageError } from "../output/errors.js";
import { helpBlock } from "../output/suggest.js";
import { emitKV, print } from "../output/toon.js";
import type { AffinityClient, ConnectFn, DocInfo } from "../mcp/types.js";
import { DOC_CLOSE, runDocScript } from "./doc.js";
import { DOC_OPEN } from "./doc-open.js";
import { DEFAULT_MIN_FONT, hasMissingFont, inspectForLint, lintLines, lintReport, type LintReport } from "./lint-core.js";
import { callJson } from "./run.js";

const BIN = "affinity-axi";

const isAfPath = (ref: string): boolean => ref.toLowerCase().endsWith(".af");

function checkArtboard(inv: Inventory, artboard: string | undefined): void {
  if (artboard !== undefined && !inv.artboards.some((a) => a.name === artboard)) {
    const names = inv.artboards.map((a) => a.name || a.path);
    throw new UsageError(
      `no artboard named '${artboard}'`,
      names.length > 0 ? `artboards in this document: ${names.join(", ")}` : "this document has no artboards; drop --artboard",
    );
  }
}

interface OpenedDoc {
  uuid: string;
  /** This command opened it (and so closes it). */
  mine: boolean;
  dirty: boolean;
}

/** Steps 2 to 4 of path mode: the Desktop check, the listing before, the open. */
async function openForLint(client: AffinityClient, path: string): Promise<OpenedDoc> {
  const app = await callJson<{ version: string; desktop: string }>(client, APP_INFO, "reading Affinity app info");
  requireUnderDesktop(app.desktop, path, "path", "open");
  const before = await callJson<{ current: string | null; documents: DocInfo[] }>(client, LIST_DOCUMENTS, "listing documents");
  const known = new Set(before.documents.map((d) => d.uuid.toUpperCase()));
  const opened = await runDocScript<{ status: string; uuid?: string; title?: string; dirty?: boolean; message?: string }>(client, DOC_OPEN(path), "opening the document");
  if ((opened.status !== "opened" && opened.status !== "already-open") || !opened.uuid) {
    throw new AxiError(`could not open ${shown(path)}: ${opened.message ?? "unknown failure"}`, "check Affinity for an open dialog and answer it by hand; do not re-run blindly");
  }
  const mine = opened.status === "opened" && !known.has(opened.uuid.toUpperCase());
  return { uuid: opened.uuid, mine, dirty: opened.dirty === true };
}

/** Step 7: closes a document this command opened. Never throws; closed is true for closed or missing. */
async function closeMine(client: AffinityClient, uuid: string): Promise<{ closed: boolean; reason: string; dirty: boolean }> {
  try {
    const r = await runDocScript<{ status: string }>(client, DOC_CLOSE(uuid), "closing the document");
    if (r.status === "closed" || r.status === "missing") return { closed: true, reason: "", dirty: false };
    if (r.status === "dirty") return { closed: false, reason: "Affinity reports unsaved changes after opening; nothing was saved", dirty: true };
    return { closed: false, reason: "the document did not close; check Affinity for a dialog", dirty: false };
  } catch (err) {
    const first = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
    return { closed: false, reason: first, dirty: false };
  }
}

export function make(connect: ConnectFn): CommandModule {
  return {
    spec: {
      name: "lint",
      summary: "Design checks before export: contrast, safe zone, minimum font, slot: names, off-kit colours (exit 1 on errors)",
      args: [
        {
          name: "doc",
          required: true,
          description: "session UUID, unique UUID prefix (8+ chars), 'current', or the path of a saved .af (opened for the check and closed again unless it was already open)",
        },
      ],
      flags: [
        BRAND_FLAG,
        { name: "platform", type: "string", description: "check the safe insets of this platform row (see 'platforms'); default: the row matching each artboard's size" },
        { name: "artboard", type: "string", description: "only this artboard (exact name) and what it contains" },
        { name: "min-font", type: "string", default: String(DEFAULT_MIN_FONT), description: "text below this size in px (at 72 dpi; the minimum scales with the document dpi) is a warning" },
        { name: "strict", type: "boolean", description: "treat warnings as errors" },
        { name: "out", type: "string", description: "also write the findings as JSON to this path" },
        { name: "url", type: "string", description: "Affinity MCP URL (AFFINITY_MCP_URL wins; default http://[::1]:6767)" },
      ],
      examples: [
        `${BIN} lint 70E876CB`,
        `${BIN} lint 70E876CB --platform story --strict`,
        `${BIN} lint 70E876CB --brand brand.json --artboard ig-square`,
        `${BIN} lint ~/Desktop/post.af --brand brand.json`,
      ],
    },
    async run(parsed: Parsed): Promise<number> {
      const ref = parsed.positionals[0]!;
      const strict = parsed.flags["strict"] === true;
      const str = (k: string): string | undefined => (typeof parsed.flags[k] === "string" ? (parsed.flags[k] as string) : undefined);

      const fontRaw = str("min-font") ?? String(DEFAULT_MIN_FONT);
      if (!/^[1-9]\d*$/.test(fontRaw)) throw new UsageError(`invalid --min-font '${fontRaw}'`, "use a positive whole number of px, e.g. --min-font 24");
      const minFont = Number(fontRaw);

      const platform = str("platform");
      if (platform !== undefined && !findPlatform(platform)) {
        throw new UsageError(`unknown platform '${platform}'`, `run '${BIN} platforms' for the keys`);
      }

      let kit: BrandKit | undefined;
      const brandPath = resolveBrandRef(str("brand"), process.env, process.cwd());
      if (brandPath) kit = loadBrand(brandPath).kit;

      const artboard = str("artboard");
      const out = str("out");

      // Path mode: checked before any connection (same texts as doc open).
      let path: string | undefined;
      if (isAfPath(ref)) {
        path = userPath(ref);
        requireVisible(path, "path", undefined, "read");
        if (!existsSync(path)) throw new UsageError(`no such file: ${shown(path)}`, `run '${BIN} assets' to list saved assets under this directory`);
      }

      const client = await connect({ url: str("url") });
      let uuid: string;
      let inv: Inventory;
      let rep: LintReport;
      let doc: OpenedDoc | undefined;
      let close: { closed: boolean; reason: string; dirty: boolean } | undefined;
      try {
        if (path === undefined) {
          const listing = await callJson<{ current: string | null; documents: DocInfo[] }>(client, LIST_DOCUMENTS, "listing documents");
          uuid = resolveDocRef(ref, listing.documents, listing.current).uuid;
          inv = await inspectForLint(client, uuid);
          checkArtboard(inv, artboard);
          rep = lintReport(inv, { platform, artboard, minFont, strict, kit });
        } else {
          doc = await openForLint(client, path);
          uuid = doc.uuid;
          try {
            inv = await inspectForLint(client, uuid);
            checkArtboard(inv, artboard);
            rep = lintReport(inv, { platform, artboard, minFont, strict, kit });
          } catch (err) {
            if (doc.mine) {
              const c = await closeMine(client, uuid);
              if (!c.closed && err instanceof AxiError) {
                err.suggestion = `${err.suggestion ?? ""}${err.suggestion ? "; " : ""}document ${uuid.slice(0, 8)} was opened for this check and is still open: ${BIN} doc close ${uuid.slice(0, 8)}`;
              }
            }
            throw err;
          }
          if (doc.mine) close = await closeMine(client, uuid);
        }
      } finally {
        client.close();
      }

      const uuid8 = uuid.slice(0, 8);
      const { findings, errors, warnings, checked, skipped } = rep;

      if (out !== undefined) {
        mkdirSync(dirname(out) || ".", { recursive: true });
        const json = { schema: "affinity-axi/lint/1", doc: inv.doc.uuid, ...(path !== undefined ? { path: shown(path) } : {}), at: new Date().toISOString(), findings, counts: { errors, warnings, checked, skipped } };
        writeFileSync(out, JSON.stringify(json, null, 2) + "\n");
      }

      const head: Array<[string, unknown]> = [["doc", inv.doc.uuid]];
      if (path !== undefined && doc) head.push(["path", shown(path)], ["opened", doc.mine]);
      if (kit) head.push(["brand", kit.name]);
      if (out !== undefined) head.push(["out", shown(out)]);
      const lines = [emitKV(head)];
      if (doc && !doc.mine && doc.dirty) lines.push("note: linted the open document; it has unsaved changes that the file does not have");
      lines.push(...lintLines(rep, ""));
      if (close) lines.push(close.closed ? "closed: true" : `closed: false (${close.reason})`);
      let lintHelps: string[];
      if (path !== undefined && close?.closed) lintHelps = [`${BIN} lint ${shown(path)} --strict`, `${BIN} doc open ${shown(path)}`];
      else if (close && !close.closed) {
        lintHelps = [close.dirty ? `document ${uuid8} stays open: close it in Affinity with Don't Save` : `${BIN} doc close ${uuid8}`];
      } else lintHelps = [`${BIN} inspect ${uuid8} --named`, `${BIN} lint ${uuid8} --strict`];
      if (hasMissingFont(rep)) lintHelps.push(...fontMissingHelp((inv.missingFonts ?? []).map((m) => m.font)));
      lines.push(helpBlock(lintHelps));
      print(lines.join("\n"));
      return errors > 0 ? 1 : 0;
    },
  };
}
