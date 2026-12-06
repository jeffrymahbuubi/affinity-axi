// `setup hook`: a generic session-start integration. By default it prints the
// command any coding agent can run at session start. With `--file` it keeps one
// `{hooks:[{type:"command",command}]}` entry in a JSON file idempotently
// (install, replace, check, remove). The command is the bare `affinity-axi --brief`
// (found through PATH when the hook runs); `--absolute` writes the full path of this
// install instead and repairs a moved bin path. No agent-specific path is
// built in; the caller names the file and, optionally, the dotted key of the
// array that holds the entries (default `hooks.SessionStart`). Setup never
// connects to Affinity.

import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CommandModule } from "../cli/router.js";
import type { ConnectFn } from "../mcp/types.js";
import { helpBlock } from "../output/suggest.js";
import { AxiError, UsageError } from "../output/errors.js";
import { emitKV, print } from "../output/toon.js";
import { shown } from "../affinity/paths.js";

type Json = Record<string, unknown>;

const DEFAULT_KEY = "hooks.SessionStart";

/** The default hook command: the bin name, found through PATH when the hook runs. */
export const BARE_COMMAND = "affinity-axi --brief";

/** Matches a hook command that runs this tool with --brief. */
const OURS = /affinity-axi(\.js)?"?\s+--brief\s*$/;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isOurs(h: unknown): h is Json {
  return isObject(h) && typeof h["command"] === "string" && OURS.test(h["command"]);
}

/**
 * The session-start command for a bin path. On Windows it is `node "<bin>" --brief`
 * with forward slashes, the one form that runs in bash, cmd and PowerShell; a bare
 * `.js` path does not run there. Elsewhere the bin runs itself through its shebang.
 */
export function hookCommand(bin: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `node "${bin.replaceAll("\\", "/")}" --brief`;
  return `${/\s/.test(bin) ? `"${bin}"` : bin} --brief`;
}

/**
 * The first file named `name` on PATH, or undefined. Starts no process. On win32 a hit
 * is `<dir>/<name>` or `<dir>/<name><ext>` for each PATHEXT extension plus `.ps1`
 * (case-insensitive); elsewhere an existing executable file `<dir>/<name>`.
 */
export function onPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const win = platform === "win32";
  const lookup = (key: string): string | undefined => {
    if (!win) return env[key];
    const k = Object.keys(env).find((e) => e.toLowerCase() === key.toLowerCase());
    return k === undefined ? undefined : env[k];
  };
  const pathValue = lookup("PATH");
  if (!pathValue) return undefined;
  const dirs = pathValue.split(win ? ";" : ":").filter((d) => d !== "");
  const exts = win
    ? [...(lookup("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => e !== ""), ".ps1"].map((e) => e.toLowerCase())
    : [];
  const wanted = new Set([name.toLowerCase(), ...exts.map((e) => name.toLowerCase() + e)]);
  for (const dir of dirs) {
    try {
      if (win) {
        for (const f of readdirSync(dir)) {
          if (wanted.has(f.toLowerCase()) && statSync(join(dir, f)).isFile()) return join(dir, f);
        }
      } else {
        const p = join(dir, name);
        if (statSync(p).isFile()) {
          accessSync(p, constants.X_OK);
          return p;
        }
      }
    } catch {
      // unreadable or missing folder, or a non-executable file: skip
    }
  }
  return undefined;
}

function loadJson(file: string): Json {
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new AxiError(
      `cannot parse ${shown(file)}: ${e instanceof Error ? e.message : String(e)}`,
      "fix or remove the file, then re-run; the file was not modified",
    );
  }
  if (!isObject(parsed)) {
    throw new AxiError(`${shown(file)} is not a JSON object`, "fix the file, then re-run; it was not modified");
  }
  return parsed;
}

/** The array at the dotted key, or undefined when absent; errors on malformed shapes. */
function entries(root: Json, path: string[], key: string, file: string): unknown[] | undefined {
  let node: Json = root;
  for (const part of path.slice(0, -1)) {
    const next = node[part];
    if (next === undefined) return undefined;
    if (!isObject(next)) throw new AxiError(`'${key}' in ${shown(file)} crosses a value that is not an object`, "fix the file; it was not modified");
    node = next;
  }
  const last = node[path[path.length - 1]!];
  if (last === undefined) return undefined;
  if (!Array.isArray(last)) throw new AxiError(`'${key}' in ${shown(file)} is not an array`, "fix the file; it was not modified");
  return last;
}

/** Sets the array at the dotted key, creating the objects on the way. */
function setEntries(root: Json, path: string[], value: unknown[]): void {
  let node = root;
  for (const part of path.slice(0, -1)) {
    if (!isObject(node[part])) node[part] = {};
    node = node[part] as Json;
  }
  node[path[path.length - 1]!] = value;
}

/** Deletes the key and prunes the objects it leaves empty. */
function deleteEntries(root: Json, path: string[]): void {
  const chain: Json[] = [root];
  for (const part of path.slice(0, -1)) chain.push(chain[chain.length - 1]![part] as Json);
  delete chain[chain.length - 1]![path[path.length - 1]!];
  for (let i = chain.length - 1; i > 0; i--) {
    if (Object.keys(chain[i]!).length > 0) break;
    delete chain[i - 1]![path[i - 1]!];
  }
}

function findOurs(groups: unknown[] | undefined): Json[] {
  const found: Json[] = [];
  for (const g of groups ?? []) {
    if (isObject(g) && Array.isArray(g["hooks"])) {
      for (const h of g["hooks"]) if (isOurs(h)) found.push(h);
    }
  }
  return found;
}

function writeJson(file: string, data: Json): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function report(state: string, file: string, command: string): void {
  print(emitKV([["hook", state], ["file", shown(file)], ["command", command]]));
}

/** Drops our hook commands, pruning groups and containers left empty. */
function removeOurs(root: Json, path: string[], groups: unknown[]): void {
  const kept: unknown[] = [];
  for (const g of groups) {
    if (isObject(g) && Array.isArray(g["hooks"])) {
      const inner = g["hooks"].filter((h) => !isOurs(h));
      if (inner.length === 0) continue;
      kept.push({ ...g, hooks: inner });
    } else kept.push(g);
  }
  if (kept.length > 0) setEntries(root, path, kept);
  else deleteEntries(root, path);
}

export const setupHook: CommandModule = {
  spec: {
    name: "setup hook",
    summary: "Print the session-start hook command, or keep it in a JSON file with --file",
    flags: [
      { name: "absolute", type: "boolean", description: "write the full path of this install instead of the affinity-axi command found on PATH" },
      { name: "file", type: "string", description: "JSON file to write the hook entry to (omit to just print the command)" },
      { name: "key", type: "string", default: DEFAULT_KEY, description: "dotted key of the array that holds the entries" },
      { name: "check", type: "boolean", description: "report hook state without writing (needs --file)" },
      { name: "remove", type: "boolean", description: "remove the hook entry (needs --file)" },
    ],
    examples: [
      "affinity-axi setup hook",
      "affinity-axi setup hook --file ./hooks.json",
      "affinity-axi setup hook --file ./hooks.json --absolute",
      "affinity-axi setup hook --file ./hooks.json --check",
      "affinity-axi setup hook --file ./hooks.json --remove",
    ],
  },
  run(parsed) {
    const absolute = parsed.flags["absolute"] === true;
    const command = absolute ? hookCommand(resolve(process.argv[1] ?? "affinity-axi")) : BARE_COMMAND;
    /** The PATH warning, default mode only; printed after the normal block. */
    const pathWarning = (fileArg: string | undefined): void => {
      if (absolute || onPath("affinity-axi") !== undefined) return;
      const help = fileArg === undefined
        ? "affinity-axi setup hook --absolute   # print the full path of this install instead"
        : `affinity-axi setup hook --file ${shown(fileArg)} --absolute   # write the full path of this install instead`;
      print(["warning: affinity-axi was not found on PATH; the hook fails until it is", helpBlock([help])].join("\n"));
    };
    const fileFlag = parsed.flags["file"];
    const keyFlag = parsed.flags["key"];
    const key = typeof keyFlag === "string" && keyFlag !== "" ? keyFlag : DEFAULT_KEY;

    if (typeof fileFlag !== "string" || fileFlag === "") {
      for (const flag of ["check", "remove"]) {
        if (parsed.flags[flag]) {
          throw new UsageError(`--${flag} needs --file`, "pass --file <path>, or run with no flags to print the command");
        }
      }
      print(emitKV([
        ["hook", "session-start"],
        ["command", command],
        ["note", "add this command to your agent's session-start hook"],
      ]));
      pathWarning(undefined);
      return 0;
    }

    const path = key.split(".");
    if (path.some((p) => p === "")) throw new UsageError(`invalid --key '${key}'`, "use a dotted key such as hooks.SessionStart");
    const file = resolve(fileFlag);
    const root = loadJson(file);
    const groups = entries(root, path, key, file);
    const ours = findOurs(groups);
    const current = ours.some((h) => h["command"] === command);
    const isBare = (h: Json) => String(h["command"]).trim() === BARE_COMMAND;
    const other = ours.find((h) => h["command"] !== command);

    if (parsed.flags["check"]) {
      const state = ours.length === 0
        ? "not installed"
        : current
          ? "installed"
          : !absolute ? "installed (absolute path)" : isBare(other!) ? "installed (PATH command)" : "stale bin path";
      report(state, file, command);
      return 0;
    }

    if (parsed.flags["remove"]) {
      if (groups === undefined || ours.length === 0) {
        report("not installed", file, command);
        return 0;
      }
      removeOurs(root, path, groups);
      writeJson(file, root);
      report("removed", file, command);
      return 0;
    }

    if (ours.length === 0) {
      setEntries(root, path, [...(groups ?? []), { hooks: [{ type: "command", command }] }]);
      writeJson(file, root);
      report("installed", file, command);
      pathWarning(fileFlag);
      return 0;
    }
    if (!current) {
      const state = !absolute ? "replaced absolute path" : isBare(other!) ? "replaced PATH command" : "repaired bin path";
      for (const h of ours) h["command"] = command;
      writeJson(file, root);
      report(state, file, command);
      pathWarning(fileFlag);
      return 0;
    }
    report("already installed (no-op)", file, command);
    pathWarning(fileFlag);
    return 0;
  },
};

/** Registry-style factory; setup never connects, so the ConnectFn is unused. */
export function make(_connect: ConnectFn): CommandModule {
  return setupHook;
}
