// File wrapper for the SVG cleaner: read, clean, write back only when the text
// changed. Never throws; an I/O problem gives an "unparsed" report.

import { readFileSync, writeFileSync } from "node:fs";
import { cleanSvg, type SvgCleanOptions, type SvgCleanReport } from "./svg-clean.js";

function unparsed(reason: string): SvgCleanReport {
  return { status: "unparsed", applied: [], kept: [`unparsed: ${reason}`] };
}

/** Clean an SVG file in place. The file is written only when its text changed. */
export function cleanSvgFile(path: string, opts: SvgCleanOptions = {}): SvgCleanReport {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return unparsed(`cannot read ${path}`);
  }
  const out = cleanSvg(text, opts);
  if (out.text !== text) {
    try {
      writeFileSync(path, out.text);
    } catch {
      return unparsed(`cannot write ${path}`);
    }
  }
  return out.report;
}

/** "<status>" or "<status> (<applied>; kept <kept>)". */
export function svgCleanLine(report: SvgCleanReport): string {
  const parts: string[] = [];
  if (report.applied.length) parts.push(report.applied.join("; "));
  if (report.kept.length) parts.push(`kept ${report.kept.join("; ")}`);
  return parts.length ? `${report.status} (${parts.join("; ")})` : report.status;
}
