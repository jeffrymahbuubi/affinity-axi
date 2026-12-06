import { describe, expect, it } from "vitest";
import { maskScript } from "../src/affinity/script-mask.js";

describe("maskScript", () => {
  it("keeps length and line breaks", () => {
    const src = "a // c\r\n/* x\ny */ 'q'\r`t\n${1}`\nz";
    const { code, text } = maskScript(src);
    expect(code).toHaveLength(src.length);
    expect(text).toHaveLength(src.length);
    for (let i = 0; i < src.length; i++) {
      if (src[i] === "\n" || src[i] === "\r") {
        expect(code[i]).toBe(src[i]);
        expect(text[i]).toBe(src[i]);
      }
    }
  });

  it("blanks line and block comments in both copies", () => {
    const { code, text } = maskScript("// x.close()\n/* a.close()\n b.close() */ ok");
    for (const copy of [code, text]) {
      expect(copy).not.toContain("close");
      expect(copy).toContain("ok");
    }
  });

  it("blanks string and template text in code only", () => {
    for (const lit of ["'a.close()'", '"a.close()"', "`a.close()`"]) {
      const { code, text } = maskScript(`x = ${lit};`);
      expect(code).not.toContain("close");
      expect(text).toContain("a.close()");
      expect(code[4]).toBe(lit[0]);
    }
  });

  it("keeps template expressions as code, nested", () => {
    expect(maskScript("`${doc.close()}`").code).toContain("doc.close()");
    expect(maskScript("`a ${`b ${c.close()} d`} e`").code).toContain("c.close()");
    const braces = maskScript("`x ${ {a: 1}.a + f({}) } y.close()`").code;
    expect(braces).toContain("f({})");
    expect(braces).not.toContain("y.close");
  });

  it("handles quotes inside other literals and escapes", () => {
    expect(maskScript("\"it's // not a comment\"; a.close()").code).toContain("a.close()");
    expect(maskScript("'/* no */'; a.close()").code).toContain("a.close()");
    const esc = maskScript("'a\\'b.close()'; z.close()").code;
    expect(esc).not.toContain("b.close");
    expect(esc).toContain("z.close()");
    expect(maskScript("`a\\`b.close()`; z.close()").code).not.toContain("b.close");
  });

  it("does not let regex literals open strings or comments", () => {
    expect(maskScript("s.replace(/\\//g, '-'); doc.close();").code).toContain("doc.close()");
    expect(maskScript("/'/.test(x); y.close()").code).toContain("y.close()");
    expect(maskScript("a / b; doc.close(); c / d").code).toContain("doc.close()");
    expect(maskScript("x.replace(/[/\"]/g, ''); y.close()").code).toContain("y.close()");
    expect(maskScript("return /`/.test(s); y.close()").code).toContain("y.close()");
    expect(maskScript("x = a\n/ b; y.close()").code).toContain("y.close()");
  });

  it("fails closed on unterminated input", () => {
    expect(maskScript("'abc.close()").code).toContain("abc.close()");
    expect(maskScript("'abc.close()\nz = 'q.close()'").code).not.toContain("q.close");
    for (const src of ["`abc ${ a.close()", "`abc a.close()", "/* a.close()", "`x ${ /* a.close()"]) {
      const m = maskScript(src);
      expect(m.code).toContain("a.close()");
      expect(m.text).toContain("a.close()");
    }
    expect(maskScript("a.close() }").code).toContain("a.close()");
    expect(maskScript("'tail\\").code).toBe("'tail\\");
  });
});
