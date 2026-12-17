// connect(): resolve URL, open one SSE session, initialize, notify, read the
// preamble. Everything the handshake costs stays off stdout.

import { readFileSync } from "node:fs";
import { ConnectError, McpError, type ConnectFn, type ConnectStage, type ConnectOptions, type ServerInfo } from "./types.js";
import { RpcSession, createClient } from "./client.js";
import { SseError, debug, normalizeBase } from "./sse.js";

export const DEFAULT_URL = "http://[::1]:6767";
export const PROTOCOL_VERSION = "2025-11-25";
export const DEFAULT_TIMEOUT_MS = 10_000;
/** One retry of the preamble read after Affinity answers isError (seen once as a flake). */
export const PREAMBLE_RETRY_MS = 300;
/** Suggestion shown for every refused connection. */
export const CONNECT_SUGGESTION =
  "open Affinity, enable Settings > Model Context Protocol > Enable MCP server, restart Affinity";

/** Resolution order: AFFINITY_MCP_URL, then the --url option, then the IPv6 default. */
export function resolveUrl(opts: Pick<ConnectOptions, "url"> = {}): string {
  const env = process.env["AFFINITY_MCP_URL"];
  return (env && env.trim()) || opts.url || DEFAULT_URL;
}

export function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Suggestion when the server accepts connections but does not answer (offline Affinity looks like this). */
export const SILENT_SUGGESTION =
  "the MCP server is already on; a likely cause is no internet connection (Affinity refuses MCP requests while offline): check the network and retry; if the network is up, Affinity may be busy with a script or a dialog: look at it, or restart it";
/** Suggestion when the port answers but not as Affinity's MCP server. */
export const FOREIGN_SUGGESTION =
  "another program may be using this port, or the URL is wrong: check AFFINITY_MCP_URL and --url (default http://[::1]:6767); if this is Affinity, check the internet connection and restart Affinity";

function stageError(stage: ConnectStage, url: string, why: string): ConnectError {
  const err =
    stage === "silent"
      ? new ConnectError(`Affinity is listening at ${url} but not answering (${why})`, SILENT_SUGGESTION)
      : stage === "foreign"
        ? new ConnectError(`${url} accepts connections but does not answer as Affinity's MCP server (${why})`, FOREIGN_SUGGESTION)
        : new ConnectError(`cannot reach Affinity MCP server at ${url} (${why})`, CONNECT_SUGGESTION);
  err.stage = stage;
  err.why = why;
  return err;
}

function sseStage(err: SseError): ConnectStage {
  if (err.reason === "status") return "foreign";
  if (err.reason === "timeout") return err.tcp ? "silent" : "closed";
  if (err.reason === "refused") return "closed";
  return err.tcp ? "foreign" : "closed";
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return line.trim().slice(0, 120);
}

export const connect: ConnectFn = async (opts = {}) => {
  const requested = resolveUrl(opts);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let base: string;
  try {
    base = normalizeBase(requested);
  } catch {
    const bad = new ConnectError(`invalid Affinity MCP URL ${requested}`, "use an http URL such as " + DEFAULT_URL);
    bad.stage = "invalid-url";
    throw bad;
  }
  debug(`connecting to ${base}`);

  let session: RpcSession;
  try {
    session = await RpcSession.open(base, timeoutMs);
  } catch (err) {
    if (err instanceof SseError) throw stageError(sseStage(err), base, err.message);
    throw err;
  }

  try {
    const init = (await session.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: opts.clientName ?? "affinity-axi", version: version() },
      },
      timeoutMs,
    )) as { serverInfo?: Partial<ServerInfo> } | null;
    await session.notify("notifications/initialized");
    const info: ServerInfo = {
      name: String(init?.serverInfo?.name ?? "Affinity"),
      version: String(init?.serverInfo?.version ?? "unknown"),
    };
    const client = createClient(session, info);
    if (opts.readPreamble !== false) {
      const readPre = () => client.callTool("read_sdk_documentation_topic", { filename: "preamble" }, { timeoutMs });
      let pre = await readPre();
      if (pre.isError) {
        debug("preamble refused once, retrying");
        await new Promise((r) => setTimeout(r, PREAMBLE_RETRY_MS));
        pre = await readPre();
      }
      if (pre.isError) {
        const first = firstLine(pre.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
        throw new McpError(`the SDK preamble was refused${first ? `: ${first}` : ""}`);
      }
      debug("preamble read");
    }
    return client;
  } catch (err) {
    session.close();
    if (err instanceof McpError) throw stageError("silent", base, err.message);
    throw err;
  }
};
