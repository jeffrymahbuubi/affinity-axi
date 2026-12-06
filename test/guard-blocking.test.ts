import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scanForAi, scanForBlocking } from "../src/affinity/guard.js";

const close = (line: number) => ({ identifier: "close()", line });

describe("scanForBlocking: still refused", () => {
  it("document closes", () => {
    expect(scanForBlocking("const d = Document.current;\nd.close();")).toEqual([close(2)]);
    expect(scanForBlocking("doc.close()")).toEqual([close(1)]);
    expect(scanForBlocking("Document.current.close()")).toEqual([close(1)]);
    expect(scanForBlocking("doc?.close()")).toEqual([close(1)]);
    expect(scanForBlocking("doc\n  .close\n  ()")).toEqual([close(2)]);
    expect(scanForBlocking("doc.close /* x */ ()")).toEqual([close(1)]);
    expect(scanForBlocking("`${doc.close()}`")).toEqual([close(1)]);
    expect(scanForBlocking("x = y\r\nz.close()")).toEqual([close(2)]);
    expect(scanForBlocking("x = y\rz.close()")).toEqual([close(2)]);
  });

  it("closeAsync and the dialog module", () => {
    expect(scanForBlocking("d.closeAsync(cb)")).toEqual([{ identifier: "closeAsync()", line: 1 }]);
    expect(scanForBlocking("new CurveBuilder().closeAsync()")).toEqual([{ identifier: "closeAsync()", line: 1 }]);
    for (const q of ["'", '"', "`"]) {
      expect(scanForBlocking(`require(${q}/dialog.js${q})`)).toEqual([{ identifier: "/dialog.js", line: 1 }]);
    }
    expect(scanForBlocking(`require ("/dialog.js")`)).toEqual([{ identifier: "/dialog.js", line: 1 }]);
  });

  it("receivers not proven to be a CurveBuilder", () => {
    const cases = [
      "let b = new CurveBuilder(); b.close()",
      "var b = new CurveBuilder(); b.close()",
      "b.close()",
      "const b = makeBuilder(); b.close()",
      "const b = new CurveBuilder(); function f(b) { b.close(); }",
      "const b = new CurveBuilder(); docs.forEach(b => b.close());",
      "const b = new CurveBuilder(); docs.forEach((x, b) => b.close());",
      "const b = new CurveBuilder(); { const { b } = docs; b.close(); }",
      "const b = new CurveBuilder(); { const [b] = docs; b.close(); }",
      "const b = new CurveBuilder(); for (const b of docs) { b.close(); }",
      "const b = new CurveBuilder(); try { f(); } catch (b) { b.close(); }",
      "const b = new CurveBuilder(); x.b.close()",
      "builders[0].close()",
      "const b = new CurveBuilder(), c = 1; { const x = 1, b = docs[0]; b.close(); }",
      "const b = new CurveBuilder(); const b2 = 1; { function b() {} b.close(); }",
      "const b = new CurveBuilder(); { class b {} b.close(); }",
      "const b = new CurveBuilder();\n{ b.close(); \n",
      "const b = new CurveBuilder(); } b.close();",
      "const b = new Other(); b.close()",
      "const b = new CurveBuilder(); const b = 1; b.close()",
      "new Foo().beginXY(0, 0).close()",
      "foo().close()",
      "const b = new CurveBuilder(); b.x().close()",
      "x[0]\n.close()",
      "const b = new CurveBuilder(); function f(b = 1) { b.close(); }",
      "const b = new CurveBuilder(); for (var i = 0, b = docs[0]; i < 1; i++) { b.close(); }",
      "const b = new CurveBuilder(); for await (const b of docs) { b.close(); }",
      "const b = new CurveBuilder(); const f = b => { b.close(); };",
      "const b = new CurveBuilder(); const o = { m(b) { b.close(); } };",
    ];
    for (const src of cases) {
      expect(scanForBlocking(src).map((h) => h.identifier), src).toContain("close()");
    }
  });

  it("orders hits by line and merges one line", () => {
    expect(scanForBlocking("a.closeAsync(1);\nb.close();")).toEqual([{ identifier: "closeAsync()", line: 1 }, close(2)]);
    expect(scanForBlocking("b.close();\na.closeAsync(1);")).toEqual([close(1), { identifier: "closeAsync()", line: 2 }]);
    expect(scanForBlocking("a.close(); b.close();")).toEqual([close(1)]);
    expect(scanForBlocking("a.close();\n\nb.close();")).toEqual([close(1), close(3)]);
  });
});

describe("scanForBlocking: not refused", () => {
  it("comments and strings", () => {
    const cases = [
      "// doc.close()",
      "/* doc.close() */",
      "/* a\ndoc.close()\n*/",
      'const s = "doc.close()";',
      "`text doc.close()`",
      "// require('/dialog.js')",
      `console.log("require('/dialog.js')")`,
      "const closed = doc.closed;",
      "require('/document.js')",
      "close();",
      "doc.closeish(1)",
    ];
    for (const src of cases) expect(scanForBlocking(src), src).toEqual([]);
  });

  it("a CurveBuilder close", () => {
    const cases = [
      "const b = new CurveBuilder().beginXY(0, 0); b.close();",
      "const b = new CurveBuilder().beginXY(0, 0);\nif (x) { try { b.close(); } catch (e) {} }",
      "const b = new CurveBuilder();\nconst f = function () { b.close(); };",
      "const b = new CurveBuilder();\nfor (const i of xs) { b.lineToXY(i, i); }\nb.close();",
      "const b = new CurveBuilder();\nif (x) { b.close(); } else { b.close(); }",
      "const b = new CurveBuilder();\nwhile (x) { b.close(); }\nswitch (y) { case 1: b.close(); }",
      "const b = new CurveBuilder().beginXY(0, 0);\nb\n  .close();",
      "const b = new CurveBuilder();\nb?.close();",
      "new CurveBuilder().beginXY(0, 0).lineToXY(1, 1).close();",
      "new CurveBuilder()\n  .beginXY(0, 0)\n  .lineToXY(1, 1)\n  .close();",
      "new CurveBuilder().beginXY(0, 0)?.close();",
      "const a = 1;\nfunction p() { const b = new CurveBuilder(); b.close(); }\nfunction q(n) { const b = axiNodeBox(n); return b; }",
      "function p() { const b = new CurveBuilder(); b.close(); }\nfunction q(n) { const b = axiNodeBox(n); }",
      "const o = { a: 1 };\nconst b = new CurveBuilder();\nb.close();",
      "const s = `${1}`; const b = new CurveBuilder(); b.close();",
    ];
    for (const src of cases) expect(scanForBlocking(src), src).toEqual([]);
  });

  it("the live probe script", () => {
    expect(scanForBlocking(readFileSync("test/live/vector-probe.js", "utf8"))).toEqual([]);
  });

  it("leaves the AI guard textual", () => {
    expect(scanForAi("// generateImage")).toHaveLength(1);
  });
});
