// `batch`: the pieces of --from, --settle and the quit message that need no run context:
// the --from resolver, the --settle parser and wait, the resume command and the quit texts.

import type { FlagSpec } from "../cli/spec.js";
import type { Parsed } from "../cli/args.js";
import { shown } from "../affinity/paths.js";
import { UsageError } from "../output/errors.js";
import { TransportError } from "../mcp/client.js";
import { sanitizeKey } from "./batch-data.js";

const BIN = "affinity-axi";
export const SETTLE_MAX_MS = 60000;
export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise<void>((r) => setTimeout(r, ms));

/** A connection that went away mid-call (not a timeout): the record's state is unknown. */
export const isStreamLost = (err: unknown): boolean => err instanceof TransportError && /closed the MCP stream/.test(err.message);

/** The index in `keys` of the --from value: the key as printed, else the typed value made filesystem-safe. */
export function resolveFrom(raw: string, keys: readonly string[], limit: number | undefined): number {
  let at = keys.indexOf(raw);
  if (at < 0) at = keys.indexOf(sanitizeKey(raw, ""));
  if (at >= 0) return at;
  const after = limit !== undefined ? ` (after --limit ${limit})` : "";
  throw new UsageError(
    `--from '${raw}' matches no record key`,
    `${keys.length} records${after}, keys from '${keys[0] ?? ""}' to '${keys[keys.length - 1] ?? ""}': use a key as printed in the batch rows`,
  );
}

/** --settle in milliseconds (0 when not given); validated before any connection. */
export function parseSettle(parsed: Parsed, hasSaveDir: boolean): number {
  const raw = parsed.flags["settle"];
  const text = typeof raw === "string" ? raw : "0";
  if (!/^\d+$/.test(text) || Number(text) > SETTLE_MAX_MS) {
    throw new UsageError(`invalid --settle '${text}'`, "use whole milliseconds from 0 to 60000, e.g. --settle 500");
  }
  const ms = Number(text);
  if (ms > 0 && !hasSaveDir) throw new UsageError("--settle needs --save-dir", "only --save-dir closes each document; without it there is nothing to wait for");
  return ms;
}

const SAFE = /^[A-Za-z0-9_@%+=:,./~-]+$/;
const quote = (v: string): string => (SAFE.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
const PATH_FLAGS = new Set(["data", "save-dir", "out-dir", "brand"]);

/** The command that runs the batch again from `key`: every flag the user set (spec order), `--from` replaced. */
export function resumeCommand(template: string, specFlags: readonly FlagSpec[], parsed: Parsed, key: string): string {
  const parts = [BIN, "batch", quote(shown(template))];
  for (const f of specFlags) {
    const v = parsed.flags[f.name];
    if (f.name === "from" || v === undefined || v === f.default) continue;
    if (f.type === "boolean") {
      if (v === true) parts.push(`--${f.name}`);
    } else if (typeof v === "string") {
      parts.push(`--${f.name}`, quote(PATH_FLAGS.has(f.name) ? shown(v) : v));
    }
  }
  parts.push("--from", quote(key));
  return parts.join(" ");
}

export interface QuitAt { key: string; position: number; total: number }

export const quitNote = (message: string): string => `Affinity quit or crashed during this record (${message})`;
export const quitSkipNote = (key: string): string => `not run: Affinity quit during '${key}'`;

export function quitLine(q: QuitAt): string {
  const left = q.total - q.position + 1;
  return `quit: Affinity quit or crashed during record '${q.key}' (${q.position} of ${q.total}); ${left} records are left, starting with '${q.key}'`;
}

export function quitHelps(q: QuitAt, resume: string): string[] {
  const left = q.total - q.position + 1;
  return [
    `${resume}   # after restarting Affinity: runs the ${left} records from '${q.key}' on`,
    `${BIN}   # home view: check that Affinity answers again before resuming`,
  ];
}
