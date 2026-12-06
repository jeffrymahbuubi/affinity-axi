import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BARE_COMMAND, hookCommand, make, onPath, setupHook } from "../src/commands/setup.js";
import { dispatch, type Registry } from "../src/cli/router.js";
import { renderHelp } from "../src/cli/help.js";
import { slash } from "./helpers/paths.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";

const BIN_A = "/opt/a/bin/affinity-axi.js";
const BIN_B = "/opt/b/bin/affinity-axi.js";
// What the tool prints for each bin: bare path on POSIX, `node "<bin with />"` on Windows.
const CMD_A = process.platform === "win32" ? `node "${resolve(BIN_A).replaceAll("\\", "/")}" --brief` : `${BIN_A} --brief`;
const CMD_B = process.platform === "win32" ? `node "${resolve(BIN_B).replaceAll("\\", "/")}" --brief` : `${BIN_B} --brief`;

let dir: string;
let savedArgv1: string | undefined;
let savedPath: string | undefined;
let binDir: string;
const BARE = "affinity-axi --brief";
const OTHER_ABS = process.platform === "win32" ? 'node "C:/old/bin/affinity-axi.js" --brief' : "/old/bin/affinity-axi.js --brief";
const bareEntry = (command: string) => JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } });
const target = () => join(dir, "hooks.json");
const readTarget = () => JSON.parse(readFileSync(target(), "utf8"));
const setup = (...args: string[]) => runCommand(setupHook, args);
const setupFile = (...args: string[]) => setup("--file", target(), ...args);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "axi-setup-"));
  savedArgv1 = process.argv[1];
  process.argv[1] = BIN_A;
  // A PATH this test controls: one folder holding a fake affinity-axi.
  savedPath = process.env["PATH"];
  binDir = join(dir, "pathbin");
  mkdirSync(binDir);
  const fake = join(binDir, process.platform === "win32" ? "affinity-axi.cmd" : "affinity-axi");
  writeFileSync(fake, "echo fake\n");
  if (process.platform !== "win32") chmodSync(fake, 0o755);
  process.env["PATH"] = binDir;
});

afterEach(() => {
  process.argv[1] = savedArgv1 as string;
  if (savedPath === undefined) delete process.env["PATH"];
  else process.env["PATH"] = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

describe("setup hook without --file", () => {
  it("prints the command and a note, and writes nothing", async () => {
    const r = await setup();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: session-start");
    expect(r.stdout).toContain(`command: ${BARE}`);
    expect(r.stdout).not.toContain(slash(resolve(BIN_A, "..")));
    expect(r.stdout).not.toContain("warning:");
    expect(r.stdout).toContain("note: add this command to your agent's session-start hook");
    expect(r.stdout).not.toContain("file:");
  });

  it("--absolute prints the full path of this install", async () => {
    const r = await setup("--absolute");
    expect(r.stdout).toContain(`command: ${CMD_A}`);
    expect(r.stdout).not.toContain("warning:");
  });

  it("--check and --remove need --file", async () => {
    for (const flag of ["--check", "--remove"]) {
      const r = await setup(flag);
      expect(r.code).toBe(2);
      expect(r.stdout).toContain("needs --file");
    }
  });

  it("is reachable as `setup hook` and by the older `setup hooks` alias", async () => {
    const registry: Registry = {
      tool: "affinity-axi",
      root: setupHook,
      rootHelp: () => "",
      commands: { "setup hook": setupHook },
      aliases: { "setup hooks": "setup hook" },
    };
    for (const words of [["setup", "hook", "--check"], ["setup", "hooks", "--check"]]) {
      const r = await runCommand({ spec: setupHook.spec, run: () => dispatch(registry, [...words, "--file", target()]) }, []);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("hook: not installed");
    }
  });
});

describe("setup hook --file", () => {
  it("creates the file in a fresh directory with the session-start entry", async () => {
    const r = await setupFile("--absolute");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: installed");
    expect(r.stdout).toContain(`file: ${slash(target())}`);
    expect(r.stdout).toContain(`command: ${CMD_A}`);
    expect(readTarget()).toEqual({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: CMD_A }] }] },
    });
  });

  it("creates missing parent folders", async () => {
    const nested = join(dir, "a", "b", "hooks.json");
    const r = await setup("--file", nested);
    expect(r.code).toBe(0);
    expect(existsSync(nested)).toBe(true);
  });

  it("second run is a no-op", async () => {
    await setupFile("--absolute");
    const before = readFileSync(target(), "utf8");
    const r = await setupFile("--absolute");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: already installed (no-op)");
    expect(readFileSync(target(), "utf8")).toBe(before);
  });

  it("repairs a stale bin path", async () => {
    await setupFile("--absolute");
    process.argv[1] = BIN_B;
    const r = await setupFile("--absolute");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: repaired bin path");
    const groups = readTarget().hooks.SessionStart;
    expect(groups).toHaveLength(1);
    expect(groups[0].hooks).toEqual([{ type: "command", command: CMD_B }]);
  });

  it("preserves unrelated keys and hooks when installing", async () => {
    const existing = {
      env: { FOO: "bar" },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo hello" }] }],
      },
    };
    writeFileSync(target(), JSON.stringify(existing, null, 2));
    await setupFile("--absolute");
    const after = readTarget();
    expect(after.env).toEqual(existing.env);
    expect(after.hooks.PreToolUse).toEqual(existing.hooks.PreToolUse);
    expect(after.hooks.SessionStart[0]).toEqual(existing.hooks.SessionStart[0]);
    expect(after.hooks.SessionStart).toHaveLength(2);
    expect(after.hooks.SessionStart[1].hooks[0].command).toBe(CMD_A);
  });

  it("keeps an unrelated file byte for byte when only checking or removing an absent entry", async () => {
    const content = '{"env":{"A":"1"},"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo x"}]}]}}';
    writeFileSync(target(), content);
    for (const flag of ["--check", "--remove"]) {
      const r = await setupFile(flag);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("hook: not installed");
      expect(readFileSync(target(), "utf8")).toBe(content);
    }
  });

  it("detects an existing entry nested in a group with other hooks", async () => {
    const group = {
      matcher: "startup",
      hooks: [
        { type: "command", command: "echo hello" },
        { type: "command", command: CMD_A },
      ],
    };
    writeFileSync(target(), JSON.stringify({ hooks: { SessionStart: [group] } }));
    const r = await setupFile("--absolute");
    expect(r.stdout).toContain("already installed (no-op)");
    expect(readTarget().hooks.SessionStart).toEqual([group]);
  });

  it("recognises the bare `affinity-axi --brief` form and replaces it under --absolute", async () => {
    writeFileSync(target(), bareEntry(BARE));
    let r = await setupFile("--absolute", "--check");
    expect(r.stdout).toContain("hook: installed (PATH command)");
    r = await setupFile("--absolute");
    expect(r.stdout).toContain("hook: replaced PATH command");
    expect(readTarget().hooks.SessionStart[0].hooks).toEqual([{ type: "command", command: CMD_A }]);
  });

  it("recognises the bare Windows form `D:\\x\\bin\\affinity-axi.js --brief` and repairs it", async () => {
    writeFileSync(
      target(),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "D:\\x\\bin\\affinity-axi.js --brief" }] }] } }),
    );
    let r = await setupFile("--absolute", "--check");
    expect(r.stdout).toContain("hook: stale bin path");
    r = await setupFile("--absolute");
    expect(r.stdout).toContain("hook: repaired bin path");
    expect(readTarget().hooks.SessionStart[0].hooks).toEqual([{ type: "command", command: CMD_A }]);
  });

  it("detects the quoted `node \"<bin>\" --brief` form as one of ours", async () => {
    const command = 'node "C:/Program Files/x/bin/affinity-axi.js" --brief';
    writeFileSync(target(), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } }));
    const r = await setupFile("--absolute", "--check");
    expect(r.stdout).toContain("hook: stale bin path");
    await setupFile("--remove");
    expect(readTarget()).toEqual({});
  });

  it("--check writes nothing and reports each state", async () => {
    let r = await setupFile("--check");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: not installed");
    expect(existsSync(target())).toBe(false);

    await setupFile("--absolute");
    const before = readFileSync(target(), "utf8");
    r = await setupFile("--absolute", "--check");
    expect(r.stdout).toContain("hook: installed");
    process.argv[1] = BIN_B;
    r = await setupFile("--absolute", "--check");
    expect(r.stdout).toContain("hook: stale bin path");
    expect(readFileSync(target(), "utf8")).toBe(before);
  });

  it("--remove on an absent entry is a no-op with exit 0 and writes nothing", async () => {
    const r = await setupFile("--remove");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: not installed");
    expect(existsSync(target())).toBe(false);
  });

  it("--remove deletes only our entry and prunes empty containers", async () => {
    await setupFile();
    let r = await setupFile("--remove");
    expect(r.stdout).toContain("hook: removed");
    expect(readTarget()).toEqual({});

    const other = { matcher: "startup", hooks: [{ type: "command", command: "echo hello" }] };
    writeFileSync(target(), JSON.stringify({ env: { A: "1" }, hooks: { SessionStart: [other] } }));
    await setupFile();
    r = await setupFile("--remove");
    expect(r.stdout).toContain("hook: removed");
    expect(readTarget()).toEqual({ env: { A: "1" }, hooks: { SessionStart: [other] } });
  });

  it("--key picks another dotted array and leaves the default one alone", async () => {
    const existing = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo keep" }] }] } };
    writeFileSync(target(), JSON.stringify(existing));
    let r = await setupFile("--key", "events.onStart");
    expect(r.stdout).toContain("hook: installed");
    const after = readTarget();
    expect(after.hooks).toEqual(existing.hooks);
    expect(after.events.onStart).toEqual([{ hooks: [{ type: "command", command: BARE }] }]);

    r = await setupFile("--key", "events.onStart", "--check");
    expect(r.stdout).toContain("hook: installed");
    r = await setupFile("--check");
    expect(r.stdout).toContain("hook: not installed");

    r = await setupFile("--key", "events.onStart", "--remove");
    expect(r.stdout).toContain("hook: removed");
    expect(readTarget()).toEqual(existing);
  });

  it("invalid JSON exits 1 with the path and leaves the file untouched", async () => {
    writeFileSync(target(), "{ not json");
    const r = await setupFile();
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("error:");
    expect(r.stdout).toContain(slash(target()));
    expect(r.stdout).toContain("suggestion:");
    expect(readFileSync(target(), "utf8")).toBe("{ not json");
  });

  it("malformed shapes exit 1 and leave the file untouched", async () => {
    writeFileSync(target(), JSON.stringify({ hooks: { SessionStart: "nope" } }));
    let r = await setupFile();
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("not an array");

    const crossing = JSON.stringify({ hooks: "nope" });
    writeFileSync(target(), crossing);
    r = await setupFile();
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("not an object");
    expect(readFileSync(target(), "utf8")).toBe(crossing);
  });

  it("--absolute is allowed with --remove and ignored", async () => {
    await setupFile("--absolute");
    const r = await setupFile("--absolute", "--remove");
    expect(r.stdout).toContain("hook: removed");
  });

  it("rejects an empty segment in --key with exit 2", async () => {
    const r = await setupFile("--key", "hooks..x");
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("invalid --key");
  });
});

describe("setup hook default (bare command)", () => {
  it("writes the bare command and no home or bin folder", async () => {
    const r = await setupFile();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hook: installed");
    expect(r.stdout).toContain(`command: ${BARE}`);
    expect(BARE_COMMAND).toBe(BARE);
    expect(readTarget()).toEqual({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: BARE }] }] } });
    const text = readFileSync(target(), "utf8");
    expect(text).not.toContain(homedir());
    expect(text).not.toContain(slash(resolve(BIN_A, "..")));
    expect(r.stdout).not.toContain("warning:");
  });

  it("a second default run is a no-op", async () => {
    await setupFile();
    const before = readFileSync(target(), "utf8");
    const r = await setupFile();
    expect(r.stdout).toContain("hook: already installed (no-op)");
    expect(readFileSync(target(), "utf8")).toBe(before);
  });

  it("replaces an absolute entry (either form) and --check reports it first", async () => {
    for (const cmd of [CMD_A, CMD_B, OTHER_ABS, 'node "C:/x/bin/affinity-axi.js" --brief', "/x/bin/affinity-axi.js --brief"]) {
      writeFileSync(target(), bareEntry(cmd));
      let r = await setupFile("--check");
      expect(r.stdout).toContain("hook: installed (absolute path)");
      r = await setupFile();
      expect(r.stdout).toContain("hook: replaced absolute path");
      expect(readTarget().hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: BARE }] }]);
    }
  });

  it("--remove removes a bare and an absolute entry", async () => {
    for (const cmd of [BARE, CMD_A]) {
      writeFileSync(target(), bareEntry(cmd));
      const r = await setupFile("--remove");
      expect(r.stdout).toContain("hook: removed");
      expect(readTarget()).toEqual({});
    }
  });

  it("warns and names --absolute when affinity-axi is not on PATH, still writes, exits 0", async () => {
    const empty = join(dir, "empty");
    mkdirSync(empty);
    process.env["PATH"] = empty;
    let r = await setupFile();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("warning: affinity-axi was not found on PATH; the hook fails until it is");
    expect(r.stdout).toContain("help[1]:");
    expect(r.stdout).toContain(`affinity-axi setup hook --file ${slash(target())} --absolute   # write the full path of this install instead`);
    expect(readTarget().hooks.SessionStart[0].hooks[0].command).toBe(BARE);

    r = await setup();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("warning: affinity-axi was not found on PATH");
    expect(r.stdout).toContain("affinity-axi setup hook --absolute   # print the full path of this install instead");

    for (const args of [["--check"], ["--remove"], ["--absolute"]]) {
      r = await setupFile(...args);
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain("warning:");
    }
  });
});

describe("onPath", () => {
  it("win32: finds .cmd through PATHEXT, finds .ps1, reads the Path key", () => {
    const d = join(dir, "w");
    mkdirSync(d);
    writeFileSync(join(d, "affinity-axi.CMD"), "");
    expect(onPath("affinity-axi", { Path: d, PATHEXT: ".EXE;.CMD" }, "win32")).toBe(join(d, "affinity-axi.CMD"));
    expect(onPath("affinity-axi", { PATH: `${join(dir, "none")};${d}`, PATHEXT: ".cmd" }, "win32")).toBeDefined();
    expect(onPath("affinity-axi", { Path: d, PATHEXT: ".EXE" }, "win32")).toBeUndefined();
    const p = join(dir, "ps");
    mkdirSync(p);
    writeFileSync(join(p, "affinity-axi.ps1"), "");
    expect(onPath("affinity-axi", { PATH: p, PATHEXT: ".EXE" }, "win32")).toBe(join(p, "affinity-axi.ps1"));
    const q = join(dir, "q");
    mkdirSync(q);
    writeFileSync(join(q, "affinity-axi.exe"), "");
    expect(onPath("affinity-axi", { PATH: q }, "win32")).toBeDefined();
  });

  it.skipIf(process.platform === "win32")("posix: ignores a non-executable file and finds an executable one", () => {
    const d = join(dir, "p");
    mkdirSync(d);
    const f = join(d, "affinity-axi");
    writeFileSync(f, "");
    chmodSync(f, 0o644);
    expect(onPath("affinity-axi", { PATH: d }, "linux")).toBeUndefined();
    chmodSync(f, 0o755);
    expect(onPath("affinity-axi", { PATH: d }, "linux")).toBe(f);
  });

  it("empty and missing PATH give undefined; an unreadable folder is skipped", () => {
    expect(onPath("affinity-axi", {}, "linux")).toBeUndefined();
    expect(onPath("affinity-axi", { PATH: "" }, "linux")).toBeUndefined();
    expect(onPath("affinity-axi", { PATH: "::" }, "linux")).toBeUndefined();
    expect(onPath("affinity-axi", {}, "win32")).toBeUndefined();
    expect(onPath("affinity-axi", { PATH: join(dir, "missing") }, process.platform)).toBeUndefined();
  });
});

describe("hookCommand", () => {
  it("quotes the bin and runs it through node on win32, with forward slashes", () => {
    expect(hookCommand("C:\\Program Files\\x\\bin\\affinity-axi.js", "win32")).toBe(
      'node "C:/Program Files/x/bin/affinity-axi.js" --brief',
    );
    expect(hookCommand("D:\\x\\bin\\affinity-axi.js", "win32")).toBe('node "D:/x/bin/affinity-axi.js" --brief');
  });

  it("keeps the bare bin path elsewhere, quoted only when it has whitespace", () => {
    expect(hookCommand("/opt/a/bin/affinity-axi.js", "linux")).toBe("/opt/a/bin/affinity-axi.js --brief");
    expect(hookCommand("/opt/a b/bin/affinity-axi.js", "darwin")).toBe('"/opt/a b/bin/affinity-axi.js" --brief');
  });
});

describe("setup hook help", () => {
  it("make() returns the same module and --help lists flags and examples", () => {
    expect(make(fakeConnect())).toBe(setupHook);
    const help = renderHelp("affinity-axi", setupHook.spec);
    for (const s of ["--file", "--key", "--check", "--remove", "--absolute", "affinity-axi setup hook --file ./hooks.json --check"]) {
      expect(help).toContain(s);
    }
  });
});
