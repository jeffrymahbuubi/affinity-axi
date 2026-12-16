import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { childEls, delAttr, getAttr, isBlank, parseSvg, serializeSvg, setAttr, walk } from "../src/affinity/svg-xml.js";

const dir = join(__dirname, "fixtures", "svg");
const fixtures = readdirSync(dir).filter((f) => f.endsWith(".svg"));

describe("svg-xml round trip", () => {
  it("has fixtures", () => expect(fixtures.length).toBeGreaterThanOrEqual(4));
  for (const f of fixtures) {
    for (const eol of ["\n", "\r\n"]) {
      it(`${f} (${eol === "\n" ? "LF" : "CRLF"}) reproduces byte for byte`, () => {
        const text = readFileSync(join(dir, f), "utf8").replace(/\r?\n/g, eol);
        const r = parseSvg(text);
        expect("doc" in r).toBe(true);
        if ("doc" in r) expect(serializeSvg(r.doc)).toBe(text);
      });
    }
  }
  it("keeps odd spacing, quotes and comments", () => {
    const text = `\uFEFF<?xml version='1.0'?>\n<!-- c -->\n<svg  a = 'x'\n  b="y" >\n<g/>\t<!--k--><p></p >\n</svg >\n<!--end-->`;
    const r = parseSvg(text);
    expect("doc" in r && serializeSvg(r.doc)).toBe(text);
  });
});

describe("svg-xml refusals", () => {
  const bad: Array<[string, string]> = [
    ["empty", ""],
    ["png header", "\u0089PNG\r\n\u001a\n\u0000\u0000"],
    ["mismatched", "<svg><g></svg>"],
    ["wrong close", "<svg><g></h></svg>"],
    ["stray close", "</svg>"],
    ["cdata", "<svg><![CDATA[x]]></svg>"],
    ["pi", '<svg><?php x ?></svg>'],
    ["pi before root", '<?foo bar?><svg/>'],
    ["xml decl late", '<svg/><?xml version="1.0"?>'],
    ["unterminated pi", "<?xml version='1.0'"],
    ["doctype subset", '<!DOCTYPE svg [<!ENTITY a "b">]><svg/>'],
    ["entity", "<!ENTITY a 'b'><svg/>"],
    ["doctype in body", "<svg><!DOCTYPE svg></svg>"],
    ["unterminated doctype", "<!DOCTYPE svg"],
    ["unquoted attr", "<svg a=1></svg>"],
    ["attr without value", "<svg a></svg>"],
    ["unterminated attr", '<svg a="1></svg>'],
    ["lt in attr", '<svg a="<"></svg>'],
    ["duplicate attr", '<svg a="1" a="2"></svg>'],
    ["root not svg", "<html></html>"],
    ["two roots", "<svg/><svg/>"],
    ["text outside", "x<svg/>"],
    ["unclosed", "<svg><g>"],
    ["unterminated comment", "<svg><!-- x</svg>"],
    ["malformed tag", "<svg>< ></svg>"],
    ["bad attr name", "<svg =></svg>"],
  ];
  for (const [name, text] of bad) {
    it(name, () => {
      const r = parseSvg(text);
      expect("error" in r).toBe(true);
    });
  }
});

describe("svg-xml helpers", () => {
  it("edits attributes and walks", () => {
    const r = parseSvg('<svg a="1"> <g id="x"><path/></g></svg>');
    if (!("doc" in r)) throw new Error("parse");
    const root = r.doc.root;
    expect(getAttr(root, "a")).toBe("1");
    setAttr(root, "a", "2");
    setAttr(root, "b", "3");
    expect(delAttr(root, "a")).toBe(true);
    expect(delAttr(root, "zz")).toBe(false);
    expect(serializeSvg(r.doc)).toBe('<svg b="3"> <g id="x"><path/></g></svg>');
    const names: string[] = [];
    walk(root, (e) => names.push(e.name));
    expect(names).toEqual(["svg", "g", "path"]);
    expect(childEls(root).length).toBe(1);
    expect(isBlank(root.children[0]!)).toBe(true);
    expect(isBlank(root.children[1]!)).toBe(false);
  });
  it("setAttr switches a single-quoted attribute to double quotes", () => {
    const r = parseSvg("<svg a='1'/>");
    if (!("doc" in r)) throw new Error("parse");
    setAttr(r.doc.root, "a", "z");
    expect(serializeSvg(r.doc)).toBe('<svg a="z"/>');
  });
});
