// The resume command and the quit texts of `batch` (pure).

import { describe, expect, it } from "vitest";
import type { Parsed } from "../src/cli/args.js";
import type { FlagSpec } from "../src/cli/spec.js";
import { make } from "../src/commands/batch.js";
import { quitHelps, quitLine, resolveFrom, resumeCommand } from "../src/commands/batch-resume.js";
import { runCommand } from "./fake-mcp/client.js";

const specFlags: FlagSpec[] = make(async () => { throw new Error("no connect"); }).spec.flags;
const parsedWith = (flags: Parsed["flags"]): Parsed => ({
  positionals: ["t.js"],
  // parseArgs puts the spec defaults into the flags
  flags: { timeout: "60000", ...flags },
  help: false,
});
const cmd = (flags: Parsed["flags"], key = "b", template = "t.js"): string => resumeCommand(template, specFlags, parsedWith(flags), key);

describe("resumeCommand", () => {
  it("drops defaults and adds --from last", () => {
    expect(cmd({ data: "d.json", key: "slug" })).toBe("affinity-axi batch t.js --data d.json --key slug --from b");
  });
  it("keeps a typed --settle 0: --settle has no spec default", () => {
    expect(cmd({ data: "d.json", "save-dir": "af", settle: "0" })).toBe("affinity-axi batch t.js --data d.json --save-dir af --settle 0 --from b");
  });
  it("keeps a changed --timeout and --settle", () => {
    expect(cmd({ data: "d.json", timeout: "90000", settle: "500" })).toBe("affinity-axi batch t.js --data d.json --settle 500 --timeout 90000 --from b");
  });
  it("replaces an existing --from", () => {
    expect(cmd({ data: "d.json", from: "a" }, "c")).toBe("affinity-axi batch t.js --data d.json --from c");
  });
  it("keeps spec order, whatever order the flags were set in", () => {
    const flags = { "continue-on-error": true, "save-dir": "~/Desktop/af", "with-helpers": true, key: "slug", data: "d.json" };
    expect(cmd(flags)).toBe("affinity-axi batch t.js --data d.json --key slug --with-helpers --save-dir ~/Desktop/af --continue-on-error --from b");
  });
  it("quotes a value with a space and keeps ' safe", () => {
    expect(cmd({ data: "my data.json" }, "it's")).toBe(`affinity-axi batch t.js --data 'my data.json' --from 'it'\\''s'`);
  });
  it.runIf(process.platform === "win32")("prints Windows paths with /", () => {
    expect(cmd({ data: "D:\\data\\x\\d.json", "out-dir": "C:\\Desk\\out" }, "b", "C:\\w\\t.js")).toBe("affinity-axi batch C:/w/t.js --data D:/data/x/d.json --out-dir C:/Desk/out --from b");
  });
  it("leaves out a false boolean", () => {
    expect(cmd({ data: "d.json", force: false })).not.toContain("--force");
  });
});

describe("batch flags", () => {
  it("--relaunch is not a batch flag: exit 2 (resume with --from instead)", async () => {
    const r = await runCommand(make(async () => { throw new Error("no connect"); }), ["t.js", "--data", "d.json", "--save-dir", "af", "--relaunch"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("unknown flag --relaunch for 'batch'");
  });
});

describe("quit texts", () => {
  const q = { key: "b", position: 2, total: 5 };
  it("the quit line counts the records left", () => {
    expect(quitLine(q)).toBe("quit: Affinity quit or crashed during record 'b' (2 of 5); 4 records are left, starting with 'b'");
  });
  it("the two help lines", () => {
    expect(quitHelps(q, "RESUME")).toEqual([
      "RESUME   # after restarting Affinity: runs the 4 records from 'b' on",
      "affinity-axi   # home view: check that Affinity answers again before resuming",
    ]);
  });
});

describe("resolveFrom", () => {
  it("matches the key, then the sanitized value", () => {
    expect(resolveFrom("b", ["a", "b"], undefined)).toBe(1);
    expect(resolveFrom("a b", ["a-b"], undefined)).toBe(0);
  });
  it("an empty result of sanitizing matches nothing", () => {
    expect(() => resolveFrom("///", ["a"], 3)).toThrow(/matches no record key/);
  });
});
