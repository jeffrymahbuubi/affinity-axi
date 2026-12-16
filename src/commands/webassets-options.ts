// Flag parsing for `webassets`: validates every flag before any connection.

import type { Parsed } from "../cli/args.js";
import { userPath } from "../affinity/paths.js";
import { DEFAULT_APPLE, DEFAULT_MARK, DEFAULT_OG, DEFAULT_X, checkHref, checkResponsive, checkSvgName, normaliseTheme, type WebFlags } from "../affinity/webassets.js";
import { UsageError } from "../output/errors.js";

export interface Options {
  outDir: string;
  href: string;
  theme: string;
  flags: WebFlags;
  noAlt: boolean;
  svgClean: boolean;
  url: string | undefined;
}

function str(parsed: Parsed, name: string): string | undefined {
  const v = parsed.flags[name];
  return typeof v === "string" ? v : undefined;
}

/** Validates every flag before any connection. */
export function parseOptions(parsed: Parsed): Options {
  const outRaw = str(parsed, "out-dir");
  if (outRaw === undefined || outRaw.trim() === "") {
    throw new UsageError("--out-dir is required", "e.g. webassets <doc> --out-dir ~/Desktop/site --responsive hero");
  }
  const themeRaw = str(parsed, "theme") ?? "#ffffff";
  const theme = normaliseTheme(themeRaw);
  if (theme === null) throw new UsageError(`invalid --theme '${themeRaw}'`, "use a hex colour such as #1f2a44");
  const spreadRaw = str(parsed, "spread");
  if (spreadRaw !== undefined && !/^\d+$/.test(spreadRaw)) {
    throw new UsageError(`invalid --spread '${spreadRaw}'`, "use a spread index starting at 0, e.g. --spread 0");
  }
  const noFavicons = parsed.flags["no-favicons"] === true;
  const markFlag = str(parsed, "mark");
  const ogFlag = str(parsed, "og");
  const xFlag = str(parsed, "x");
  for (const [flag, v] of [["mark", markFlag], ["og", ogFlag], ["x", xFlag]] as const) {
    if (v !== undefined && v.trim() === "") throw new UsageError(`--${flag} needs an artboard name`, "pass the artboard name");
  }
  const mark = markFlag ?? DEFAULT_MARK;
  const og = ogFlag ?? DEFAULT_OG;
  const x = xFlag ?? DEFAULT_X;
  const appleFlag = str(parsed, "apple");
  if (appleFlag !== undefined && appleFlag.trim() === "") throw new UsageError("--apple needs an artboard name", "pass the artboard name");
  const svgFlag = str(parsed, "svg-name");
  if (svgFlag !== undefined && noFavicons) throw new UsageError("--svg-name needs the favicon set", "drop --no-favicons, or drop --svg-name");
  const svgClean = parsed.flags["svg-clean"] === true;
  if (svgClean && noFavicons) throw new UsageError("--svg-clean needs the favicon set", "drop --no-favicons, or drop --svg-clean");
  const svgName = svgFlag === undefined ? undefined : checkSvgName(svgFlag);
  const apple = appleFlag ?? DEFAULT_APPLE;
  const applePlays = !noFavicons && appleFlag !== undefined;
  const roles = noFavicons ? [og, x] : [mark, og, x];
  const same = applePlays ? [...roles, apple] : roles;
  if (new Set(same.map((r) => r.toLowerCase())).size !== same.length) {
    throw new UsageError("--mark, --og, --x and --apple name the same artboard twice", "give each role its own artboard");
  }
  const respRaw = str(parsed, "responsive");
  const responsive = respRaw === undefined ? [] : respRaw.split(",").map((s) => s.trim());
  checkResponsive(responsive, applePlays ? [...roles, apple] : roles);
  const href = checkHref(str(parsed, "href") ?? "/");
  return {
    outDir: userPath(outRaw),
    href,
    theme,
    noAlt: parsed.flags["no-alt"] === true,
    svgClean,
    url: str(parsed, "url"),
    flags: {
      mark,
      og,
      x,
      apple,
      ...(svgName !== undefined ? { svgName } : {}),
      explicit: { mark: markFlag !== undefined, og: ogFlag !== undefined, x: xFlag !== undefined, apple: appleFlag !== undefined },
      responsive,
      noFavicons,
      spread: spreadRaw === undefined ? 0 : Number(spreadRaw),
    },
  };
}
