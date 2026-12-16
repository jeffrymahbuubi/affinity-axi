// Help lines for fonts that are not installed. Used by run, fonts, brand check and lint.

/** Help lines for fonts that are not installed. `fonts` are postscript or family names; [] = unnamed. */
export function fontMissingHelp(fonts: readonly string[]): string[] {
  const names = fonts.length > 0 ? fonts.slice(0, 3).join(", ") : "the font";
  const stem = fonts.length > 0 ? fonts[0]!.split("-")[0]!.toLowerCase() : "<name>";
  return [
    `install ${names} on this machine as .ttf or .otf (a .woff or .woff2 web font cannot be installed), then check: affinity-axi fonts --grep ${stem}`,
    `if it cannot be installed: outline the text where the font is installed (axiOutline, run --with-helpers) and reuse the curves, or use an installed font`,
  ];
}
