import { describe, expect, it } from "vitest";
import { scanForBlocking } from "../src/affinity/guard.js";

const close = (line: number) => ({ identifier: "close()", line });
const IMPORT = "const { File } = require('/fs.js');\n";

describe("close() on a proven SDK File", () => {
  it("is not refused", () => {
    const ok = [
      `${IMPORT}const f = File.create(p, 'rb'); f.read(); f.close();`,
      `${IMPORT}const f = File.create(p, 'rb');\ntry { f.read(); } finally { f.close(); }`,
      `${IMPORT}function r(p) { const f = File.create(p, 'rb'); f.close(); }`,
      `const { File, FileSystem } = require("/fs.js");\nconst f = File.create(p); f.close();`,
      `const { FileSystem, File } = require('/fs.js');\nconst f = File.createFromResource(p); f.close();`,
      `${IMPORT}const f = new File(p); f.close();`,
      `${IMPORT}const f = File.create(p); f?.close();`,
      `${IMPORT}const f = File.create(p); {\n  f.close();\n}`,
    ];
    for (const src of ok) expect(scanForBlocking(src), src).toEqual([]);
  });
});

describe("close() still refused", () => {
  it("receivers or File not proven", () => {
    const refused = [
      `${IMPORT}let f = File.create(p); f.close();`,
      `${IMPORT}var f = File.create(p); f.close();`,
      `const { File: F } = require('/fs.js'); const f = F.create(p); f.close();`,
      `const { File: F } = require('/fs.js'); const f = File.create(p); f.close();`,
      `const fs = require('/fs.js'); const f = fs.File.create(p); f.close();`,
      `${IMPORT}function r(f) { f.close(); }`,
      `${IMPORT}const f = File.create(p); docs.forEach(f => f.close());`,
      `${IMPORT}const File = 1; const f = File.create(p); f.close();`,
      `${IMPORT}function File() {} const f = File.create(p); f.close();`,
      `${IMPORT}{ const File = x; const f = File.create(p); f.close(); }`,
      `${IMPORT}function r(File) { const f = File.create(p); f.close(); }`,
      `${IMPORT}File.create(p).close();`,
      `${IMPORT}new File(p).close();`,
      `const { File } = require('/other.js'); const f = File.create(p); f.close();`,
      `const { File } = require('/dialog.js'); const f = File.create(p); f.close();`,
      `const f = File.create(p); f.close();`,
      `const { Other } = require('/fs.js'); const f = File.create(p); f.close();`,
      `const File = require('/fs.js').File; const f = File.create(p); f.close();`,
      `${IMPORT}const f = File.create(p); const f = 1; f.close();`,
      `${IMPORT}const f = File.create(p); { const f = Document.current; f.close(); }`,
      `${IMPORT}const f = makeFile(p); f.close();`,
      `${IMPORT}const f = File.create(p); f.closeAsync(cb);`,
    ];
    for (const src of refused) {
      expect(scanForBlocking(src).filter((h) => h.identifier !== "/dialog.js").length, src).toBeGreaterThan(0);
    }
  });

  it("closeAsync stays refused for a File", () => {
    expect(scanForBlocking(`${IMPORT}const f = File.create(p);\nf.closeAsync(cb);`)).toEqual([
      { identifier: "closeAsync()", line: 3 },
    ]);
  });

  it("a document close next to a proven file close is one hit, on its own line", () => {
    const src = `${IMPORT}const f = File.create(p);\nf.close();\nconst d = Document.current;\nd.close();`;
    expect(scanForBlocking(src)).toEqual([close(5)]);
  });

  it("a shadowing document in an inner block is refused", () => {
    const src = `${IMPORT}const f = File.create(p);\n{\n  const f = Document.current;\n  f.close();\n}`;
    expect(scanForBlocking(src)).toEqual([close(5)]);
  });
});
