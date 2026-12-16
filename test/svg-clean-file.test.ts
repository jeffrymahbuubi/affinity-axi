import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanSvgFile, svgCleanLine } from "../src/affinity/svg-clean-file.js";

const base = join(process.cwd(), "node_modules", "axitmp");
mkdirSync(base, { recursive: true });
const tmp = mkdtempSync(join(base, "svgfile-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const fixture = (n: string) => readFileSync(join(__dirname, "fixtures", "svg", n), "utf8");

describe("cleanSvgFile", () => {
  it("cleans a file in place", () => {
    const p = join(tmp, "a.svg");
    writeFileSync(p, fixture("artboard-offset.svg"));
    const r = cleanSvgFile(p, {});
    expect(r.status).toBe("cleaned");
    expect(readFileSync(p, "utf8")).not.toContain("transform");
    expect(cleanSvgFile(p).status).toBe("unchanged");
  });
  it("passes the options on", () => {
    const p = join(tmp, "b.svg");
    writeFileSync(p, fixture("live-named-filled.svg"));
    const r = cleanSvgFile(p, { background: "drop", currentColor: true });
    expect(r.applied).toContain("currentColor rgb(26,26,26)");
    expect(readFileSync(p, "utf8")).toContain("currentColor");
  });
  it("writes only on change", () => {
    const p = join(tmp, "c.svg");
    writeFileSync(p, '<svg viewBox="0 0 1 1"><path d="M0,0"/></svg>');
    const old = new Date("2020-01-01T00:00:00Z");
    utimesSync(p, old, old);
    expect(cleanSvgFile(p).status).toBe("unchanged");
    expect(statSync(p).mtime.getTime()).toBe(old.getTime());
  });
  it("leaves a non SVG file untouched and reports unparsed", () => {
    const p = join(tmp, "d.svg");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0xff]);
    writeFileSync(p, bytes);
    const r = cleanSvgFile(p);
    expect(r.status).toBe("unparsed");
    expect(readFileSync(p).equals(bytes)).toBe(true);
  });
  it("reports a missing file", () => {
    const p = join(tmp, "missing.svg");
    const r = cleanSvgFile(p);
    expect(r.status).toBe("unparsed");
    expect(r.kept[0]).toBe(`unparsed: cannot read ${p}`);
    expect(existsSync(p)).toBe(false);
  });
  it("reports a file that cannot be written", () => {
    const p = join(tmp, "ro.svg");
    writeFileSync(p, fixture("artboard-offset.svg"));
    chmodSync(p, 0o444);
    const r = cleanSvgFile(p);
    chmodSync(p, 0o644);
    if (r.status === "unparsed") {
      expect(r.kept[0]).toBe(`unparsed: cannot write ${p}`);
      expect(readFileSync(p, "utf8")).toBe(fixture("artboard-offset.svg"));
    } else {
      // a platform or account that ignores the read-only bit: nothing to assert
      expect(r.status).toBe("cleaned");
    }
  });
  it("reports a directory as unreadable", () => {
    expect(cleanSvgFile(tmp).status).toBe("unparsed");
  });
});

describe("svgCleanLine", () => {
  it("formats each status", () => {
    expect(svgCleanLine({ status: "unchanged", applied: [], kept: [] })).toBe("unchanged");
    expect(svgCleanLine({ status: "cleaned", applied: ["offset -1,0", "styles 3", "boilerplate"], kept: [] })).toBe(
      "cleaned (offset -1,0; styles 3; boilerplate)",
    );
    expect(svgCleanLine({ status: "partial", applied: ["styles 1"], kept: ["offset: <text>", "transforms: 2 nested"] })).toBe(
      "partial (styles 1; kept offset: <text>; transforms: 2 nested)",
    );
    expect(svgCleanLine({ status: "unchanged", applied: [], kept: ["background: no artboard rect"] })).toBe(
      "unchanged (kept background: no artboard rect)",
    );
    expect(svgCleanLine({ status: "unparsed", applied: [], kept: ["unparsed: mismatched closing tag"] })).toBe(
      "unparsed (kept unparsed: mismatched closing tag)",
    );
  });
});
