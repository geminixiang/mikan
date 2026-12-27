import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { requestGate } from "./github-tunnel.js";

interface InstallRelayOptions {
  host: string;
  repository: readonly [project: string, name: string];
  leaf: { key: Buffer; cert: Buffer };
  signal: AbortSignal;
  spend(bytes: number): boolean;
  download(
    segments: readonly string[],
    write: (chunk: Uint8Array, signal: AbortSignal) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void>;
}
const refusedHeaders = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "range",
  "content-length",
  "transfer-encoding",
];
function approvedSegments({ host, repository }: InstallRelayOptions, req: IncomingMessage) {
  const path = req.url ?? "";
  if (
    !(req.socket instanceof TLSSocket) ||
    req.socket.servername !== host ||
    req.headersDistinct.host?.length !== 1 ||
    req.headers.host !== host ||
    req.method !== "GET" ||
    refusedHeaders.some((name) => name in req.headers) ||
    !path.startsWith("/") ||
    path.includes("?")
  )
    return;
  const parts = path.slice(1).split("/");
  if (parts.length < 3 || parts[0] !== repository[0] || parts[1] !== repository[1]) return;
  return [host, ...parts];
}
function refuse(res: ServerResponse, status: number) {
  res
    .writeHead(status, { connection: "close", "cache-control": "no-store", "content-length": 0 })
    .end();
}
async function deliver(options: InstallRelayOptions, segments: string[], res: ServerResponse) {
  const closed = new AbortController();
  const release = () => closed.abort();
  res.once("close", release);
  const signal = AbortSignal.any([options.signal, closed.signal]);
  const headers = { "content-type": "application/octet-stream", "cache-control": "no-store" };
  try {
    await options.download(
      segments,
      async (chunk, lifetime) => {
        lifetime.throwIfAborted();
        if (!options.spend(chunk.byteLength)) throw Error("Install relay budget exhausted");
        if (!res.headersSent) res.writeHead(200, headers);
        if (!res.write(chunk)) await once(res, "drain", { signal: lifetime });
      },
      signal,
    );
    res.off("close", release);
    if (!res.headersSent) res.writeHead(200, headers);
    res.end();
  } catch {
    res.off("close", release);
    if (res.headersSent) res.destroy();
    else refuse(res, 502);
  }
}
const drop = (_error: Error, socket: { destroy(): void }) => socket.destroy();
export function installRelay(options: InstallRelayOptions) {
  const gate = requestGate();
  const tls = createServer({ ...options.leaf, minVersion: "TLSv1.2" }, (req, res) => {
    void (async () => {
      const segments = approvedSegments(options, req);
      if (!segments || !(await gate.enter())) {
        refuse(res, segments ? 503 : 403);
        return;
      }
      try {
        await deliver(options, segments, res);
      } finally {
        gate.leave();
      }
    })();
  });
  tls.on("clientError", drop);
  tls.on("tlsClientError", drop);
  return (socket: Socket) => {
    const close = () => socket.destroy();
    if (options.signal.aborted) {
      close();
      return;
    }
    options.signal.addEventListener("abort", close, { once: true });
    socket.once("close", () => options.signal.removeEventListener("abort", close));
    socket.on("error", close);
    socket.setTimeout(150_000, close);
    tls.emit("connection", socket);
  };
}
