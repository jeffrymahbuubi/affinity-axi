// `export --svg-clean`, `--svg-no-background`, `--svg-current-color`: option parsing and report tags.
// The cleaning itself runs in export.ts through the before-land hook, once per finished file.

import { basename, extname } from "node:path";
import type { Parsed } from "../cli/args.js";
import type { FlagSpec } from "../cli/spec.js";
import type { SvgCleanOptions, SvgCleanReport, SvgCleanStatus } from "../affinity/svg-clean.js";
import { svgCleanLine } from "../affinity/svg-clean-file.js";
import { UsageError } from "../output/errors.js";

export const SVG_CLEAN_FLAGS: FlagSpec[] = [
  {
    name: "svg-clean",
    type: "boolean",
    description:
      "SVG only: bake the artboard offset, write presentation attributes instead of style, drop the DOCTYPE and Affinity attributes; never changes the render; what could not be cleaned is reported",
  },
  { name: "svg-no-background", type: "boolean", description: "SVG only: also remove the artboard's fill rectangle (implies --svg-clean)" },
  { name: "svg-current-color", type: "boolean", description: "SVG only: also write currentColor when the art has one colour (implies --svg-clean)" },
];

/** The cleaner options, or null when no SVG flag is set. A usage error when the output path is not an .svg file. */
export function parseSvgClean(parsed: Parsed, template: string): SvgCleanOptions | null {
  const f = parsed.flags;
  const drop = f["svg-no-background"] === true;
  const color = f["svg-current-color"] === true;
  if (f["svg-clean"] !== true && !drop && !color) return null;
  if (extname(template).toLowerCase() !== ".svg") {
    throw new UsageError("--svg-clean needs an .svg output path", 'use the preset "SVG (for export)" and a file name ending in .svg, or drop the --svg flags');
  }
  return { background: drop ? "drop" : "keep", currentColor: color };
}

const ORDER: SvgCleanStatus[] = ["cleaned", "partial", "unchanged", "unparsed"];

/** Report pairs for the files cleaned in this run: one line for one file, a count line plus the kept reasons for several. */
export function svgCleanTags(done: Array<{ path: string; report: SvgCleanReport }>): Array<[string, string]> {
  if (done.length === 0) return [];
  if (done.length === 1) return [["svg_clean", svgCleanLine(done[0]!.report)]];
  const counts = ORDER.map((s) => [s, done.filter((d) => d.report.status === s).length] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`);
  const tags: Array<[string, string]> = [["svg_clean", counts.join(", ")]];
  const kept = done.filter((d) => d.report.kept.length > 0);
  if (kept.length > 0) {
    const shown = kept.slice(0, 5).map((d) => `${basename(d.path)}: ${d.report.kept.join(", ")}`);
    const more = kept.length > 5 ? `; and ${kept.length - 5} more` : "";
    tags.push(["svg_kept", shown.join("; ") + more]);
  }
  return tags;
}
