// The not-connected home views per connection stage (issue #19).

import { describe, expect, it } from "vitest";
import { renderBrief, renderHomeBody, FIX_TEXT, PLACEHOLDER_STATE, type HomeState } from "../src/guide/content.js";
import { make as makeHome } from "../src/commands/home.js";
import { FOREIGN_SUGGESTION, SILENT_SUGGESTION } from "../src/mcp/connect.js";
import { ConnectError, type ConnectFn } from "../src/mcp/types.js";
import { runCommand } from "./fake-mcp/client.js";

const URL_ = "http://[::1]:6767";
const base: HomeState = { ...PLACEHOLDER_STATE, connected: false, url: URL_ };
const silent: HomeState = { ...base, stage: "silent", why: "no endpoint frame within 10000 ms", fix: SILENT_SUGGESTION };
const foreign: HomeState = { ...base, stage: "foreign", why: "HTTP 404 from /sse", fix: FOREIGN_SUGGESTION };
const HELP = [
  "help[3]:",
  "  affinity-axi",
  "  affinity-axi setup hook",
  "  affinity-axi docs read guide --grep <regex>   # this tool's usage rules; works offline, without Affinity",
];
const FOREIGN_STATUS = "unreachable (the port answers, but not as Affinity's MCP server)";

describe("home views by stage", () => {
  it("closed", () => {
    expect(renderHomeBody("affinity-axi", base).split("\n")).toEqual(["affinity: unreachable", `url: ${URL_}`, `fix: ${FIX_TEXT}`, ...HELP]);
  });
  it("silent", () => {
    expect(renderHomeBody("affinity-axi", silent).split("\n")).toEqual([
      "affinity: listening but not answering",
      `url: ${URL_}`,
      "why: no endpoint frame within 10000 ms",
      `fix: ${SILENT_SUGGESTION}`,
      ...HELP,
    ]);
  });
  it("foreign", () => {
    expect(renderHomeBody("affinity-axi", foreign).split("\n")).toEqual([
      `affinity: ${FOREIGN_STATUS}`,
      `url: ${URL_}`,
      "why: HTTP 404 from /sse",
      `fix: ${FOREIGN_SUGGESTION}`,
      ...HELP,
    ]);
  });
  it.each([
    ["closed", base, "unreachable", FIX_TEXT],
    ["silent", silent, "listening but not answering", SILENT_SUGGESTION],
    ["foreign", foreign, FOREIGN_STATUS, FOREIGN_SUGGESTION],
  ])("brief %s", (_n, s, status, fix) => {
    expect(renderBrief("affinity-axi", s).split("\n")).toEqual([
      `affinity: ${status}`,
      `fix: ${fix}`,
      "guide: affinity-axi docs read guide   # works offline, without Affinity",
      "help: affinity-axi",
    ]);
  });
});

describe("home command by failure", () => {
  // cwd with no assets: the repo test folder has no manifests
  const cwdEmpty = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  const failing = (err: unknown): ConnectFn => () => Promise.reject(err);
  const silentErr = Object.assign(new ConnectError("m", SILENT_SUGGESTION), { stage: "silent" as const, why: "w" });
  const foreignErr = Object.assign(new ConnectError("m", FOREIGN_SUGGESTION), { stage: "foreign" as const, why: "HTTP 500 from /sse" });

  it("silent and foreign print their views, exit 0", async () => {
    const a = await runCommand(makeHome(failing(silentErr), { cwd: cwdEmpty }), ["--url", URL_]);
    expect(a.code).toBe(0);
    expect(a.stdout).toContain("affinity: listening but not answering\nurl: " + URL_ + "\nwhy: w\nfix: " + SILENT_SUGGESTION);
    const b = await runCommand(makeHome(failing(foreignErr), { cwd: cwdEmpty }), ["--url", URL_]);
    expect(b.code).toBe(0);
    expect(b.stdout).toContain(`affinity: ${FOREIGN_STATUS}\nurl: ${URL_}\nwhy: HTTP 500 from /sse`);
  });

  it("a non-ConnectError failure gives the closed view", async () => {
    const r = await runCommand(makeHome(failing(new Error("x")), { cwd: cwdEmpty }), ["--url", URL_]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`affinity: unreachable\nurl: ${URL_}\nfix: ${FIX_TEXT}`);
    expect(r.stdout).not.toContain("why:");
  });

  it("every brief is 4 lines, so the assets line keeps it within 6", () => {
    for (const st of [base, silent, foreign]) expect(renderBrief("affinity-axi", st).split("\n")).toHaveLength(4);
  });
});
