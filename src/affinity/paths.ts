// The one place that turns a path typed by the user into something Affinity may
// touch. It exists once because the same three helpers (expandHome, realish,
// isInside) used to be copied into six modules, and a fix to one copy had to be
// made five more times (review finding R18).
//
// The hidden-folder check is offline on purpose (review finding R14): Affinity
// refuses dot-prefixed paths such as .affinity-axi/ with PERMISSION_DENIED.
// Outputs (image, PDF, SVG) to such a path are staged through a temp file on the
// Desktop (stage.ts); saves of .af files and reads of files Affinity opens are
// refused here, before the command connects, with a usage error that says what
// to change instead of the SDK's failure text.
//
// It also decides how a path is printed: shown() and shownRel() put "/" between
// segments on every OS, so agent-facing text reads the same on Windows and macOS.
//
// Pure: node:fs realpathSync, node:os homedir, node:path and UsageError only.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { UsageError } from "../output/errors.js";

/**
 * A path as it is stored in a manifest or kit: "/" between segments on every OS,
 * so a file written on Windows reads back on macOS and Linux (and the reverse;
 * resolve() takes "/" on Windows). Unchanged when the separator is already "/",
 * because there a backslash is a legal file-name character.
 */
export function toPosix(p: string, separator: string = sep): string {
  return separator === "/" ? p : p.split(separator).join("/");
}

/**
 * A path as it is printed (key/value lines, tables, help lines, errors): the same
 * transformation as toPosix, under its own name so `grep "shown("` lists the
 * display sites. Paths handed to the filesystem or to Affinity stay native.
 * Idempotent; the identity when the separator is already "/".
 */
export function shown(p: string, separator: string = sep): string {
  return toPosix(p, separator);
}

/** A target relative to cwd (absolute when it is on another drive), printed with "/". */
export function shownRel(target: string, cwd: string = process.cwd()): string {
  const abs = resolve(cwd, target);
  return shown(relative(cwd, abs) || abs);
}

/** "~" and "~/x" become absolute; anything else is returned unchanged. */
export function expandHome(p: string): string {
  if (p === "~") return homedir();
  return p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : p;
}

/** resolve(expandHome(raw)): the absolute form of a path typed by the user. */
export function userPath(raw: string): string {
  return resolve(expandHome(raw));
}

/** realpath of the deepest existing ancestor plus the not-yet-existing rest. */
export function realish(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = dirname(p);
    return parent === p ? p : join(realish(parent), basename(p));
  }
}

/** true when target is dir or below it, comparing realish() forms (symlinks and .. cannot escape). */
export function isInside(dir: string, target: string): boolean {
  const rel = relative(realish(dir), realish(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** First dot-prefixed segment of the resolved path (".cache", ".x.af"), or null. "." and ".." never count. */
export function hiddenSegment(p: string): string | null {
  for (const part of resolve(p).split(sep)) {
    if (part.startsWith(".") && part.length > 1) return part;
  }
  return null;
}

/**
 * Throws UsageError (exit 2) when hiddenSegment(p) is not null. `label` names the input ("save path", "--out-dir", "image").
 * When the current folder itself is the hidden one and p is below it, the suggestion names that and points at ~/Desktop.
 */
export type HiddenAccess = "save" | "save-folder" | "read";

const HIDDEN_SUGGESTION: Record<HiddenAccess | "none", string> = {
  none: "Affinity cannot read or save inside dot-folders: use a path whose folders and file name do not start with a dot (image, PDF and SVG exports may target dot-folders; .af saves and files Affinity reads may not)",
  save: "Affinity cannot save inside a dot-folder, and a saved .af stays bound to the path it was saved to, so it is not staged: save it in a visible folder under the Desktop (image, PDF and SVG exports may target dot-folders)",
  "save-folder":
    "this folder receives saved .af files, which Affinity cannot write inside a dot-folder: use a visible folder under the Desktop and copy the exports from there",
  read: "Affinity cannot read files inside a dot-folder: copy the file to a visible folder under the Desktop and pass that path",
};

export function requireVisible(p: string, label: string, cwd: string = process.cwd(), access?: HiddenAccess): void {
  const seg = hiddenSegment(p);
  if (seg === null) return;
  const message = `${label} is inside a hidden folder or file ('${seg}'): ${shown(p)}`;
  const cwdSeg = hiddenSegment(cwd);
  const rel = relative(resolve(cwd), resolve(p));
  const below = cwdSeg !== null && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  if (below && !shown(rel).split("/").some((part) => part.startsWith("."))) {
    const tail = shown(rel).replace(/^Desktop\//i, "");
    const eg = tail === "" || tail === "Desktop" ? "~/Desktop" : `~/Desktop/${tail}`;
    throw new UsageError(
      message,
      `the current folder is inside '${cwdSeg}', so a relative path lands there; give a path under the Desktop instead, e.g. ${eg}`,
    );
  }
  throw new UsageError(
    message,
    HIDDEN_SUGGESTION[access ?? "none"],
  );
}

export type DesktopAccess = "write-file" | "write-folder" | "read-image" | "open";

/** Throws UsageError (exit 2) when !isInside(resolve(desktop), p). `desktop` is Application.userDesktopPath as reported. */
export function requireUnderDesktop(desktop: string, p: string, label: string, access: DesktopAccess): void {
  if (isInside(resolve(desktop), p)) return;
  const at = shown(desktop);
  const suggestion =
    access === "write-file"
      ? `Affinity can only write under ${at}; choose a path inside it`
      : access === "write-folder"
        ? `Affinity can only write under ${at}; choose a folder inside it`
        : access === "read-image"
          ? `Affinity can only read images under ${at}; copy it there`
          : `Affinity can only open files under ${at}`;
  throw new UsageError(`${label} is outside the Desktop folder: ${shown(p)}`, suggestion);
}
