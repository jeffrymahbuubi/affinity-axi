// connect() failure stages over raw node:net / node:http listeners (issue #19).

import { createServer as netServer, type Server as NetServer, type Socket } from "node:net";
import { createServer as httpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, CONNECT_SUGGESTION, FOREIGN_SUGGESTION, SILENT_SUGGESTION } from "../src/mcp/connect.js";
import { RpcSession } from "../src/mcp/client.js";
import { reachedTcp } from "../src/mcp/sse.js";
import { ConnectError } from "../src/mcp/types.js";
import { startFakeServer, type FakeServer } from "./fake-mcp/server.js";
import { make as makeFonts } from "../src/commands/fonts.js";
import { runCommand } from "./fake-mcp/client.js";

const closers: Array<() => void> = [];
const spies: Array<{ mockRestore(): void }> = [];
/** vi.spyOn, restored after each test. */
const spyOn = ((...args: Parameters<typeof vi.spyOn>) => {
  const spy = vi.spyOn(...args);
  spies.push(spy);
  return spy;
}) as typeof vi.spyOn;
afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
  while (closers.length) closers.pop()!();
});

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function http(handler: Handler): Promise<string> {
  const srv: Server = httpServer(handler);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  closers.push(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

async function tcp(onSocket: (s: Socket) => void): Promise<string> {
  const sockets = new Set<Socket>();
  const srv: NetServer = netServer((s) => {
    sockets.add(s);
    s.on("error", () => {});
    onSocket(s);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  closers.push(() => {
    for (const s of sockets) s.destroy();
    srv.close();
  });
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

async function fail(url: string, timeoutMs = 300): Promise<ConnectError> {
  const err = await connect({ url, timeoutMs }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConnectError);
  expect((err as ConnectError).exitCode).toBe(1);
  return err as ConnectError;
}

const sseOk = (res: ServerResponse) => {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write("event: endpoint\r\ndata: /message?session_id=s\r\n\r\n");
};

describe("connect stages", () => {
  it("a closed port is closed with the settings suggestion", async () => {
    const err = await fail("http://127.0.0.1:1");
    expect(err.stage).toBe("closed");
    expect(err.suggestion).toBe(CONNECT_SUGGESTION);
    expect(err.message).toMatch(/^cannot reach Affinity MCP server at http:\/\/127\.0\.0\.1:1 \(/);
  });

  it("an invalid URL keeps its message", async () => {
    const err = await fail("ftp://x");
    expect(err.stage).toBe("invalid-url");
    expect(err.message).toBe("invalid Affinity MCP URL ftp://x");
  });

  it("a listener that accepts and stays silent is silent", async () => {
    const url = await tcp(() => {});
    const err = await fail(url, 150);
    expect(err.stage).toBe("silent");
    expect(err.why).toBe("no endpoint frame within 150 ms");
    expect(err.message).toBe(`Affinity is listening at ${url} but not answering (no endpoint frame within 150 ms)`);
    expect(err.suggestion).toBe(SILENT_SUGGESTION);
  });

  it.each([404, 500])("HTTP %i from /sse is foreign", async (status) => {
    const url = await http((_req, res) => void res.writeHead(status).end("x"));
    const err = await fail(url);
    expect(err.stage).toBe("foreign");
    expect(err.why).toBe(`HTTP ${status} from /sse`);
    expect(err.message).toBe(`${url} accepts connections but does not answer as Affinity's MCP server (HTTP ${status} from /sse)`);
    expect(err.suggestion).toBe(FOREIGN_SUGGESTION);
  });

  it("a listener that resets the connection is foreign", async () => {
    const url = await tcp((s) => s.resetAndDestroy());
    expect((await fail(url)).stage).toBe("foreign");
  });

  it("a reset counts as accepted even without a connect event (Linux); a refusal and no answer do not", () => {
    expect(reachedTcp(false, "ECONNRESET")).toBe(true);
    expect(reachedTcp(false, "EPIPE")).toBe(true);
    expect(reachedTcp(true, undefined)).toBe(true);
    for (const code of ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", undefined]) expect(reachedTcp(false, code)).toBe(false);
  });

  it("a listener that sends non-HTTP bytes is foreign", async () => {
    const url = await tcp((s) => s.end("SSH-2.0-nope\r\n"));
    expect((await fail(url)).stage).toBe("foreign");
  });

  it("an event stream that ends before the endpoint frame is foreign", async () => {
    const url = await http((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end();
    });
    expect((await fail(url)).stage).toBe("foreign");
  });

  it("an endpoint that never answers initialize is silent with a timeout message", async () => {
    const url = await http((req, res) => {
      if (req.method === "GET") sseOk(res);
      else {
        req.resume();
        res.writeHead(202).end("Accepted");
      }
    });
    const err = await fail(url, 150);
    expect(err.stage).toBe("silent");
    expect(err.message).toMatch(/timed out/);
  });

  it("a preamble refused twice is silent with the first line cut at 120 characters, and the session closes", async () => {
    const server: FakeServer = await startFakeServer();
    closers.push(() => void server.close());
    const real = RpcSession.prototype.request;
    const closed = spyOn(RpcSession.prototype, "close");
    const text = `\n  ${"x".repeat(200)}\nsecond`;
    spyOn(RpcSession.prototype, "request").mockImplementation(function (this: RpcSession, m, p, t) {
      if (m === "tools/call") return Promise.resolve({ isError: true, content: [{ type: "text", text }] });
      return real.call(this, m, p, t);
    });
    const err = await fail(server.url);
    expect(err.stage).toBe("silent");
    expect(err.why).toBe(`the SDK preamble was refused: ${"x".repeat(120)}`);
    expect(closed).toHaveBeenCalled();
  });

  it("an empty refusal has no colon part", async () => {
    const server = await startFakeServer();
    closers.push(() => void server.close());
    const real = RpcSession.prototype.request;
    spyOn(RpcSession.prototype, "request").mockImplementation(function (this: RpcSession, m, p, t) {
      if (m === "tools/call") return Promise.resolve({ isError: true, content: [] });
      return real.call(this, m, p, t);
    });
    expect((await fail(server.url)).why).toBe("the SDK preamble was refused");
  });

  it("a JSON-RPC error on initialize is silent", async () => {
    const url = await http((req, res) => {
      if (req.method === "GET") return sseOk(res);
      req.resume();
      res.writeHead(404).end("Session not found");
    });
    expect((await fail(url)).stage).toBe("silent");
  });

  it("a thrown plain Error is rethrown as it is", async () => {
    const boom = new Error("plain");
    spyOn(RpcSession, "open").mockRejectedValue(boom);
    await expect(connect({ url: "http://127.0.0.1:1" })).rejects.toBe(boom);
  });

  it("prints nothing while failing", async () => {
    const out = spyOn(process.stdout, "write");
    const errw = spyOn(process.stderr, "write");
    await fail("http://127.0.0.1:1");
    expect(out).not.toHaveBeenCalled();
    expect(errw).not.toHaveBeenCalled();
  });

  it("a command prints error and suggestion with the silent texts", async () => {
    const url = await tcp(() => {});
    const err = await fail(url, 150);
    const r = await runCommand(makeFonts(() => Promise.reject(err)), []);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`error: Affinity is listening at ${url} but not answering`);
    expect(r.stdout).toContain(`suggestion: ${SILENT_SUGGESTION}`);
  });
});
