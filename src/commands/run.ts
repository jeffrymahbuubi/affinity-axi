// `run <file.js>`: execute a script by path through execute_script. When Affinity quits during the run,
// run-quit.ts reports what was done and, with --relaunch, restarts it (#25).

import { readFileSync } from "node:fs";
import type { CommandModule } from "../cli/router.js";
import type { Parsed } from "../cli/args.js";
import { BRAND_FLAG, injectBrand, loadBrand, resolveBrandRef, type BrandKit } from "../affinity/brand.js";
import { markOwned } from "../affinity/owned.js";
import { FINISH_FLAGS, FINISH_REMOVED, finishFailed, finishOk, parseFinish, preCheck, type FinishResult } from "./run-finish.js";
import { shown } from "../affinity/paths.js";
import { refusalMessage, refusalSuggestion, scanForAi, scanForBlocking } from "../affinity/guard.js";
import { withHelpers } from "../affinity/helpers.js";
import { appendProvenance, extractUuids, sha256 } from "../affinity/provenance.js";
import { fontHint, openedDocs, provenanceLabel, runDocHelp, scanMarkers, tildeHint, withGenerativeShim, type Called } from "./run-parts.js";
import { appendRun } from "../affinity/runlog.js";
import type { BrandRef, RunRecord } from "../affinity/manifest-types.js";
import { classify, resultText } from "../affinity/result.js";
import { LIST_DOCUMENTS, withRunArgs } from "../affinity/scripts.js";
import { AxiError, UsageError } from "../output/errors.js";
import { helpBlock } from "../output/suggest.js";
import { emitBlock, emitKV, emitList, print } from "../output/toon.js";
import { truncate, truncationNote } from "../output/truncate.js";
import { TransportError } from "../mcp/client.js";
import { leftOpenReport, listLeftOpen } from "./left-open.js";
import { realSleep } from "./batch-resume.js";
import { RELAUNCH_FLAG, SETTLE_FLAG, isQuit, settleMs, wantsRelaunch, type CloseDeps } from "./close-guard.js";
import { quitReport, type QuitRun } from "./run-quit.js";
import type { AffinityClient, ConnectFn } from "../mcp/types.js";

const OUTPUT_LIMIT = 1500;
const DEFAULT_TIMEOUT_MS = 60000;
const BIN = "affinity-axi";

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim() !== "") ?? "";
}

/**
 * Runs a helper script and parses the JSON it logged (the last non-empty
 * line). Any non-ok outcome or unparsable output becomes an AxiError.
 */
export async function callJson<T>(
  client: AffinityClient,
  script: string,
  what: string,
  opts?: { timeoutMs?: number },
): Promise<T> {
  const result = await client.callTool("execute_script", { script }, opts);
  const outcome = classify(result);
  if (outcome.kind !== "ok") {
    throw new AxiError(`${what} failed: ${firstLine(resultText(result))}`, "check that Affinity is responsive and a document is open");
  }
  const lines = outcome.text.split("\n").filter((l) => l.trim() !== "");
  const last = lines[lines.length - 1] ?? "";
  try {
    return JSON.parse(last) as T;
  } catch {
    throw new AxiError(`${what} returned unreadable output`, "re-run; if it persists report it with 'affinity-axi hint add'");
  }
}

export interface DocListing {
  current: string | null;
  documents: Array<{ uuid: string; path: string; dirty: boolean; title?: string }>;
}

/** The open documents and the current one, or null when they cannot be read (best effort). */
export async function listDocs(client: AffinityClient): Promise<DocListing | null> {
  try {
    const r = await client.callTool("execute_script", { script: LIST_DOCUMENTS });
    const lines = resultText(r).split("\n").filter((l) => l.trim() !== "");
    const v = JSON.parse(lines[lines.length - 1] ?? "") as { current: string | null; documents?: Array<{ uuid: string; path?: string; dirty?: boolean; title?: string }> };
    return {
      current: v.current ?? null,
      documents: (v.documents ?? []).map((d) => ({
        uuid: String(d.uuid),
        path: d.path ?? "",
        dirty: d.dirty === true,
        ...(typeof d.title === "string" ? { title: d.title } : {}),
      })),
    };
  } catch {
    return null;
  }
}

/**
 * The documents a run touched: UUIDs in its output plus those named in --args,
 * each with the saved path from the listing ("" when unsaved). The current
 * document is the fallback, used only when neither names one.
 */
export function runDocuments(text: string, listing: DocListing | null, argsJson?: string): Array<{ uuid: string; path: string }> {
  const uuids = namedUuids(text, argsJson);
  const cur = listing?.current?.toUpperCase();
  if (cur && uuids.length === 0) uuids.push(cur);
  return uuids.map((uuid) => ({
    uuid,
    path: listing?.documents.find((d) => d.uuid.toUpperCase() === uuid)?.path ?? "",
  }));
}

/** UUIDs in the output, then those in --args not already present. */
function namedUuids(text: string, argsJson?: string): string[] {
  const uuids = extractUuids(text);
  if (argsJson !== undefined) for (const u of extractUuids(argsJson)) if (!uuids.includes(u)) uuids.push(u);
  return uuids;
}

/** Appends one run-log record. Best effort: the run log must never fail a command. */
export function logRun(r: Omit<RunRecord, "time" | "cwd" | "scriptSha256"> & { source: string }): void {
  try {
    const { source, ...rest } = r;
    appendRun({ time: new Date().toISOString(), cwd: process.cwd(), scriptSha256: sha256(source), ...rest });
  } catch {
    // unwritable log directory: the run itself already happened
  }
}

/** Flags worth replaying, as the user typed them. */
export function replayFlags(parsed: Parsed): string[] {
  return ["with-helpers", "allow-generative", "allow-blocking"].filter((f) => parsed.flags[f] === true).map((f) => `--${f}`);
}

interface GenerativeRun {
  file: string;
  source: string;
  hits: ReturnType<typeof scanForAi>;
  argsJson: string | undefined;
  outcome: string;
  text: string;
  current?: string | undefined;
  /** Saved paths of the touched documents (unsaved ones are left out). */
  paths?: string[] | undefined;
  /** Whether the shim saw the generative API run. */
  called: Called;
}

/** Appends the provenance record; returns the text `run` prints after "provenance: ". */
function logGenerative(g: GenerativeRun): string {
  const documents = namedUuids(g.text, g.argsJson);
  if (g.current && documents.length === 0) documents.push(g.current.toUpperCase());
  try {
    appendProvenance({
      time: new Date().toISOString(),
      script: g.file,
      sha256: sha256(g.source),
      identifiers: g.hits,
      args: g.argsJson === undefined ? null : (JSON.parse(g.argsJson) as unknown),
      outcome: g.outcome,
      documents,
      paths: [...new Set((g.paths ?? []).filter((p) => p !== ""))],
      called: g.called,
    });
    return provenanceLabel(g.called);
  } catch (err) {
    return `NOT LOGGED (${err instanceof Error ? err.message : String(err)}); record this run by hand`;
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function make(connect: ConnectFn, deps: CloseDeps = {}): CommandModule {
  return {
    spec: {
      name: "run",
      summary: "Run a script file in Affinity and print its console output",
      args: [{ name: "file", required: true, description: "path to the .js script" }],
      removed: FINISH_REMOVED,
      flags: [
        { name: "args", type: "string", description: "JSON injected as `const ARGS = <json>;` on line 1 (without it ARGS is {})" },
        { name: "args-file", type: "string", description: "path to a JSON file injected like --args (read by the CLI)" },
        { name: "timeout", type: "string", default: String(DEFAULT_TIMEOUT_MS), description: "script timeout in milliseconds" },
        { name: "full", type: "boolean", description: "print the whole output instead of 1500 characters" },
        { name: "with-helpers", type: "boolean", description: "append the axi* SDK helpers after the script (see: affinity-axi helpers)" },
        BRAND_FLAG,
        { name: "allow-generative", type: "boolean", description: "allow this one run to call generative Canva AI APIs (uses AI credits; logs provenance)" },
        { name: "allow-blocking", type: "boolean", description: "run even if the script calls close()/closeAsync() or loads /dialog.js" },
        ...FINISH_FLAGS,
        SETTLE_FLAG,
        RELAUNCH_FLAG,
        { name: "url", type: "string", description: "Affinity MCP URL (AFFINITY_MCP_URL wins; default http://[::1]:6767)" },
      ],
      examples: [
        "affinity-axi run scripts/smoke-test.js",
        `affinity-axi run scripts/logo.js --args '{"size":512}'`,
        "affinity-axi run scripts/hero.js --allow-generative   # generative AI, logged as provenance",
      ],
    },
    async run(parsed: Parsed): Promise<number> {
      const file = parsed.positionals[0]!;
      let source: string;
      try {
        source = readFileSync(file, "utf8");
      } catch {
        throw new UsageError(`cannot read script file '${shown(file)}'`, `usage: ${BIN} run <file.js>`);
      }

      const hits = scanForAi(source);
      const generative = hits.length > 0;
      if (generative && parsed.flags["allow-generative"] !== true) {
        throw new AxiError(refusalMessage(hits[0]!), refusalSuggestion(`${BIN} run ${shown(file)} --allow-generative`));
      }
      const userSource = source;

      const blocking = scanForBlocking(source);
      if (blocking.length > 0 && !parsed.flags["allow-blocking"]) {
        const hit = blocking[0]!;
        throw new AxiError(
          `script calls ${hit.identifier} at line ${hit.line}, which can open a modal prompt and hang Affinity`,
          `closing an unsaved document has no discard option and prompts; saveAs() first and check isDirty === false, then rerun with --allow-blocking`,
        );
      }

      const timeoutMs = Number(parsed.flags["timeout"]);
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new UsageError(`invalid --timeout '${String(parsed.flags["timeout"])}'`, "use a positive number of milliseconds, e.g. --timeout 60000");
      }

      let argsJson: string | undefined;
      const rawArgs = parsed.flags["args"];
      const argsFile = parsed.flags["args-file"];
      if (typeof rawArgs === "string" && typeof argsFile === "string") {
        throw new UsageError("--args and --args-file cannot be combined", "use one of --args or --args-file");
      }
      if (typeof rawArgs === "string") {
        try {
          // Re-stringify so the injected text is guaranteed single-line.
          argsJson = JSON.stringify(JSON.parse(rawArgs));
        } catch {
          throw new UsageError("--args is not valid JSON", `example: --args '{"size":512}'; if your shell changes the quotes (Windows PowerShell, cmd), put the JSON in a file and pass --args-file <args.json>`);
        }
      } else if (typeof argsFile === "string") {
        let text: string;
        try {
          text = readFileSync(argsFile, "utf8");
        } catch {
          throw new UsageError(`cannot read args file '${shown(argsFile)}'`, "pass a readable JSON file: --args-file <path.json>");
        }
        try {
          argsJson = JSON.stringify(JSON.parse(text));
        } catch {
          throw new UsageError(`args file '${shown(argsFile)}' is not valid JSON`, "the file must hold one JSON value");
        }
      }
      const finish = parseFinish(parsed, generative);
      const settle = settleMs(parsed, { closes: finish?.close === true, needs: "--close", why: "only --close closes the document; without it there is nothing to wait for" });
      const relaunch = wantsRelaunch(parsed);
      source = withRunArgs(source, argsJson);
      // The kit is validated before any connection and injected on line 1 too, so user line numbers hold.
      let brand: BrandRef | undefined;
      let brandKit: BrandKit | undefined;
      const brandPath = resolveBrandRef(typeof parsed.flags["brand"] === "string" ? parsed.flags["brand"] : undefined, process.env, process.cwd());
      if (brandPath) {
        const loaded = loadBrand(brandPath);
        source = injectBrand(source, loaded.kit);
        brand = loaded.ref;
        brandKit = loaded.kit;
      }
      // The call shim confirms the generative API really ran; one line, so user line numbers hold.
      if (generative) source = withGenerativeShim(source);
      // After the guard scan (user source only) and args: appended, so user line numbers hold.
      if (parsed.flags["with-helpers"] === true) source = withHelpers(source);

      const url = typeof parsed.flags["url"] === "string" ? parsed.flags["url"] : undefined;
      // From the first connect on; runs a second time when --relaunch restarted Affinity before anything was written.
      const once = async (attempt: number): Promise<number | "rerun"> => {
        const quitRun: QuitRun = { connect, url, relaunch: deps.relaunch, wanted: relaunch, attempt, generative };
        const client = await connect({ url });
        let text: string;
        let outcome: ReturnType<typeof classify>;
        const started = Date.now();
        let provenance: string | undefined;
        let ms = 0;
        const logged = (outcomeKind: string, output: string, listing: DocListing | null): void =>
          logRun({
            cmd: "run",
            script: file,
            source: userSource,
            args: argsJson === undefined ? null : (JSON.parse(argsJson) as unknown),
            flags: replayFlags(parsed),
            outcome: outcomeKind,
            ms,
            documents: runDocuments(output, listing, argsJson),
            ...(brand ? { brand } : {}),
          });
        let called: Called = false;
        let opened: DocListing["documents"] = [];
        let fin: FinishResult | undefined;
        let desktop: string | undefined;
        // After a call that threw: reconnect, list what the run left open and record it; closes nothing and never throws.
        // "quit": Affinity is gone and nothing is printed (the quit report replaces the recovery block).
        const recover = async (before: DocListing | null): Promise<"quit" | "recovered"> => {
          let lines: string[];
          let helps: string[] = [];
          if (before === null) lines = ["recovery: skipped: the open documents could not be listed before the run"];
          else {
            const found = await listLeftOpen({ connect, url, known: new Set(before.documents.map((d) => d.uuid.toUpperCase())), by: "run" });
            if (isQuit(found)) return "quit";
            const rep = leftOpenReport(found);
            lines = rep.lines;
            helps = rep.helps;
          }
          print([...lines, ...(helps.length > 0 ? [helpBlock(helps)] : [])].join("\n"));
          return "recovered";
        };
        try {
          // Before the call, so a failed run can name the documents it left open.
          const before = await listDocs(client);
          if (finish) desktop = await preCheck(client, finish, file, before);
          try {
            const result = await client.callTool("execute_script", { script: source }, { timeoutMs });
            outcome = classify(result);
            text = resultText(result);
          } catch (err) {
            // The call may have reached Canva AI before failing: log it anyway; no output means no confirmation.
            if (generative) logGenerative({ file, source: userSource, hits, argsJson, outcome: "error", text: "", called: "unknown" });
            ms = Date.now() - started;
            const timedOut = err instanceof TransportError && /timed out/.test(err.message);
            logged(timedOut ? "timeout" : "error", "", null);
            if ((await recover(before)) === "recovered") throw err;
            const interrupted = { step: "script" as const, error: err instanceof Error ? err : new Error(String(err)), lintFailed: false, fontHelps: [] };
            return await quitReport({ head: [emitKV([["script", shown(file)]])], interrupted, text: "" }, quitRun);
          }
          ms = Date.now() - started;
          // One listing serves provenance (current document) and the run log (saved paths).
          const listing = await listDocs(client);
          if (generative) {
            const scanned = scanMarkers(text);
            text = scanned.text;
            called = scanned.called;
            // A script that names no document (output or --args) still touched the current one.
            const current = namedUuids(text, argsJson).length === 0 ? (listing?.current ?? undefined) : undefined;
            provenance = logGenerative({ file, source: userSource, hits, argsJson, outcome: outcome.kind, text, current, called, paths: runDocuments(text, listing, argsJson).map((d) => d.path) });
          }
          opened = openedDocs(before, listing);
          logged(outcome.kind, text, listing);
          if (finish) {
            const bk = brand && brandKit ? { kit: brandKit, ref: brand } : undefined;
            fin =
              outcome.kind === "ok"
                ? await finishOk(client, finish, { text, opened, listing, timeoutMs, brand: bk, settleMs: settle, sleep: deps.sleep ?? realSleep, ...(desktop !== undefined ? { desktop } : {}) })
                : finishFailed(opened);
            if (fin.interrupted && (await recover(before)) === "recovered") throw fin.interrupted.error;
          }
          if (before && !fin?.interrupted) {
            const gone = new Set(fin?.gone ?? []);
            markOwned(opened.filter((d) => d.path === "" && !gone.has(d.uuid.toUpperCase())).map((d) => d.uuid), "run");
          }
        } finally {
          client.close();
        }

        const out: string[] = [
          emitKV([
            ["script", shown(file)],
            ["status", outcome.kind],
            ["ms", ms],
          ]),
        ];
        if (provenance) out.push(`provenance: ${provenance}`);

        if (outcome.kind === "exception") {
          out.push(emitKV([["error", outcome.error]]));
          if (outcome.at) out.push(emitKV([["at", outcome.at]]));
        }

        const all = parsed.flags["full"] === true;
        const t = all ? { text, truncated: false, totalChars: text.length } : truncate(text, OUTPUT_LIMIT);
        const lines = t.text.split("\n");
        if (lines[lines.length - 1] === "") lines.pop();
        const block = emitBlock("output", lines);
        const helps: string[] = [];
        if (t.truncated) {
          out.push(block + "\n" + truncationNote(t));
          const extra =
            (argsJson !== undefined ? ` --args ${shellQuote(argsJson)}` : "") +
            (timeoutMs !== DEFAULT_TIMEOUT_MS ? ` --timeout ${timeoutMs}` : "") +
            (brand ? ` --brand ${shellQuote(shown(brand.path))}` : "");
          helps.push(`${BIN} run ${shown(file)}${extra} --full`);
        } else {
          out.push(block);
        }

        if (fin?.interrupted) {
          return quitReport({ head: [...out, ...fin.lines], interrupted: fin.interrupted, text, ...(finish?.out !== undefined ? { out: finish.out } : {}) }, quitRun);
        }

        const stillOpen = fin?.remaining ?? opened;
        if (outcome.kind !== "ok" && stillOpen.length > 0) {
          out.push(emitList("leftOpen", stillOpen.map((d) => ({ uuid: d.uuid, title: d.title ?? "", dirty: d.dirty })), ["uuid", "title", "dirty"]));
        }
        if (fin?.helps && outcome.kind === "ok") helps.push(...fin.helps);
        else {
          helps.push(...runDocHelp(BIN, outcome.kind === "ok", text, stillOpen));
          if (outcome.kind !== "ok") {
            if (fin?.helps) helps.push(...fin.helps);
          }
        }

        if (outcome.kind === "not-allowed") {
          helps.push(
            generative
              ? "turn ON Affinity > Settings > Use Canva AI Studio features (and sign in to Canva AI), then re-run"
              : "enable the matching permission in Affinity > Settings, then re-run",
          );
        }
        const tilde = tildeHint(text, userSource, argsJson);
        if (tilde) helps.push(tilde);
        helps.push(...fontHint(outcome.kind === "exception" ? `${outcome.error}\n${text}` : text));
        if (fin) out.push(...fin.lines);
        if (helps.length > 0) out.push(helpBlock(helps));
        print(out.join("\n"));
        return outcome.kind === "ok" && !fin?.failed ? 0 : 1;
      };
      const first = await once(1);
      // A second attempt never asks for another one (one restart per command).
      return first === "rerun" ? ((await once(2)) as number) : first;
    },
  };
}
