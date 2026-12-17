// Help lines for fonts that Affinity does not offer. Used by run, fonts, brand check and lint.

/** Help lines for fonts that Affinity does not offer. `fonts` are postscript or family names; [] = unnamed. */
export function fontMissingHelp(fonts: readonly string[]): string[] {
  const names = fonts.length > 0 ? fonts.slice(0, 3).join(", ") : "the font";
  const stem = fonts.length > 0 ? fonts[0]!.split("-")[0]!.toLowerCase() : "<name>";
  return [
    `install ${names} on this machine as .ttf or .otf (a .woff or .woff2 web font cannot be installed), then check: affinity-axi fonts --grep ${stem}`,
    `a font installed while Affinity was running loads only after an Affinity restart: restart Affinity, then check again`,
    `a font the operating system lists but Affinity does not may be one Affinity hides: check affinity-axi fonts --full and pick a listed font`,
    `if it cannot be made available: outline the text where the font works (axiOutline, run --with-helpers) and reuse the curves, or use a font that affinity-axi fonts lists`,
  ];
}
