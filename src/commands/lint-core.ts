// The part of `lint` and `run --lint` that is the same: the inspect call, the rules, and the
// lines that report them. Read-only; the callers decide what to print around it.

import type { BrandKit } from "../affinity/brand.js";
import { INSPECT } from "../affinity/inspect-script.js";
import { lintInventory, type Finding } from "../affinity/lint.js";
import type { Inventory } from "../affinity/manifest-types.js";
import { emitList } from "../output/toon.js";
import type { AffinityClient } from "../mcp/types.js";
import { callJson } from "./run.js";

export const LINT_TIMEOUT_MS = 120000;
export const DEFAULT_MIN_FONT = 20;
const FIELDS = ["severity", "check", "node", "detail"];

export interface LintReport {
  findings: Finding[];
  errors: number;
  warnings: number;
  checked: number;
  skipped: number;
}

/** One inspect call for the document (the timeout of the lint command). */
export function inspectForLint(client: AffinityClient, uuid: string): Promise<Inventory> {
  return callJson<Inventory>(client, INSPECT(uuid, {}), "inspecting the document", { timeoutMs: LINT_TIMEOUT_MS });
}

export interface LintRun {
  platform?: string | undefined;
  artboard?: string | undefined;
  minFont: number;
  strict: boolean;
  kit?: BrandKit | undefined;
}

export function lintReport(inv: Inventory, o: LintRun): LintReport {
  const { findings, checked, skipped } = lintInventory(inv, {
    platform: o.platform,
    artboard: o.artboard,
    minFont: o.minFont,
    strict: o.strict,
    kit: o.kit,
  });
  const errors = findings.filter((f) => f.severity === "error").length;
  return { findings, errors, warnings: findings.length - errors, checked, skipped };
}

/** The lines of a report; `prefix` is "" for `lint` (note, summary) and "lint" for `run --lint` (lintNote, lintSummary). */
export function lintLines(rep: LintReport, prefix: "" | "lint"): string[] {
  const lines: string[] = [];
  if (rep.findings.length === 0) lines.push(`lint: clean (${rep.checked} nodes checked)`);
  else lines.push(emitList("lint", rep.findings as unknown as Array<Record<string, unknown>>, FIELDS));
  const note = prefix === "" ? "note" : "lintNote";
  const summary = prefix === "" ? "summary" : "lintSummary";
  if (rep.skipped > 0) lines.push(`${note}: ${rep.skipped} text nodes skipped (no solid fill)`);
  // `run --lint` prints no summary for a clean report; `lint` always does.
  if (prefix === "" || rep.findings.length > 0) lines.push(`${summary}: ${rep.errors} errors, ${rep.warnings} warnings`);
  return lines;
}

export const hasMissingFont = (rep: LintReport): boolean => rep.findings.some((f) => f.check === "font-missing");
