// `lint <path.af>`: the document is opened for the check and closed again only when this command
// opened it. Fake MCP server with scripted replies; the "Desktop" is a temp folder.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { make } from "../src/commands/lint.js";
import type { Inventory, InventoryNode } from "../src/affinity/manifest-types.js";
import { slash } from "./helpers/paths.js";
import { fakeConnect, runCommand } from "./fake-mcp/client.js";
import { FIXTURE_APP } from "./fake-mcp/fixtures.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";

type Box = [number, number, number, number];
const UUID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const OTHER = "11111111-2222-3333-4444-555555555555";

let server: FakeServer;
let root: string;
let desktop: string;
let af: string;
const origCwd = process.cwd();
const origUrl = process.env["AFFINITY_MCP_URL"];
const lint = make(fakeConnect());

const board: InventoryNode = { path: "0/0", type: "Artboard", name: "ig-square", box: [0, 0, 1080, 1080] as Box, visible: true, fill: "#FFFFFF" };
const text = (size: number, fill: string): InventoryNode => ({
  path: "0/0/0", type: "ArtText", name: "", box: [100, 100, 400, 200] as Box, visible: true, artboard: "ig-square", text: "Hello", font: `Helvetica ${size}`, fill,
});
function inv(...nodes: InventoryNode[]): Inventory {
  return {
    at: "2026-12-17T00:00:00.000Z",
    doc: { uuid: UUID, title: "x.af", path: "", units: "Pixel", width: 1080, height: 1080, dpi: 72 },
    artboards: [{ name: "ig-square", path: "0/0", box: [0, 0, 1080, 1080] }],
    nodes: [board, ...nodes],
    counts: { nodes: nodes.length + 1, named: 0, text: nodes.length, images: 0 },
  };
}
const CLEAN = inv(text(40, "#000000"));
const ERROR = inv(text(40, "#FFFFFF"));
const WARN = inv(text(12, "#000000"));

interface Stubs {
  before?: unknown[];
  open?: Record<string, unknown>;
  inspect?: Inventory | "fail";
  close?: Record<string, unknown> | "fail";
}

function stub(s: Stubs = {}): void {
  server.onScript("affinity-axi:app-info", JSON.stringify({ ...FIXTURE_APP, desktop }));
  server.onScript("affinity-axi:list-documents", JSON.stringify({ current: null, documents: s.before ?? [] }));
  server.onScript("affinity-axi:doc-open", JSON.stringify(s.open ?? { status: "opened", uuid: UUID, title: "x.af", dirty: false }));
  if (s.inspect === "fail") server.onScript("affinity-axi:inspect", "TypeError: boom\n    at inspect:1\n");
  else server.onScript("affinity-axi:inspect", JSON.stringify(s.inspect ?? CLEAN));
  if (s.close === "fail") server.onScript("affinity-axi:doc-close", "TypeError: close broke\n    at close:1\n");
  else server.onScript("affinity-axi:doc-close", JSON.stringify(s.close ?? { status: "closed", uuid: UUID }));
}

const scripts = (): string[] => server.calls.filter((c) => c.name === "execute_script").map((c) => String(c.args["script"]));
const order = (): string[] =>
  scripts().map((s) => /affinity-axi:([a-z-]+)/.exec(s)?.[1] ?? "?");
const run = (args: string[]) => runCommand(lint, args);
const desktopEntries = (): string[] => readdirSync(desktop).sort();

beforeEach(async () => {
  server = await startFakeServer();
  process.env["AFFINITY_MCP_URL"] = server.url;
  root = mkdtempSync(join(tmpdir(), "axi-lintpath-"));
  desktop = join(root, "Desktop");
  mkdirSync(desktop);
  af = join(desktop, "x.af");
  writeFileSync(af, "af");
  process.chdir(root);
});

afterEach(async () => {
  process.chdir(origCwd);
  if (origUrl === undefined) delete process.env["AFFINITY_MCP_URL"];
  else process.env["AFFINITY_MCP_URL"] = origUrl;
  await server.close();
  rmSync(root, { recursive: true, force: true });
});

describe("lint <path.af>: a closed file", () => {
  it("is opened, linted and closed again; calls in order; exact output", async () => {
    stub();
    const r = await run([af]);
    expect(r.code).toBe(0);
    expect(order()).toEqual(["app-info", "list-documents", "doc-open", "inspect", "doc-close"]);
    expect(r.stdout).toBe(
      [
        `doc: ${UUID}`,
        `path: ${slash(af)}`,
        "opened: true",
        "lint: clean (2 nodes checked)",
        "summary: 0 errors, 0 warnings",
        "closed: true",
        "help[2]:",
        `  affinity-axi lint ${slash(af)} --strict`,
        `  affinity-axi doc open ${slash(af)}`,
        "",
      ].join("\n"),
    );
  });

  it("writes no manifest and no other file (no save either)", async () => {
    stub();
    await run([af]);
    expect(desktopEntries()).toEqual(["x.af"]);
    expect(readdirSync(root)).toEqual(["Desktop"]);
    expect(scripts().some((s) => s.includes("affinity-axi:doc-save"))).toBe(false);
    expect(readFileSync(af, "utf8")).toBe("af");
  });

  it("errors give exit 1 and the document is still closed", async () => {
    stub({ inspect: ERROR });
    expect((await run([af])).code).toBe(1);
    expect(order().at(-1)).toBe("doc-close");
  });

  it("a warning gives exit 0; --strict turns it into exit 1", async () => {
    stub({ inspect: WARN });
    const plain = await run([af]);
    expect(plain.stdout).toContain("1 warnings");
    expect(plain.code).toBe(0);
    expect((await run([af, "--strict"])).code).toBe(1);
  });

  it("--out has the path", async () => {
    stub();
    const out = join(root, "r.json");
    await run([af, "--out", out]);
    const j = JSON.parse(readFileSync(out, "utf8")) as { path: string; doc: string };
    expect(j.path).toBe(slash(af));
    expect(j.doc).toBe(UUID);
  });

  it("a close answer dirty gives closed: false, the dirty help and the lint exit code", async () => {
    stub({ close: { status: "dirty", uuid: UUID }, inspect: ERROR });
    const r = await run([af]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("closed: false (Affinity reports unsaved changes after opening; nothing was saved)");
    expect(r.stdout).toContain("document AAAAAAAA stays open: close it in Affinity with Don't Save");
    expect(r.stdout).not.toContain("doc open");
  });

  it("a close answer still-open gives closed: false and the doc close help; exit follows the lint", async () => {
    stub({ close: { status: "still-open", uuid: UUID } });
    const r = await run([af]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("closed: false (the document did not close; check Affinity for a dialog)");
    expect(r.stdout).toContain("affinity-axi doc close AAAAAAAA");
  });

  it("a close call that throws reports the first line of the error and never throws", async () => {
    stub({ close: "fail" });
    const r = await run([af]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/closed: false \(closing the document failed: TypeError: close broke\)/);
  });

  it("a missing document at close time counts as closed", async () => {
    stub({ close: { status: "missing", uuid: UUID } });
    expect((await run([af])).stdout).toContain("closed: true");
  });
});

describe("lint <path.af>: a document that was already open", () => {
  it("is linted as it is and never closed; opened: false", async () => {
    stub({ before: [{ uuid: UUID, title: "x.af", dirty: false, units: "px", path: af }], open: { status: "already-open", uuid: UUID, title: "x.af", dirty: false } });
    const r = await run([af]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("opened: false");
    expect(r.stdout).not.toContain("closed:");
    expect(order()).toEqual(["app-info", "list-documents", "doc-open", "inspect"]);
    expect(r.stdout).toContain("affinity-axi inspect AAAAAAAA --named");
  });

  it("an open dirty document adds the note and is still left alone", async () => {
    stub({ before: [{ uuid: UUID, title: "x.af", dirty: true, units: "px", path: af }], open: { status: "already-open", uuid: UUID, title: "x.af", dirty: true } });
    const r = await run([af]);
    expect(r.stdout).toContain("note: linted the open document; it has unsaved changes that the file does not have");
    expect(order()).not.toContain("doc-close");
  });

  it("status opened but the uuid was in the first listing sends no close", async () => {
    stub({ before: [{ uuid: UUID, title: "x.af", dirty: false, units: "px", path: "" }] });
    const r = await run([af]);
    expect(r.stdout).toContain("opened: false");
    expect(order()).not.toContain("doc-close");
  });
});

describe("lint <path.af>: failures after the open", () => {
  it("inspect fails: the close is still sent and the error is kept", async () => {
    stub({ inspect: "fail" });
    const r = await run([af]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("error: inspecting the document failed");
    expect(order().at(-1)).toBe("doc-close");
    expect(r.stdout).not.toContain("still open");
  });

  it("inspect fails and the close fails: the suggestion names the document", async () => {
    stub({ inspect: "fail", close: "fail" });
    const r = await run([af]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("error: inspecting the document failed");
    expect(r.stdout).toContain("; document AAAAAAAA was opened for this check and is still open: affinity-axi doc close AAAAAAAA");
  });

  it("an unknown --artboard still closes what was opened", async () => {
    stub();
    const r = await run([af, "--artboard", "nope"]);
    expect(r.code).toBe(2);
    expect(order().at(-1)).toBe("doc-close");
  });

  it("an open that fails is the doc open error and sends no close", async () => {
    stub({ open: { status: "error", message: "bad file" } });
    const r = await run([af]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`error: could not open ${slash(af)}: bad file`);
    expect(order()).not.toContain("doc-close");
  });
});

describe("lint <path.af>: refused before any open", () => {
  it("a missing file", async () => {
    stub();
    const r = await run([join(desktop, "nope.af")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("no such file");
    expect(server.calls.length).toBe(0);
  });

  it("a path in a dot-folder", async () => {
    mkdirSync(join(desktop, ".hid"));
    writeFileSync(join(desktop, ".hid", "h.af"), "af");
    stub();
    const r = await run([join(desktop, ".hid", "h.af")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("hidden folder");
    expect(server.calls.length).toBe(0);
  });

  it("a path outside the Desktop is refused after app-info, before the open", async () => {
    const elsewhere = join(root, "elsewhere.af");
    writeFileSync(elsewhere, "af");
    stub();
    const r = await run([elsewhere]);
    expect(r.code).toBe(2);
    expect(r.stdout).toContain("outside the Desktop folder");
    expect(order()).toEqual(["app-info"]);
  });
});

describe("lint: what is a path", () => {
  it("an upper-case .AF is a path", async () => {
    const up = join(desktop, "UP.AF");
    writeFileSync(up, "af");
    stub();
    expect((await run([up])).stdout).toContain("opened: true");
  });

  it("x.txt is a document reference, not a path", async () => {
    stub();
    const r = await run(["x.txt"]);
    expect(r.code).toBe(2);
    expect(order()).toEqual(["list-documents"]);
    expect(existsSync(join(desktop, "x.txt"))).toBe(false);
  });

  it("a uuid argument behaves as before: no open, no close, today's output and help", async () => {
    server.onScript("affinity-axi:list-documents", JSON.stringify({ current: UUID, documents: [{ uuid: UUID, title: "t", dirty: true, units: "px", path: "" }] }));
    server.onScript("affinity-axi:inspect", JSON.stringify(CLEAN));
    const r = await run([UUID.slice(0, 8)]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(
      [
        `doc: ${UUID}`,
        "lint: clean (2 nodes checked)",
        "summary: 0 errors, 0 warnings",
        "help[2]:",
        "  affinity-axi inspect AAAAAAAA --named",
        "  affinity-axi lint AAAAAAAA --strict",
        "",
      ].join("\n"),
    );
    expect(order()).toEqual(["list-documents", "inspect"]);
  });
});
